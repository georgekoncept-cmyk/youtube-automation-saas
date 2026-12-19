import test from "node:test";
import assert from "node:assert/strict";

// Demo mode, no real keys.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;

const { queueDiagnostics } = await import("../lib/domain.js");
const { processQueue, workerStatus } = await import("../lib/worker.js");
const {
  demoStore, ensureDemoJobs, createClient, createVideo, getState, updateClientStatus,
} = await import("../lib/db.js");

function resetStore({ clients = [], videos = [] } = {}) {
  globalThis.__ytDemoStore = {
    clients, videos, jobs: [], activity: [],
    nextClientId: 100, nextVideoId: 100, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

const now = () => new Date().toISOString();
const mkClient = (overrides = {}) => ({
  id: 1, name: "George", channelName: "George Test Channel", niche: "Personal finance",
  voiceStyle: "", topicsToAvoid: "", emailVerifiedAt: now(), plan: "growth",
  founding: false, status: "pending_payment", monthlyPrice: 500, quota: 8,
  setupFee: 250, isDemo: true, createdAt: now(), ...overrides,
});
const mkVideo = (overrides = {}) => ({
  id: 1, clientId: 1, title: "Untitled — generating idea…", keyword: "",
  format: "short", stage: "idea", approvalStatus: "not_needed",
  scheduledDate: null, youtubeUrl: "", notes: "", isDemo: true,
  publishedAt: null, createdAt: now(), ...overrides,
});
const queuedJob = (videoId = 1) => ({
  id: videoId, videoId, status: "queued", currentStage: "idea",
  attempts: 0, lastError: null, costUsd: 0, createdAt: now(), updatedAt: now(),
});

test("diagnostics: no videos explains how to generate one", () => {
  const d = queueDiagnostics({ clients: [mkClient()], videos: [], jobs: [] });
  assert.equal(d.counts.runnable, 0);
  assert.equal(d.reasons[0].code, "no_videos");
  assert.match(d.headline, /Generate video/);
});

test("diagnostics: pending_payment client is the named blocker (George's case)", () => {
  const d = queueDiagnostics({
    clients: [mkClient()], videos: [mkVideo()], jobs: [queuedJob()],
  });
  assert.equal(d.counts.queued, 1);
  assert.equal(d.counts.runnable, 0);
  assert.equal(d.counts.blocked, 1);
  assert.equal(d.reasons[0].code, "client_not_active");
  assert.match(d.reasons[0].message, /pending_payment/);
  assert.match(d.reasons[0].message, /Activate for testing/);
});

test("diagnostics: unverified, approval, quota, failed, worker-host, all-done", () => {
  const unverified = queueDiagnostics({
    clients: [mkClient({ status: "active", emailVerifiedAt: null })],
    videos: [mkVideo()], jobs: [queuedJob()],
  });
  assert.equal(unverified.reasons[0].code, "email_unverified");

  const approval = queueDiagnostics({
    clients: [mkClient({ status: "active" })],
    videos: [mkVideo({ stage: "script", approvalStatus: "pending" })],
    jobs: [{ ...queuedJob(), status: "paused_approval", currentStage: "script" }],
  });
  assert.equal(approval.counts.waitingApproval, 1);
  assert.equal(approval.reasons[0].code, "waiting_approval");

  const quotaVideos = Array.from({ length: 9 }, (_, i) => mkVideo({ id: i + 1 }));
  const quota = queueDiagnostics({
    clients: [mkClient({ status: "active", quota: 8 })],
    videos: quotaVideos,
    jobs: quotaVideos.map((v) => queuedJob(v.id)),
  });
  assert.equal(quota.counts.runnable, 8);
  assert.ok(quota.reasons.some((r) => r.code === "quota_reached" && r.count === 1));

  const failed = queueDiagnostics({
    clients: [mkClient({ status: "active" })],
    videos: [mkVideo()],
    jobs: [{ ...queuedJob(), status: "failed" }],
  });
  assert.equal(failed.reasons[0].code, "failed");

  const workerHost = queueDiagnostics({
    clients: [mkClient({ status: "active" })],
    videos: [mkVideo({ stage: "editing", renderedVideoStatus: "queued_for_worker" })],
    jobs: [queuedJob()],
  }, { serverless: true });
  assert.equal(workerHost.reasons[0].code, "queued_for_worker");
  const onWorker = queueDiagnostics({
    clients: [mkClient({ status: "active" })],
    videos: [mkVideo({ stage: "editing", renderedVideoStatus: "queued_for_worker" })],
    jobs: [queuedJob()],
  }, { serverless: false });
  assert.equal(onWorker.counts.runnable, 1);

  const done = queueDiagnostics({
    clients: [mkClient({ status: "active" })],
    videos: [mkVideo({ stage: "published", title: "Done Video" })],
    jobs: [{ ...queuedJob(), status: "done", currentStage: "published" }],
  });
  assert.equal(done.reasons[0].code, "all_done");
});

test("admin activation: pending_payment + unverified becomes processable end-to-end", async () => {
  const store = resetStore({
    clients: [mkClient({ emailVerifiedAt: null })],
    videos: [],
  });
  const video = await createVideo({ clientId: 1, format: "short" });
  // Add-video always creates exactly one queued job.
  const jobs = store.jobs.filter((j) => j.videoId === video.id);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "queued");

  // Engine explains instead of silently doing nothing.
  let summary = await processQueue({ limit: 25 });
  assert.equal(summary.processed, 0);
  assert.equal(summary.diagnostics.reasons[0].code, "email_unverified");

  const activated = await updateClientStatus(1, "active");
  assert.equal(activated.status, "active");
  assert.ok(activated.emailVerifiedAt);
  assert.equal(activated.subscriptionStatus, "manual_active");

  summary = await processQueue({ limit: 1 }); // idea -> script (one step)
  assert.equal(summary.processed, 1);
  const stored = store.videos.find((v) => v.id === video.id);
  assert.equal(stored.stage, "script");
  assert.notEqual(stored.title, "Untitled — generating idea…");

  // Deactivate parks as paused and gates again.
  const paused = await updateClientStatus(1, "paused");
  assert.equal(paused.status, "paused");
  await assert.rejects(updateClientStatus(1, "bogus"), /Unknown client status/);
  await assert.rejects(updateClientStatus(999, "active"), /Client not found/);
});

test("admin-created client + video queues a runnable job; state/status carry diagnostics", async () => {
  const store = resetStore();
  const client = await createClient({
    name: "George Test", channelName: "George Test Channel",
    niche: "Personal finance", plan: "growth", status: "active",
  });
  assert.equal(client.status, "active");
  const video = await createVideo({ clientId: client.id, format: "short" });
  assert.equal(store.jobs.filter((j) => j.videoId === video.id && j.status === "queued").length, 1);

  const state = await getState();
  assert.equal(state.queueDiagnostics.counts.runnable, 1);
  assert.match(state.queueDiagnostics.headline, /ready to run/);

  const status = await workerStatus();
  assert.equal(status.diagnostics.counts.runnable, 1);

  const summary = await processQueue({ limit: 1 });
  assert.equal(summary.processed, 1);
  assert.ok(summary.diagnostics);
});
