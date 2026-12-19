import test from "node:test";
import assert from "node:assert/strict";

// Demo mode, no real Gemini key unless a test sets one explicitly.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;

const {
  aiStatus, buildIdeaPrompt, buildScriptPrompt, generateIdea, generateScript,
  parseIdeaOutput, parseScriptOutput, sanitizeAiError, MAX_SCRIPT_REGENERATIONS,
} = await import("../lib/ai.js");
const { normalizeVideoFormat } = await import("../lib/domain.js");
const { createProviders, processQueue } = await import("../lib/worker.js");
const {
  demoStore, ensureDemoJobs, createVideo, portalCreateVideo, portalRequestChanges, getState,
} = await import("../lib/db.js");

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
  id: 1, clientId: 1, title: "Index funds for beginners", keyword: "index funds",
  format: "long", stage: "idea", approvalStatus: "not_needed",
  scheduledDate: null, youtubeUrl: "", notes: "", isDemo: true,
  publishedAt: null, createdAt: new Date().toISOString(), ...overrides,
});

test("format validation: long/short only, default long", () => {
  assert.equal(normalizeVideoFormat("short"), "short");
  assert.equal(normalizeVideoFormat("LONG"), "long");
  assert.equal(normalizeVideoFormat(""), "long");
  assert.throws(() => normalizeVideoFormat("medium"), /Unknown video format/);
});

test("prompts differ by format and carry channel context", () => {
  const longPrompt = buildScriptPrompt({ client, video: baseVideo() });
  assert.match(longPrompt, /Long-form \(8-12 minutes, script 1200-1600 words\)/);
  assert.match(longPrompt, /timestamped sections/);
  assert.match(longPrompt, /Demo Money Lab/);
  assert.match(longPrompt, /Crypto speculation/);

  const shortPrompt = buildScriptPrompt({ client, video: baseVideo({ format: "short" }) });
  assert.match(shortPrompt, /Short \(45-60 seconds, script 130-160 words\)/);
  assert.match(shortPrompt, /HOOK \(first 3 seconds/);

  const ideaPrompt = buildIdeaPrompt({ client, video: baseVideo({ format: "short" }) });
  assert.match(ideaPrompt, /first 3 seconds/);
  assert.match(ideaPrompt, /titleOptions/);
});

test("mock fallback is honestly labeled when no key is set", async () => {
  assert.equal(aiStatus({}).provider, "mock");
  assert.equal(aiStatus({}).connected, false);
  const idea = await generateIdea({ client, video: baseVideo() }, { env: {} });
  assert.equal(idea.provider, "mock");
  assert.equal(idea.label, "Mock");
  const script = await generateScript({ client, video: baseVideo({ format: "short" }) }, { env: {} });
  assert.equal(script.provider, "mock");
  assert.match(script.output.scriptText, /Mock script/);
  assert.match(script.output.scriptText, /HOOK/);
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

test("Gemini idea + script calls: endpoint, header, parsing, tokens", async () => {
  const env = { GEMINI_API_KEY: "test-key", GEMINI_MODEL: "gemini-test-flash" };
  const calls = [];
  const idea = await generateIdea(
    { client, video: baseVideo() },
    {
      env,
      fetchImpl: geminiFetch(calls, {
        title: "Index Funds, Finally Simple",
        titleOptions: ["Index Funds, Finally Simple", "Start With $50"],
        hook: "Your bank account is quietly losing money.",
        outline: ["Hook", "What an index fund is", "How to start"],
        keyword: "index funds for beginners",
      }),
    },
  );
  assert.equal(idea.provider, "gemini");
  assert.equal(idea.model, "gemini-test-flash");
  assert.equal(idea.tokens, 300);
  assert.equal(idea.output.title, "Index Funds, Finally Simple");
  assert.match(calls[0].url, /models\/gemini-test-flash:generateContent/);
  assert.equal(calls[0].options.headers["x-goog-api-key"], "test-key");
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.generationConfig.maxOutputTokens, 1024);

  const scriptCalls = [];
  const script = await generateScript(
    { client, video: baseVideo({ format: "short", ideaTitle: "Start With $50" }) },
    {
      env,
      fetchImpl: geminiFetch(scriptCalls, {
        title: "Start With $50", hook: "Stop waiting to be rich.",
        script: "[HOOK] Stop waiting to be rich. [BODY] ... [CTA] Follow for part two.",
        description: "Start investing with $50.", tags: ["investing", "index funds"],
      }),
    },
  );
  assert.match(script.output.scriptText, /Stop waiting/);
  assert.equal(JSON.parse(scriptCalls[0].options.body).generationConfig.maxOutputTokens, 1024);

  const longCalls = [];
  await generateScript(
    { client, video: baseVideo() },
    { env, fetchImpl: geminiFetch(longCalls, { title: "T", hook: "H", script: "S", description: "D", tags: [] }) },
  );
  assert.equal(JSON.parse(longCalls[0].options.body).generationConfig.maxOutputTokens, 4096);
});

test("Gemini errors are sanitized and never leak the key", async () => {
  const env = { GEMINI_API_KEY: "super-secret-key" };
  await assert.rejects(
    generateScript({ client, video: baseVideo() }, {
      env,
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        json: async () => ({ error: { message: "Quota exceeded for key super-secret-key" } }),
      }),
    }),
    (error) => {
      assert.match(error.message, /Quota exceeded/);
      assert.doesNotMatch(error.message, /super-secret-key/);
      return true;
    },
  );
  assert.equal(sanitizeAiError(new Error("key super-secret-key bad"), env), "key [redacted] bad");
});

test("parsers tolerate fenced JSON and reject empty output", () => {
  const idea = parseIdeaOutput('```json\n{"title":"T","titleOptions":["T"],"hook":"H","outline":["A"],"keyword":"k"}\n```');
  assert.equal(idea.title, "T");
  assert.throws(() => parseScriptOutput('{"script":""}'), /empty/);
});

test("worker stores mock idea + script and pauses for opt-in review", async () => {
  const store = resetStore([baseVideo({ format: "short" })], { approvalMode: "script" });
  await processQueue({ limit: 1 }); // idea -> script
  const video = store.videos[0];
  assert.equal(video.stage, "script");
  assert.ok(video.ideaTitle);
  assert.ok(video.hook);
  assert.ok(video.outline.length > 0);

  await processQueue({ limit: 25 }); // script -> paused (opt-in review)
  assert.equal(video.approvalStatus, "pending");
  assert.match(video.scriptText, /Mock script/);
  assert.equal(video.scriptProvider, "mock");
  assert.equal(store.jobs[0].status, "paused_approval");
  assert.ok(store.activity.some((a) => /Mock script ready/.test(a.message)));

  const state = await getState();
  assert.equal(state.ai.provider, "mock");
  assert.equal(state.videos[0].format, "short");
});

test("worker with mocked Gemini stores real script + provider meta", async () => {
  const store = resetStore([baseVideo({ stage: "script" })], { approvalMode: "script" });
  const providers = createProviders({
    env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: geminiFetch([], {
      title: "Index Funds, Finally Simple", hook: "Your bank is losing money.",
      script: "[0:00 HOOK] Your bank is losing money. Full real script here.",
      description: "Desc", tags: ["investing"],
    }),
  });
  const summary = await processQueue({ limit: 25, providers });
  assert.equal(summary.paused, 1);
  const video = store.videos[0];
  assert.match(video.scriptText, /Full real script/);
  assert.equal(video.scriptProvider, "gemini");
  assert.equal(video.scriptTokens, 300);
  assert.ok(store.activity.some((a) => /Real AI · Gemini/.test(a.message)));
});

test("request changes requeues regeneration with the note, capped", async () => {
  const store = resetStore([baseVideo({
    stage: "script", approvalStatus: "pending", scriptText: "Old script",
    scriptProvider: "mock",
  })], { approvalMode: "script" });
  store.jobs[0].status = "paused_approval";

  await portalRequestChanges(1, 1, "Make the hook punchier");
  const video = store.videos[0];
  assert.equal(video.approvalStatus, "changes_requested");
  assert.equal(video.changeNote, "Make the hook punchier");
  assert.equal(video.scriptRegenerations, 1);
  assert.equal(store.jobs[0].status, "queued");
  assert.equal(store.jobs[0].currentStage, "script");

  // Regeneration prompt carries the note and the old script.
  const prompt = buildScriptPrompt({ client, video });
  assert.match(prompt, /Make the hook punchier/);
  assert.match(prompt, /Old script/);

  await processQueue({ limit: 25 }); // regenerate -> pending again
  assert.equal(video.approvalStatus, "pending");
  assert.match(video.scriptText, /Make the hook punchier/);
  assert.equal(video.changeNote, "");

  video.scriptRegenerations = MAX_SCRIPT_REGENERATIONS;
  await assert.rejects(portalRequestChanges(1, 1, "again"), /regeneration limit/);
});

test("createVideo validates format; portal create is scoped to the creator", async () => {
  const store = resetStore([]);
  const video = await createVideo({ clientId: 1, title: "A Short idea", format: "short" });
  assert.equal(video.format, "short");
  await assert.rejects(
    createVideo({ clientId: 1, title: "Bad", format: "medium" }),
    /Unknown video format/,
  );
  const portalVideo = await portalCreateVideo(1, { title: "Creator long video", format: "long" });
  assert.equal(portalVideo.clientId, 1);
  assert.equal(portalVideo.format, "long");
  assert.equal(store.videos.length, 2);
});
