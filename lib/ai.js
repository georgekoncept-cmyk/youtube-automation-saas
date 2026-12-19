/**
 * Real AI for the idea + script stages (Gemini), with an honest mock
 * fallback when no key is configured.
 *
 * Provider selection is deliberately simple: Google Gemini API primary
 * (free tier via Google AI Studio — no card needed, workable from
 * Nigeria), mock when GEMINI_API_KEY is unset. Mock output is always
 * labeled "Mock" so nobody mistakes it for real AI. Other stages
 * (voiceover, images, video, editing, keywords, publish) stay mock
 * until their own milestones.
 *
 * The API key is only ever read from the environment, sent in the
 * x-goog-api-key header, and redacted from any error we surface.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
import { VIDEO_FORMATS, normalizeVideoFormat } from "./domain.js";

export { VIDEO_FORMATS, normalizeVideoFormat };
export const MAX_SCRIPT_REGENERATIONS = 3;

export function geminiModel(env = process.env) {
  return String(env.GEMINI_MODEL || "").trim() || DEFAULT_GEMINI_MODEL;
}

export function aiStatus(env = process.env) {
  const connected = Boolean(String(env.GEMINI_API_KEY || "").trim());
  return {
    provider: connected ? "gemini" : "mock",
    connected,
    model: connected ? geminiModel(env) : null,
    label: connected ? `Real AI · Gemini (${geminiModel(env)})` : "Mock (no GEMINI_API_KEY)",
    scriptStages: connected ? "real" : "mock",
    otherStages: "mock",
  };
}

function clean(value, max = 1000) {
  return String(value || "").trim().slice(0, max);
}

function contextLines({ client = {}, video = {} }) {
  const format = normalizeVideoFormat(video.format);
  const spec = VIDEO_FORMATS[format];
  return [
    `Channel: ${clean(client.channelName || client.name) || "the creator's channel"}`,
    `Niche: ${clean(client.niche) || "general"}`,
    `Voice/style: ${clean(client.voiceStyle) || "clear, friendly, plain English"}`,
    `Topics to avoid: ${clean(client.topicsToAvoid) || "none specified"}`,
    `Format: ${spec.label} (${spec.targetMinutes}, script ${spec.targetWords})`,
    `Topic/title seed: ${clean(video.title, 300) || "choose a strong topic in the niche"}`,
    video.keyword ? `Target keyword: ${clean(video.keyword, 200)}` : null,
    video.notes ? `Production notes: ${clean(video.notes, 500)}` : null,
  ].filter(Boolean);
}

export function buildIdeaPrompt(context) {
  const format = normalizeVideoFormat(context.video?.format);
  const formatRule = format === "short"
    ? "This is a YouTube Short: the hook must land in the first 3 seconds, one single idea, built for replays and shares."
    : "This is a long-form video: promise a clear payoff, structure for retention with open loops, and plan sections that each earn the next minute.";
  return [
    "You are a YouTube strategist for a faceless automation channel.",
    ...contextLines(context),
    formatRule,
    "Never promise guaranteed views, subscribers, income, or monetization.",
    'Reply with ONLY valid JSON: {"title": string, "titleOptions": [3 strings], "hook": string, "outline": [4-7 short strings], "keyword": string}',
    "The title must be specific and clickable without clickbait lies. The hook is the exact first line spoken.",
  ].join("\n");
}

export function buildScriptPrompt(context) {
  const { video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  const spec = VIDEO_FORMATS[format];
  const lines = [
    "You are a professional YouTube scriptwriter. Write the full spoken script, ready for voiceover.",
    ...contextLines(context),
    video.ideaTitle ? `Chosen title: ${clean(video.ideaTitle, 300)}` : null,
    video.hook ? `Opening hook to use or improve: ${clean(video.hook, 500)}` : null,
    Array.isArray(video.outline) && video.outline.length
      ? `Outline to follow: ${video.outline.map((item) => clean(item, 200)).join(" | ")}`
      : null,
    video.changeNote
      ? `The creator requested these changes to the previous script — apply them: ${clean(video.changeNote, 1000)}`
      : null,
    video.scriptText && video.changeNote
      ? `Previous script to revise:\n${clean(video.scriptText, 12000)}`
      : null,
    format === "short"
      ? `Structure: HOOK (first 3 seconds, pattern interrupt), BODY (one idea, fast cuts), CTA (one action). Total ${spec.targetWords} spoken words for ${spec.targetMinutes}. Short punchy sentences.`
      : `Structure: HOOK (0:00), INTRO with payoff promise, timestamped sections (e.g. [0:45] Section name), recap, CTA. Total ${spec.targetWords} spoken words for ${spec.targetMinutes}. Write for retention: open loops, concrete examples, no filler.`,
    "Never promise guaranteed views, subscribers, income, or monetization. Avoid topics listed above.",
    'Reply with ONLY valid JSON: {"title": string, "hook": string, "script": string, "description": string, "tags": [5-10 strings]}',
    "The script field contains the complete spoken script including section markers. Description is 2-3 sentences for YouTube.",
  ];
  return lines.filter(Boolean).join("\n");
}

function extractJson(text) {
  const raw = String(text || "").trim();
  const fenced = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("AI response was not valid JSON.");
  return JSON.parse(fenced.slice(start, end + 1));
}

export function parseIdeaOutput(text) {
  const data = extractJson(text);
  const title = clean(data.title, 300);
  if (!title) throw new Error("AI idea response had no title.");
  return {
    title,
    titleOptions: Array.isArray(data.titleOptions)
      ? data.titleOptions.map((t) => clean(t, 300)).filter(Boolean).slice(0, 5)
      : [title],
    hook: clean(data.hook, 1000),
    outline: Array.isArray(data.outline)
      ? data.outline.map((t) => clean(t, 300)).filter(Boolean).slice(0, 10)
      : [],
    keyword: clean(data.keyword, 200),
  };
}

export function parseScriptOutput(text) {
  const data = extractJson(text);
  const script = String(data.script || "").trim();
  if (!script) throw new Error("AI script response was empty.");
  return {
    title: clean(data.title, 300),
    hook: clean(data.hook, 1000),
    scriptText: script.slice(0, 30000),
    description: clean(data.description, 2000),
    tags: Array.isArray(data.tags)
      ? data.tags.map((t) => clean(t, 100)).filter(Boolean).slice(0, 15)
      : [],
  };
}

export function sanitizeAiError(error, env = process.env) {
  let message = error instanceof Error ? error.message : String(error || "AI request failed.");
  const key = String(env.GEMINI_API_KEY || "").trim();
  if (key) message = message.split(key).join("[redacted]");
  return message.replace(/\s+/g, " ").slice(0, 300);
}

/**
 * One Gemini generateContent REST call. Returns { text, tokens }.
 * Throws with a sanitized provider message on failure (the worker's
 * retry cap handles repeats; a 429 free-tier limit simply retries).
 */
export async function callGemini(prompt, { maxOutputTokens = 2048, fetchImpl = fetch, env = process.env } = {}) {
  const apiKey = String(env.GEMINI_API_KEY || "").trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured.");
  const model = geminiModel(env);
  const response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.8,
          maxOutputTokens,
          responseMimeType: "application/json",
        },
      }),
    },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || `HTTP ${response.status}`;
    throw new Error(sanitizeAiError(`Gemini request failed: ${detail}`, env));
  }
  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((part) => part.text || "")
    .join("")
    .trim();
  if (!text) {
    const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || "empty response";
    throw new Error(sanitizeAiError(`Gemini returned no text (${reason}).`, env));
  }
  const usage = data?.usageMetadata || {};
  return {
    text,
    model,
    tokens: Number(usage.totalTokenCount || 0) || null,
    inputTokens: Number(usage.promptTokenCount || 0) || null,
    outputTokens: Number(usage.candidatesTokenCount || 0) || null,
  };
}

function mockIdea(context) {
  const title = clean(context.video?.title, 300) || "Demo video idea";
  return {
    title,
    titleOptions: [title, `${title} — Explained Simply`, `What Nobody Tells You About ${title}`],
    hook: `Mock hook: in the next few minutes, ${title.toLowerCase()} becomes simple.`,
    outline: ["Hook", "The problem", "The framework", "Examples", "Recap and call to action"],
    keyword: clean(context.video?.keyword, 200) || "demo keyword",
  };
}

function mockScript(context) {
  const format = normalizeVideoFormat(context.video?.format);
  const title = clean(context.video?.ideaTitle || context.video?.title, 300) || "Demo video";
  const hook = clean(context.video?.hook, 500)
    || `Mock hook: here's what most people get wrong about ${title.toLowerCase()}.`;
  const note = context.video?.changeNote
    ? `\n\n[Mock revision applying creator note: ${clean(context.video.changeNote, 300)}]`
    : "";
  const scriptText = format === "short"
    ? `[HOOK 0:00] ${hook}\n\n[BODY] Mock script body — connect GEMINI_API_KEY for a real AI script. One clear idea, explained fast, with a concrete example.\n\n[CTA] Follow for part two.${note}`
    : `[0:00 HOOK] ${hook}\n\n[0:30 INTRO] Mock script — connect GEMINI_API_KEY for a real AI script. This placeholder shows where the full ${VIDEO_FORMATS.long.targetWords} script will appear for approval.\n\n[1:30 SECTION 1] The problem, explained with an example.\n\n[4:00 SECTION 2] The framework, step by step.\n\n[7:30 RECAP + CTA] Recap the key points and invite viewers to subscribe.${note}`;
  return {
    title,
    hook,
    scriptText,
    description: `Mock description for "${title}". Real AI description arrives with GEMINI_API_KEY.`,
    tags: ["demo", "mock"],
  };
}

/**
 * Generate the idea stage. Real Gemini when a key is set, labeled mock
 * otherwise. Returns { output, costUsd, provider, model, tokens, label }.
 * Free-tier Gemini cost is recorded as $0 with the token count kept, so
 * margin math stays honest if George later moves to a paid tier.
 */
export async function generateIdea(context, { fetchImpl = fetch, env = process.env } = {}) {
  if (!String(env.GEMINI_API_KEY || "").trim()) {
    return {
      output: mockIdea(context), costUsd: 0, provider: "mock", model: null,
      tokens: null, label: "Mock",
    };
  }
  const result = await callGemini(buildIdeaPrompt(context), {
    maxOutputTokens: 1024, fetchImpl, env,
  });
  return {
    output: parseIdeaOutput(result.text), costUsd: 0, provider: "gemini",
    model: result.model, tokens: result.tokens,
    label: `Real AI · Gemini (${result.model})`,
  };
}

export async function generateScript(context, { fetchImpl = fetch, env = process.env } = {}) {
  const format = normalizeVideoFormat(context.video?.format);
  if (!String(env.GEMINI_API_KEY || "").trim()) {
    return {
      output: mockScript(context), costUsd: 0, provider: "mock", model: null,
      tokens: null, label: "Mock",
    };
  }
  const result = await callGemini(buildScriptPrompt(context), {
    maxOutputTokens: VIDEO_FORMATS[format].maxOutputTokens, fetchImpl, env,
  });
  return {
    output: parseScriptOutput(result.text), costUsd: 0, provider: "gemini",
    model: result.model, tokens: result.tokens,
    label: `Real AI · Gemini (${result.model})`,
  };
}
