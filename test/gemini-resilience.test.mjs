import test from "node:test";
import assert from "node:assert/strict";

// Demo mode, no real keys.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;
delete process.env.RENDER_RUNTIME;

const {
  callGemini, geminiFallbackModel, isTransientAiError, resetGeminiPacingForTests,
} = await import("../lib/ai.js");
const { buildWavHeader, generateVoiceover, geminiTtsFallbackModel } =
  await import("../lib/voiceover.js");
const {
  createProviders, failureOutcome, processQueue, transition,
  MAX_TRANSIENT_ATTEMPTS,
} = await import("../lib/worker.js");
const { demoStore, ensureDemoJobs, getState } = await import("../lib/db.js");
const { PLACEHOLDER_VIDEO_TITLE, queueDiagnostics } = await import("../lib/domain.js");

const env = {
  GEMINI_API_KEY: "test-key",
  GEMINI_CALL_DELAY_MS: "0",
  GEMINI_RETRY_BACKOFF_MS: "0",
};
const okJson = (obj) => ({
  ok: true, status: 200,
  json: async () => ({
    candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] }, finishReason: "STOP" }],
    usageMetadata: { totalTokenCount: 10 },
  }),
});
const errJson = (status, message) => ({
  ok: false, status,
  json: async () => ({ error: { message } }),
});
const HIGH_DEMAND =
  "This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.";

test("fallback model IDs verified: 3.5 flash-lite text, 3.8 flash TTS", () => {
  assert.equal(geminiFallbackModel({}), "gemini-3.5-flash-lite");
  assert.equal(geminiFallbackModel({ GEMINI_FALLBACK_MODEL: "off" }), null);
  assert.equal(geminiFallbackModel({ GEMINI_FALLBACK_MODEL: "gemini-x" }), "gemini-x");
  assert.equal(
    geminiFallbackModel({ GEMINI_MODEL: "gemini-3.5-flash-lite" }), null,
    "fallback identical to primary is disabled",
  );
  assert.equal(geminiTtsFallbackModel({}), "gemini-3.8-flash-tts");
  assert.equal(geminiTtsFallbackModel({ GEMINI_TTS_FALLBACK_MODEL: "none" }), null);
  assert.equal(
    geminiTtsFallbackModel({ GEMINI_TTS_MODEL: "gemini-3.8-flash-tts" }),
    "gemini-3.8-flash-lite-tts",
  );
});

test("isTransientAiError classifies 503/429/timeout, not 400/parse", () => {
  assert.equal(isTransientAiError(Object.assign(new Error(HIGH_DEMAND), { status: 503 })), true);
  assert.equal(isTransientAiError(new Error("model overloaded (503)")), true);
  assert.equal(isTransientAiError(Object.assign(new Error("Quota exceeded"), { status: 429 })), true);
  assert.equal(isTransientAiError(new Error("Gemini request timed out after 45s")), true);
  assert.equal(isTransientAiError(Object.assign(new Error("bad schema"), { status: 400 })), false);
  assert.equal(isTransientAiError(new Error("AI response was not valid JSON.")), false);
});

test("503 high demand on primary falls back to flash-lite and succeeds", async () => {
  resetGeminiPacingForTests();
  const urls = [];
  const sleeps = [];
  const result = await callGemini("prompt", {
    env: { ...env, GEMINI_RETRY_BACKOFF_MS: "1200" },
    sleepImpl: async (ms) => { sleeps.push(ms); },
    fetchImpl: async (url) => {
      urls.push(url);
      return urls.length === 1
        ? errJson(503, HIGH_DEMAND)
        : okJson({ title: "Fallback idea" });
    },
  });
  assert.equal(result.model, "gemini-3.5-flash-lite");
  assert.equal(result.fallbackFrom, "gemini-3.8-flash");
  assert.match(urls[0], /models\/gemini-3\.8-flash:generateContent$/);
  assert.match(urls[1], /models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.deepEqual(sleeps, [1200], "short backoff before fallback");
});

test("primary timeout falls back immediately (no extra backoff)", async () => {
  resetGeminiPacingForTests();
  const urls = [];
  const sleeps = [];
  const hung = (options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    });
  });
  const result = await callGemini("prompt", {
    env: { ...env, GEMINI_TIMEOUT_MS: "30", GEMINI_RETRY_BACKOFF_MS: "1200" },
    sleepImpl: async (ms) => { sleeps.push(ms); },
    fetchImpl: async (url, options) => {
      urls.push(url);
      if (urls.length === 1) return hung(options);
      return okJson({ title: "After timeout" });
    },
  });
  assert.equal(result.model, "gemini-3.5-flash-lite");
  assert.deepEqual(sleeps, [], "timeout already waited — no backoff sleep");
});

test("fallback disabled: 503 retries primary once; timeout does not", async () => {
  resetGeminiPacingForTests();
  let calls = 0;
  const result = await callGemini("prompt", {
    env: { ...env, GEMINI_FALLBACK_MODEL: "off" },
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? errJson(503, HIGH_DEMAND) : okJson({ title: "Retry" });
    },
  });
  assert.equal(result.model, "gemini-3.8-flash");
  assert.equal(calls, 2);

  let timeoutCalls = 0;
  await assert.rejects(
    callGemini("prompt", {
      env: { ...env, GEMINI_FALLBACK_MODEL: "off", GEMINI_TIMEOUT_MS: "20" },
      fetchImpl: async (url, options) => {
        timeoutCalls += 1;
        return new Promise((resolve, reject) => {
          options.signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      },
    }),
    /timed out/,
  );
  assert.equal(timeoutCalls, 1, "no same-model retry after a timeout");
});

test("both models transient-fail: combined error stays transient", async () => {
  resetGeminiPacingForTests();
  await assert.rejects(
    callGemini("prompt", {
      env,
      fetchImpl: async () => errJson(429, "Quota exceeded, retry later"),
    }),
    (error) => {
      assert.equal(error.transient, true);
      assert.equal(error.status, 429);
      assert.match(error.message, /Quota exceeded/);
      assert.match(error.message, /Fallback gemini-3\.5-flash-lite also failed/);
      return true;
    },
  );
});

test("non-transient 400 throws immediately, no fallback call", async () => {
  resetGeminiPacingForTests();
  let calls = 0;
  await assert.rejects(
    callGemini("prompt", {
      env,
      fetchImpl: async () => { calls += 1; return errJson(400, "Invalid schema"); },
    }),
    /Invalid schema/,
  );
  assert.equal(calls, 1);
});

test("pacing: small delay enforced between Gemini call starts", async () => {
  resetGeminiPacingForTests();
  const sleeps = [];
  const opts = {
    env: { ...env, GEMINI_CALL_DELAY_MS: "500" },
    sleepImpl: async (ms) => { sleeps.push(ms); },
    fetchImpl: async () => okJson({ title: "T" }),
  };
  await callGemini("one", opts);
  await callGemini("two", opts);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] > 400 && sleeps[0] <= 500, `waited ${sleeps[0]}ms`);
  resetGeminiPacingForTests();
});

function synthWav(seconds = 0.1) {
  const pcm = Buffer.alloc(Math.round(seconds * 24000) * 2);
  return Buffer.concat([
    buildWavHeader({ sampleRate: 24000, channels: 1, bitsPerSample: 16, dataBytes: pcm.length }),
    pcm,
  ]);
}

test("TTS 503 falls back to gemini-3.8-flash-tts", async () => {
  resetGeminiPacingForTests();
  const urls = [];
  const result = await generateVoiceover(
    { client: {}, video: { format: "short", scriptText: "Short script here." } },
    {
      env,
      fetchImpl: async (url) => {
        urls.push(url);
        if (urls.length === 1) return errJson(503, HIGH_DEMAND);
        return {
          ok: true, status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{
              inlineData: { mimeType: "audio/wav", data: synthWav().toString("base64") },
            }] } }],
            usageMetadata: { totalTokenCount: 10 },
          }),
        };
      },
    },
  );
  assert.equal(result.provider, "gemini");
  assert.equal(result.model, "gemini-3.8-flash-tts");
  assert.match(urls[0], /gemini-3\.8-flash-lite-tts/);
  assert.match(urls[1], /gemini-3\.8-flash-tts/);
});

test("transition: transient error hands attempt back, backs off 1/5/15m", () => {
  const now = new Date("2026-12-19T20:00:00.000Z");
  const video = { id: 1, title: "T", stage: "idea", approvalStatus: "not_needed" };
  const err = Object.assign(new Error(HIGH_DEMAND), { status: 503 });
  const delays = [];
  let job = { id: 1, attempts: 1, transientAttempts: 0 };
  for (let i = 0; i < 4; i += 1) {
    const t = transition(job, video, { error: err, label: "Gemini" }, {}, now);
    assert.equal(t.outcome, "retried");
    assert.equal(t.attempts, 0, "normal attempt not consumed");
    delays.push((new Date(t.nextAttemptAt) - now) / 60000);
    assert.match(t.activity, /next try in ~\d+m/);
    job = { id: 1, attempts: t.attempts + 1, transientAttempts: t.transientAttempts };
  }
  assert.deepEqual(delays, [1, 5, 15, 15]);

  // Cap: 8th transient failure fails the job visibly.
  const capped = failureOutcome(
    { attempts: 1, transientAttempts: MAX_TRANSIENT_ATTEMPTS - 1 }, err, now,
  );
  assert.equal(capped.outcome, "failed");
  assert.equal(capped.nextAttemptAt, null);

  // Non-transient still burns attempts toward the normal cap.
  const hard = transition(
    { id: 1, attempts: 3, transientAttempts: 2 }, video,
    { error: new Error("AI response was not valid JSON."), label: "Gemini" }, {}, now,
  );
  assert.equal(hard.outcome, "failed");
  assert.equal(hard.attempts, 3);
  assert.equal(hard.nextAttemptAt, null);
});

test("processQueue: transient failure requeues delayed, not re-run early", async () => {
  const now = new Date().toISOString();
  globalThis.__ytDemoStore = {
    clients: [{
      id: 1, name: "George", channelName: "WTG", niche: "Faceless",
      emailVerifiedAt: now, plan: "growth", status: "active", quota: 8,
      approvalMode: "auto", createdAt: now,
    }],
    videos: [{
      id: 1, clientId: 1, title: PLACEHOLDER_VIDEO_TITLE, format: "long",
      stage: "idea", approvalStatus: "not_needed", createdAt: now,
    }],
    jobs: [], activity: [], paymentEvents: [], authAttempts: [], appSettings: {},
    nextClientId: 2, nextVideoId: 2, nextJobId: 1, nextActivityId: 1,
  };
  const store = ensureDemoJobs(demoStore());
  const providers = createProviders({ env: {} });
  const realIdea = providers.idea;
  let ideaCalls = 0;
  providers.idea = async (job) => {
    ideaCalls += 1;
    if (ideaCalls === 1) {
      throw Object.assign(new Error(`Gemini request failed: ${HIGH_DEMAND}`), { status: 503 });
    }
    return realIdea(job);
  };

  const first = await processQueue({ limit: 4, providers });
  assert.equal(first.retried, 1);
  assert.ok(first.errors[0].nextAttemptAt, "summary carries next try time");
  const job = store.jobs[0];
  assert.equal(job.status, "queued");
  assert.equal(job.attempts, 0, "attempt handed back");
  assert.equal(job.transientAttempts, 1);
  assert.ok(new Date(job.nextAttemptAt) > new Date(), "delayed ~1m");

  // Immediate re-run must not hammer the provider again.
  const second = await processQueue({ limit: 4, providers });
  assert.equal(second.processed, 0);
  assert.equal(ideaCalls, 1);
  assert.ok(
    second.diagnostics.reasons.some((r) => r.code === "retry_backoff"),
    "diagnostics explain the backoff",
  );

  // State exposes retry status for the card badge.
  const state = await getState();
  assert.equal(state.videos[0].jobTransientAttempts, 1);
  assert.ok(state.videos[0].jobNextAttemptAt);

  // Once due, it runs and advances.
  job.nextAttemptAt = new Date(Date.now() - 1000).toISOString();
  const third = await processQueue({ limit: 2, providers });
  assert.equal(third.errors.length, 0);
  assert.notEqual(store.videos[0].stage, "idea");
  assert.equal(job.transientAttempts, 0, "reset after success");
  assert.equal(job.nextAttemptAt, null);
});

test("queueDiagnostics: retry_backoff reason with minutes", () => {
  const now = new Date("2026-12-19T20:00:00.000Z");
  const diag = queueDiagnostics({
    clients: [{ id: 1, status: "active", quota: 8, emailVerifiedAt: now.toISOString() }],
    videos: [{ id: 1, clientId: 1, stage: "idea", approvalStatus: "not_needed", createdAt: now.toISOString() }],
    jobs: [{ videoId: 1, status: "queued", nextAttemptAt: "2026-12-19T20:05:00.000Z" }],
  }, { now });
  assert.equal(diag.counts.runnable, 0);
  assert.match(diag.reasons[0].message, /next try in ~5m/);
});
