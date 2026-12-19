import { callGemini, sanitizeAiError } from "./ai.js";
import { normalizeVideoFormat, normalizeVisualStyle, VISUAL_STYLES } from "./domain.js";
import { mediaStorageConfig, uploadMedia } from "./media-storage.js";

/**
 * Images stage: scene breakdown from the approved script, one image
 * per scene (16:9 long-form, 9:16 Shorts).
 *
 * Provider reality (verified against Google's official Gemini docs /
 * AI Developers forum, 2026-12-19): Gemini image models
 * (gemini-3.1-flash-lite-image "Nano Banana 2 Lite" is the cheapest
 * current one) have NO free tier — free-tier quota is limit 0 and
 * calls fail 429 until the AI Studio project is on a paid tier.
 * So this stage is provider-ready: with GEMINI_API_KEY it attempts
 * real generation, and on a free-tier-quota-0 response it falls back
 * to clearly labeled mock placeholder scenes instead of failing the
 * job. Scene prompts still come from the (free) Gemini text model
 * when a key is set. Enable billing on the Gemini project and the
 * same code produces real images with no changes.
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
    "You are a visual director for a faceless YouTube channel. For each script scene, write ONE concrete image prompt (subject, setting, action, mood) that visualizes the idea without showing text.",
    `Channel niche: ${clean(client.niche, 200) || "general"}. Video title: ${clean(video.ideaTitle || video.title, 300)}.`,
    "Keep one consistent cast of generic (non-famous) characters/props and palette across scenes so the video feels like one film.",
    "Never include copyrighted characters, celebrities, brand logos, or any text/words in the image.",
    ...scenes.map((s) => `Scene ${s.index + 1} (${s.title}): ${clean(s.text, 500)}`),
    `Reply with ONLY valid JSON: {"prompts": [${scenes.length} strings, one per scene in order]}`,
  ].join("\n");
}

function mockScenePrompts(scenes) {
  return scenes.map((s) => `A visual metaphor for this moment: ${clean(s.text, 240)}`);
}

async function scenePrompts(context, scenes, { fetchImpl, env }) {
  if (!String(env.GEMINI_API_KEY || "").trim()) {
    return { prompts: mockScenePrompts(scenes), promptProvider: "mock", tokens: null };
  }
  try {
    const result = await callGemini(buildScenePromptsPrompt({ ...context, scenes }), {
      maxOutputTokens: 2048, fetchImpl, env,
    });
    const fenced = result.text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const data = JSON.parse(fenced.slice(fenced.indexOf("{"), fenced.lastIndexOf("}") + 1));
    const prompts = Array.isArray(data.prompts) ? data.prompts.map((p) => clean(p, 600)) : [];
    if (prompts.length < scenes.length || prompts.some((p) => !p)) throw new Error("incomplete prompts");
    return { prompts: prompts.slice(0, scenes.length), promptProvider: "gemini", tokens: result.tokens };
  } catch {
    // Prompt refinement is best-effort; deterministic prompts still work.
    return { prompts: mockScenePrompts(scenes), promptProvider: "mock", tokens: null };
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
  const response = await fetchImpl(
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
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message || `HTTP ${response.status}`;
    throw new Error(sanitizeAiError(`Gemini image request failed: ${detail}`, env));
  }
  return { ...parseGeminiImageResponse(data), model };
}

/**
 * Generate all scene images for a video. Real Gemini images when the
 * project has image quota (paid tier); labeled mock placeholders when
 * no key, or when the free-tier quota-0 wall is hit (fallbackReason
 * explains). Other provider errors throw for the worker retry cap.
 */
export async function generateImages(context, { fetchImpl = fetch, env = process.env } = {}) {
  const { client = {}, video = {} } = context;
  const format = normalizeVideoFormat(video.format);
  // Prefer the approved script; fall back to outline/hook/title so
  // videos moved to Images manually still get scene placeholders
  // instead of a hard failure.
  const script = String(video.scriptText || "").trim()
    || [video.hook, ...(Array.isArray(video.outline) ? video.outline : []),
        video.ideaTitle || video.title].filter(Boolean).join(".\n\n");
  if (!script) throw new Error("Images need a script, outline, or title first.");
  const scenes = splitScenes(script, format);
  if (!scenes.length) throw new Error("Could not split the script into scenes.");
  const { prompts, promptProvider, tokens } = await scenePrompts(context, scenes, { fetchImpl, env });
  const fullPrompts = scenes.map((scene, i) =>
    buildScenePrompt({ scene, client, video, visualPrompt: prompts[i] }));
  const visualStyle = normalizeVisualStyle(client.visualStyle);
  const hasKey = Boolean(String(env.GEMINI_API_KEY || "").trim());

  const mockResult = (fallbackReason) => ({
    provider: "mock",
    model: null,
    label: "Mock",
    costUsd: 0,
    tokens,
    promptProvider,
    visualStyle,
    fallbackReason: fallbackReason || null,
    images: scenes.map((scene, i) => {
      const bytes = mockSceneSvg({ scene, format, title: video.ideaTitle || video.title });
      return {
        index: scene.index, title: scene.title, prompt: fullPrompts[i],
        provider: "mock", model: null, mimeType: "image/svg+xml",
        bytes, ...imageDimensions(bytes),
      };
    }),
  });

  if (!hasKey) return mockResult("No GEMINI_API_KEY configured.");

  const images = [];
  for (let i = 0; i < scenes.length; i += 1) {
    let generated;
    try {
      generated = await generateSceneImage(fullPrompts[i], { format, fetchImpl, env });
    } catch (error) {
      if (isFreeTierImageQuotaError(error.message)) {
        return mockResult(
          "Gemini image generation has no free tier (quota limit 0). "
          + "Enable billing on the Google AI Studio project to generate real images; "
          + "scene prompts above are ready.",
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
    provider: "gemini",
    model: geminiImageModel(env),
    label: "Real AI · Gemini",
    // Paid-tier per-image pricing varies by model/size; recorded as 0
    // until George enables billing and confirms the rate.
    costUsd: 0,
    tokens,
    promptProvider,
    visualStyle,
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
    bytes: img.bytes.length, ...extra,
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
