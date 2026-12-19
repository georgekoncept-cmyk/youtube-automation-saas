import { callGeminiJson, extractJson, sanitizeAiError } from "./ai.js";
import { isPlaceholderVideoTitle, normalizeVideoFormat, normalizeVisualStyle, selectImageProvider, VISUAL_STYLES } from "./domain.js";
import { mediaStorageConfig, uploadMedia } from "./media-storage.js";
import { fetchWithTimeout } from "./fetch-timeout.js";

/**
 * Images stage: scene breakdown from the approved script, one image
 * per scene (16:9 long-form, 9:16 Shorts).
 *
 * Providers (IMAGE_PROVIDER=auto|pexels|gemini|mock, default auto):
 * free Pexels stock photos first when PEXELS_API_KEY is set, because
 * Gemini image models have NO free tier (verified against Google's
 * official Gemini docs / AI Developers forum, 2026-12-19: free-tier
 * quota is limit 0, calls fail 429 until billing is enabled).
 * IMAGE_PROVIDER=gemini forces Gemini generation (paid tier); a
 * quota-0 response falls back to Pexels when a key is set, else to
 * clearly labeled mock placeholders. Scene prompts and stock search
 * queries still come from the (free) Gemini text model when a key is
 * set. Pexels attribution (photographer + photo page) is stored per
 * scene and shown in the gallery per the Pexels API guidelines.
 */

export const DEFAULT_GEMINI_IMAGE_MODEL = "gemini-3.1-flash-lite-image";
export const MAX_DB_IMAGE_BYTES = 4 * 1024 * 1024;

export function geminiImageModel(env = process.env) {
  return String(env.GEMINI_IMAGE_MODEL || "").trim() || DEFAULT_GEMINI_IMAGE_MODEL;
}

export function sceneCountRange(format) {
  return normalizeVideoFormat(format) === "short" ? { min: 3, max: 5 } : { min: 6, max: 10 };
}

function clean(value, max = 1000) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Strip script markers/markdown, keep spoken text. */
export function stripScriptMarkers(script) {
  return String(script || "")
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]\s*[^\n]*/g, "\n")
    .replace(/^\s*(HOOK|INTRO|BODY|CTA|OUTRO|RECAP)\b[:\-]?\s*/gim, "")
    .replace(/[#*_>`]/g, "")
    .trim();
}

/**
 * Deterministic scene split: section-marker blocks first, then
 * paragraphs, then sentence groups — merged/split into the target
 * scene count for the format. Returns [{ index, title, text }].
 */
export function splitScenes(script, format = "long") {
  const { min, max } = sceneCountRange(format);
  const raw = String(script || "").trim();
  let blocks = [];
  if (/\[\d{1,2}:\d{2}/.test(raw)) {
    blocks = raw.split(/(?=\[\d{1,2}:\d{2})/).map((b) => b.trim()).filter(Boolean)
      .map((b) => {
        const m = b.match(/^\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*([^\n]*)\n?([\s\S]*)$/);
        return m
          ? { title: clean(m[2], 120) || `Scene`, text: stripScriptMarkers(m[3]) }
          : { title: "", text: stripScriptMarkers(b) };
      }).filter((b) => b.text);
  }
  if (blocks.length < min) {
    const paras = stripScriptMarkers(raw).split(/\n{2,}|\n/)
      .map((p) => p.trim()).filter((p) => p.split(/\s+/).length >= 4);
    if (paras.length > blocks.length) blocks = paras.map((text) => ({ title: "", text }));
  }
  if (!blocks.length) {
    const text = stripScriptMarkers(raw);
    if (text) blocks = [{ title: "", text }];
  }
  if (!blocks.length) return [];

  // Merge down to max, then split the longest blocks up to min.
  while (blocks.length > max) {
    let shortest = 0;
    for (let i = 1; i < blocks.length - 1; i += 1) {
      if (blocks[i].text.length + blocks[i + 1].text.length
        < blocks[shortest].text.length + blocks[shortest + 1].text.length) shortest = i;
    }
    blocks.splice(shortest, 2, {
      title: blocks[shortest].title || blocks[shortest + 1].title,
      text: `${blocks[shortest].text} ${blocks[shortest + 1].text}`.trim(),
    });
  }
  while (blocks.length < min) {
    let longest = -1;
    for (let i = 0; i < blocks.length; i += 1) {
      const sentences = blocks[i].text.match(/[^.!?]+[.!?]+/g) || [];
      if (sentences.length >= 2 && (longest < 0 || blocks[i].text.length > blocks[longest].text.length)) longest = i;
    }
    if (longest < 0) break;
    const sentences = blocks[longest].text.match(/[^.!?]+[.!?]+/g).map((s) => s.trim());
    const half = Math.ceil(sentences.length / 2);
    blocks.splice(longest, 1,
      { title: blocks[longest].title, text: sentences.slice(0, half).join(" ") },
      { title: "", text: sentences.slice(half).join(" ") });
  }
  return blocks.map((b, index) => ({
    index,
    title: b.title || `Scene ${index + 1}`,
    text: clean(b.text, 2000),
  }));
}

const SAFETY_RULES = "No text, words, letters, numbers, logos, or watermarks in the image. "
  + "No copyrighted characters, celebrities, or real identifiable people. "
  + "Family-friendly, safe for advertisers. One clear focal subject, strong composition with negative space.";

export function buildScenePrompt({ scene, client = {}, video = {}, visualPrompt = "" }) {
  const format = normalizeVideoFormat(video.format);
  const style = VISUAL_STYLES[normalizeVisualStyle(client.visualStyle)];
  const aspect = format === "short" ? "vertical 9:16 composition" : "widescreen 16:9 composition";
  const subject = clean(visualPrompt, 600)
    || `A visual metaphor for: ${clean(scene.text, 300)}`;
  return [
    subject,
    `Style: ${style.prompt}. Consistent visual identity for the channel "${clean(client.channelName || client.name, 120) || "the channel"}" (${clean(client.niche, 120) || "general"} niche), same color palette and lighting across every scene.`,
    aspect + ".",
    SAFETY_RULES,
    client.topicsToAvoid ? `Avoid depicting: ${clean(client.topicsToAvoid, 300)}.` : null,
  ].filter(Boolean).join(" ");
}

export function buildScenePromptsPrompt({ scenes, client = {}, video = {} }) {
  return [
    "You are a visual director for a faceless YouTube channel. For each script scene, write ONE concrete image prompt (subject, setting, action, mood) that visualizes the idea without showing text, plus ONE short stock-photo search query (2-5 concrete searchable words, e.g. \"person checking bank app\") for finding a matching real photo.",
    `Channel niche: ${clean(client.niche, 200) || "general"}. Video title: ${clean(video.ideaTitle || (isPlaceholderVideoTitle(video.title) ? "" : video.title), 300)}.`,
    "Keep one consistent cast of generic (non-famous) characters/props and palette across scenes so the video feels like one film.",
    "Never include copyrighted characters, celebrities, brand logos, or any text/words in the image.",
    ...scenes.map((s) => `Scene ${s.index + 1} (${s.title}): ${clean(s.text, 500)}`),
    `Reply with ONLY valid JSON: {"prompts": [${scenes.length} strings, one per scene in order], "queries": [${scenes.length} short stock search queries, one per scene in order]}`,
  ].join("\n");
}

function mockScenePrompts(scenes) {
  return scenes.map((s) => `A visual metaphor for this moment: ${clean(s.text, 240)}`);
}

async function scenePrompts(context, scenes, { fetchImpl, env, deadlineAt = null }) {
  if (!String(env.GEMINI_API_KEY || "").trim()) {
    return { prompts: mockScenePrompts(scenes), queries: [], promptProvider: "mock", tokens: null };
  }
  try {
    const result = await callGeminiJson(buildScenePromptsPrompt({ ...context, scenes }), {
      // Budget includes Gemini 3.x thinking tokens, not just the JSON.
      maxOutputTokens: 6144, fetchImpl, env, deadlineAt,
      responseSchema: {
        type: "object",
        properties: {
          prompts: { type: "array", items: { type: "string" } },
          queries: { type: "array", items: { type: "string" } },
        },
        required: ["prompts", "queries"],
        additionalProperties: false,
      },
      parse: (text) => extractJson(text, env),
    });
    const data = result.output;
    const prompts = Array.isArray(data.prompts) ? data.prompts.map((p) => clean(p, 600)) : [];
    if (prompts.length < scenes.length || prompts.some((p) => !p)) throw new Error("incomplete prompts");
    const queries = Array.isArray(data.queries)
      ? data.queries.map((q) => clean(q, 120)).slice(0, scenes.length) : [];
    return { prompts: prompts.slice(0, scenes.length), queries, promptProvider: "gemini", tokens: result.tokens };
  } catch {
    // Prompt refinement is best-effort; deterministic prompts still work.
    return { prompts: mockScenePrompts(scenes), queries: [], promptProvider: "mock", tokens: null };
  }
}

/** Placeholder scene image (SVG) for mock mode — honest, labeled. */
export function mockSceneSvg({ scene, format = "long", title = "" }) {
  const short = normalizeVideoFormat(format) === "short";
  const w = short ? 720 : 1280;
  const h = short ? 1280 : 720;
  const hue = (scene.index * 47 + 210) % 360;
  const esc = (t) => String(t).replace(/[<>&"]/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0" stop-color="hsl(${hue},65%,32%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360},70%,18%)"/>`
    + `</linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/>`
    + `<circle cx="${w * 0.72}" cy="${h * 0.3}" r="${Math.min(w, h) * 0.22}" fill="hsla(${(hue + 120) % 360},80%,65%,0.55)"/>`
    + `<rect x="${w * 0.08}" y="${h * 0.68}" width="${w * 0.5}" height="${h * 0.05}" rx="12" fill="rgba(255,255,255,0.75)"/>`
    + `<rect x="${w * 0.08}" y="${h * 0.76}" width="${w * 0.36}" height="${h * 0.035}" rx="10" fill="rgba(255,255,255,0.45)"/>`
    + `<text x="${w * 0.08}" y="${h * 0.16}" font-family="sans-serif" font-size="${Math.round(Math.min(w, h) * 0.055)}" font-weight="bold" fill="rgba(255,255,255,0.92)">Mock scene ${scene.index + 1}</text>`
    + `<text x="${w * 0.08}" y="${h * 0.16 + Math.round(Math.min(w, h) * 0.07)}" font-family="sans-serif" font-size="${Math.round(Math.min(w, h) * 0.032)}" fill="rgba(255,255,255,0.75)">${esc(clean(title, 60))}</text>`
    + `</svg>`;
  return Buffer.from(svg, "utf8");
}

/** Dimensions from PNG/JPEG/WebP headers when present. */
export function imageDimensions(buffer, mimeType = "") {
  try {
    if (buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buffer.length) {
        if (buffer[i] !== 0xff) break;
        const marker = buffer[i + 1];
        const length = buffer.readUInt16BE(i + 2);
        if ([0xc0, 0xc1, 0xc2].includes(marker)) {
          return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
        }
        i += 2 + length;
      }
    }
    const svg = buffer.subarray(0, 512).toString("utf8");
    const m = svg.match(/width="(\d+)"\s+height="(\d+)"/);
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  } catch { /* dimensions are best-effort */ }
  return { width: null, height: null };
}

export function parseGeminiImageResponse(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  for (const part of parts) {
    const inline = part.inlineData || part.inline_data;
    if (inline?.data) {
      return {
        bytes: Buffer.from(inline.data, "base64"),
        mimeType: inline.mimeType || inline.mime_type || "image/png",
      };
    }
  }
  const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || "no image part";
  throw new Error(`Gemini returned no image (${reason}).`);
}

export function isFreeTierImageQuotaError(message) {
  return /limit:\s*0|free_tier|free tier/i.test(String(message || ""));
}

export async function generateSceneImage(prompt, { format = "long", fetchImpl = fetch, env = process.env } = {}) {
  const apiKey = String(env.GEMINI_API_KEY || "").trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is not configured.");
  const model = geminiImageModel(env);
  const aspectRatio = normalizeVideoFormat(format) === "short" ? "9:16" : "16:9";
  const response = await fetchWithTimeout(fetchImpl,
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ["IMAGE"],
          imageConfig: { aspectRatio },
        },
      }),
    },
    { timeoutMs: Number(env.GEMINI_TIMEOUT_MS) || 45_000, label: `Gemini image (${model}) request` },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || `HTTP ${response.status}`;
    throw new Error(sanitizeAiError(`Gemini image request failed: ${detail}`, env));
  }
  return { ...parseGeminiImageResponse(data), model };
}

/* ---------------- Pexels stock provider ---------------- */

/**
 * Pexels API (verified against https://www.pexels.com/api/documentation/
 * 2026-12-19): GET https://api.pexels.com/v1/search?query=... with the
 * raw API key in the Authorization header (no Bearer prefix);
 * orientation=landscape|portrait|square; per_page max 80. Free limits:
 * 200 requests/hour and 20,000/month; image CDN downloads do not need
 * the key. Guidelines: show a prominent link to Pexels and credit the
 * photographer with a link to the photo page when possible — the
 * gallery does both from the attribution stored per scene.
 */
export const PEXELS_SEARCH_URL = "https://api.pexels.com/v1/search";
export const MAX_PEXELS_IMAGE_BYTES = 8 * 1024 * 1024;

const QUERY_STOPWORDS = new Set((
  "the a an and or of to in on for with without at by from as is are was were be been "
  + "this that these those it its you your yours we our they their he she his her "
  + "visual metaphor moment scene image photo picture showing shows show one two "
  + "cinematic photorealistic illustration animation style lighting composition "
  + "generic character cast consistent palette mood "
  + "hook intro body cta outro recap section part"
).split(" "));

function queryKeywords(text, max = 5) {
  const words = String(text || "").toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/)
    .map((w) => w.trim()).filter((w) => w.length >= 3 && !QUERY_STOPWORDS.has(w));
  return [...new Set(words)].slice(0, max);
}

/**
 * Stock search query for a scene: the Gemini text model's suggested
 * query when available, else deterministic keywords from the visual
 * prompt / scene title / scene text.
 */
export function deriveStockQuery({ scene = {}, visualPrompt = "", aiQuery = "", client = {}, video = {} } = {}) {
  const fromAi = queryKeywords(aiQuery, 6);
  if (fromAi.length >= 2) return fromAi.join(" ");
  const fromPrompt = queryKeywords(`${visualPrompt} ${scene.title || ""}`, 5);
  if (fromPrompt.length >= 2) return fromPrompt.join(" ");
  const fromText = queryKeywords(scene.text, 5);
  if (fromText.length) return fromText.join(" ");
  const fallback = queryKeywords(`${client.niche || ""} ${video.ideaTitle || video.title || ""}`, 5);
  return fallback.join(" ") || "business workspace";
}

/** Progressively broader queries for scenes with no usable results. */
export function broadenStockQueries(query, { client = {}, video = {} } = {}) {
  const words = queryKeywords(query, 6);
  const candidates = [
    words.join(" "),
    words.slice(0, 3).join(" "),
    words.slice(0, 2).join(" "),
    queryKeywords(client.niche, 4).join(" "),
    queryKeywords(video.ideaTitle || video.title, 4).join(" "),
  ];
  return [...new Set(candidates.filter((q) => q && q.split(" ").length >= 1))].slice(0, 4);
}

export async function searchPexelsPhotos(query, { format = "long", perPage = 20, fetchImpl = fetch, env = process.env } = {}) {
  const apiKey = String(env.PEXELS_API_KEY || "").trim();
  if (!apiKey) throw new Error("PEXELS_API_KEY is not configured.");
  const orientation = normalizeVideoFormat(format) === "short" ? "portrait" : "landscape";
  const url = `${PEXELS_SEARCH_URL}?query=${encodeURIComponent(query)}`
    + `&orientation=${orientation}&per_page=${Math.min(80, Math.max(1, perPage))}`;
  const response = await fetchWithTimeout(fetchImpl, url, { headers: { Authorization: apiKey } },
    { timeoutMs: 15_000, label: "Pexels search" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error || data?.message || `HTTP ${response.status}`;
    const message = sanitizeAiError(`Pexels search failed: ${detail}`, env)
      .split(apiKey).join("[redacted]");
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return Array.isArray(data.photos) ? data.photos : [];
}

/** Rank candidates: orientation fit, resolution, alt-text relevance. */
export function scorePexelsPhoto(photo, query, format = "long") {
  const short = normalizeVideoFormat(format) === "short";
  const width = Number(photo?.width) || 0;
  const height = Number(photo?.height) || 0;
  if (!width || !height || !photo?.src) return -Infinity;
  let score = 0;
  if (short ? height > width : width > height) score += 40;
  const targetW = short ? 1080 : 1920;
  const targetH = short ? 1920 : 1080;
  score += Math.min(30, (Math.min(width / targetW, 1) + Math.min(height / targetH, 1)) * 15);
  const alt = String(photo.alt || "").toLowerCase();
  for (const word of queryKeywords(query, 6)) if (alt.includes(word)) score += 6;
  return score;
}

export function pickPexelsPhoto(photos, { query = "", format = "long", usedIds = new Set() } = {}) {
  return [...(photos || [])]
    .filter((photo) => photo && !usedIds.has(photo.id))
    .sort((a, b) => scorePexelsPhoto(b, query, format) - scorePexelsPhoto(a, query, format))[0] || null;
}

const PEXELS_SIZE_ORDER = {
  long: ["large2x", "large", "landscape", "original", "medium"],
  short: ["portrait", "large2x", "large", "original", "medium"],
};

/**
 * Download the chosen photo at a capped size (large2x/portrait first,
 * stepping down if a file exceeds the byte cap). CDN downloads need
 * no API key and do not count against the API rate limit.
 */
export async function downloadPexelsPhoto(photo, { format = "long", fetchImpl = fetch } = {}) {
  const order = PEXELS_SIZE_ORDER[normalizeVideoFormat(format)];
  let lastError = null;
  for (const size of order) {
    const url = photo?.src?.[size];
    if (!url) continue;
    try {
      const response = await fetchWithTimeout(fetchImpl, url, {},
        { timeoutMs: 20_000, label: "Pexels photo download" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const declared = Number(response.headers?.get?.("content-length")) || 0;
      if (declared > MAX_PEXELS_IMAGE_BYTES) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length) throw new Error("empty download");
      if (bytes.length > MAX_PEXELS_IMAGE_BYTES) continue;
      const contentType = String(response.headers?.get?.("content-type") || "").split(";")[0].trim();
      const mimeType = contentType.startsWith("image/") ? contentType
        : (/\.png(\?|$)/i.test(url) ? "image/png" : "image/jpeg");
      return { bytes, mimeType, size };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Pexels photo download failed${lastError ? `: ${lastError.message}` : ""}.`);
}

function mockSceneImage(scene, i, { format, video, fullPrompts }) {
  const bytes = mockSceneSvg({ scene, format, title: video.ideaTitle || video.title });
  return {
    index: scene.index, title: scene.title, prompt: fullPrompts[i],
    provider: "mock", model: null, mimeType: "image/svg+xml",
    bytes, ...imageDimensions(bytes),
  };
}

/**
 * Stock visuals per scene. Per-scene fallback: broaden the query when
 * a search returns nothing unused, then a labeled mock placeholder
 * for that scene only. Auth/rate-limit errors throw so the worker
 * retry cap (and George) see the real problem instead of silent mocks.
 */
async function generatePexelsImages(context, { scenes, prompts, queries, fullPrompts, fetchImpl, env }) {
  const { client = {}, video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  const usedIds = new Set();
  const images = [];
  let mockScenes = 0;
  for (let i = 0; i < scenes.length; i += 1) {
    const scene = scenes[i];
    const baseQuery = deriveStockQuery({
      scene, visualPrompt: prompts[i], aiQuery: queries?.[i], client, video,
    });
    let placed = null;
    for (const query of broadenStockQueries(baseQuery, { client, video })) {
      const photos = await searchPexelsPhotos(query, { format, fetchImpl, env });
      // Try candidates in rank order until one downloads cleanly.
      const ranked = [...photos]
        .filter((photo) => photo && !usedIds.has(photo.id))
        .sort((a, b) => scorePexelsPhoto(b, query, format) - scorePexelsPhoto(a, query, format));
      for (const photo of ranked.slice(0, 3)) {
        try {
          const downloaded = await downloadPexelsPhoto(photo, { format, fetchImpl });
          usedIds.add(photo.id);
          const dims = imageDimensions(downloaded.bytes, downloaded.mimeType);
          placed = {
            index: scene.index, title: scene.title, prompt: fullPrompts[i],
            provider: "pexels", model: null, mimeType: downloaded.mimeType,
            bytes: downloaded.bytes,
            width: dims.width || photo.width || null,
            height: dims.height || photo.height || null,
            stockQuery: query,
            pexelsId: photo.id ?? null,
            photographer: clean(photo.photographer, 200) || null,
            photographerUrl: clean(photo.photographer_url, 500) || null,
            pexelsUrl: clean(photo.url, 500) || null,
            alt: clean(photo.alt, 300) || null,
          };
          break;
        } catch { /* try the next candidate */ }
      }
      if (placed) break;
    }
    if (!placed) {
      mockScenes += 1;
      placed = mockSceneImage(scene, i, { format, video, fullPrompts });
    }
    images.push(placed);
  }
  return { images, mockScenes };
}

/**
 * Generate all scene images for a video.
 *
 * Provider order (IMAGE_PROVIDER, default auto): Pexels stock first
 * when PEXELS_API_KEY is set (free; Gemini image generation has no
 * free tier), Gemini generation when explicitly chosen or no Pexels
 * key (a quota-0 response then falls back to Pexels if available,
 * else labeled mock), mock placeholders when nothing is configured.
 * Per-scene stock misses become labeled mock scenes; other provider
 * errors throw for the worker retry cap.
 */
export async function generateImages(context, { fetchImpl = fetch, env = process.env, deadlineAt = null } = {}) {
  const { client = {}, video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  // Prefer the approved script; fall back to outline/hook/title so
  // videos moved to Images manually still get scene visuals instead
  // of a hard failure.
  const script = String(video.scriptText || "").trim()
    || [video.hook, ...(Array.isArray(video.outline) ? video.outline : []),
        video.ideaTitle || video.title].filter(Boolean).join(".\n\n");
  if (!script) throw new Error("Images need a script, outline, or title first.");
  const scenes = splitScenes(script, format);
  if (!scenes.length) throw new Error("Could not split the script into scenes.");
  const { prompts, queries, promptProvider, tokens } = await scenePrompts(context, scenes, { fetchImpl, env, deadlineAt });
  const fullPrompts = scenes.map((scene, i) =>
    buildScenePrompt({ scene, client, video, visualPrompt: prompts[i] }));
  const visualStyle = normalizeVisualStyle(client.visualStyle);
  const selection = selectImageProvider(env);
  const base = { costUsd: 0, tokens, promptProvider, visualStyle };

  const mockResult = (fallbackReason) => ({
    ...base,
    provider: "mock",
    model: null,
    label: "Mock",
    fallbackReason: fallbackReason || null,
    images: scenes.map((scene, i) => mockSceneImage(scene, i, { format, video, fullPrompts })),
  });

  const pexelsResult = async (note) => {
    const { images, mockScenes } = await generatePexelsImages(context, {
      scenes, prompts, queries, fullPrompts, fetchImpl, env,
    });
    if (mockScenes === scenes.length) {
      return mockResult(
        "Pexels returned no usable stock photos for these scenes, so labeled mock placeholders were used. "
        + "Scene prompts are saved; re-run the stage to retry.",
      );
    }
    return {
      ...base,
      provider: "pexels",
      model: null,
      label: "Stock · Pexels",
      fallbackReason: [
        note || null,
        mockScenes ? `${mockScenes} scene(s) had no usable Pexels stock photo and use labeled mock placeholders.` : null,
      ].filter(Boolean).join(" ") || null,
      images,
    };
  };

  if (selection.provider === "mock") {
    return mockResult(selection.requested === "mock"
      ? "IMAGE_PROVIDER=mock — labeled mock scene placeholders."
      : "No GEMINI_API_KEY or PEXELS_API_KEY configured. Add a free Pexels key (pexels.com/api) for real stock scene photos.");
  }
  if (selection.provider === "pexels") return pexelsResult(null);

  // Gemini generation (explicit, or auto with no Pexels key).
  const images = [];
  for (let i = 0; i < scenes.length; i += 1) {
    let generated;
    try {
      generated = await generateSceneImage(fullPrompts[i], { format, fetchImpl, env });
    } catch (error) {
      if (isFreeTierImageQuotaError(error.message)) {
        if (selection.pexelsConfigured) {
          return pexelsResult(
            "Gemini image generation has no free tier (quota limit 0), so free Pexels stock photos were used instead.",
          );
        }
        return mockResult(
          "Gemini image generation has no free tier (quota limit 0). "
          + "Add a free PEXELS_API_KEY (pexels.com/api) for real stock scene photos, "
          + "or enable billing on the Google AI Studio project; scene prompts above are ready.",
        );
      }
      throw error;
    }
    images.push({
      index: scenes[i].index, title: scenes[i].title, prompt: fullPrompts[i],
      provider: "gemini", model: generated.model, mimeType: generated.mimeType,
      bytes: generated.bytes, ...imageDimensions(generated.bytes, generated.mimeType),
    });
  }
  return {
    ...base,
    provider: "gemini",
    model: geminiImageModel(env),
    label: "Real AI · Gemini",
    // Paid-tier per-image pricing varies by model/size; recorded as 0
    // until George enables billing and confirms the rate.
    fallbackReason: null,
    images,
  };
}

const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg" };

/**
 * Persist scene images: private Supabase bucket when configured,
 * else base64 in the DB only when the total is small (mock SVGs and
 * Shorts), else an honest storage-not-connected failure.
 * Returns metadata array safe to store in videos.images (data field
 * present only in the DB-fallback case; publicVideo strips it).
 */
export async function storeImages({ clientId, videoId, images }, { fetchImpl = fetch, env = process.env } = {}) {
  const totalBytes = images.reduce((sum, img) => sum + img.bytes.length, 0);
  const meta = (img, extra) => ({
    index: img.index, title: img.title, prompt: img.prompt,
    provider: img.provider, model: img.model, mimeType: img.mimeType,
    width: img.width ?? null, height: img.height ?? null,
    bytes: img.bytes.length,
    // Pexels attribution (API guidelines: credit the photographer and
    // link the photo page) — null for generated/mock scenes.
    stockQuery: img.stockQuery || null,
    pexelsId: img.pexelsId ?? null,
    photographer: img.photographer || null,
    photographerUrl: img.photographerUrl || null,
    pexelsUrl: img.pexelsUrl || null,
    alt: img.alt || null,
    ...extra,
  });
  if (mediaStorageConfig(env).configured) {
    const stored = [];
    for (const img of images) {
      const ext = EXTENSIONS[img.mimeType] || "png";
      const path = `clients/${clientId}/videos/${videoId}/scene-${img.index + 1}.${ext}`;
      await uploadMedia(path, img.bytes, { contentType: img.mimeType, fetchImpl, env });
      stored.push(meta(img, { storage: "supabase", path, data: null }));
    }
    return stored;
  }
  if (totalBytes > MAX_DB_IMAGE_BYTES) {
    throw new Error(
      "Media storage is not connected, so scene images cannot be stored. "
      + "Add SUPABASE_SERVICE_ROLE_KEY in Vercel (Supabase → Settings → API) and redeploy.",
    );
  }
  return images.map((img) => meta(img, {
    storage: "database", path: null, data: img.bytes.toString("base64"),
  }));
}
