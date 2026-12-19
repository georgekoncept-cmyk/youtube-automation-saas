import test from "node:test";
import assert from "node:assert/strict";

import { normalizeVisualStyle } from "../lib/domain.js";
import {
  buildScenePrompt, generateImages, imageDimensions, isFreeTierImageQuotaError,
  mockSceneSvg, parseGeminiImageResponse, splitScenes, storeImages,
} from "../lib/images.js";
import { createProviders, processQueue } from "../lib/worker.js";
import { demoStore, ensureDemoJobs, getVideoImage, publicVideo, setThumbnailImage } from "../lib/db.js";
import { handleVideoImageRequest } from "../lib/image-media.js";

const LONG_SCRIPT = [
  "[0:00] Hook", "Most people lose money without noticing it at all. Here is the leak nobody talks about today.",
  "[0:45] The problem", "Subscriptions quietly renew every single month. Small charges add up to a serious yearly total.",
  "[2:00] The audit", "List every recurring charge on one page. Circle anything you have not used in thirty days.",
  "[3:30] The fix", "Cancel the unused services first. Then renegotiate the ones you actually keep and value.",
  "[5:00] Automation", "Move savings on payday automatically. Pay yourself first before spending starts each month.",
  "[6:30] Examples", "One viewer saved four hundred dollars yearly. Another found three duplicate streaming plans hiding.",
  "[8:00] Recap", "Audit, cancel, automate, review quarterly. That simple loop keeps the leak closed for good.",
].join("\n");
const SHORT_SCRIPT = "Stop paying for apps you forgot. Check your subscriptions right now today. "
  + "Cancel one unused plan this week. Move that money to savings automatically. Future you says thanks.";

const context = (format = "long") => ({
  client: {
    channelName: "Demo Money Lab", niche: "personal finance",
    visualStyle: "illustration", topicsToAvoid: "crypto speculation",
  },
  video: {
    id: 99, clientId: 1, title: "Subscription Leak", ideaTitle: "The Subscription Leak",
    format, scriptText: format === "short" ? SHORT_SCRIPT : LONG_SCRIPT,
  },
});

test("visual styles: defaults, aliases, unknown rejected", () => {
  assert.equal(normalizeVisualStyle(""), "cinematic");
  assert.equal(normalizeVisualStyle("3D animation"), "animation3d");
  assert.equal(normalizeVisualStyle("Photo"), "photo");
  assert.throws(() => normalizeVisualStyle("watercolor"), /Unknown visual style/);
});

test("scene split: long 6-10 with section titles, short 3-5", () => {
  const long = splitScenes(LONG_SCRIPT, "long");
  assert.ok(long.length >= 6 && long.length <= 10, `long scenes ${long.length}`);
  assert.equal(long[0].title, "Hook");
  assert.ok(long.every((s, i) => s.index === i && s.text.length > 10));
  const short = splitScenes(SHORT_SCRIPT, "short");
  assert.ok(short.length >= 3 && short.length <= 5, `short scenes ${short.length}`);
  assert.deepEqual(splitScenes("", "long"), []);
});

test("scene prompt: style, aspect, safety rules, topics to avoid", () => {
  const scenes = splitScenes(SHORT_SCRIPT, "short");
  const prompt = buildScenePrompt({
    scene: scenes[0], client: context("short").client, video: context("short").video,
    visualPrompt: "A phone showing a generic subscription list on a desk",
  });
  assert.match(prompt, /digital illustration/);
  assert.match(prompt, /9:16/);
  assert.match(prompt, /No text, words, letters/);
  assert.match(prompt, /No copyrighted characters/);
  assert.match(prompt, /crypto speculation/);
  const longPrompt = buildScenePrompt({
    scene: splitScenes(LONG_SCRIPT, "long")[0],
    client: { visualStyle: "cinematic" }, video: { format: "long" },
  });
  assert.match(longPrompt, /cinematic film still/);
  assert.match(longPrompt, /16:9/);
});

test("mock mode: labeled placeholder SVGs at format aspect, prompts saved", async () => {
  const result = await generateImages(context("short"), { env: {} });
  assert.equal(result.provider, "mock");
  assert.equal(result.label, "Mock");
  assert.match(result.fallbackReason, /No GEMINI_API_KEY/);
  assert.ok(result.images.length >= 3);
  for (const img of result.images) {
    assert.equal(img.mimeType, "image/svg+xml");
    assert.equal(img.width, 720);
    assert.equal(img.height, 1280);
    assert.match(img.prompt, /No text/);
  }
  const svg = mockSceneSvg({ scene: { index: 0 }, format: "long", title: "T" });
  assert.deepEqual(imageDimensions(svg), { width: 1280, height: 720 });
});

function fakePng(width = 64, height = 36) {
  const buf = Buffer.alloc(64);
  buf.writeUInt32BE(0x89504e47, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test("gemini image: request shape, aspect, inlineData parsing, dimensions", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const body = JSON.parse(options.body);
    if (body.generationConfig?.responseMimeType === "application/json") {
      // scene-prompt text call
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ prompts: ["a", "b", "c", "d", "e"] }) }] } }],
          usageMetadata: { totalTokenCount: 42 },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: fakePng().toString("base64") } }] } }],
      }),
    };
  };
  const result = await generateImages(context("short"), {
    fetchImpl, env: { GEMINI_API_KEY: "test-key" },
  });
  assert.equal(result.provider, "gemini");
  assert.equal(result.promptProvider, "gemini");
  assert.equal(result.images[0].width, 64);
  const imageCalls = calls.filter((c) => c.url.includes("flash-lite-image"));
  assert.ok(imageCalls.length >= 3);
  const body = JSON.parse(imageCalls[0].options.body);
  assert.deepEqual(body.generationConfig.responseModalities, ["IMAGE"]);
  assert.equal(body.generationConfig.imageConfig.aspectRatio, "9:16");
  assert.equal(imageCalls[0].options.headers["x-goog-api-key"], "test-key");
  assert.throws(() => parseGeminiImageResponse({ candidates: [{ finishReason: "SAFETY" }] }), /no image/);
});

test("free-tier quota 0: honest mock fallback, not a job failure", async () => {
  assert.ok(isFreeTierImageQuotaError("Quota exceeded ... limit: 0"));
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.generationConfig?.responseMimeType === "application/json") {
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ prompts: ["a", "b", "c", "d", "e"] }) }] } }],
        }),
      };
    }
    return {
      ok: false, status: 429,
      json: async () => ({ error: { message: "Quota exceeded for metric generate_content_free_tier_requests, limit: 0" } }),
    };
  };
  const result = await generateImages(context("short"), {
    fetchImpl, env: { GEMINI_API_KEY: "test-key" },
  });
  assert.equal(result.provider, "mock");
  assert.match(result.fallbackReason, /no free tier/);
  assert.ok(result.images.every((img) => img.provider === "mock"));
});

test("storage: supabase upload paths, DB fallback, honest failure when large", async () => {
  const images = [{
    index: 0, title: "Hook", prompt: "p", provider: "gemini", model: "m",
    mimeType: "image/png", width: 64, height: 36, bytes: fakePng(),
  }];
  const uploads = [];
  const fetchImpl = async (url, options = {}) => {
    uploads.push({ url, method: options.method || "GET" });
    return { ok: true, status: 200, json: async () => ({ public: false }) };
  };
  const stored = await storeImages(
    { clientId: 7, videoId: 9, images },
    { fetchImpl, env: { SUPABASE_SERVICE_ROLE_KEY: "svc", SUPABASE_URL: "https://x.supabase.co" } },
  );
  assert.equal(stored[0].storage, "supabase");
  assert.equal(stored[0].path, "clients/7/videos/9/scene-1.png");
  assert.equal(stored[0].data, null);
  assert.ok(uploads.some((u) => u.url.includes("/storage/v1/object/media/clients/7/videos/9/scene-1.png")));

  const dbStored = await storeImages({ clientId: 7, videoId: 9, images }, { env: {} });
  assert.equal(dbStored[0].storage, "database");
  assert.ok(dbStored[0].data.length > 0);

  const big = [{ ...images[0], bytes: Buffer.alloc(5 * 1024 * 1024) }];
  await assert.rejects(
    () => storeImages({ clientId: 7, videoId: 9, images: big }, { env: {} }),
    /Media storage is not connected/,
  );
});

test("worker demo: images stage stores gallery, thumbnail selectable, base64 stripped", async () => {
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.clientId === 1);
  video.stage = "images";
  video.approvalStatus = "approved";
  video.format = "short";
  video.scriptText = SHORT_SCRIPT;
  const job = store.jobs.find((j) => j.videoId === video.id);
  job.status = "queued"; job.currentStage = "images"; job.attempts = 0;
  const summary = await processQueue({ limit: 1, providers: createProviders({ env: {} }) });
  assert.equal(summary.advanced, 1);
  assert.equal(video.stage, "video");
  assert.equal(video.imagesProvider, "mock");
  assert.ok(video.images.length >= 3);
  assert.equal(video.thumbnailImageIndex, 0);
  const pub = publicVideo(video);
  assert.ok(pub.images.every((img) => !("data" in img) && !("path" in img) && img.url.includes("/image/")));
  await setThumbnailImage(video.id, 1, { clientId: 1 });
  assert.equal(video.thumbnailImageIndex, 1);
  await assert.rejects(() => setThumbnailImage(video.id, 99, { clientId: 1 }), /not found/);
  const record = await getVideoImage(video.id, 0, { clientId: 1 });
  assert.ok(record.image.data);
  assert.equal(await getVideoImage(video.id, 0, { clientId: 2 }), null);
});

test("media route: auth required, owner/admin only, download header", async () => {
  const store = ensureDemoJobs(demoStore());
  const video = store.videos.find((v) => v.images?.length);
  assert.ok(video, "previous test populated images");
  const unauth = await handleVideoImageRequest(new Request("http://x/api/media/1/image/0"), video.id, 0);
  assert.equal(unauth.status, 401);
  process.env.ADMIN_PASSWORD = "test-admin";
  process.env.AUTH_SECRET = "test-secret";
  const { createSessionToken } = await import("../lib/auth.js");
  const cookie = `yt_admin_session=${createSessionToken()}`;
  const ok = await handleVideoImageRequest(
    new Request(`http://x/api/media/${video.id}/image/0?download=1`, { headers: { cookie } }),
    video.id, 0,
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/svg+xml");
  assert.match(ok.headers.get("content-disposition"), /attachment/);
  const missing = await handleVideoImageRequest(
    new Request("http://x/", { headers: { cookie } }), video.id, 99,
  );
  assert.equal(missing.status, 404);
});
