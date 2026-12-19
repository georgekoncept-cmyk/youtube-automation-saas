/**
 * Real AI for the idea + script stages (Gemini), with an honest mock
 * fallback when no key is configured.
 *
 * Provider selection is deliberately simple: Google Gemini API primary
 * (free tier via Google AI Studio — no card needed, workable from
 * Nigeria), mock when GEMINI_API_KEY is unset. Mock output is always
 * labeled "Mock" so nobody mistakes it for real AI. Idea, script,
 * keywords/captions (SEO package), and voiceover (Gemini TTS, see
 * lib/voiceover.js) are real when a key is set; scene images use free
 * Pexels stock photos when PEXELS_API_KEY is set (Gemini image models
 * have no free tier), video/editing/publish stay mock.
 * Captions are deterministic SRT built
 * locally from the approved script (estimated timings), so they never
 * depend on the model returning valid subtitle syntax.
 *
 * The API key is only ever read from the environment, sent in the
 * x-goog-api-key header, and redacted from any error we surface.
 */

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
import { VIDEO_FORMATS, isPlaceholderVideoTitle, normalizeVideoFormat, selectImageProvider } from "./domain.js";
import { mediaStorageStatus } from "./media-storage.js";
import { fetchWithTimeout } from "./fetch-timeout.js";

export { VIDEO_FORMATS, normalizeVideoFormat };
export const MAX_SCRIPT_REGENERATIONS = 3;

export function geminiModel(env = process.env) {
  return String(env.GEMINI_MODEL || "").trim() || DEFAULT_GEMINI_MODEL;
}

export function aiStatus(env = process.env) {
  const connected = Boolean(String(env.GEMINI_API_KEY || "").trim());
  const imageSelection = selectImageProvider(env);
  return {
    provider: connected ? "gemini" : "mock",
    connected,
    model: connected ? geminiModel(env) : null,
    label: connected ? `Real AI · Gemini (${geminiModel(env)})` : "Mock (no GEMINI_API_KEY)",
    scriptStages: connected ? "real" : "mock",
    keywordsStage: connected ? "real" : "mock",
    seoStage: connected ? "real" : "mock",
    voiceoverStage: connected ? "real" : "mock",
    // Scene images: free Pexels stock when PEXELS_API_KEY is set
    // (auto default — Gemini image models have no free tier, quota
    // limit 0), Gemini generation when IMAGE_PROVIDER=gemini or no
    // Pexels key, labeled mock placeholders otherwise.
    imagesStage: imageSelection.provider === "pexels" ? "stock"
      : imageSelection.provider === "gemini" ? "provider-ready" : "mock",
    imageProvider: imageSelection.provider,
    imageProviderRequested: imageSelection.requested,
    pexelsConfigured: imageSelection.pexelsConfigured,
    imageLabel: imageSelection.provider === "pexels" ? "Stock · Pexels"
      : imageSelection.provider === "gemini" ? "Real AI · Gemini images" : "Mock scene images",
    imageModel: imageSelection.provider === "gemini"
      ? String(env.GEMINI_IMAGE_MODEL || "").trim() || "gemini-3.1-flash-lite-image"
      : null,
    // Keep in sync with DEFAULT_GEMINI_TTS_MODEL in lib/voiceover.js
    // (not imported here to avoid a circular import).
    ttsModel: connected
      ? String(env.GEMINI_TTS_MODEL || "").trim() || "gemini-3.8-flash-lite-tts"
      : null,
    mediaStorage: mediaStorageStatus(env),
    // Editing assembles a real MP4 with bundled FFmpeg (Shorts in
    // serverless; long-form queued for the worker host). Video
    // generation and publish remain mock.
    editingStage: "ffmpeg",
    editingLabel: "FFmpeg MP4 (Shorts here, long-form on worker host)",
    otherStages: "mock",
  };
}

function clean(value, max = 1000) {
  return String(value || "").trim().slice(0, max);
}

function contextLines({ client = {}, video = {} }) {
  const format = normalizeVideoFormat(video.format);
  const spec = VIDEO_FORMATS[format];
  // Title/idea are optional: a placeholder title means the creator
  // gave neither and the idea stage must invent both from the niche.
  // A typed title is the creator's own and is kept exactly.
  const typedTitle = isPlaceholderVideoTitle(video.title) ? "" : clean(video.title, 300);
  const topicDirection = clean(video.topicDirection, 500);
  return [
    `Channel: ${clean(client.channelName || client.name) || "the creator's channel"}`,
    `Niche: ${clean(client.niche) || "general"}`,
    `Voice/style: ${clean(client.voiceStyle) || "clear, friendly, plain English"}`,
    `Topics to avoid: ${clean(client.topicsToAvoid) || "none specified"}`,
    `Format: ${spec.label} (${spec.targetMinutes}, script ${spec.targetWords})`,
    typedTitle
      ? `Creator-provided title (keep this exact title; build the idea around it): ${typedTitle}`
      : topicDirection
        ? `Topic direction from the creator (guidance only, not a title — invent the title yourself): ${topicDirection}`
        : "No title or idea provided: invent a fresh, specific video idea and title yourself from the channel niche, voice/style, and topics to avoid above.",
    typedTitle && topicDirection ? `Topic direction from the creator: ${topicDirection}` : null,
    video.keyword ? `Target keyword: ${clean(video.keyword, 200)}` : null,
    video.notes ? `Production notes: ${clean(video.notes, 500)}` : null,
  ].filter(Boolean);
}

export function buildIdeaPrompt(context) {
  const format = normalizeVideoFormat(context.video?.format);
  const formatRule = format === "short"
    ? "This is a YouTube Short: the hook must land in the first 3 seconds, one single idea, built for replays and shares."
    : "This is a long-form video: promise a clear payoff, structure for retention with open loops, and plan sections that each earn the next minute.";
  const recentTitles = (Array.isArray(context.recentTitles) ? context.recentTitles : [])
    .map((t) => clean(t, 300)).filter((t) => t && !isPlaceholderVideoTitle(t)).slice(0, 10);
  return [
    "You are a YouTube strategist for a faceless automation channel.",
    ...contextLines(context),
    recentTitles.length
      ? `Recent video titles on this channel — do NOT repeat or closely copy these topics or titles; pick a fresh angle: ${recentTitles.map((t) => `"${t}"`).join("; ")}`
      : null,
    formatRule,
    "Never promise guaranteed views, subscribers, income, or monetization.",
    'Reply with ONLY valid JSON: {"title": string, "titleOptions": [3 strings], "hook": string, "outline": [4-7 short strings], "keyword": string}',
    "The title must be specific and clickable without clickbait lies. The hook is the exact first line spoken.",
  ].filter(Boolean).join("\n");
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
  const response = await fetchWithTimeout(fetchImpl,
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
    { timeoutMs: Number(env.GEMINI_TIMEOUT_MS) || 30_000, label: `Gemini (${model}) request` },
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
  const video = context.video || {};
  const typedTitle = isPlaceholderVideoTitle(video.title) ? "" : clean(video.title, 300);
  const topicDirection = clean(video.topicDirection, 200);
  const niche = clean(context.client?.niche, 80) || "your niche";
  const recent = new Set((context.recentTitles || []).map((t) => clean(t, 300).toLowerCase()));
  // No title/idea from the creator: invent one from the direction or
  // niche, skipping anything the channel covered recently. Labeled
  // mock — real Gemini does this properly when a key is set.
  const candidates = topicDirection
    ? [`${topicDirection.replace(/\.$/, "")} — Explained Simply`,
       `What Nobody Tells You About ${topicDirection.replace(/\.$/, "")}`,
       `${topicDirection.replace(/\.$/, "")}: A Beginner's Guide`]
    : [`${niche} Basics Nobody Explains Clearly`,
       `5 ${niche} Mistakes Beginners Keep Making`,
       `How to Get Started With ${niche} (Step by Step)`,
       `What Nobody Tells You About ${niche}`];
  const invented = candidates.find((c) => !recent.has(c.toLowerCase())) || candidates[0];
  const title = typedTitle || invented;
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
  const title = clean(context.video?.ideaTitle, 300)
    || (isPlaceholderVideoTitle(context.video?.title) ? "" : clean(context.video?.title, 300))
    || "Demo video";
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

/* ---------------- keywords & captions (SEO package) ---------------- */

export const SEO_LIMITS = {
  titleMaxChars: 100,
  descriptionMaxChars: 5000,
  tagsMaxCount: 25,
  tagsMaxTotalChars: 500,
  thumbnailMaxWords: 4,
};

/** Estimated narration pace used for SRT caption timings. */
export const CAPTION_WORDS_PER_MINUTE = { long: 150, short: 160 };

function truncateAtWord(text, max) {
  const value = String(text || "").trim().replace(/\s+/g, " ");
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Enforce the YouTube title limit. Shorts keep their #Shorts marker:
 * the title body is truncated to make room for it, never the marker.
 */
export function enforceSeoTitle(title, format) {
  const isShort = normalizeVideoFormat(format) === "short";
  let value = String(title || "").trim().replace(/\s+/g, " ");
  if (!value) value = isShort ? "Untitled Short" : "Untitled video";
  if (isShort) {
    value = value.replace(/\s*#shorts\b/gi, "").trim();
    const suffix = " #Shorts";
    value = truncateAtWord(value, SEO_LIMITS.titleMaxChars - suffix.length) + suffix;
  } else {
    value = truncateAtWord(value, SEO_LIMITS.titleMaxChars);
  }
  return value;
}

/**
 * Enforce tag limits: deduped, no leading #, max 25 tags, and the
 * comma-joined total stays within YouTube's 500-character budget.
 */
export function enforceTags(tags) {
  const seen = new Set();
  const result = [];
  let total = 0;
  for (const raw of Array.isArray(tags) ? tags : []) {
    const tag = String(raw || "").trim().replace(/^#+/, "").replace(/\s+/g, " ").slice(0, 100);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    const added = (result.length ? 2 : 0) + tag.length; // ", " separator
    if (result.length >= SEO_LIMITS.tagsMaxCount) break;
    if (total + added > SEO_LIMITS.tagsMaxTotalChars) continue;
    seen.add(key);
    result.push(tag);
    total += added;
  }
  return result;
}

export function enforceThumbnailTexts(texts) {
  const result = (Array.isArray(texts) ? texts : [])
    .map((t) => String(t || "").trim().replace(/\s+/g, " ")
      .split(" ").filter(Boolean).slice(0, SEO_LIMITS.thumbnailMaxWords).join(" ").slice(0, 60))
    .filter(Boolean)
    .slice(0, 3);
  return result;
}

/** Chapter lines parsed from script section markers like [4:00 SECTION 2]. */
export function chaptersFromScript(scriptText) {
  const text = String(scriptText || "");
  const chapters = [];
  const marker = /\[(\d{1,2}:\d{2}(?::\d{2})?)\s*([^\]]*)\]([^[]*)/g;
  for (const match of text.matchAll(marker)) {
    let label = match[2].trim()
      .replace(/^(HOOK|INTRO|BODY|CTA|RECAP(\s*\+\s*CTA)?|SECTION\s*\d*)\b\s*[-–—:]?\s*/i, "")
      .trim();
    if (!label || label === "+ CTA") {
      // Generic marker: name the chapter from the first spoken words.
      const spoken = match[3].trim().replace(/\s+/g, " ");
      label = spoken.split(/[.!?]/)[0].split(" ").slice(0, 7).join(" ").trim();
    }
    chapters.push(`${match[1]} ${label || "Intro"}`);
  }
  if (chapters.length && !chapters[0].startsWith("0:00")) chapters.unshift("0:00 Intro");
  return [...new Set(chapters)].slice(0, 20);
}

function withChapters(description, context) {
  const format = normalizeVideoFormat(context.video?.format);
  let value = String(description || "").trim().slice(0, SEO_LIMITS.descriptionMaxChars);
  if (format !== "long") return value;
  if (/\b0:00\b/.test(value)) return value;
  const chapters = chaptersFromScript(context.video?.scriptText);
  if (chapters.length < 2) return value;
  const block = `\n\nChapters:\n${chapters.join("\n")}`;
  return (value.slice(0, SEO_LIMITS.descriptionMaxChars - block.length) + block).trim();
}

export function buildSeoPrompt(context) {
  const { video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  const lines = [
    "You are a YouTube SEO specialist. Build the complete publish package for this video from its script.",
    ...contextLines(context),
    video.ideaTitle ? `Working title: ${clean(video.ideaTitle, 300)}` : null,
    video.hook ? `Hook: ${clean(video.hook, 500)}` : null,
    Array.isArray(video.outline) && video.outline.length
      ? `Outline: ${video.outline.map((item) => clean(item, 200)).join(" | ")}`
      : null,
    `Approved script:\n${clean(video.scriptText, 12000)}`,
    format === "short"
      ? "This is a YouTube Short (vertical, 45-60 seconds). The seoTitle MUST end with #Shorts and stay under 100 characters including it. Description is short: 2-4 lines, hook first, one CTA, then 3-5 hashtags including #Shorts. Tags must be Shorts/vertical-aware (include shorts-related tags)."
      : "This is a long-form video. seoTitle: keyword front-loaded, under 100 characters. Description: 2 hook lines first, then a short summary, then Chapters with timestamps taken from the script section markers (start 0:00), then one CTA (subscribe / watch next), then 3-5 hashtags at the end.",
    "Tags: 15-25 tags mixing broad niche terms and specific long-tail phrases from the script; comma-joined total under 500 characters; no # symbols in tags.",
    "pinnedComment: one engaging question for viewers, under 300 characters, no links.",
    "thumbnailTexts: exactly 3 options, each at most 4 words, big readable words that complement (not repeat) the title.",
    "Never promise guaranteed views, subscribers, income, or monetization. No clickbait lies — the title must match the script.",
    'Reply with ONLY valid JSON: {"seoTitle": string, "description": string, "tags": [15-25 strings], "pinnedComment": string, "thumbnailTexts": [3 strings]}',
  ];
  return lines.filter(Boolean).join("\n");
}

export function parseSeoOutput(text, context = {}) {
  const data = extractJson(text);
  const format = normalizeVideoFormat(context.video?.format);
  const seoTitle = enforceSeoTitle(data.seoTitle || data.title, format);
  const description = withChapters(data.description, context);
  if (!description) throw new Error("AI SEO response had no description.");
  return {
    seoTitle,
    description,
    tags: enforceTags(data.tags),
    pinnedComment: clean(data.pinnedComment, 1000),
    thumbnailTexts: enforceThumbnailTexts(data.thumbnailTexts),
  };
}

/**
 * Spoken text only: strip section markers ([0:00 HOOK], [BODY]),
 * markdown headings, and standalone stage labels so captions read as
 * narration, not production notes.
 */
export function extractSpokenText(scriptText) {
  return String(scriptText || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/^#{1,6}\s+.*$/gm, " ")
    .replace(/^\s*(HOOK|INTRO|BODY|CTA|RECAP|SECTION\s*\d*)\s*[:\-–—]\s*/gim, "")
    .replace(/^\s*(HOOK|INTRO|BODY|CTA|RECAP|SECTION\s*\d*)\s*$/gim, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatSrtTimestamp(seconds) {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

/**
 * SRT captions derived from the script with estimated timings:
 * ~150 wpm long-form, ~160 wpm Shorts. Cues hold at most 8 words and
 * each cue's duration is its word count at that pace (min 1s), laid
 * end to end from 0. These are estimates for upload/editing — real
 * voiceover timing will differ slightly.
 */
export function buildSrtCaptions(scriptText, format) {
  const pace = CAPTION_WORDS_PER_MINUTE[normalizeVideoFormat(format)];
  const spoken = extractSpokenText(scriptText);
  const words = spoken ? spoken.split(" ") : [];
  if (!words.length) return "";
  const cues = [];
  let current = [];
  const flush = () => { if (current.length) { cues.push(current); current = []; } };
  for (const word of words) {
    current.push(word);
    const endsSentence = /[.!?…]["')\]]?$/.test(word);
    if (current.length >= 8 || (endsSentence && current.length >= 4)) flush();
  }
  flush();
  let cursor = 0;
  return cues.map((cueWords, i) => {
    const duration = Math.max(1, (cueWords.length / pace) * 60);
    const start = cursor;
    cursor += duration;
    return `${i + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(cursor)}\n${cueWords.join(" ")}`;
  }).join("\n\n") + "\n";
}

function mockSeo(context) {
  const { client = {}, video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  const title = clean(video.ideaTitle, 300)
    || (isPlaceholderVideoTitle(video.title) ? "" : clean(video.title, 300))
    || "Demo video";
  const keyword = clean(video.keyword, 100) || clean(client.niche, 100) || "youtube tips";
  const hook = clean(video.hook, 300) || `Mock hook for ${title}.`;
  const chapters = format === "long" ? chaptersFromScript(video.scriptText) : [];
  const description = [
    `Mock SEO package — connect GEMINI_API_KEY for real AI keywords & captions.`,
    hook,
    format === "short"
      ? "Watch to the end and follow for part two.\n\n#Shorts #mock"
      : `In this video: ${title}. Subscribe for more ${clean(client.niche, 80) || "videos"} every week.`
        + (chapters.length >= 2 ? `\n\nChapters:\n${chapters.join("\n")}` : "")
        + "\n\n#mock #demo",
  ].join("\n\n");
  const seedWords = `${keyword} ${title} ${clean(client.niche, 80)}`
    .toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2);
  const tags = enforceTags([
    keyword, title.toLowerCase(), clean(client.niche, 60).toLowerCase(),
    format === "short" ? "youtube shorts" : "youtube tutorial",
    format === "short" ? "shorts" : "how to",
    ...seedWords,
    "beginner guide", "explained simply", "step by step", "tips and tricks",
    "mock demo", "automation demo",
  ]);
  return {
    seoTitle: enforceSeoTitle(title, format),
    description: description.slice(0, SEO_LIMITS.descriptionMaxChars),
    tags,
    pinnedComment: "Mock pinned comment: what should we cover next? Tell us below.",
    thumbnailTexts: enforceThumbnailTexts([
      truncateAtWord(title, 24), "Watch This First", "Nobody Tells You",
    ]),
  };
}

/**
 * Generate the keywords & captions SEO package. Real Gemini when a key
 * is set AND an approved script exists; honestly labeled mock otherwise
 * (no key, or the video reached this stage without a script). Captions
 * are always the deterministic SRT built from the script when present.
 */
export async function generateSeo(context, { fetchImpl = fetch, env = process.env } = {}) {
  const format = normalizeVideoFormat(context.video?.format);
  const scriptText = String(context.video?.scriptText || "").trim();
  const captionsText = buildSrtCaptions(
    scriptText || "Mock captions. Connect the AI key to generate real captions.",
    format,
  );
  if (!String(env.GEMINI_API_KEY || "").trim() || !scriptText) {
    return {
      output: { ...mockSeo(context), captionsText },
      costUsd: 0, provider: "mock", model: null, tokens: null, label: "Mock",
    };
  }
  const result = await callGemini(buildSeoPrompt(context), {
    maxOutputTokens: format === "short" ? 1024 : 2048, fetchImpl, env,
  });
  return {
    output: { ...parseSeoOutput(result.text, context), captionsText },
    costUsd: 0, provider: "gemini", model: result.model, tokens: result.tokens,
    label: `Real AI · Gemini (${result.model})`,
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
