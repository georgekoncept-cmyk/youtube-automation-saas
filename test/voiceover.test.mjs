import test from "node:test";
import assert from "node:assert/strict";

import { GEMINI_VOICES, normalizeVoiceName } from "../lib/domain.js";
import {
  buildWavHeader, chunkScriptForTts, concatWav, generateVoiceover,
  parseTtsResponse, parseWav, storeVoiceoverAudio, DB_AUDIO_MAX_BYTES,
} from "../lib/voiceover.js";
import {
  deriveSupabaseUrl, downloadMedia, mediaStorageConfig, parseRangeHeader,
  uploadMedia,
} from "../lib/media-storage.js";
import { aiStatus } from "../lib/ai.js";

function synthWav(seconds, sampleRate = 24000) {
  const pcm = Buffer.alloc(Math.round(seconds * sampleRate) * 2);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE((i / 2) % 2000 - 1000, i);
  return Buffer.concat([
    buildWavHeader({ sampleRate, channels: 1, bitsPerSample: 16, dataBytes: pcm.length }),
    pcm,
  ]);
}

test("voice list: 30 verified prebuilt voices, Kore default", () => {
  assert.equal(GEMINI_VOICES.length, 30);
  assert.equal(normalizeVoiceName(""), "Kore");
  assert.equal(normalizeVoiceName("puck"), "Puck");
  assert.throws(() => normalizeVoiceName("Morgan"), /Unknown voice/);
});

test("chunking: sentence boundaries, cap respected, nothing lost", () => {
  const sentence = "This is a clear spoken sentence about saving money. ";
  const text = sentence.repeat(200).trim(); // ~10.6k chars
  const chunks = chunkScriptForTts(text, 3000);
  assert.ok(chunks.length >= 4);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 3000, `chunk ${chunk.length} chars`);
    assert.ok(chunk.endsWith("."), "chunk ends at a sentence boundary");
  }
  assert.equal(chunks.join(" "), text.replace(/\s+/g, " "));
  assert.deepEqual(chunkScriptForTts(""), []);
  const longSentence = `${"word ".repeat(2000).trim()}.`;
  for (const chunk of chunkScriptForTts(longSentence, 1000)) {
    assert.ok(chunk.length <= 1000);
  }
});

test("WAV concat: header math, duration, format mismatch rejected", () => {
  const { wav, durationSeconds, sampleRate } = concatWav([synthWav(1), synthWav(0.5)]);
  assert.equal(sampleRate, 24000);
  assert.equal(durationSeconds, 1.5);
  assert.equal(wav.length, 44 + 1.5 * 24000 * 2);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(28), 48000); // byte rate
  const parsed = parseWav(wav);
  assert.equal(parsed.pcm.length, 1.5 * 24000 * 2);
  assert.throws(() => concatWav([synthWav(0.1), synthWav(0.1, 48000)]), /mismatch/);
  // Headerless L16 is accepted as 24 kHz mono.
  const raw = Buffer.alloc(48000);
  assert.equal(parseWav(raw, { mimeType: "audio/L16" }).pcm.length, 48000);
});

test("mocked Gemini TTS: request shape, chunk calls, single WAV out", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true, status: 200,
      json: async () => ({
        candidates: [{ content: { parts: [{
          inlineData: { mimeType: "audio/wav", data: synthWav(0.25).toString("base64") },
        }] } }],
        usageMetadata: { totalTokenCount: 100 },
      }),
    };
  };
  const script = `HOOK\n${"A spoken sentence for the voiceover test. ".repeat(120)}`;
  const result = await generateVoiceover(
    { client: { voiceName: "Puck", voiceStyle: "Warm" },
      video: { format: "long", scriptText: script } },
    { fetchImpl, env: { GEMINI_API_KEY: "test-key" } },
  );
  assert.equal(result.provider, "gemini");
  assert.equal(result.model, "gemini-3.8-flash-lite-tts");
  assert.equal(result.voice, "Puck");
  assert.equal(result.costUsd, 0);
  assert.ok(calls.length >= 2, "long script chunked into multiple calls");
  assert.match(calls[0].url, /models\/gemini-3\.8-flash-lite-tts:generateContent$/);
  assert.equal(calls[0].options.headers["x-goog-api-key"], "test-key");
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body.generationConfig.responseModalities, ["AUDIO"]);
  assert.equal(body.generationConfig.speechConfig.voiceConfig.voice, "Puck");
  assert.match(body.contents[0].parts[0].speechMetadata.style, /YouTube narration/);
  assert.ok(!body.contents[0].parts[0].text.includes("HOOK"), "markers not spoken");
  assert.equal(parseWav(result.audio).sampleRate, 24000);
  assert.ok(result.durationSeconds > 0);
});

test("legacy voiceConfig retry on 400 voice error", async () => {
  let attempt = 0;
  const fetchImpl = async (url, options) => {
    attempt += 1;
    const body = JSON.parse(options.body);
    if (attempt === 1) {
      assert.equal(body.generationConfig.speechConfig.voiceConfig.voice, "Kore");
      return { ok: false, status: 400, json: async () => ({ error: { message: "voiceConfig.voice is not supported" } }) };
    }
    assert.equal(
      body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
    return { ok: true, status: 200, json: async () => ({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: synthWav(0.1).toString("base64") } }] } }],
    }) };
  };
  const result = await generateVoiceover(
    { client: {}, video: { format: "short", scriptText: "Short script here." } },
    { fetchImpl, env: { GEMINI_API_KEY: "k", GEMINI_TTS_MODEL: "gemini-old-tts" } },
  );
  assert.equal(attempt, 2);
  assert.equal(result.provider, "gemini");
});

test("mock fallback: no key = labeled mock, no audio; key + no script fails", async () => {
  const mock = await generateVoiceover(
    { client: { voiceName: "Kore" }, video: { format: "short", scriptText: "Hi." } },
    { env: {} },
  );
  assert.equal(mock.provider, "mock");
  assert.equal(mock.audio, null);
  assert.equal(mock.label, "Mock");
  await assert.rejects(
    generateVoiceover({ client: {}, video: { format: "long", scriptText: "" } },
      { env: { GEMINI_API_KEY: "k" } }),
    /approved script/,
  );
  assert.throws(() => parseTtsResponse({ candidates: [] }), /no audio/);
});

test("storage config: derive URL from pooler/direct, explicit wins", () => {
  assert.equal(
    deriveSupabaseUrl("postgres://postgres.abcdefghijklmnopqrst:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres"),
    "https://abcdefghijklmnopqrst.supabase.co",
  );
  assert.equal(
    deriveSupabaseUrl("postgres://postgres:pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres"),
    "https://abcdefghijklmnopqrst.supabase.co",
  );
  assert.equal(deriveSupabaseUrl("postgres://u:p@localhost:5432/db"), "");
  const derived = mediaStorageConfig({
    SUPABASE_SERVICE_ROLE_KEY: "svc",
    POSTGRES_URL: "postgres://postgres.abcdefghijklmnopqrst:pw@pooler.supabase.com:6543/postgres",
  });
  assert.equal(derived.configured, true);
  assert.equal(derived.urlSource, "derived");
  assert.equal(derived.bucket, "media");
  assert.equal(mediaStorageConfig({}).configured, false);
});

test("storage requests: private bucket auto-create, upsert upload, range download", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith("/storage/v1/bucket/media")) {
      return { ok: false, status: 404, json: async () => ({ message: "not found" }), text: async () => "" };
    }
    if (url.endsWith("/storage/v1/bucket")) return { ok: true, status: 200, json: async () => ({}) };
    if (options.method === "POST") return { ok: true, status: 200, json: async () => ({ Key: "media/x" }) };
    return { ok: true, status: 206, headers: new Headers(), body: "bytes" };
  };
  const env = { SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "svc-secret" };
  const uploaded = await uploadMedia("clients/1/videos/2/voiceover.wav", Buffer.alloc(10), { fetchImpl, env });
  assert.equal(uploaded.path, "clients/1/videos/2/voiceover.wav");
  const create = calls.find((c) => c.url.endsWith("/storage/v1/bucket"));
  assert.deepEqual(JSON.parse(create.options.body), { id: "media", name: "media", public: false });
  const upload = calls.find((c) => c.url.includes("/object/media/"));
  assert.equal(upload.options.headers["x-upsert"], "true");
  assert.equal(upload.options.headers.Authorization, "Bearer svc-secret");
  await downloadMedia("clients/1/videos/2/voiceover.wav", { range: "bytes=0-99", fetchImpl, env });
  const download = calls[calls.length - 1];
  assert.equal(download.options.headers.Range, "bytes=0-99");
});

test("storeVoiceoverAudio: DB fallback small, honest failure large, storage first", async () => {
  const small = await storeVoiceoverAudio(
    { clientId: 1, videoId: 2, audio: synthWav(0.5) }, { env: {} });
  assert.equal(small.audioStorage, "database");
  assert.ok(small.audioData.length > 0);
  await assert.rejects(
    storeVoiceoverAudio(
      { clientId: 1, videoId: 2, audio: Buffer.alloc(DB_AUDIO_MAX_BYTES + 1) }, { env: {} }),
    /Media storage is not connected.*SUPABASE_SERVICE_ROLE_KEY/,
  );
  const fetchImpl = async (url, options = {}) => {
    if (url.endsWith("/bucket/media")) return { ok: true, status: 200, json: async () => ({ public: false }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const stored = await storeVoiceoverAudio(
    { clientId: 3, videoId: 4, audio: Buffer.alloc(DB_AUDIO_MAX_BYTES + 1) },
    { fetchImpl, env: { SUPABASE_URL: "https://p.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "svc" } },
  );
  assert.equal(stored.audioStorage, "supabase");
  assert.equal(stored.audioPath, "clients/3/videos/4/voiceover.wav");
  assert.equal(stored.audioData, null);
});

test("range parsing", () => {
  assert.deepEqual(parseRangeHeader("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader("bytes=900-", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRangeHeader("bytes=-100", 1000), { start: 900, end: 999 });
  assert.equal(parseRangeHeader("bytes=1000-", 1000), "unsatisfiable");
  assert.equal(parseRangeHeader(null, 1000), null);
  assert.equal(parseRangeHeader("garbage", 1000), null);
});

test("aiStatus: voiceover stage + media storage, no secrets", () => {
  const status = aiStatus({
    GEMINI_API_KEY: "k", SUPABASE_SERVICE_ROLE_KEY: "svc-secret",
    SUPABASE_URL: "https://p.supabase.co",
  });
  assert.equal(status.voiceoverStage, "real");
  assert.equal(status.ttsModel, "gemini-3.8-flash-lite-tts");
  assert.equal(status.mediaStorage.configured, true);
  assert.ok(!JSON.stringify(status).includes("svc-secret"));
  assert.equal(aiStatus({}).voiceoverStage, "mock");
});

/* ---- media route auth/scoping (demo store) ---- */
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;

test("media route: admin + owning creator only, range + download", async () => {
  const { demoStore, ensureDemoJobs, getState, getVoiceoverAudio } = await import("../lib/db.js");
  const { handleVoiceoverAudioRequest: handler } = await import("../lib/voiceover-media.js");
  const GET = (request, { params }) => params.then(({ videoId }) => handler(request, videoId));
  const { createSessionToken } = await import("../lib/auth.js");
  const { createClientSessionToken } = await import("../lib/portal-auth.js");

  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.clientId === 1);
  const wav = synthWav(0.5);
  Object.assign(video, {
    voiceoverProvider: "gemini", voiceoverVoice: "Kore",
    audioData: wav.toString("base64"), audioStorage: "database",
    audioBytes: wav.length, audioPath: null,
  });
  const params = { params: Promise.resolve({ videoId: String(video.id) }) };
  const req = (cookie, headers = {}) => new Request(
    `http://localhost/api/media/${video.id}/audio`, { headers: { cookie, ...headers } });

  // No session -> 401; other creator -> 404; owner + admin -> 200.
  assert.equal((await GET(req(""), params)).status, 401);
  assert.equal((await GET(req(`yt_client_session=${createClientSessionToken(2)}`), params)).status, 404);
  const owner = await GET(req(`yt_client_session=${createClientSessionToken(1)}`), params);
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get("content-type"), "audio/wav");
  assert.equal(Buffer.from(await owner.arrayBuffer()).length, wav.length);
  assert.equal((await GET(req(`yt_admin_session=${createSessionToken()}`), params)).status, 200);

  // Range request -> 206 slice; download -> attachment.
  const ranged = await GET(
    req(`yt_client_session=${createClientSessionToken(1)}`, { range: "bytes=0-99" }), params);
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 0-99/${wav.length}`);
  assert.equal(Buffer.from(await ranged.arrayBuffer()).length, 100);
  const download = await GET(new Request(
    `http://localhost/api/media/${video.id}/audio?download=1`,
    { headers: { cookie: `yt_admin_session=${createSessionToken()}` } }), params);
  assert.match(download.headers.get("content-disposition"), /attachment/);

  // Scoping helper + state payload never leaks base64.
  assert.equal(await getVoiceoverAudio(video.id, { clientId: 2 }), null);
  assert.ok(await getVoiceoverAudio(video.id, { clientId: 1 }));
  const state = await getState();
  const stateVideo = state.videos.find((v) => v.id === video.id);
  assert.equal(stateVideo.audioData, undefined);
  assert.equal(stateVideo.hasVoiceoverAudio, true);
  assert.equal(stateVideo.voiceoverAudioUrl, `/api/media/${video.id}/audio`);
  assert.ok(!JSON.stringify(state).includes(video.audioData.slice(0, 60)));
});
