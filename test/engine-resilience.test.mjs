import test from "node:test";
import assert from "node:assert/strict";

// Demo mode, no real keys.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;
delete process.env.PEXELS_API_KEY;
delete process.env.RENDER_RUNTIME;

const { fetchWithTimeout } = await import("../lib/fetch-timeout.js");
const { callGemini } = await import("../lib/ai.js");
const {
  processQueue, transition, workerStatus, staleRunningMinutes,
  SERVERLESS_SLOW_STAGE_DEADLINE_MS, SLOW_STAGES, createProviders,
} = await import("../lib/worker.js");
const {
  demoStore, ensureDemoJobs, getState, moveVideo, repairPlaceholderVideos,
} = await import("../lib/db.js");
const { PLACEHOLDER_VIDEO_TITLE } = await import("../lib/domain.js");
const { createMockProviders } = await import("../src/engine/providers.mjs");

function resetStore({ clients = [], videos = [] } = {}) {
  globalThis.__ytDemoStore = {
    clients, videos, jobs: [], activity: [],
    paymentEvents: [], authAttempts: [], appSettings: {},
    nextClientId: 100, nextVideoId: 100, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}
const now = () => new Date().toISOString();
const mkClient = (overrides = {}) => ({
  id: 1, name: "George", channelName: "my c", niche: "Finance",
  voiceStyle: "", topicsToAvoid: "", emailVerifiedAt: now(), plan: "growth",
  founding: false, status: "active", monthlyPrice: 500, quota: 8,
  setupFee: 250, isDemo: true, createdAt: now(), ...overrides,
});
const mkVideo = (overrides = {}) => ({
  id: 1, clientId: 1, title: PLACEHOLDER_VIDEO_TITLE, keyword: "",
  format: "long", stage: "idea", approvalStatus: "not_needed",
  scheduledDate: null, youtubeUrl: "", notes: "", isDemo: true,
  publishedAt: null, createdAt: now(), ...overrides,
});

test("fetchWithTimeout aborts a hung provider call with a clear error", async () => {
  const hung = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    });
  });
  await assert.rejects(
    () => fetchWithTimeout(hung, "https://example.test", {}, { timeoutMs: 30, label: "Gemini request" }),
    /Gemini request timed out after 30ms.*job will retry/,
  );
  const ok = await fetchWithTimeout(
    async () => ({ ok: true }), "https://example.test", {}, { timeoutMs: 1000 },
  );
  assert.equal(ok.ok, true);
});

test("callGemini times out instead of hanging past the function cap", async () => {
  const hung = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    });
  });
  await assert.rejects(
    () => callGemini("prompt", {
      fetchImpl: hung,
      env: { GEMINI_API_KEY: "test-key", GEMINI_TIMEOUT_MS: "30" },
    }),
    /timed out/,
  );
});

test("one job failure does not fail the run or block other queued jobs", async () => {
  const store = resetStore({
    clients: [mkClient()],
    videos: [mkVideo({ id: 1 }), mkVideo({ id: 2 })],
  });
  const providers = createProviders({ env: {} });
  const realIdea = providers.idea;
  providers.idea = async (job) => {
    if (job.videoId === 1) throw new Error("Gemini request failed: model overloaded (503)");
    return realIdea(job);
  };
  const summary = await processQueue({ limit: 4, providers });
  // Exact error surfaced in the summary, not a bare banner.
  assert.equal(summary.errors.length, 1);
  assert.equal(summary.errors[0].videoId, 1);
  assert.match(summary.errors[0].message, /model overloaded \(503\)/);
  assert.equal(summary.retried, 1);
  // Failed job stays queued with visible last_error; other job advanced.
  const job1 = store.jobs.find((j) => j.videoId === 1);
  assert.equal(job1.status, "queued");
  assert.match(job1.lastError, /model overloaded/);
  assert.notEqual(store.videos.find((v) => v.id === 2).stage, "idea");
  assert.ok(!store.videos.find((v) => v.id === 2).title.includes("Untitled"));

  // Last-run record persists the exact error for the admin card.
  const state = await getState();
  assert.equal(state.engineLastRun.ok, false);
  assert.match(state.engineLastRun.errors[0].message, /model overloaded/);
  const status = await workerStatus();
  assert.match(status.engineLastRun.errors[0].message, /model overloaded/);
  // Video card data carries the error too.
  assert.match(state.videos.find((v) => v.id === 1).jobError, /model overloaded/);
});

test("placeholder title at Published is repaired back to idea and regenerated", async () => {
  const store = resetStore({
    clients: [mkClient()],
    videos: [mkVideo({
      id: 1, stage: "published", publishedAt: now(),
    })],
  });
  store.jobs[0].status = "done";
  store.jobs[0].currentStage = "published";

  // State load alone self-heals the screenshot's bad row.
  const state = await getState();
  const healed = state.videos.find((v) => v.id === 1);
  assert.equal(healed.stage, "idea");
  assert.equal(healed.publishedAt, null);
  assert.equal(healed.jobStatus, "queued");
  assert.match(healed.jobError, /placeholder/);

  const summary = await processQueue({ limit: 2 });
  assert.equal(summary.errors.length, 0);
  const video = store.videos[0];
  assert.notEqual(video.title, PLACEHOLDER_VIDEO_TITLE);
  assert.equal(video.stage, "voiceover"); // idea + script, hands-off
});

test("placeholder with a generated ideaTitle is filled, not reset", async () => {
  const store = resetStore({
    clients: [mkClient()],
    videos: [mkVideo({ id: 1, stage: "script", ideaTitle: "Real Generated Title" })],
  });
  await repairPlaceholderVideos();
  assert.equal(store.videos[0].title, "Real Generated Title");
  assert.equal(store.videos[0].stage, "script");
});

test("transition guard: placeholder can never advance or publish", () => {
  for (const stage of ["script", "keywords_captions", "published"]) {
    const t = transition(
      { id: 1, attempts: 1 },
      mkVideo({ stage }),
      { output: {}, costUsd: 0, label: "Mock" },
      { approvalMode: "auto" },
    );
    assert.equal(t.outcome, "retried", stage);
    assert.equal(t.videoStage, "idea", stage);
    assert.equal(t.jobStage, "idea", stage);
    assert.equal(t.published, false, stage);
    assert.match(t.lastError, /placeholder/);
  }
});

test("manual move cannot bypass the idea stage with a placeholder title", async () => {
  resetStore({ clients: [mkClient()], videos: [mkVideo({ id: 1 })] });
  await assert.rejects(() => moveVideo(1, "script"), /no title yet.*run the engine/i);
  await assert.rejects(() => moveVideo(1, "published"), /no title yet/i);
  const back = await moveVideo(1, "idea");
  assert.equal(back.stage, "idea");
});

test("queued jobs for an active client process; round-robin prevents starvation", async () => {
  const store = resetStore({
    clients: [mkClient()],
    videos: [
      mkVideo({ id: 1, title: "Older Long Video", stage: "voiceover" }),
      mkVideo({ id: 2 }), // newer, still at idea (George's stuck queue)
    ],
  });
  // Older job was touched longest ago, so it claims first — but after
  // advancing once it goes behind the untouched idea job.
  store.jobs.find((j) => j.videoId === 1).updatedAt = "2026-12-19T00:00:00.000Z";
  store.jobs.find((j) => j.videoId === 2).updatedAt = "2026-12-19T01:00:00.000Z";
  const summary = await processQueue({ limit: 2 });
  assert.equal(summary.processed, 2);
  assert.equal(store.videos.find((v) => v.id === 1).stage, "images");
  const newer = store.videos.find((v) => v.id === 2);
  assert.equal(newer.stage, "script"); // idea ran in the same pass
  assert.notEqual(newer.title, PLACEHOLDER_VIDEO_TITLE);
});

test("stale running recovery is fast in serverless, patient on worker host", () => {
  process.env.RENDER_RUNTIME = "serverless";
  assert.equal(staleRunningMinutes(), 2);
  process.env.RENDER_RUNTIME = "worker";
  assert.equal(staleRunningMinutes(), 30);
  delete process.env.RENDER_RUNTIME;
  assert.ok(SLOW_STAGES.includes("voiceover"));
  assert.ok(SERVERLESS_SLOW_STAGE_DEADLINE_MS < 40_000);
});

test("mock providers still complete a long-form video hands-off", async () => {
  const store = resetStore({ clients: [mkClient()], videos: [mkVideo({ id: 1 })] });
  const summary = await processQueue({ limit: 40, providers: createProviders({ env: {} }) });
  assert.equal(summary.errors.length, 0);
  assert.equal(store.videos[0].stage, "published");
  assert.notEqual(store.videos[0].title, PLACEHOLDER_VIDEO_TITLE);
  assert.equal(createMockProviders().idea !== undefined, true);
});
