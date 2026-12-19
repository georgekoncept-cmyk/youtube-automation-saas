import test from "node:test";
import assert from "node:assert/strict";

// Demo mode: no DATABASE_URL/POSTGRES_URL in the test environment.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;

const { processQueue, transition, workerStatus, MAX_ATTEMPTS } = await import("../lib/worker.js");
const { demoStore, ensureDemoJobs, approveVideo, getState } = await import("../lib/db.js");
const { createMockProviders } = await import("../src/engine/providers.mjs");

function resetStore(videos, clientOverrides = {}) {
  const now = new Date().toISOString();
  globalThis.__ytDemoStore = {
    clients: [{ id: 1, name: "Demo", channelName: "Demo Channel", plan: "growth", founding: false, status: "active", monthlyPrice: 500, quota: 8, setupFee: 250, isDemo: true, createdAt: now, ...clientOverrides }],
    videos,
    jobs: [],
    activity: [],
    nextClientId: 2,
    nextVideoId: 100,
    nextJobId: 1,
    nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

const video = (id, stage, approvalStatus = "not_needed") => ({
  id, clientId: 1, title: `Video ${id}`, keyword: "kw", stage, approvalStatus,
  scheduledDate: null, youtubeUrl: "", notes: "", isDemo: true,
  publishedAt: null, createdAt: new Date().toISOString(),
});

test("worker advances one stage when the step limit is 1", async () => {
  const store = resetStore([video(1, "idea")]);
  const first = await processQueue({ limit: 1 });
  assert.equal(first.mode, "demo");
  assert.equal(first.processed, 1);
  assert.equal(first.advanced, 1);
  assert.equal(store.videos[0].stage, "script");
  assert.equal(store.jobs[0].status, "queued");
  assert.equal(store.jobs[0].currentStage, "script");
});

test("opt-in script review pauses for the creator, approval resumes at voiceover", async () => {
  const store = resetStore([video(1, "script")], { approvalMode: "script" });
  const paused = await processQueue({ limit: 25 });
  assert.equal(paused.paused, 1);
  assert.equal(store.videos[0].stage, "script");
  assert.equal(store.videos[0].approvalStatus, "pending");
  assert.equal(store.jobs[0].status, "paused_approval");

  // Paused/pending jobs never run.
  const idle = await processQueue({ limit: 25 });
  assert.equal(idle.processed, 0);

  await approveVideo(1);
  assert.equal(store.videos[0].stage, "voiceover");
  assert.equal(store.jobs[0].status, "queued");
  assert.equal(store.jobs[0].currentStage, "voiceover");

  const resumed = await processQueue({ limit: 1 });
  assert.equal(resumed.advanced, 1);
  assert.equal(store.videos[0].stage, "images");
});

test("full run reaches done via mock publish, with activity logged", async () => {
  const store = resetStore([video(1, "keywords_captions", "approved")]);
  // Multi-stage chaining: one pass takes it keywords -> published -> done.
  const done = await processQueue({ limit: 25 });
  assert.equal(store.videos[0].stage, "published");
  assert.equal(done.done, 1);
  assert.equal(store.jobs[0].status, "done");
  assert.ok(store.videos[0].publishedAt);
  assert.ok(store.activity.some((a) => /nothing was uploaded/i.test(a.message)));
});

test("failed stage retries until the cap, then fails with last_error", async () => {
  const store = resetStore([video(1, "voiceover", "approved")]);
  const providers = createMockProviders();
  providers.voiceover = async () => { throw new Error("TTS exploded"); };

  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
    const summary = await processQueue({ limit: 25, providers });
    assert.equal(summary.retried, 1);
    assert.equal(store.jobs[0].status, "queued");
    assert.equal(store.jobs[0].attempts, attempt);
    assert.match(store.jobs[0].lastError, /TTS exploded/);
  }
  const final = await processQueue({ limit: 25, providers });
  assert.equal(final.failed, 1);
  assert.equal(store.jobs[0].status, "failed");
  assert.equal(store.jobs[0].attempts, MAX_ATTEMPTS);

  // Failed jobs are not picked up again.
  const idle = await processQueue({ limit: 25, providers });
  assert.equal(idle.processed, 0);
});

test("videos without jobs get one backfilled; status counts add up", async () => {
  const store = resetStore([video(1, "idea"), video(2, "published", "approved"), video(3, "script", "pending")]);
  assert.equal(store.jobs.length, 3);
  const status = await workerStatus();
  assert.equal(status.mode, "demo");
  assert.equal(status.providers, "mock");
  assert.equal(status.counts.queued, 1);
  assert.equal(status.counts.done, 1);
  assert.equal(status.counts.paused_approval, 1);

  const state = await getState();
  assert.equal(state.jobCounts.queued, 1);
  assert.equal(state.videos.find((v) => v.id === 1).jobStatus, "queued");
});

test("transition: cost accumulates; script gate only for opt-in review", () => {
  const job = { id: 1, attempts: 1 };
  const advanced = transition(job, video(1, "editing", "approved"), { output: {}, costUsd: 1.5 });
  assert.equal(advanced.outcome, "advanced");
  assert.equal(advanced.videoStage, "keywords_captions");
  assert.equal(advanced.costDelta, 1.5);

  // Default (hands-off): script flows straight to voiceover.
  const auto = transition(job, video(1, "script"), { output: {}, costUsd: 0 });
  assert.equal(auto.outcome, "advanced");
  assert.equal(auto.videoStage, "voiceover");
  assert.equal(auto.approvalStatus, "not_needed");
  // Opt-in review: pauses for the creator.
  const paused = transition(job, video(1, "script"), { output: {}, costUsd: 0 }, { approvalMode: "script" });
  assert.equal(paused.outcome, "paused");
  assert.equal(paused.approvalStatus, "pending");
});
