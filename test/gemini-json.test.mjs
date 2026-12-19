import test from "node:test";
import assert from "node:assert/strict";

delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.GEMINI_API_KEY;

const {
  extractJson, extractGeminiText, generateIdea, parseIdeaOutput,
} = await import("../lib/ai.js");
const { demoStore, ensureDemoJobs, getState, retryVideoJob } = await import("../lib/db.js");

const client = { name: "George", channelName: "WTG", niche: "Faceless", voiceStyle: "Clear" };
const video = { id: 1, clientId: 1, title: "Untitled — generating idea…", format: "long", stage: "idea" };
const idea = {
  title: "5 Money Habits Nobody Teaches You",
  titleOptions: ["5 Money Habits Nobody Teaches You"],
  hook: "Your salary is not the problem.",
  outline: ["Hook", "Habit one", "Recap"],
  keyword: "money habits",
};

function geminiResponse(parts, extra = {}) {
  return {
    ok: true,
    json: async () => ({
      candidates: [{ content: { parts }, finishReason: extra.finishReason || "STOP" }],
      usageMetadata: {
        promptTokenCount: 100, candidatesTokenCount: 200,
        thoughtsTokenCount: extra.thoughts || 0, totalTokenCount: 300,
      },
    }),
  };
}

test("extractJson: fenced, preamble/postamble, trailing commas, control chars", () => {
  assert.deepEqual(extractJson("```json\n" + JSON.stringify(idea) + "\n```"), idea);
  assert.deepEqual(
    extractJson(`Here is the idea you asked for:\n${JSON.stringify(idea)}\nHope that helps!`),
    idea,
  );
  assert.equal(extractJson('{"title":"x","outline":["a","b",],}').title, "x");
  assert.equal(extractJson('{"title":"line one\nline two"}').title, "line one\nline two");
  // Braces inside strings must not break balancing.
  assert.equal(extractJson('pre {"title":"use {curly} braces"} post').title, "use {curly} braces");
});

test("extractJson: truncated / prose-only throws with sanitized excerpt", () => {
  assert.throws(
    () => extractJson('{"title":"Half an idea","outline":["Hook","'),
    /not valid JSON\. Response began: \{"title":"Half an idea"/,
  );
  assert.throws(
    () => extractJson("I need more information about the channel first."),
    /not valid JSON\. Response began: I need more information/,
  );
  assert.throws(() => extractJson(""), /\(empty response\)/);
});

test("extractGeminiText: thought parts excluded, answer parts joined", () => {
  const { text, finishReason } = extractGeminiText({
    candidates: [{
      finishReason: "STOP",
      content: { parts: [
        { text: "Thinking about niches {not json}", thought: true },
        { text: '{"title":"Split ' },
        { text: 'across parts"}' },
      ] },
    }],
    usageMetadata: { thoughtsTokenCount: 900 },
  });
  assert.equal(text, '{"title":"Split across parts"}');
  assert.equal(finishReason, "STOP");
  assert.equal(parseIdeaOutput(text).title, "Split across parts");
});

test("generateIdea: schema + thinkingLevel low + 4096 budget sent for gemini-3.8-flash", async () => {
  const calls = [];
  const result = await generateIdea({ client, video }, {
    env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      return geminiResponse([
        { text: "reasoning prose", thought: true },
        { text: JSON.stringify(idea) },
      ], { thoughts: 1200 });
    },
  });
  assert.equal(result.output.title, idea.title);
  assert.equal(calls.length, 1);
  const cfg = calls[0].generationConfig;
  assert.equal(cfg.responseMimeType, "application/json");
  assert.equal(cfg.maxOutputTokens, 4096);
  assert.deepEqual(cfg.thinkingConfig, { thinkingLevel: "low" });
  assert.equal(cfg.responseJsonSchema.type, "object");
  assert.ok(cfg.responseJsonSchema.required.includes("title"));
});

test("generateIdea: MAX_TOKENS/no-text first attempt retries bigger + stricter and succeeds", async () => {
  const calls = [];
  const result = await generateIdea({ client, video }, {
    env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      // Live failure shape: thinking consumed the budget, no answer text.
      if (calls.length === 1) return geminiResponse([], { finishReason: "MAX_TOKENS", thoughts: 4096 });
      return geminiResponse([{ text: "```json\n" + JSON.stringify(idea) + "\n```" }]);
    },
  });
  assert.equal(result.output.title, idea.title);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].generationConfig.maxOutputTokens, 8192);
  assert.equal(calls[1].generationConfig.temperature, 0.2);
  assert.match(calls[1].contents[0].parts[0].text, /ONLY the JSON object/);
});

test("generateIdea: unparseable first attempt retries and succeeds; double failure keeps excerpt", async () => {
  let n = 0;
  const ok = await generateIdea({ client, video }, {
    env: { GEMINI_API_KEY: "test-key" },
    fetchImpl: async () => {
      n += 1;
      return n === 1
        ? geminiResponse([{ text: "Sure! Let me think about this channel..." }])
        : geminiResponse([{ text: JSON.stringify(idea) }]);
    },
  });
  assert.equal(ok.output.title, idea.title);
  assert.equal(n, 2);

  await assert.rejects(
    generateIdea({ client, video }, {
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: async () => geminiResponse([{ text: "still not json, sorry" }]),
    }),
    /not valid JSON\. Response began: still not json, sorry/,
  );
});

test("retryVideoJob: failed job requeues with attempts reset (demo)", async () => {
  const now = new Date().toISOString();
  globalThis.__ytDemoStore = {
    clients: [{
      id: 1, name: "George", channelName: "WTG", niche: "Faceless",
      emailVerifiedAt: now, plan: "growth", status: "active", quota: 8, createdAt: now,
    }],
    videos: [{
      id: 7, clientId: 1, title: "Untitled — generating idea…", format: "long",
      stage: "idea", approvalStatus: "not_needed", createdAt: now,
    }],
    jobs: [{
      id: 1, videoId: 7, currentStage: "idea", status: "failed", attempts: 3,
      lastError: "AI response was not valid JSON.", costUsd: 0, updatedAt: now,
    }],
    activity: [], nextClientId: 2, nextVideoId: 8, nextJobId: 2, nextActivityId: 1,
  };
  ensureDemoJobs(demoStore());
  const result = await retryVideoJob(7);
  assert.equal(result.jobStatus, "queued");
  const state = await getState();
  const v = state.videos.find((item) => item.id === 7);
  assert.equal(v.jobStatus, "queued");
  assert.equal(v.jobAttempts, 0);
  assert.equal(v.jobError, null);
});
