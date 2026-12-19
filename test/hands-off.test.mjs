import test from "node:test";
import assert from "node:assert/strict";

// Demo mode: no database, no real AI keys (labeled mock providers).
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;
delete process.env.PEXELS_API_KEY;

const { normalizeApprovalMode, requiresScriptReview, queueDiagnostics } =
  await import("../lib/domain.js");
const { processQueue, transition, triggerVideoProcessing } = await import("../lib/worker.js");
const {
  demoStore, ensureDemoJobs, createClient, createVideo, portalCreateVideo,
  signupClient, issueEmailVerificationCode, verifyEmailCode,
  applyPaymentEvent, getPortalState, updatePortalSettings, portalApproveVideo,
  APPROVAL_MIGRATION_SQL,
} = await import("../lib/db.js");

function resetStore({ clients = [], videos = [] } = {}) {
  globalThis.__ytDemoStore = {
    clients, videos, jobs: [], activity: [],
    paymentEvents: [], authAttempts: [],
    nextClientId: 100, nextVideoId: 100, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

const now = () => new Date().toISOString();
const mkClient = (overrides = {}) => ({
  id: 1, name: "Creator", channelName: "Creator Channel", niche: "Finance",
  voiceStyle: "", topicsToAvoid: "", emailVerifiedAt: now(), plan: "growth",
  founding: false, status: "active", monthlyPrice: 500, quota: 8,
  setupFee: 250, isDemo: true, createdAt: now(), ...overrides,
});
const mkVideo = (overrides = {}) => ({
  id: 1, clientId: 1, title: "Untitled — generating idea…", keyword: "",
  format: "short", stage: "idea", approvalStatus: "not_needed",
  scheduledDate: null, youtubeUrl: "", notes: "", isDemo: true,
  publishedAt: null, createdAt: now(), ...overrides,
});

test("approval mode defaults to hands-off auto; legacy values normalize", () => {
  assert.equal(normalizeApprovalMode(undefined), "auto");
  assert.equal(normalizeApprovalMode(""), "auto");
  assert.equal(normalizeApprovalMode("auto"), "auto");
  assert.equal(normalizeApprovalMode("none"), "auto");
  assert.equal(normalizeApprovalMode("final"), "auto");
  assert.equal(normalizeApprovalMode("script"), "script");
  assert.equal(requiresScriptReview({}), false);
  assert.equal(requiresScriptReview({ approvalMode: "script" }), true);
  // Migration is one-time/marker-guarded so later opt-ins survive.
  assert.match(APPROVAL_MIGRATION_SQL, /approval_default_auto_v1/);
  assert.match(APPROVAL_MIGRATION_SQL, /SET approval_mode = 'auto'/);
  assert.match(APPROVAL_MIGRATION_SQL, /stage = 'voiceover'/);
});

test("new signup and admin-created client default to auto", async () => {
  const store = resetStore();
  const client = await signupClient({
    name: "New Creator", email: "new@test.local", password: "password-123",
    channelName: "New Channel", niche: "Finance", plan: "launch", founding: false,
  }, { ip: "3.3.3.3" });
  assert.equal(client.approvalMode, "auto");
  assert.equal(client.quota, 4); // Launch plan quota
  const adminMade = await createClient({
    name: "Admin Made", channelName: "Admin Channel", niche: "Tech",
    plan: "growth", status: "active",
  });
  assert.equal(adminMade.approvalMode, "auto");
  assert.equal(store.clients.length, 2);
});

test("default auto: one pass chains idea -> published with no approval pause", async () => {
  const store = resetStore({ clients: [mkClient()], videos: [mkVideo()] });
  const summary = await processQueue({ limit: 40 });
  const video = store.videos[0];
  assert.equal(summary.paused, 0);
  assert.equal(video.stage, "published");
  assert.equal(video.approvalStatus, "not_needed");
  assert.ok(video.publishedAt);
  assert.equal(store.jobs[0].status, "done");
  assert.ok(summary.processed >= 8, `multi-stage steps, got ${summary.processed}`);
  assert.ok(!store.activity.some((a) => a.type === "awaiting_approval"));
});

test("opt-in script review pauses for the creator; their approval resumes", async () => {
  const store = resetStore({
    clients: [mkClient({ approvalMode: "script" })],
    videos: [mkVideo()],
  });
  const summary = await processQueue({ limit: 40 });
  const video = store.videos[0];
  assert.equal(summary.paused, 1);
  assert.equal(video.stage, "script");
  assert.equal(video.approvalStatus, "pending");
  assert.equal(store.jobs[0].status, "paused_approval");
  assert.ok(store.activity.some((a) => /creator's optional script review/.test(a.message)));

  // Diagnostics name the creator's optional review, not admin approval.
  const d = queueDiagnostics({
    clients: store.clients, videos: store.videos, jobs: store.jobs,
  });
  assert.match(d.reasons[0].message, /optional script review/);
  assert.match(d.reasons[0].message, /admin approval is never required/);

  await portalApproveVideo(1, video.id);
  assert.equal(video.stage, "voiceover");
  const resumed = await processQueue({ limit: 40 });
  assert.equal(resumed.paused, 0);
  assert.equal(video.stage, "published");
});

test("switching back to hands-off releases a paused script", async () => {
  const store = resetStore({
    clients: [mkClient({ approvalMode: "script" })],
    videos: [mkVideo({ stage: "script", approvalStatus: "pending", scriptText: "Written" })],
  });
  store.jobs[0].status = "paused_approval";
  const updated = await updatePortalSettings(1, {
    channelName: "Creator Channel", channelUrl: "", niche: "Finance",
    voiceStyle: "", topicsToAvoid: "", approvalMode: "auto",
  });
  assert.equal(updated.approvalMode, "auto");
  assert.equal(store.videos[0].stage, "voiceover");
  assert.equal(store.videos[0].approvalStatus, "not_needed");
  assert.equal(store.jobs[0].status, "queued");
  assert.equal(store.jobs[0].currentStage, "voiceover");
});

test("Polar webhook activates automatically — no admin step — then hands-off works", async () => {
  resetStore();
  const client = await signupClient({
    name: "Paying Creator", email: "paying@test.local", password: "password-123",
    channelName: "Paying Channel", niche: "Finance", plan: "growth", founding: false,
  }, { ip: "4.4.4.4" });
  const issued = await issueEmailVerificationCode(client.id, { initial: true });
  await verifyEmailCode(client.id, issued.demoCode);
  let portal = await getPortalState(client.id);
  assert.equal(portal.access.level, "preview");
  await assert.rejects(
    () => portalCreateVideo(client.id, { format: "short" }),
    /Subscribe to unlock/,
  );

  // The webhook alone flips access; nobody approves or activates.
  const result = await applyPaymentEvent({
    id: "evt_hands_off_1",
    type: "subscription.active",
    data: {
      id: "sub_hands_off", status: "active", customer_id: "cus_1",
      metadata: { clientId: String(client.id) },
      current_period_end: new Date(Date.now() + 30 * 86400000).toISOString(),
    },
  });
  assert.equal(result.handled, true);
  portal = await getPortalState(client.id);
  assert.equal(portal.client.status, "active");
  assert.equal(portal.client.approvalMode, "auto");
  assert.equal(portal.access.canUse, true);

  const video = await portalCreateVideo(client.id, { format: "short" });
  const summary = await processQueue({ videoId: video.id });
  assert.equal(summary.paused, 0);
  const store = demoStore();
  assert.equal(store.videos.find((v) => v.id === video.id).stage, "published");
});

test("plan quota still enforced hands-off (Launch = 4/month)", async () => {
  const videos = [1, 2, 3, 4, 5].map((id) => mkVideo({ id }));
  const store = resetStore({
    clients: [mkClient({ plan: "launch", quota: 4, monthlyPrice: 250 })],
    videos,
  });
  const summary = await processQueue({ limit: 60 });
  assert.equal(summary.gated, 1);
  assert.equal(store.videos.filter((v) => v.stage === "published").length, 4);
  assert.equal(store.videos.filter((v) => v.stage === "idea").length, 1);
  assert.ok(summary.diagnostics.reasons.some((r) => r.code === "quota_reached"));
});

test("videoId pass advances only that video, multiple stages", async () => {
  const store = resetStore({
    clients: [mkClient()],
    videos: [mkVideo({ id: 1 }), mkVideo({ id: 2 })],
  });
  const summary = await processQueue({ videoId: 2, limit: 3 });
  assert.equal(summary.processed, 3);
  assert.equal(store.videos.find((v) => v.id === 1).stage, "idea");
  assert.equal(store.videos.find((v) => v.id === 2).stage, "images");
});

test("Generate video trigger starts processing immediately", async () => {
  const store = resetStore({ clients: [mkClient()] });
  // Exactly what the Generate routes do: create, then trigger.
  const video = await portalCreateVideo(1, { format: "short" });
  assert.equal(store.jobs.find((j) => j.videoId === video.id).status, "queued");
  const engine = await triggerVideoProcessing(video.id);
  assert.ok(engine, "engine summary returned");
  assert.equal(engine.paused, 0);
  assert.ok(engine.processed >= 8);
  const stored = store.videos.find((v) => v.id === video.id);
  assert.equal(stored.stage, "published");
  assert.equal(store.jobs.find((j) => j.videoId === video.id).status, "done");
  // Both Generate routes wire the trigger in (route modules need the
  // Next runtime, so assert the wiring at source level; the build +
  // demo smoke exercise the real routes).
  const { readFileSync } = await import("node:fs");
  for (const route of ["app/api/portal/videos/route.js", "app/api/videos/route.js"]) {
    assert.match(readFileSync(route, "utf8"), /triggerVideoProcessing\(video\.id\)/);
  }
});

test("transition: auto script advance clears approval status", () => {
  const t = transition(
    { id: 1, attempts: 1 },
    mkVideo({ stage: "script", approvalStatus: "changes_requested", title: "Real Title" }),
    { output: {}, costUsd: 0, label: "Mock" },
    { approvalMode: "auto" },
  );
  assert.equal(t.outcome, "advanced");
  assert.equal(t.videoStage, "voiceover");
  assert.equal(t.approvalStatus, "not_needed");
});
