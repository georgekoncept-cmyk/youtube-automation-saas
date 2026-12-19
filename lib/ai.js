/**
 * Real AI for the idea + script stages (Gemini), with an honest mock
 * fallback when no key is configured.
 *
 * Provider selection is deliberately simple: Google Gemini API primary
 * (free tier via Google AI Studio — no card needed, workable from
 * Nigeria), mock when GEMINI_API_KEY is unset. Mock output is always
 * labeled "Mock" so nobody mistakes it for real AI. Idea, script,
 * keywords/captions (SEO package), and voiceover (Gemini TTS, see
 * lib/voiceover.js) are real when a key is set; scene images use free
 * Pexels stock photos when PEXELS_API_KEY is set (Gemini image models
 * have no free tier), video/editing/publish stay mock.
 * Captions are deterministic SRT built
 * locally from the approved script (estimated timings), so they never
 * depend on the model returning valid subtitle syntax.
 *
 * The API key is only ever read from the environment, sent in the
 * x-goog-api-key header, and redacted from any error we surface.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
/**
 * Fallback text model for transient primary failures (503 high
 * demand / 429 / timeout). Verified against Google's models docs
 * (2026-12-19): there is NO `gemini-3.8-flash-lite` text model —
 * the current Flash-Lite line is 3.5 (`gemini-3.5-flash-lite`,
 * stable) / 3.1. 3.8 Flash-Lite exists only as a TTS model.
 */
export const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";
/** Text-call timeout: a long-form script legitimately needs >30s
 *  under load (live timeout 2026-12-19). 45s still fits the 60s
 *  serverless cap because the worker passes a pass deadline and
 *  slow AI stages don't start late in a pass. */
export const DEFAULT_GEMINI_TIMEOUT_MS = 45_000;
import { VIDEO_FORMATS, isPlaceholderVideoTitle, normalizeVideoFormat, selectImageProvider } from "./domain.js";
import { mediaStorageStatus } from "./media-storage.js";
import { fetchWithTimeout } from "./fetch-timeout.js";

export { VIDEO_FORMATS, normalizeVideoFormat };
export const MAX_SCRIPT_REGENERATIONS = 3;

export function geminiModel(env = process.env) {
  return String(env.GEMINI_MODEL || "").trim() || DEFAULT_GEMINI_MODEL;
}

/**
 * Fallback model for transient failures, or null when disabled.
 * GEMINI_FALLBACK_MODEL overrides; "off"/"none"/"false"/"disabled"
 * disables. A fallback identical to the primary is pointless -> null.
 */
export function geminiFallbackModel(env = process.env) {
  const raw = String(env.GEMINI_FALLBACK_MODEL ?? "").trim();
  if (/^(off|none|false|disabled)$/i.test(raw)) return null;
  const model = raw || DEFAULT_GEMINI_FALLBACK_MODEL;
  return model === geminiModel(env) ? null : model;
}

/**
 * Transient provider failure: worth an in-pass fallback/retry and a
 * delayed requeue that does NOT burn the job's normal attempt cap.
 * 503 high demand, 429 rate/quota, 5xx gateway, timeouts, and
 * network resets are transient; 400 schema/auth and parse errors
 * are not (retrying those unchanged just fails again).
 */
export function isTransientAiError(error) {
  if (!error) return false;
  if (error.transient === true) return true;
  const status = Number(error.status || error.statusCode || 0);
  if ([408, 425, 429, 500, 502, 503, 504].includes(status)) return true;
  const message = String(error.message || error);
  return /high demand|overloaded|temporarily unavailable|service unavailable|resource[_ ]exhausted|rate limit|quota exceeded|too many requests|timed out|timeout|deadline exceeded|fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(message)
    || /\b(429|500|502|503|504)\b/.test(message);
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Pace Gemini calls: sequential already (one stage at a time), but
 * back-to-back calls in a multi-stage pass can trip free-tier rate
 * limits / demand spikes. Enforce a small gap between call STARTS
 * (GEMINI_CALL_DELAY_MS, default 350, 0 disables). Module-level so
 * text + TTS share the pacing within a pass/process.
 */
let lastGeminiCallAt = 0;
export function resetGeminiPacingForTests() { lastGeminiCallAt = 0; }
export async function paceGeminiCall(env = process.env, sleepImpl = defaultSleep) {
  const delayMs = env.GEMINI_CALL_DELAY_MS === undefined
    ? 350 : Math.max(0, Number(env.GEMINI_CALL_DELAY_MS) || 0);
  const now = Date.now();
  const wait = delayMs - (now - lastGeminiCallAt);
  if (lastGeminiCallAt && wait > 0) await sleepImpl(wait);
  lastGeminiCallAt = Date.now();
}

export function aiStatus(env = process.env) {
  const connected = Boolean(String(env.GEMINI_API_KEY || "").trim());
  const imageSelection = selectImageProvider(env);
  return {
    provider: connected ? "gemini" : "mock",
    connected,
    model: connected ? geminiModel(env) : null,
    fallbackModel: connected ? geminiFallbackModel(env) : null,
    label: connected ? `Real AI · Gemini (${geminiModel(env)})` : "Mock (no GEMINI_API_KEY)",
    scriptStages: connected ? "real" : "mock",
    keywordsStage: connected ? "real" : "mock",
    seoStage: connected ? "real" : "mock",
    voiceoverStage: connected ? "real" : "mock",
    // Scene images: free Pexels stock when PEXELS_API_KEY is set
    // (auto default — Gemini image models have no free tier, quota
    // limit 0), Gemini generation when IMAGE_PROVIDER=gemini or no
    // Pexels key, labeled mock placeholders otherwise.
    imagesStage: imageSelection.provider === "pexels" ? "stock"
      : imageSelection.provider === "gemini" ? "provider-ready" : "mock",
    imageProvider: imageSelection.provider,
    imageProviderRequested: imageSelection.requested,
    pexelsConfigured: imageSelection.pexelsConfigured,
    imageLabel: imageSelection.provider === "pexels" ? "Stock · Pexels"
      : imageSelection.provider === "gemini" ? "Real AI · Gemini images" : "Mock scene images",
    imageModel: imageSelection.provider === "gemini"
      ? String(env.GEMINI_IMAGE_MODEL || "").trim() || "gemini-3.1-flash-lite-image"
      : null,
    // Keep in sync with DEFAULT_GEMINI_TTS_MODEL in lib/voiceover.js
    // (not imported here to avoid a circular import).
    ttsModel: connected
      ? String(env.GEMINI_TTS_MODEL || "").trim() || "gemini-3.8-flash-lite-tts"
      : null,
    mediaStorage: mediaStorageStatus(env),
    // Editing assembles a real MP4 with bundled FFmpeg (Shorts in
    // serverless; long-form queued for the worker host). Video
    // generation and publish remain mock.
    editingStage: "ffmpeg",
    editingLabel: "FFmpeg MP4 (Shorts here, long-form on worker host)",
    otherStages: "mock",
  };
}

function clean(value, max = 1000) {
  return String(value || "").trim().slice(0, max);
}

function contextLines({ client = {}, video = {} }) {
  const format = normalizeVideoFormat(video.format);
  const spec = VIDEO_FORMATS[format];
  // Title/idea are optional: a placeholder title means the creator
  // gave neither and the idea stage must invent both from the niche.
  // A typed title is the creator's own and is kept exactly.
  const typedTitle = isPlaceholderVideoTitle(video.title) ? "" : clean(video.title, 300);
  const topicDirection = clean(video.topicDirection, 500);
  return [
    `Channel: ${clean(client.channelName || client.name) || "the creator's channel"}`,
    `Niche: ${clean(client.niche) || "general"}`,
    `Voice/style: ${clean(client.voiceStyle) || "clear, friendly, plain English"}`,
    `Topics to avoid: ${clean(client.topicsToAvoid) || "none specified"}`,
    `Format: ${spec.label} (${spec.targetMinutes}, script ${spec.targetWords})`,
    typedTitle
      ? `Creator-provided title (keep this exact title; build the idea around it): ${typedTitle}`
      : topicDirection
        ? `Topic direction from the creator (guidance only, not a title — invent the title yourself): ${topicDirection}`
        : "No title or idea provided: invent a fresh, specific video idea and title yourself from the channel niche, voice/style, and topics to avoid above.",
    typedTitle && topicDirection ? `Topic direction from the creator: ${topicDirection}` : null,
    video.keyword ? `Target keyword: ${clean(video.keyword, 200)}` : null,
    video.notes ? `Production notes: ${clean(video.notes, 500)}` : null,
  ].filter(Boolean);
}

export function buildIdeaPrompt(context) {
  const format = normalizeVideoFormat(context.video?.format);
  const formatRule = format === "short"
    ? "This is a YouTube Short: the hook must land in the first 3 seconds, one single idea, built for replays and shares."
    : "This is a long-form video: promise a clear payoff, structure for retention with open loops, and plan sections that each earn the next minute.";
  const recentTitles = (Array.isArray(context.recentTitles) ? context.recentTitles : [])
    .map((t) => clean(t, 300)).filter((t) => t && !isPlaceholderVideoTitle(t)).slice(0, 10);
  return [
    "You are a YouTube strategist for a faceless automation channel.",
    ...contextLines(context),
    recentTitles.length
      ? `Recent video titles on this channel — do NOT repeat or closely copy these topics or titles; pick a fresh angle: ${recentTitles.map((t) => `"${t}"`).join("; ")}`
      : null,
    formatRule,
    "Never promise guaranteed views, subscribers, income, or monetization.",
    'Reply with ONLY valid JSON: {"title": string, "titleOptions": [3 strings], "hook": string, "outline": [4-7 short strings], "keyword": string}',
    "The title must be specific and clickable without clickbait lies. The hook is the exact first line spoken.",
  ].filter(Boolean).join("\n");
}

export function buildScriptPrompt(context) {
  const { video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  const spec = VIDEO_FORMATS[format];
  const lines = [
    "You are a professional YouTube scriptwriter. Write the full spoken script, ready for voiceover.",
    ...contextLines(context),
    video.ideaTitle ? `Chosen title: ${clean(video.ideaTitle, 300)}` : null,
    video.hook ? `Opening hook to use or improve: ${clean(video.hook, 500)}` : null,
    Array.isArray(video.outline) && video.outline.length
      ? `Outline to follow: ${video.outline.map((item) => clean(item, 200)).join(" | ")}`
      : null,
    video.changeNote
      ? `The creator requested these changes to the previous script — apply them: ${clean(video.changeNote, 1000)}`
      : null,
    video.scriptText && video.changeNote
      ? `Previous script to revise:\n${clean(video.scriptText, 12000)}`
      : null,
    format === "short"
      ? `Structure: HOOK (first 3 seconds, pattern interrupt), BODY (one idea, fast cuts), CTA (one action). Total ${spec.targetWords} spoken words for ${spec.targetMinutes}. Short punchy sentences.`
      : `Structure: HOOK (0:00), INTRO with payoff promise, timestamped sections (e.g. [0:45] Section name), recap, CTA. Total ${spec.targetWords} spoken words for ${spec.targetMinutes}. Write for retention: open loops, concrete examples, no filler.`,
    "Never promise guaranteed views, subscribers, income, or monetization. Avoid topics listed above.",
    'Reply with ONLY valid JSON: {"title": string, "hook": string, "script": string, "description": string, "tags": [5-10 strings]}',
    "The script field contains the complete spoken script including section markers. Description is 2-3 sentences for YouTube.",
  ];
  return lines.filter(Boolean).join("\n");
}

/** Sanitized excerpt of a bad AI response for diagnosis (never a key). */
export function aiResponseExcerpt(text, env = process.env) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return "(empty response)";
  return sanitizeAiError(raw.slice(0, 200), env);
}

/** First balanced {...} starting at `start`, respecting JSON strings. */
function balancedObject(text, start) {
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") { depth -= 1; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null; // truncated — no balanced object
}

/** Safe repairs only: trailing commas + raw control chars inside strings. */
function repairJson(candidate) {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === "\\") { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      if (ch < " ") continue;
      out += ch; continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

/**
 * Robust JSON-object extraction from a Gemini text response. Handles
 * markdown fences anywhere, preamble/postamble prose, multiple text
 * parts already joined by the caller, trailing commas and raw control
 * characters. Truncated output (finishReason MAX_TOKENS — Gemini 3.x
 * thinking tokens count against maxOutputTokens, so a small budget can
 * end before/within the JSON) has no balanced object and throws with a
 * sanitized excerpt so the exact failure is visible in the dashboard.
 */
export function extractJson(text, env = process.env) {
  const raw = String(text || "").replace(/^\uFEFF/, "")
    .replace(/```(?:json)?/gi, " ").trim();
  for (let start = raw.indexOf("{"); start !== -1; start = raw.indexOf("{", start + 1)) {
    const candidate = balancedObject(raw, start);
    if (!candidate) break;
    for (const attempt of [candidate, repairJson(candidate)]) {
      try {
        const data = JSON.parse(attempt);
        if (data && typeof data === "object" && !Array.isArray(data)) return data;
      } catch { /* try repair / next object */ }
    }
  }
  throw new Error(
    `AI response was not valid JSON. Response began: ${aiResponseExcerpt(raw, env)}`,
  );
}

export function parseIdeaOutput(text) {
  const data = extractJson(text);
  const title = clean(data.title, 300);
  if (!title) throw new Error("AI idea response had no title.");
  return {
    title,
    titleOptions: Array.isArray(data.titleOptions)
      ? data.titleOptions.map((t) => clean(t, 300)).filter(Boolean).slice(0, 5)
      : [title],
    hook: clean(data.hook, 1000),
    outline: Array.isArray(data.outline)
      ? data.outline.map((t) => clean(t, 300)).filter(Boolean).slice(0, 10)
      : [],
    keyword: clean(data.keyword, 200),
  };
}

export function parseScriptOutput(text) {
  const data = extractJson(text);
  const script = String(data.script || "").trim();
  if (!script) throw new Error("AI script response was empty.");
  return {
    title: clean(data.title, 300),
    hook: clean(data.hook, 1000),
    scriptText: script.slice(0, 30000),
    description: clean(data.description, 2000),
    tags: Array.isArray(data.tags)
      ? data.tags.map((t) => clean(t, 100)).filter(Boolean).slice(0, 15)
      : [],
  };
}

export function sanitizeAiError(error, env = process.env) {
  let message = error instanceof Error ? error.message : String(error || "AI request failed.");
  const key = String(env.GEMINI_API_KEY || "").trim();
  if (key) message = message.split(key).join("[redacted]");
  return message.replace(/\s+/g, " ").slice(0, 300);
}

/**
 * One Gemini generateContent REST call. Returns { text, tokens }.
 * Throws with a sanitized provider message on failure (the worker's
 * retry cap handles repeats; a 429 free-tier limit simply retries).
 */
export function extractGeminiText(data) {
  const candidate = data?.candidates?.[0] || {};
  // Thought-summary parts (thought: true) are reasoning prose, never the
  // answer — joining them corrupts JSON parsing. Answer text may be
  // split across several parts; join those.
  const text = (candidate.content?.parts || [])
    .filter((part) => part && !part.thought && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
    .trim();
  return {
    text,
    finishReason: candidate.finishReason || null,
    thoughtsTokenCount: Number(data?.usageMetadata?.thoughtsTokenCount || 0) || null,
  };
}

function thinkingConfigFor(model, env) {
  const requested = String(env.GEMINI_THINKING_LEVEL || "").trim().toLowerCase();
  if (["minimal", "low", "medium", "high"].includes(requested)) {
    return { thinkingLevel: requested };
  }
  // Gemini 3.x/4.x think on every call and thinking tokens count
  // against maxOutputTokens; "low" is the least 3.8 Flash accepts and
  // keeps structured-output calls from spending the whole budget
  // reasoning before emitting any JSON. Older models reject
  // thinkingLevel, so only send it where it is known to apply.
  return /^gemini-[34]/.test(model) ? { thinkingLevel: "low" } : null;
}

async function callGeminiModel(prompt, model, {
  maxOutputTokens, fetchImpl, env, temperature, responseSchema,
  deadlineAt = null, sleepImpl = defaultSleep,
}) {
  const apiKey = String(env.GEMINI_API_KEY || "").trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured.");
  const generationConfig = {
    temperature,
    maxOutputTokens,
    responseMimeType: "application/json",
  };
  // Standard JSON Schema (lowercase types) via responseJsonSchema —
  // constrained decoding on the synchronous generateContent endpoint.
  if (responseSchema) generationConfig.responseJsonSchema = responseSchema;
  const thinkingConfig = thinkingConfigFor(model, env);
  if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
  // Timeout bounded by the worker pass deadline (when given) so a
  // 45s script call + fallback can never push the function past the
  // 60s serverless cap; 1s reserved for persisting the result.
  let timeoutMs = Number(env.GEMINI_TIMEOUT_MS) || DEFAULT_GEMINI_TIMEOUT_MS;
  if (deadlineAt) {
    const remaining = deadlineAt - Date.now() - 1000;
    if (remaining < 3000) {
      const error = new Error(
        "Gemini call deferred: not enough time left in this engine pass — the job will retry next pass.",
      );
      error.transient = true;
      error.code = "pass_deadline";
      throw error;
    }
    timeoutMs = Math.min(timeoutMs, remaining);
  }
  await paceGeminiCall(env, sleepImpl);
  const response = await fetchWithTimeout(fetchImpl,
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
      }),
    },
    { timeoutMs, label: `Gemini (${model}) request` },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || `HTTP ${response.status}`;
    const error = new Error(sanitizeAiError(`Gemini request failed: ${detail}`, env));
    error.status = response.status;
    error.model = model;
    if (isTransientAiError(error)) error.transient = true;
    throw error;
  }
  const { text, finishReason, thoughtsTokenCount } = extractGeminiText(data);
  if (!text) {
    const reason = finishReason || data?.promptFeedback?.blockReason || "empty response";
    const hint = reason === "MAX_TOKENS"
      ? " (thinking tokens consumed the output budget before any answer text)"
      : "";
    const error = new Error(sanitizeAiError(`Gemini returned no text (${reason})${hint}.`, env));
    error.finishReason = reason;
    error.model = model;
    throw error;
  }
  const usage = data?.usageMetadata || {};
  return {
    text,
    model,
    finishReason,
    thoughtsTokenCount,
    tokens: Number(usage.totalTokenCount || 0) || null,
    inputTokens: Number(usage.promptTokenCount || 0) || null,
    outputTokens: Number(usage.candidatesTokenCount || 0) || null,
  };
}

/**
 * One Gemini generateContent call with transient-failure resilience:
 * on 503 high demand / 429 / timeout from the primary model, wait a
 * short backoff (GEMINI_RETRY_BACKOFF_MS, default 1200; skipped after
 * a timeout, which already waited) and try the fallback model once
 * (gemini-3.5-flash-lite by default, GEMINI_FALLBACK_MODEL override,
 * "off" disables — then a 503/429 retries the primary once instead).
 * Non-transient errors throw immediately. If every attempt fails
 * transiently, the thrown error stays classified transient so the
 * worker requeues with backoff instead of burning job attempts.
 */
export async function callGemini(prompt, {
  maxOutputTokens = 4096, fetchImpl = fetch, env = process.env,
  temperature = 0.8, responseSchema = null, deadlineAt = null,
  sleepImpl = defaultSleep,
} = {}) {
  const primary = geminiModel(env);
  const opts = {
    maxOutputTokens, fetchImpl, env, temperature, responseSchema,
    deadlineAt, sleepImpl,
  };
  try {
    return await callGeminiModel(prompt, primary, opts);
  } catch (firstError) {
    if (!isTransientAiError(firstError) || firstError.code === "pass_deadline") {
      throw firstError;
    }
    const fallback = geminiFallbackModel(env);
    const timedOut = /timed out|timeout/i.test(firstError.message);
    // Same-model retry only makes sense for fast failures (503/429);
    // after a timeout the fallback (or nothing) is the right move.
    const retryModel = fallback || (timedOut ? null : primary);
    if (!retryModel) throw firstError;
    if (deadlineAt && deadlineAt - Date.now() < 6000) throw firstError;
    const backoffMs = env.GEMINI_RETRY_BACKOFF_MS === undefined
      ? 1200 : Math.max(0, Number(env.GEMINI_RETRY_BACKOFF_MS) || 0);
    if (!timedOut && backoffMs > 0) await sleepImpl(backoffMs);
    try {
      const result = await callGeminiModel(prompt, retryModel, opts);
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

const stringArray = { type: "array", items: { type: "string" } };
export const IDEA_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" }, titleOptions: stringArray,
    hook: { type: "string" }, outline: stringArray, keyword: { type: "string" },
  },
  required: ["title", "titleOptions", "hook", "outline", "keyword"],
  additionalProperties: false,
};
export const SCRIPT_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" }, hook: { type: "string" },
    script: { type: "string" }, description: { type: "string" }, tags: stringArray,
  },
  required: ["title", "hook", "script", "description", "tags"],
  additionalProperties: false,
};
export const SEO_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    seoTitle: { type: "string" }, description: { type: "string" },
    tags: stringArray, pinnedComment: { type: "string" },
    thumbnailTexts: stringArray,
  },
  required: ["seoTitle", "description", "tags", "pinnedComment", "thumbnailTexts"],
  additionalProperties: false,
};

/**
 * Gemini JSON call with one automatic recovery retry. First attempt is
 * schema-constrained; on a parse failure, MAX_TOKENS truncation, or a
 * schema rejection it retries once with a stricter prompt, lower
 * temperature, and double the output budget (thinking tokens included).
 * Returns { output, model, tokens } where output = parse(text).
 */
export async function callGeminiJson(prompt, {
  parse, responseSchema = null, maxOutputTokens = 4096,
  fetchImpl = fetch, env = process.env, deadlineAt = null,
  sleepImpl = undefined,
} = {}) {
  let tokens = 0;
  const attempt = async (text, opts) => {
    const result = await callGemini(text, {
      fetchImpl, env, deadlineAt,
      ...(sleepImpl ? { sleepImpl } : {}), ...opts,
    });
    tokens += result.tokens || 0;
    return { output: parse(result.text), model: result.model, tokens: tokens || null };
  };
  try {
    return await attempt(prompt, { maxOutputTokens, responseSchema });
  } catch (firstError) {
    const schemaRejected = firstError.status === 400
      && /schema|responseJsonSchema|thinking/i.test(firstError.message);
    const recoverable = schemaRejected
      || firstError.finishReason === "MAX_TOKENS"
      || /not valid JSON|no text|had no|was empty/i.test(firstError.message);
    if (!recoverable) throw firstError;
    const strictPrompt = `${prompt}\n\nIMPORTANT: Reply with ONLY the JSON object described above. `
      + "No markdown fences, no explanation before or after, no trailing commas. "
      + "Keep every string concise so the JSON finishes well within the output limit.";
    return attempt(strictPrompt, {
      maxOutputTokens: Math.min(maxOutputTokens * 2, 16384),
      temperature: 0.2,
      // If the schema/thinking config itself was rejected, drop the
      // schema; the robust parser + strict prompt carry the retry.
      responseSchema: schemaRejected ? null : responseSchema,
    });
  }
}

function mockIdea(context) {
  const video = context.video || {};
  const typedTitle = isPlaceholderVideoTitle(video.title) ? "" : clean(video.title, 300);
  const topicDirection = clean(video.topicDirection, 200);
  const niche = clean(context.client?.niche, 80) || "your niche";
  const recent = new Set((context.recentTitles || []).map((t) => clean(t, 300).toLowerCase()));
  // No title/idea from the creator: invent one from the direction or
  // niche, skipping anything the channel covered recently. Labeled
  // mock — real Gemini does this properly when a key is set.
  const candidates = topicDirection
    ? [`${topicDirection.replace(/\.$/, "")} — Explained Simply`,
       `What Nobody Tells You About ${topicDirection.replace(/\.$/, "")}`,
       `${topicDirection.replace(/\.$/, "")}: A Beginner's Guide`]
    : [`${niche} Basics Nobody Explains Clearly`,
       `5 ${niche} Mistakes Beginners Keep Making`,
       `How to Get Started With ${niche} (Step by Step)`,
       `What Nobody Tells You About ${niche}`];
  const invented = candidates.find((c) => !recent.has(c.toLowerCase())) || candidates[0];
  const title = typedTitle || invented;
  return {
    title,
    titleOptions: [title, `${title} — Explained Simply`, `What Nobody Tells You About ${title}`],
    hook: `Mock hook: in the next few minutes, ${title.toLowerCase()} becomes simple.`,
    outline: ["Hook", "The problem", "The framework", "Examples", "Recap and call to action"],
    keyword: clean(context.video?.keyword, 200) || "demo keyword",
  };
}

function mockScript(context) {
  const format = normalizeVideoFormat(context.video?.format);
  const title = clean(context.video?.ideaTitle, 300)
    || (isPlaceholderVideoTitle(context.video?.title) ? "" : clean(context.video?.title, 300))
    || "Demo video";
  const hook = clean(context.video?.hook, 500)
    || `Mock hook: here's what most people get wrong about ${title.toLowerCase()}.`;
  const note = context.video?.changeNote
    ? `\n\n[Mock revision applying creator note: ${clean(context.video.changeNote, 300)}]`
    : "";
  const scriptText = format === "short"
    ? `[HOOK 0:00] ${hook}\n\n[BODY] Mock script body — connect GEMINI_API_KEY for a real AI script. One clear idea, explained fast, with a concrete example.\n\n[CTA] Follow for part two.${note}`
    : `[0:00 HOOK] ${hook}\n\n[0:30 INTRO] Mock script — connect GEMINI_API_KEY for a real AI script. This placeholder shows where the full ${VIDEO_FORMATS.long.targetWords} script will appear for approval.\n\n[1:30 SECTION 1] The problem, explained with an example.\n\n[4:00 SECTION 2] The framework, step by step.\n\n[7:30 RECAP + CTA] Recap the key points and invite viewers to subscribe.${note}`;
  return {
    title,
    hook,
    scriptText,
    description: `Mock description for "${title}". Real AI description arrives with GEMINI_API_KEY.`,
    tags: ["demo", "mock"],
  };
}

/* ---------------- keywords & captions (SEO package) ---------------- */

export const SEO_LIMITS = {
  titleMaxChars: 100,
  descriptionMaxChars: 5000,
  tagsMaxCount: 25,
  tagsMaxTotalChars: 500,
  thumbnailMaxWords: 4,
};

/** Estimated narration pace used for SRT caption timings. */
export const CAPTION_WORDS_PER_MINUTE = { long: 150, short: 160 };

function truncateAtWord(text, max) {
  const value = String(text || "").trim().replace(/\s+/g, " ");
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Enforce the YouTube title limit. Shorts keep their #Shorts marker:
 * the title body is truncated to make room for it, never the marker.
 */
export function enforceSeoTitle(title, format) {
  const isShort = normalizeVideoFormat(format) === "short";
  let value = String(title || "").trim().replace(/\s+/g, " ");
  if (!value) value = isShort ? "Untitled Short" : "Untitled video";
  if (isShort) {
    value = value.replace(/\s*#shorts\b/gi, "").trim();
    const suffix = " #Shorts";
    value = truncateAtWord(value, SEO_LIMITS.titleMaxChars - suffix.length) + suffix;
  } else {
    value = truncateAtWord(value, SEO_LIMITS.titleMaxChars);
  }
  return value;
}

/**
 * Enforce tag limits: deduped, no leading #, max 25 tags, and the
 * comma-joined total stays within YouTube's 500-character budget.
 */
export function enforceTags(tags) {
  const seen = new Set();
  const result = [];
  let total = 0;
  for (const raw of Array.isArray(tags) ? tags : []) {
    const tag = String(raw || "").trim().replace(/^#+/, "").replace(/\s+/g, " ").slice(0, 100);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    const added = (result.length ? 2 : 0) + tag.length; // ", " separator
    if (result.length >= SEO_LIMITS.tagsMaxCount) break;
    if (total + added > SEO_LIMITS.tagsMaxTotalChars) continue;
    seen.add(key);
    result.push(tag);
    total += added;
  }
  return result;
}

export function enforceThumbnailTexts(texts) {
  const result = (Array.isArray(texts) ? texts : [])
    .map((t) => String(t || "").trim().replace(/\s+/g, " ")
      .split(" ").filter(Boolean).slice(0, SEO_LIMITS.thumbnailMaxWords).join(" ").slice(0, 60))
    .filter(Boolean)
    .slice(0, 3);
  return result;
}

/** Chapter lines parsed from script section markers like [4:00 SECTION 2]. */
export function chaptersFromScript(scriptText) {
  const text = String(scriptText || "");
  const chapters = [];
  const marker = /\[(\d{1,2}:\d{2}(?::\d{2})?)\s*([^\]]*)\]([^[]*)/g;
  for (const match of text.matchAll(marker)) {
    let label = match[2].trim()
      .replace(/^(HOOK|INTRO|BODY|CTA|RECAP(\s*\+\s*CTA)?|SECTION\s*\d*)\b\s*[-–—:]?\s*/i, "")
      .trim();
    if (!label || label === "+ CTA") {
      // Generic marker: name the chapter from the first spoken words.
      const spoken = match[3].trim().replace(/\s+/g, " ");
      label = spoken.split(/[.!?]/)[0].split(" ").slice(0, 7).join(" ").trim();
    }
    chapters.push(`${match[1]} ${label || "Intro"}`);
  }
  if (chapters.length && !chapters[0].startsWith("0:00")) chapters.unshift("0:00 Intro");
  return [...new Set(chapters)].slice(0, 20);
}

function withChapters(description, context) {
  const format = normalizeVideoFormat(context.video?.format);
  let value = String(description || "").trim().slice(0, SEO_LIMITS.descriptionMaxChars);
  if (format !== "long") return value;
  if (/\b0:00\b/.test(value)) return value;
  const chapters = chaptersFromScript(context.video?.scriptText);
  if (chapters.length < 2) return value;
  const block = `\n\nChapters:\n${chapters.join("\n")}`;
  return (value.slice(0, SEO_LIMITS.descriptionMaxChars - block.length) + block).trim();
}

export function buildSeoPrompt(context) {
  const { video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  const lines = [
    "You are a YouTube SEO specialist. Build the complete publish package for this video from its script.",
    ...contextLines(context),
    video.ideaTitle ? `Working title: ${clean(video.ideaTitle, 300)}` : null,
    video.hook ? `Hook: ${clean(video.hook, 500)}` : null,
    Array.isArray(video.outline) && video.outline.length
      ? `Outline: ${video.outline.map((item) => clean(item, 200)).join(" | ")}`
      : null,
    `Approved script:\n${clean(video.scriptText, 12000)}`,
    format === "short"
      ? "This is a YouTube Short (vertical, 45-60 seconds). The seoTitle MUST end with #Shorts and stay under 100 characters including it. Description is short: 2-4 lines, hook first, one CTA, then 3-5 hashtags including #Shorts. Tags must be Shorts/vertical-aware (include shorts-related tags)."
      : "This is a long-form video. seoTitle: keyword front-loaded, under 100 characters. Description: 2 hook lines first, then a short summary, then Chapters with timestamps taken from the script section markers (start 0:00), then one CTA (subscribe / watch next), then 3-5 hashtags at the end.",
    "Tags: 15-25 tags mixing broad niche terms and specific long-tail phrases from the script; comma-joined total under 500 characters; no # symbols in tags.",
    "pinnedComment: one engaging question for viewers, under 300 characters, no links.",
    "thumbnailTexts: exactly 3 options, each at most 4 words, big readable words that complement (not repeat) the title.",
    "Never promise guaranteed views, subscribers, income, or monetization. No clickbait lies — the title must match the script.",
    'Reply with ONLY valid JSON: {"seoTitle": string, "description": string, "tags": [15-25 strings], "pinnedComment": string, "thumbnailTexts": [3 strings]}',
  ];
  return lines.filter(Boolean).join("\n");
}

export function parseSeoOutput(text, context = {}) {
  const data = extractJson(text);
  const format = normalizeVideoFormat(context.video?.format);
  const seoTitle = enforceSeoTitle(data.seoTitle || data.title, format);
  const description = withChapters(data.description, context);
  if (!description) throw new Error("AI SEO response had no description.");
  return {
    seoTitle,
    description,
    tags: enforceTags(data.tags),
    pinnedComment: clean(data.pinnedComment, 1000),
    thumbnailTexts: enforceThumbnailTexts(data.thumbnailTexts),
  };
}

/**
 * Spoken text only: strip section markers ([0:00 HOOK], [BODY]),
 * markdown headings, and standalone stage labels so captions read as
 * narration, not production notes.
 */
export function extractSpokenText(scriptText) {
  return String(scriptText || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/^#{1,6}\s+.*$/gm, " ")
    .replace(/^\s*(HOOK|INTRO|BODY|CTA|RECAP|SECTION\s*\d*)\s*[:\-–—]\s*/gim, "")
    .replace(/^\s*(HOOK|INTRO|BODY|CTA|RECAP|SECTION\s*\d*)\s*$/gim, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatSrtTimestamp(seconds) {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

/**
 * SRT captions derived from the script with estimated timings:
 * ~150 wpm long-form, ~160 wpm Shorts. Cues hold at most 8 words and
 * each cue's duration is its word count at that pace (min 1s), laid
 * end to end from 0. These are estimates for upload/editing — real
 * voiceover timing will differ slightly.
 */
export function buildSrtCaptions(scriptText, format) {
  const pace = CAPTION_WORDS_PER_MINUTE[normalizeVideoFormat(format)];
  const spoken = extractSpokenText(scriptText);
  const words = spoken ? spoken.split(" ") : [];
  if (!words.length) return "";
  const cues = [];
  let current = [];
  const flush = () => { if (current.length) { cues.push(current); current = []; } };
  for (const word of words) {
    current.push(word);
    const endsSentence = /[.!?…]["')\]]?$/.test(word);
    if (current.length >= 8 || (endsSentence && current.length >= 4)) flush();
  }
  flush();
  let cursor = 0;
  return cues.map((cueWords, i) => {
    const duration = Math.max(1, (cueWords.length / pace) * 60);
    const start = cursor;
    cursor += duration;
    return `${i + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(cursor)}\n${cueWords.join(" ")}`;
  }).join("\n\n") + "\n";
}

function mockSeo(context) {
  const { client = {}, video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  const title = clean(video.ideaTitle, 300)
    || (isPlaceholderVideoTitle(video.title) ? "" : clean(video.title, 300))
    || "Demo video";
  const keyword = clean(video.keyword, 100) || clean(client.niche, 100) || "youtube tips";
  const hook = clean(video.hook, 300) || `Mock hook for ${title}.`;
  const chapters = format === "long" ? chaptersFromScript(video.scriptText) : [];
  const description = [
    `Mock SEO package — connect GEMINI_API_KEY for real AI keywords & captions.`,
    hook,
    format === "short"
      ? "Watch to the end and follow for part two.\n\n#Shorts #mock"
      : `In this video: ${title}. Subscribe for more ${clean(client.niche, 80) || "videos"} every week.`
        + (chapters.length >= 2 ? `\n\nChapters:\n${chapters.join("\n")}` : "")
        + "\n\n#mock #demo",
  ].join("\n\n");
  const seedWords = `${keyword} ${title} ${clean(client.niche, 80)}`
    .toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2);
  const tags = enforceTags([
    keyword, title.toLowerCase(), clean(client.niche, 60).toLowerCase(),
    format === "short" ? "youtube shorts" : "youtube tutorial",
    format === "short" ? "shorts" : "how to",
    ...seedWords,
    "beginner guide", "explained simply", "step by step", "tips and tricks",
    "mock demo", "automation demo",
  ]);
  return {
    seoTitle: enforceSeoTitle(title, format),
    description: description.slice(0, SEO_LIMITS.descriptionMaxChars),
    tags,
    pinnedComment: "Mock pinned comment: what should we cover next? Tell us below.",
    thumbnailTexts: enforceThumbnailTexts([
      truncateAtWord(title, 24), "Watch This First", "Nobody Tells You",
    ]),
  };
}

/**
 * Generate the keywords & captions SEO package. Real Gemini when a key
 * is set AND an approved script exists; honestly labeled mock otherwise
 * (no key, or the video reached this stage without a script). Captions
 * are always the deterministic SRT built from the script when present.
 */
export async function generateSeo(context, { fetchImpl = fetch, env = process.env, deadlineAt = null, sleepImpl = undefined } = {}) {
  const format = normalizeVideoFormat(context.video?.format);
  const scriptText = String(context.video?.scriptText || "").trim();
  const captionsText = buildSrtCaptions(
    scriptText || "Mock captions. Connect the AI key to generate real captions.",
    format,
  );
  if (!String(env.GEMINI_API_KEY || "").trim() || !scriptText) {
    return {
      output: { ...mockSeo(context), captionsText },
      costUsd: 0, provider: "mock", model: null, tokens: null, label: "Mock",
    };
  }
  const result = await callGeminiJson(buildSeoPrompt(context), {
    // Budgets include Gemini 3.x thinking tokens, not just the JSON.
    maxOutputTokens: format === "short" ? 4096 : 8192, fetchImpl, env, deadlineAt, sleepImpl,
    responseSchema: SEO_RESPONSE_SCHEMA,
    parse: (text) => parseSeoOutput(text, context),
  });
  return {
    output: { ...result.output, captionsText },
    costUsd: 0, provider: "gemini", model: result.model, tokens: result.tokens,
    label: `Real AI · Gemini (${result.model})`,
  };
}

/**
 * Generate the idea stage. Real Gemini when a key is set, labeled mock
 * otherwise. Returns { output, costUsd, provider, model, tokens, label }.
 * Free-tier Gemini cost is recorded as $0 with the token count kept, so
 * margin math stays honest if George later moves to a paid tier.
 */
export async function generateIdea(context, { fetchImpl = fetch, env = process.env, deadlineAt = null, sleepImpl = undefined } = {}) {
  if (!String(env.GEMINI_API_KEY || "").trim()) {
    return {
      output: mockIdea(context), costUsd: 0, provider: "mock", model: null,
      tokens: null, label: "Mock",
    };
  }
  const result = await callGeminiJson(buildIdeaPrompt(context), {
    // 1024 was the live bug: thinking tokens consumed it before any
    // JSON was emitted. Budget covers thinking + the JSON object.
    maxOutputTokens: 4096, fetchImpl, env, deadlineAt, sleepImpl,
    responseSchema: IDEA_RESPONSE_SCHEMA, parse: parseIdeaOutput,
  });
  return {
    output: result.output, costUsd: 0, provider: "gemini",
    model: result.model, tokens: result.tokens,
    label: `Real AI · Gemini (${result.model})`,
  };
}

export async function generateScript(context, { fetchImpl = fetch, env = process.env, deadlineAt = null, sleepImpl = undefined } = {}) {
  const format = normalizeVideoFormat(context.video?.format);
  if (!String(env.GEMINI_API_KEY || "").trim()) {
    return {
      output: mockScript(context), costUsd: 0, provider: "mock", model: null,
      tokens: null, label: "Mock",
    };
  }
  const result = await callGeminiJson(buildScriptPrompt(context), {
    maxOutputTokens: VIDEO_FORMATS[format].maxOutputTokens, fetchImpl, env, deadlineAt, sleepImpl,
    responseSchema: SCRIPT_RESPONSE_SCHEMA, parse: parseScriptOutput,
  });
  return {
    output: result.output, costUsd: 0, provider: "gemini",
    model: result.model, tokens: result.tokens,
    label: `Real AI · Gemini (${result.model})`,
  };
}
