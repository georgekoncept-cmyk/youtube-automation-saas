import test from "node:test";
import assert from "node:assert/strict";

// Demo mode, no real Gemini key unless a test sets one explicitly.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;

const {
  aiStatus, buildSeoPrompt, buildSrtCaptions, chaptersFromScript,
  enforceSeoTitle, enforceTags, enforceThumbnailTexts, extractSpokenText,
  formatSrtTimestamp, generateSeo, parseSeoOutput, SEO_LIMITS,
} = await import("../lib/ai.js");
const { createProviders, processQueue } = await import("../lib/worker.js");
const { demoStore, ensureDemoJobs, getState } = await import("../lib/db.js");

const client = {
  name: "Maya", channelName: "Demo Money Lab", niche: "Personal finance",
  voiceStyle: "Warm, plain English", topicsToAvoid: "Crypto speculation",
};

const LONG_SCRIPT = [
  "[0:00 HOOK] Your bank account is quietly losing money every single month.",
  "[0:30 INTRO] Today we fix that with index funds, step by step, no jargon.",
  "[2:00 SECTION 1] What an index fund actually is and why fees matter so much.",
  "[5:00 SECTION 2] How to open an account and buy your first fund safely.",
  "[8:00 RECAP + CTA] Recap the plan and subscribe for the next money lesson.",
].join("\n\n");

const baseVideo = (overrides = {}) => ({
  id: 1, clientId: 1, title: "Index funds for beginners", keyword: "index funds",
  format: "long", stage: "keywords_captions", approvalStatus: "approved",
  ideaTitle: "Index Funds, Finally Simple", hook: "Your bank is losing money.",
  outline: ["Hook", "What it is", "How to start"], scriptText: LONG_SCRIPT,
  scheduledDate: null, youtubeUrl: "", notes: "", isDemo: true,
  publishedAt: null, createdAt: new Date().toISOString(), ...overrides,
});

function resetStore(videos = []) {
  const now = new Date().toISOString();
  globalThis.__ytDemoStore = {
    clients: [{
      id: 1, name: "Maya", channelName: "Demo Money Lab", niche: "Personal finance",
      voiceStyle: "Warm, plain English", topicsToAvoid: "Crypto speculation",
      emailVerifiedAt: now, plan: "growth", founding: false, status: "active",
      monthlyPrice: 500, quota: 8, setupFee: 250, isDemo: true, createdAt: now,
    }],
    videos, jobs: [], activity: [],
    nextClientId: 2, nextVideoId: 100, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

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

test("SEO prompt differs by format and carries script + limits", () => {
  const longPrompt = buildSeoPrompt({ client, video: baseVideo() });
  assert.match(longPrompt, /keyword front-loaded, under 100 characters/);
  assert.match(longPrompt, /Chapters with timestamps/);
  assert.match(longPrompt, /15-25 tags/);
  assert.match(longPrompt, /thumbnailTexts: exactly 3 options, each at most 4 words/);
  assert.match(longPrompt, /Your bank account is quietly losing money/);
  assert.match(longPrompt, /Crypto speculation/);

  const shortPrompt = buildSeoPrompt({
    client,
    video: baseVideo({ format: "short", scriptText: "[HOOK] Stop waiting. [BODY] Start with fifty dollars today. [CTA] Follow for part two." }),
  });
  assert.match(shortPrompt, /MUST end with #Shorts/);
  assert.match(shortPrompt, /vertical/);
  assert.match(shortPrompt, /Description is short/);
});

test("title/tag/thumbnail limits are enforced, #Shorts preserved", () => {
  const longTitle = enforceSeoTitle("word ".repeat(40), "long");
  assert.ok(longTitle.length <= SEO_LIMITS.titleMaxChars);

  const shortTitle = enforceSeoTitle(`${"word ".repeat(40)}#Shorts`, "short");
  assert.ok(shortTitle.length <= SEO_LIMITS.titleMaxChars);
  assert.ok(shortTitle.endsWith("#Shorts"));
  assert.equal(enforceSeoTitle("Start With $50", "short"), "Start With $50 #Shorts");

  const tags = enforceTags([
    "#index funds", "index funds", ...Array.from({ length: 40 }, (_, i) => `tag number ${i} with extra words`),
  ]);
  assert.ok(tags.length <= SEO_LIMITS.tagsMaxCount);
  assert.ok(tags.join(", ").length <= SEO_LIMITS.tagsMaxTotalChars);
  assert.equal(tags[0], "index funds");

  assert.deepEqual(
    enforceThumbnailTexts(["one two three four five six", "Stop Losing Money", "a", "extra ignored"]),
    ["one two three four", "Stop Losing Money", "a"],
  );
});

test("parseSeoOutput enforces limits and appends chapters for long-form", () => {
  const parsed = parseSeoOutput(JSON.stringify({
    seoTitle: "x".repeat(150),
    description: "Hook line.\n\nSummary without chapters.",
    tags: Array.from({ length: 30 }, (_, i) => `tag ${i}`),
    pinnedComment: "What would you invest first?",
    thumbnailTexts: ["Stop Losing Money Today Please", "Start With $50", "Fees Eat Returns"],
  }), { client, video: baseVideo() });
  assert.ok(parsed.seoTitle.length <= 100);
  assert.ok(parsed.tags.length <= 25);
  assert.match(parsed.description, /Chapters:\n0:00/);
  assert.match(parsed.description, /2:00 What an index fund/);
  assert.equal(parsed.thumbnailTexts[0], "Stop Losing Money Today");
});

test("SRT captions: spoken text only, timing math by format pace", () => {
  assert.equal(
    extractSpokenText("[0:00 HOOK] Hello **world** today.\n\n[BODY] Next part here."),
    "Hello world today. Next part here.",
  );
  assert.equal(formatSrtTimestamp(3661.5), "01:01:01,500");

  // 16 words at 150 wpm = 6.4s total, cues of at most 8 words.
  const words16 = Array.from({ length: 16 }, (_, i) => `word${i}`).join(" ");
  const srt = buildSrtCaptions(words16, "long");
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:03,200\n/);
  assert.match(srt, /2\n00:00:03,200 --> 00:00:06,400\n/);

  // Shorts pace 160 wpm: 8 words = 3.0s.
  const shortSrt = buildSrtCaptions("one two three four five six seven eight", "short");
  assert.match(shortSrt, /00:00:00,000 --> 00:00:03,000/);

  // Script markers never leak into captions; empty script -> empty SRT.
  assert.doesNotMatch(buildSrtCaptions(LONG_SCRIPT, "long"), /HOOK|SECTION/);
  assert.equal(buildSrtCaptions("", "long"), "");
  assert.equal(chaptersFromScript(LONG_SCRIPT)[0], "0:00 Your bank account is quietly losing money");
});

test("mock fallback labeled: no key, and key but no script", async () => {
  assert.equal(aiStatus({}).keywordsStage, "mock");
  assert.equal(aiStatus({ GEMINI_API_KEY: "k" }).keywordsStage, "real");

  const noKey = await generateSeo({ client, video: baseVideo() }, { env: {} });
  assert.equal(noKey.provider, "mock");
  assert.equal(noKey.label, "Mock");
  assert.match(noKey.output.description, /Mock SEO package/);
  assert.ok(noKey.output.tags.length >= 10);
  assert.match(noKey.output.captionsText, /00:00:00,000 -->/);
  assert.doesNotMatch(noKey.output.captionsText, /HOOK/);

  let called = false;
  const noScript = await generateSeo(
    { client, video: baseVideo({ scriptText: "" }) },
    { env: { GEMINI_API_KEY: "test-key" }, fetchImpl: async () => { called = true; throw new Error("must not call"); } },
  );
  assert.equal(called, false);
  assert.equal(noScript.provider, "mock");
  assert.match(noScript.output.captionsText, /Mock captions/);
});

test("Gemini SEO call: payload, token cap, parsing, captions attached", async () => {
  const env = { GEMINI_API_KEY: "test-key", GEMINI_MODEL: "gemini-test-flash" };
  const calls = [];
  const result = await generateSeo({ client, video: baseVideo() }, {
    env,
    fetchImpl: geminiFetch(calls, {
      seoTitle: "Index Funds for Beginners: Start With $50",
      description: "Your bank is losing money.\n\n0:00 Intro\n2:00 What it is\n\nSubscribe.\n\n#investing",
      tags: ["index funds", "investing for beginners", "personal finance"],
      pinnedComment: "What is stopping you from starting?",
      thumbnailTexts: ["Stop Losing Money", "Start With $50", "Fees Eat Returns"],
    }),
  });
  assert.equal(result.provider, "gemini");
  assert.equal(result.tokens, 300);
  assert.equal(result.output.seoTitle, "Index Funds for Beginners: Start With $50");
  assert.equal(result.output.thumbnailTexts.length, 3);
  assert.match(result.output.captionsText, /^1\n00:00:00,000 -->/);
  assert.equal(calls[0].options.headers["x-goog-api-key"], "test-key");
  assert.equal(JSON.parse(calls[0].options.body).generationConfig.maxOutputTokens, 8192);

  const shortCalls = [];
  const short = await generateSeo(
    { client, video: baseVideo({ format: "short", scriptText: "[HOOK] Stop waiting to be rich today. [BODY] Fifty dollars into an index fund beats zero. [CTA] Follow for part two." }) },
    {
      env,
      fetchImpl: geminiFetch(shortCalls, {
        seoTitle: "Start Investing With $50",
        description: "Stop waiting.\n\nFollow for part two.\n\n#Shorts #investing",
        tags: ["youtube shorts", "investing"],
        pinnedComment: "Would you start with $50?",
        thumbnailTexts: ["Start With $50"],
      }),
    },
  );
  assert.ok(short.output.seoTitle.endsWith("#Shorts"));
  assert.equal(JSON.parse(shortCalls[0].options.body).generationConfig.maxOutputTokens, 4096);
});

test("worker stores mock SEO package and advances to published stage", async () => {
  const store = resetStore([baseVideo()]);
  const summary = await processQueue({ limit: 25 });
  assert.equal(summary.advanced, 1);
  const video = store.videos[0];
  assert.equal(video.stage, "published");
  assert.equal(video.seoProvider, "mock");
  assert.ok(video.seoTitle);
  assert.ok(video.tags.length >= 10);
  assert.match(video.captionsText, /00:00:00,000 -->/);
  assert.ok(video.pinnedComment);
  assert.equal(video.thumbnailTexts.length, 3);
  assert.ok(video.seoGeneratedAt);
  assert.ok(store.activity.some((a) => /Mock Keywords & captions complete/.test(a.message)));

  const state = await getState();
  assert.equal(state.videos[0].seoProvider, "mock");
  assert.equal(state.ai.keywordsStage, "mock");
});

test("worker with mocked Gemini stores real SEO package + meta", async () => {
  const store = resetStore([baseVideo({ format: "short", scriptText: "[HOOK] Stop waiting to be rich today. [BODY] Fifty dollars into an index fund beats zero every time. [CTA] Follow for part two." })]);
  const providers = createProviders({
    env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: geminiFetch([], {
      seoTitle: "Start Investing With $50",
      description: "Stop waiting.\n\n#Shorts",
      tags: ["youtube shorts", "index funds"],
      pinnedComment: "Would you start today?",
      thumbnailTexts: ["Start With $50", "Stop Waiting", "Fifty Dollars"],
    }),
  });
  await processQueue({ limit: 25, providers });
  const video = store.videos[0];
  assert.equal(video.seoProvider, "gemini");
  assert.equal(video.seoTokens, 300);
  assert.ok(video.seoTitle.endsWith("#Shorts"));
  assert.match(video.captionsText, /Stop waiting to be rich/);
  assert.ok(store.activity.some((a) => /Real AI · Gemini.*Keywords & captions complete/.test(a.message)));
});
