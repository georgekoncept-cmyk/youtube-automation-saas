/**
 * Real voiceover (TTS) stage: Gemini TTS on the same AI Studio key.
 *
 * Verified against Google's official Gemini TTS docs (2026-12-19):
 * - Models `gemini-3.8-flash-tts` / `gemini-3.8-flash-lite-tts` are GA
 *   and available on the Gemini API free tier with the same
 *   GEMINI_API_KEY (older 2.5 preview TTS models shut down
 *   2026-12-18, so they are deliberately not used).
 * - Request: POST v1beta/models/{model}:generateContent with
 *   generationConfig.responseModalities ["AUDIO"] and
 *   speechConfig.voiceConfig.voice = prebuilt voice name; turn-level
 *   style goes in parts[].speechMetadata.style; parts[].text is the
 *   verbatim transcript.
 * - Unary response: complete WAV (16-bit PCM, 24 kHz, mono) base64 in
 *   candidates[0].content.parts[0].inlineData.data. Token limits:
 *   8,192 input / 16,384 output (audio bills ~25 tokens/second).
 * - 30 prebuilt voices (see GEMINI_VOICES in lib/domain.js).
 *
 * Long scripts are chunked at sentence boundaries and synthesized
 * sequentially (free-tier rate limits), then the WAV PCM payloads are
 * concatenated into one file. Audio is stored in private Supabase
 * Storage when configured; without it, small files (Shorts) fall back
 * to base64 in the database and large ones fail honestly instead of
 * pretending. No GEMINI_API_KEY = clearly labeled mock, no audio.
 */

import { extractSpokenText, isTransientAiError, paceGeminiCall, sanitizeAiError } from "./ai.js";
import { normalizeVideoFormat, normalizeVoiceName } from "./domain.js";
import { mediaStorageConfig, uploadMedia } from "./media-storage.js";
import { fetchWithTimeout } from "./fetch-timeout.js";

export const DEFAULT_GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
/** TTS fallback on transient failure (503/429/timeout), verified in
 *  Google's models docs 2026-12-19 alongside the lite model. */
export const DEFAULT_GEMINI_TTS_FALLBACK_MODEL = "gemini-3.8-flash-tts";
/** ~500 words/chunk ≈ 3.3 min ≈ 8k audio tokens — well inside limits,
 *  few enough requests for free-tier daily quotas. */
export const TTS_CHUNK_MAX_CHARS = 3000;
/** DB base64 fallback ceiling when media storage is not connected. */
export const DB_AUDIO_MAX_BYTES = 4 * 1024 * 1024;
export const TTS_SAMPLE_RATE = 24000;

export function geminiTtsModel(env = process.env) {
  return String(env.GEMINI_TTS_MODEL || "").trim() || DEFAULT_GEMINI_TTS_MODEL;
}

/** GEMINI_TTS_FALLBACK_MODEL override; "off" disables. If the primary
 *  was overridden to the fallback model, fall back the other way. */
export function geminiTtsFallbackModel(env = process.env) {
  const raw = String(env.GEMINI_TTS_FALLBACK_MODEL ?? "").trim();
  if (/^(off|none|false|disabled)$/i.test(raw)) return null;
  const model = raw || (geminiTtsModel(env) === DEFAULT_GEMINI_TTS_FALLBACK_MODEL
    ? DEFAULT_GEMINI_TTS_MODEL
    : DEFAULT_GEMINI_TTS_FALLBACK_MODEL);
  return model === geminiTtsModel(env) ? null : model;
}

export function voiceoverStyleInstruction(context = {}) {
  const format = normalizeVideoFormat(context.video?.format);
  const channelStyle = String(context.client?.voiceStyle || "").trim().slice(0, 300);
  const base = format === "short"
    ? "Energetic YouTube Shorts narration: fast-paced but crystal clear, punchy emphasis on the hook, no long pauses."
    : "Natural YouTube narration: clear, confident pace with brief pauses between sections, friendly and easy to follow.";
  return channelStyle ? `${base} Channel style: ${channelStyle}` : base;
}

/**
 * Split spoken text into TTS chunks at sentence boundaries. Sentences
 * longer than the cap are split at clause/word boundaries. Chunks are
 * packed greedily so request count (free-tier quota) stays low.
 */
export function chunkScriptForTts(text, maxChars = TTS_CHUNK_MAX_CHARS) {
  const spoken = String(text || "").replace(/\s+/g, " ").trim();
  if (!spoken) return [];
  const sentences = spoken.match(/[^.!?…]+[.!?…]+["')\]]*\s*|[^.!?…]+$/g) || [spoken];
  const pieces = [];
  for (const rawSentence of sentences) {
    let sentence = rawSentence.trim();
    while (sentence.length > maxChars) {
      let cut = sentence.lastIndexOf(", ", maxChars);
      if (cut < maxChars * 0.5) cut = sentence.lastIndexOf(" ", maxChars);
      if (cut <= 0) cut = maxChars;
      pieces.push(sentence.slice(0, cut).trim());
      sentence = sentence.slice(cut).trim();
    }
    if (sentence) pieces.push(sentence);
  }
  const chunks = [];
  for (const piece of pieces) {
    const last = chunks[chunks.length - 1];
    if (last && last.length + 1 + piece.length <= maxChars) {
      chunks[chunks.length - 1] = `${last} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  return chunks;
}

/* ---------------- WAV handling ---------------- */

/**
 * Parse a WAV (RIFF) buffer into { sampleRate, channels, bitsPerSample,
 * pcm }. Headerless PCM (audio/L16) is accepted as 24 kHz mono 16-bit,
 * which is what Gemini returns for streaming/L16 responses.
 */
export function parseWav(buffer, { mimeType = "" } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const isRiff = buf.length >= 44
    && buf.toString("ascii", 0, 4) === "RIFF"
    && buf.toString("ascii", 8, 12) === "WAVE";
  if (!isRiff) {
    if (/l16|pcm/i.test(mimeType) || buf.length > 0) {
      return { sampleRate: TTS_SAMPLE_RATE, channels: 1, bitsPerSample: 16, pcm: buf };
    }
    throw new Error("TTS returned empty audio.");
  }
  let sampleRate = TTS_SAMPLE_RATE;
  let channels = 1;
  let bitsPerSample = 16;
  let pcm = null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16) {
      channels = buf.readUInt16LE(dataStart + 2) || 1;
      sampleRate = buf.readUInt32LE(dataStart + 4) || TTS_SAMPLE_RATE;
      bitsPerSample = buf.readUInt16LE(dataStart + 14) || 16;
    } else if (chunkId === "data") {
      pcm = buf.subarray(dataStart, Math.min(buf.length, dataStart + chunkSize));
      break;
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  if (!pcm || pcm.length === 0) throw new Error("TTS WAV had no audio data.");
  return { sampleRate, channels, bitsPerSample, pcm };
}

export function buildWavHeader({ sampleRate, channels, bitsPerSample, dataBytes }) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * Concatenate WAV buffers into one WAV. All chunks must share sample
 * rate/channels/bit depth (same model + voice guarantees this); a
 * mismatch throws instead of producing corrupt audio.
 */
export function concatWav(buffers) {
  const parts = (buffers || []).map((entry) => (Buffer.isBuffer(entry)
    ? parseWav(entry)
    : parseWav(entry.buffer, { mimeType: entry.mimeType || "" })));
  if (!parts.length) throw new Error("No audio chunks to concatenate.");
  const { sampleRate, channels, bitsPerSample } = parts[0];
  for (const part of parts) {
    if (part.sampleRate !== sampleRate || part.channels !== channels
      || part.bitsPerSample !== bitsPerSample) {
      throw new Error(
        `TTS chunk format mismatch (${part.sampleRate}Hz/${part.channels}ch/${part.bitsPerSample}bit vs ${sampleRate}Hz/${channels}ch/${bitsPerSample}bit).`,
      );
    }
  }
  const pcm = Buffer.concat(parts.map((part) => part.pcm));
  const wav = Buffer.concat([
    buildWavHeader({ sampleRate, channels, bitsPerSample, dataBytes: pcm.length }),
    pcm,
  ]);
  const durationSeconds = pcm.length / (sampleRate * channels * (bitsPerSample / 8));
  return { wav, sampleRate, channels, bitsPerSample, durationSeconds };
}

/* ---------------- Gemini TTS call ---------------- */

export function buildTtsRequestBody({ text, voiceName, style, legacyVoiceConfig = false }) {
  return {
    contents: [{
      role: "user",
      parts: [{ text, speechMetadata: { style } }],
    }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: legacyVoiceConfig
          ? { prebuiltVoiceConfig: { voiceName } }
          : { voice: voiceName },
      },
    },
  };
}

/** Extract base64 audio + usage from a generateContent TTS response. */
export function parseTtsResponse(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((part) => part.inlineData?.data || part.inline_data?.data);
  const inline = audioPart?.inlineData || audioPart?.inline_data;
  if (!inline?.data) {
    const reason = data?.candidates?.[0]?.finishReason
      || data?.promptFeedback?.blockReason || "empty response";
    throw new Error(`Gemini TTS returned no audio (${reason}).`);
  }
  const usage = data?.usageMetadata || {};
  return {
    buffer: Buffer.from(inline.data, "base64"),
    mimeType: inline.mimeType || inline.mime_type || "audio/wav",
    tokens: Number(usage.totalTokenCount || 0) || null,
  };
}

async function callGeminiTtsChunkModel(text, model, {
  voiceName, style, fetchImpl, env, deadlineAt = null, sleepImpl,
}) {
  const apiKey = String(env.GEMINI_API_KEY || "").trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured.");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let timeoutMs = Number(env.GEMINI_TTS_TIMEOUT_MS) || 45_000;
  if (deadlineAt) {
    const remaining = deadlineAt - Date.now() - 1000;
    if (remaining < 3000) {
      const error = new Error(
        "Gemini TTS call deferred: not enough time left in this engine pass — the job will retry next pass.",
      );
      error.transient = true;
      error.code = "pass_deadline";
      throw error;
    }
    timeoutMs = Math.min(timeoutMs, remaining);
  }
  await paceGeminiCall(env, sleepImpl);
  const send = (legacyVoiceConfig) => fetchWithTimeout(fetchImpl, url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(buildTtsRequestBody({ text, voiceName, style, legacyVoiceConfig })),
  }, { timeoutMs, label: `Gemini TTS (${model}) request` });
  let response = await send(false);
  let data = await response.json().catch(() => ({}));
  if (!response.ok && response.status === 400) {
    // Older TTS models (pre-3.8) expect prebuiltVoiceConfig.voiceName;
    // retry once with the legacy shape so a GEMINI_TTS_MODEL override
    // to an older model still works.
    const detail = String(data?.error?.message || "");
    if (/voice|speech/i.test(detail)) {
      response = await send(true);
      data = await response.json().catch(() => ({}));
    }
  }
  if (!response.ok) {
    const detail = data?.error?.message || `HTTP ${response.status}`;
    const error = new Error(sanitizeAiError(`Gemini TTS request failed: ${detail}`, env));
    error.status = response.status;
    error.model = model;
    if (isTransientAiError(error)) error.transient = true;
    throw error;
  }
  return { ...parseTtsResponse(data), model };
}

/** One TTS chunk with fallback-model retry on transient failure,
 *  mirroring callGemini: short backoff after fast 503/429 failures,
 *  immediate fallback after a timeout, same-model retry only when
 *  the fallback is disabled and the failure was fast. */
async function callGeminiTtsChunk(text, {
  voiceName, style, fetchImpl, env, deadlineAt = null, sleepImpl,
}) {
  const primary = geminiTtsModel(env);
  const opts = { voiceName, style, fetchImpl, env, deadlineAt, sleepImpl };
  try {
    return await callGeminiTtsChunkModel(text, primary, opts);
  } catch (firstError) {
    if (!isTransientAiError(firstError) || firstError.code === "pass_deadline") {
      throw firstError;
    }
    const fallback = geminiTtsFallbackModel(env);
    const timedOut = /timed out|timeout/i.test(firstError.message);
    const retryModel = fallback || (timedOut ? null : primary);
    if (!retryModel) throw firstError;
    if (deadlineAt && deadlineAt - Date.now() < 6000) throw firstError;
    const backoffMs = env.GEMINI_RETRY_BACKOFF_MS === undefined
      ? 1200 : Math.max(0, Number(env.GEMINI_RETRY_BACKOFF_MS) || 0);
    if (!timedOut && backoffMs > 0) {
      await (sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms))))(backoffMs);
    }
    try {
      const result = await callGeminiTtsChunkModel(text, retryModel, opts);
      return { ...result, fallbackFrom: primary };
    } catch (secondError) {
      const combined = new Error(sanitizeAiError(
        `${firstError.message} Fallback ${retryModel} also failed: ${secondError.message}`,
        env,
      ));
      combined.status = secondError.status || firstError.status;
      combined.model = retryModel;
      combined.transient = isTransientAiError(secondError) || isTransientAiError(firstError);
      throw combined;
    }
  }
}

/**
 * Synthesize the approved script. Returns
 * { audio (Buffer|null), provider, model, voice, characters, chunks,
 *   durationSeconds, costUsd, label }.
 * Mock (no key): audio null, labeled mock — the stage still advances
 * so demo/preview flows keep working, but no fake audio is stored.
 */
export async function generateVoiceover(context, { fetchImpl = fetch, env = process.env, deadlineAt = null, sleepImpl = undefined } = {}) {
  const voiceName = normalizeVoiceName(context.client?.voiceName);
  const scriptText = String(context.video?.scriptText || "").trim();
  if (!String(env.GEMINI_API_KEY || "").trim()) {
    return {
      audio: null, provider: "mock", model: null, voice: voiceName,
      characters: 0, chunks: 0, durationSeconds: null, costUsd: 0,
      label: "Mock",
    };
  }
  const spoken = extractSpokenText(scriptText);
  if (!spoken) {
    throw new Error("Voiceover needs an approved script first — script text is empty.");
  }
  const style = voiceoverStyleInstruction(context);
  const chunks = chunkScriptForTts(spoken);
  const buffers = [];
  let model = geminiTtsModel(env);
  for (const chunk of chunks) {
    // Sequential on purpose: free-tier TTS rate limits are tight.
    const result = await callGeminiTtsChunk(chunk, { voiceName, style, fetchImpl, env, deadlineAt, sleepImpl });
    model = result.model;
    buffers.push({ buffer: result.buffer, mimeType: result.mimeType });
  }
  const { wav, durationSeconds } = concatWav(buffers);
  return {
    audio: wav,
    provider: "gemini",
    model,
    voice: voiceName,
    characters: spoken.length,
    chunks: chunks.length,
    durationSeconds: Math.round(durationSeconds * 10) / 10,
    costUsd: 0, // free tier; duration/characters recorded for later pricing
    label: `Real AI · Gemini TTS (${model}, ${voiceName})`,
  };
}

/**
 * Persist synthesized audio and return the videoPatch fields.
 * Private Supabase Storage first; DB base64 fallback only for small
 * files (Shorts ≈ 3 MB WAV). Large audio without storage throws an
 * honest, actionable error so the job retries/fails visibly instead
 * of silently dropping the voiceover.
 */
export async function storeVoiceoverAudio({ clientId, videoId, audio }, {
  fetchImpl = fetch, env = process.env,
} = {}) {
  if (!audio) {
    return { audioPath: null, audioData: null, audioStorage: null, audioBytes: null };
  }
  const config = mediaStorageConfig(env);
  if (config.configured) {
    const path = `clients/${clientId}/videos/${videoId}/voiceover.wav`;
    try {
      await uploadMedia(path, audio, { contentType: "audio/wav", fetchImpl, env });
      return { audioPath: path, audioData: null, audioStorage: "supabase", audioBytes: audio.length };
    } catch (error) {
      if (audio.length > DB_AUDIO_MAX_BYTES) throw error;
      // Small file: fall through to the DB fallback below.
    }
  }
  if (audio.length <= DB_AUDIO_MAX_BYTES) {
    return {
      audioPath: null,
      audioData: audio.toString("base64"),
      audioStorage: "database",
      audioBytes: audio.length,
    };
  }
  const mb = (audio.length / (1024 * 1024)).toFixed(1);
  throw new Error(
    `Media storage is not connected and this voiceover is ${mb} MB — too large for the database fallback. `
    + "Add SUPABASE_SERVICE_ROLE_KEY (and SUPABASE_URL if needed) in Vercel, redeploy, and run the engine again.",
  );
}
