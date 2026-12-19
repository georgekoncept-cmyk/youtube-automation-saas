import test from "node:test";
import assert from "node:assert/strict";

// Demo mode, no real Gemini key unless a test sets one explicitly.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;

const { buildIdeaPrompt } = await import("../lib/ai.js");
const {
  PLACEHOLDER_VIDEO_TITLE, isPlaceholderVideoTitle, recentVideoTitles, videoDisplayTitle,
} = await import("../lib/domain.js");
const { createProviders, processQueue } = await import("../lib/worker.js");
const { demoStore, ensureDemoJobs, createVideo, portalCreateVideo } = await import("../lib/db.js");

const client = {
  name: "Maya", channelName: "Demo Money Lab", niche: "Personal finance",
  voiceStyle: "Warm, plain English", topicsToAvoid: "Crypto speculation",
};

function resetStore(videos = [], clientOverrides = {}) {
  const now = new Date().toISOString();
  globalThis.__ytDemoStore = {
    clients: [{
      id: 1, name: "Maya", channelName: "Demo Money Lab", niche: "Personal finance",
      voiceStyle: "Warm, plain English", topicsToAvoid: "Crypto speculation",
      emailVerifiedAt: now, plan: "growth", founding: false, status: "active",
      monthlyPrice: 500, quota: 8, setupFee: 250, isDemo: true, createdAt: now,
      ...clientOverrides,
    }],
    videos, jobs: [], activity: [],
    nextClientId: 2, nextVideoId: 100, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

const baseVideo = (overrides = {}) => ({
  id: 1, clientId: 1, title: "Index Funds Explained in 8 Minutes", keyword: "index funds",
  format: "long", stage: "published", approvalStatus: "approved",
  scheduledDate: null, youtubeUrl: "", notes: "", isDemo: true,
  publishedAt: new Date().toISOString(), createdAt: new Date().toISOString(), ...overrides,
});

function geminiFetch(calls, payload) {
  return async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 200, totalTokenCount: 300 },
      }),
    };
  };
}

test("placeholder title helpers + display fallbacks", () => {
  assert.equal(PLACEHOLDER_VIDEO_TITLE, "Untitled — generating idea…");
  assert.ok(isPlaceholderVideoTitle(""));
  assert.ok(isPlaceholderVideoTitle(null));
  assert.ok(isPlaceholderVideoTitle(PLACEHOLDER_VIDEO_TITLE));
  assert.ok(!isPlaceholderVideoTitle("Real Title"));
  assert.equal(videoDisplayTitle(null), PLACEHOLDER_VIDEO_TITLE);
  assert.equal(videoDisplayTitle({ title: "" }), PLACEHOLDER_VIDEO_TITLE);
  assert.equal(videoDisplayTitle({ title: PLACEHOLDER_VIDEO_TITLE }), PLACEHOLDER_VIDEO_TITLE);
  assert.equal(
    videoDisplayTitle({ title: PLACEHOLDER_VIDEO_TITLE, ideaTitle: "Generated Title" }),
    "Generated Title",
  );
  assert.equal(videoDisplayTitle({ title: "Typed Title", ideaTitle: "Other" }), "Typed Title");
});

test("recentVideoTitles: newest first, excludes self/placeholders/other clients", () => {
  const videos = [
    baseVideo({ id: 1, title: "Oldest", createdAt: "2026-12-01T00:00:00Z" }),
    baseVideo({ id: 2, title: "Newest", createdAt: "2026-12-10T00:00:00Z" }),
    baseVideo({ id: 3, title: PLACEHOLDER_VIDEO_TITLE, createdAt: "2026-12-11T00:00:00Z" }),
    baseVideo({ id: 4, clientId: 2, title: "Other channel", createdAt: "2026-12-12T00:00:00Z" }),
    baseVideo({ id: 5, title: "Self", createdAt: "2026-12-13T00:00:00Z" }),
  ];
  assert.deepEqual(recentVideoTitles(videos, 1, 5), ["Newest", "Oldest"]);
});

test("createVideo accepts no title (admin path) and stores placeholder + direction", async () => {
  const store = resetStore([]);
  const blank = await createVideo({ clientId: 1, format: "short" });
  assert.equal(blank.title, PLACEHOLDER_VIDEO_TITLE);
  assert.equal(blank.topicDirection, "");
  assert.equal(blank.stage, "idea");

  const directed = await createVideo({
    clientId: 1, title: "  ", topicDirection: "beginner budgeting mistakes", format: "long",
  });
  assert.equal(directed.title, PLACEHOLDER_VIDEO_TITLE);
  assert.equal(directed.topicDirection, "beginner budgeting mistakes");
  assert.equal(store.videos.length, 2);
  assert.equal(store.jobs.filter((j) => j.status === "queued").length, 2);
});

test("portalCreateVideo accepts no title; preview gating unchanged", async () => {
  resetStore([]);
  const video = await portalCreateVideo(1, { format: "short", topicDirection: "" });
  assert.equal(video.clientId, 1);
  assert.equal(video.title, PLACEHOLDER_VIDEO_TITLE);
  assert.equal(video.format, "short");

  resetStore([], { status: "pending_payment" });
  await assert.rejects(
    portalCreateVideo(1, { format: "short" }),
    (error) => error.code === "subscription_required" || /subscri/i.test(error.message),
  );
});

test("idea prompt: no seed invents from niche and avoids recent titles", () => {
  const prompt = buildIdeaPrompt({
    client,
    video: { title: PLACEHOLDER_VIDEO_TITLE, topicDirection: "", format: "short" },
    recentTitles: ["Index Funds Explained in 8 Minutes", "5 Money Mistakes Keeping You Broke"],
  });
  assert.match(prompt, /No title or idea provided: invent a fresh, specific video idea and title yourself/);
  assert.match(prompt, /Personal finance/);
  assert.match(prompt, /Crypto speculation/);
  assert.match(prompt, /do NOT repeat or closely copy these topics or titles/);
  assert.match(prompt, /Index Funds Explained in 8 Minutes/);
  assert.doesNotMatch(prompt, /Untitled — generating idea/);

  const directed = buildIdeaPrompt({
    client,
    video: { title: PLACEHOLDER_VIDEO_TITLE, topicDirection: "beginner budgeting mistakes", format: "long" },
  });
  assert.match(directed, /Topic direction from the creator \(guidance only, not a title/);
  assert.match(directed, /beginner budgeting mistakes/);

  const typed = buildIdeaPrompt({
    client,
    video: { title: "My Exact Title", topicDirection: "", format: "long" },
  });
  assert.match(typed, /Creator-provided title \(keep this exact title/);
  assert.match(typed, /My Exact Title/);
});

test("idea stage fills the placeholder title (mock, avoids recent titles)", async () => {
  const store = resetStore([
    baseVideo({ id: 1, title: "Personal finance Basics Nobody Explains Clearly" }),
  ]);
  const video = await createVideo({ clientId: 1, format: "short" });
  assert.equal(video.title, PLACEHOLDER_VIDEO_TITLE);

  await processQueue({ limit: 1 }); // idea -> script (one step)
  const stored = store.videos.find((v) => v.id === video.id);
  assert.equal(stored.stage, "script");
  assert.ok(!isPlaceholderVideoTitle(stored.title));
  // Mock inventor skipped the title the channel already used.
  assert.notEqual(stored.title, "Personal finance Basics Nobody Explains Clearly");
  assert.equal(stored.ideaTitle, stored.title);
  assert.ok(stored.titleOptions.includes(stored.title));
  assert.ok(store.activity.some((a) => a.message.includes(stored.title)));
});

test("idea stage with Gemini fills placeholder and prompt carries recent titles", async () => {
  const store = resetStore([baseVideo({ id: 1 })]);
  const video = await createVideo({ clientId: 1, format: "long", topicDirection: "saving on irregular income" });
  const calls = [];
  const providers = createProviders({
    env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: geminiFetch(calls, {
      title: "Budgeting When Your Paycheck Changes Every Month",
      titleOptions: ["Budgeting When Your Paycheck Changes Every Month", "Irregular Income, Simple System"],
      hook: "Your income changes every month. Your system should not.",
      outline: ["Hook", "Baseline month", "Buffer rule"],
      keyword: "budgeting irregular income",
    }),
  });
  await processQueue({ limit: 25, providers });
  const stored = store.videos.find((v) => v.id === video.id);
  assert.equal(stored.title, "Budgeting When Your Paycheck Changes Every Month");
  assert.equal(stored.keyword, "budgeting irregular income");
  const prompt = JSON.parse(calls[0].options.body).contents[0].parts[0].text;
  assert.match(prompt, /saving on irregular income/);
  assert.match(prompt, /do NOT repeat or closely copy/);
  assert.match(prompt, /Index Funds Explained in 8 Minutes/);
});

test("user-provided title and keyword are never overwritten by the idea stage", async () => {
  const store = resetStore([]);
  const video = await createVideo({
    clientId: 1, title: "My Exact Title", keyword: "my keyword", format: "long",
  });
  const providers = createProviders({
    env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: geminiFetch([], {
      title: "AI Wanted This Title Instead",
      titleOptions: ["AI Wanted This Title Instead", "Another AI Option"],
      hook: "Hook line.",
      outline: ["Hook", "Body"],
      keyword: "ai keyword",
    }),
  });
  await processQueue({ limit: 25, providers });
  const stored = store.videos.find((v) => v.id === video.id);
  assert.equal(stored.title, "My Exact Title");
  assert.equal(stored.ideaTitle, "My Exact Title");
  assert.equal(stored.keyword, "my keyword");
  assert.equal(stored.titleOptions[0], "My Exact Title");
  assert.ok(stored.titleOptions.includes("AI Wanted This Title Instead"));
});
