import test from "node:test";
import assert from "node:assert/strict";

import { selectImageProvider, normalizeImageProvider } from "../lib/domain.js";
import { aiStatus } from "../lib/ai.js";
import {
  broadenStockQueries, deriveStockQuery, downloadPexelsPhoto, generateImages,
  pickPexelsPhoto, searchPexelsPhotos, storeImages,
} from "../lib/images.js";
import { publicVideo } from "../lib/db.js";

const SHORT_SCRIPT = "Stop paying for apps you forgot. Check your subscriptions right now today. "
  + "Cancel one unused plan this week. Move that money to savings automatically. Future you says thanks.";

const context = (format = "short") => ({
  client: {
    channelName: "Demo Money Lab", niche: "personal finance",
    visualStyle: "photo", topicsToAvoid: "crypto speculation",
  },
  video: {
    id: 99, clientId: 1, title: "Subscription Leak", ideaTitle: "The Subscription Leak",
    format, scriptText: SHORT_SCRIPT,
  },
});

function fakeJpeg(width = 800, height = 1200) {
  const buf = Buffer.alloc(32);
  buf[0] = 0xff; buf[1] = 0xd8; buf[2] = 0xff; buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

function photo(id, { width = 1600, height = 2400, alt = "person checking bank app" } = {}) {
  const base = `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg`;
  return {
    id, width, height, alt,
    url: `https://www.pexels.com/photo/test-photo-${id}/`,
    photographer: `Photographer ${id}`,
    photographer_url: `https://www.pexels.com/@photographer-${id}`,
    src: {
      original: base,
      large2x: `${base}?auto=compress&cs=tinysrgb&dpr=2&h=650&w=940`,
      large: `${base}?auto=compress&cs=tinysrgb&h=650&w=940`,
      medium: `${base}?auto=compress&cs=tinysrgb&h=350`,
      portrait: `${base}?auto=compress&cs=tinysrgb&fit=crop&h=1200&w=800`,
      landscape: `${base}?auto=compress&cs=tinysrgb&fit=crop&h=627&w=1200`,
    },
  };
}

function downloadResponse(bytes = fakeJpeg()) {
  return {
    ok: true, status: 200,
    headers: { get: (name) => (name === "content-type" ? "image/jpeg" : String(bytes.length)) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

test("provider selection: auto prefers Pexels, explicit modes honored", () => {
  assert.equal(normalizeImageProvider("PEXELS"), "pexels");
  assert.equal(normalizeImageProvider("bogus"), "auto");
  assert.equal(selectImageProvider({}).provider, "mock");
  assert.equal(selectImageProvider({ GEMINI_API_KEY: "g" }).provider, "gemini");
  assert.equal(selectImageProvider({ PEXELS_API_KEY: "p" }).provider, "pexels");
  // Auto with both keys: Pexels first (Gemini images have no free tier).
  assert.equal(selectImageProvider({ PEXELS_API_KEY: "p", GEMINI_API_KEY: "g" }).provider, "pexels");
  assert.equal(selectImageProvider({ IMAGE_PROVIDER: "gemini", PEXELS_API_KEY: "p", GEMINI_API_KEY: "g" }).provider, "gemini");
  assert.equal(selectImageProvider({ IMAGE_PROVIDER: "pexels", GEMINI_API_KEY: "g" }).provider, "mock");
  assert.equal(selectImageProvider({ IMAGE_PROVIDER: "mock", PEXELS_API_KEY: "p" }).provider, "mock");
  const status = aiStatus({ PEXELS_API_KEY: "secret-pexels" });
  assert.equal(status.imagesStage, "stock");
  assert.equal(status.imageProvider, "pexels");
  assert.equal(status.imageLabel, "Stock · Pexels");
  assert.ok(!JSON.stringify(status).includes("secret-pexels"));
});

test("stock query derivation and broadening", () => {
  assert.equal(
    deriveStockQuery({ aiQuery: "Person checking bank app on phone", scene: { text: "x" } }),
    "person checking bank app phone",
  );
  const derived = deriveStockQuery({
    visualPrompt: "A visual metaphor for a leaking wallet on a kitchen table",
    scene: { title: "Hook", text: "Money leaks quietly" },
  });
  assert.match(derived, /leaking wallet kitchen table/);
  const broadened = broadenStockQueries("person checking bank app phone", {
    client: { niche: "personal finance" }, video: { title: "Subscription Leak" },
  });
  assert.equal(broadened[0], "person checking bank app phone");
  assert.ok(broadened.includes("person checking bank"));
  assert.ok(broadened.includes("personal finance"));
  assert.ok(broadened.length <= 4);
});

test("pexels search: endpoint, raw Authorization header, orientation; pick dedupes", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ photos: [photo(1), photo(2)] }) };
  };
  const photos = await searchPexelsPhotos("bank app", {
    format: "short", fetchImpl, env: { PEXELS_API_KEY: "pexels-key" },
  });
  assert.equal(photos.length, 2);
  assert.match(calls[0].url, /^https:\/\/api\.pexels\.com\/v1\/search\?query=bank%20app&orientation=portrait&per_page=20$/);
  assert.equal(calls[0].options.headers.Authorization, "pexels-key");

  const used = new Set([1]);
  assert.equal(pickPexelsPhoto(photos, { query: "bank app", format: "short", usedIds: used }).id, 2);
  // Landscape photo scores below portrait for Shorts.
  const mixed = [photo(3, { width: 2400, height: 1600 }), photo(4)];
  assert.equal(pickPexelsPhoto(mixed, { query: "bank", format: "short" }).id, 4);
  assert.equal(pickPexelsPhoto(mixed, { query: "bank", format: "long" }).id, 3);
});

test("pexels download: portrait size for Shorts, large2x for long, mime/dimensions", async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return downloadResponse(); };
  const short = await downloadPexelsPhoto(photo(7), { format: "short", fetchImpl });
  assert.equal(short.size, "portrait");
  assert.equal(short.mimeType, "image/jpeg");
  const long = await downloadPexelsPhoto(photo(7), { format: "long", fetchImpl });
  assert.equal(long.size, "large2x");
  assert.ok(urls.every((u) => u.startsWith("https://images.pexels.com/")));
});

test("generateImages auto: Pexels stock, Gemini queries, attribution, no repeats, no Gemini image call", async () => {
  const calls = [];
  let nextId = 100;
  const fetchImpl = async (url, options = {}) => {
    calls.push(url);
    if (url.includes("generativelanguage.googleapis.com")) {
      const body = JSON.parse(options.body);
      assert.equal(body.generationConfig.responseMimeType, "application/json");
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify({
            prompts: ["phone with subscription list", "hand cancelling plan", "coins into savings jar"],
            queries: ["person checking bank app", "cancelling subscription phone", "saving money jar"],
          }) }] } }],
          usageMetadata: { totalTokenCount: 55 },
        }),
      };
    }
    if (url.startsWith("https://api.pexels.com/v1/search")) {
      assert.equal(options.headers.Authorization, "pexels-key");
      assert.match(url, /orientation=portrait/);
      // Same top photo every time: dedupe must move to the next one.
      return { ok: true, json: async () => ({ photos: [photo(1), photo(nextId++), photo(nextId++)] }) };
    }
    return downloadResponse();
  };
  const result = await generateImages(context("short"), {
    fetchImpl, env: { GEMINI_API_KEY: "gemini-key", PEXELS_API_KEY: "pexels-key" },
  });
  assert.equal(result.provider, "pexels");
  assert.equal(result.label, "Stock · Pexels");
  assert.equal(result.fallbackReason, null);
  assert.equal(result.images.length, 3);
  assert.equal(new Set(result.images.map((img) => img.pexelsId)).size, 3);
  for (const img of result.images) {
    assert.equal(img.provider, "pexels");
    assert.equal(img.mimeType, "image/jpeg");
    assert.equal(img.width, 800);
    assert.equal(img.height, 1200);
    assert.match(img.photographer, /^Photographer \d+$/);
    assert.match(img.pexelsUrl, /^https:\/\/www\.pexels\.com\/photo\//);
    assert.ok(img.stockQuery);
  }
  assert.ok(!calls.some((u) => u.includes("flash-lite-image")), "no Gemini image generation in auto mode");

  // Attribution survives storage metadata + public payload (no base64/path).
  const stored = await storeImages(
    { clientId: 1, videoId: 99, images: result.images }, { env: {} },
  );
  assert.equal(stored[0].photographer, result.images[0].photographer);
  assert.equal(stored[0].pexelsUrl, result.images[0].pexelsUrl);
  const pub = publicVideo({ id: 99, images: stored });
  assert.equal(pub.images[0].photographer, result.images[0].photographer);
  assert.ok(!("data" in pub.images[0]) && !("path" in pub.images[0]));
});

test("per-scene fallback: broaden query, then labeled mock for that scene only", async () => {
  const searches = [];
  const fetchImpl = async (url) => {
    if (url.startsWith("https://api.pexels.com/v1/search")) {
      const query = decodeURIComponent(new URL(url).searchParams.get("query"));
      searches.push(query);
      // Scene 1: only the broadened query hits. Scene 2: hits at once.
      // Scene 3: never hits -> mock placeholder for that scene only.
      if (/savings|personal|subscription|move/.test(query)) return { ok: true, json: async () => ({ photos: [] }) };
      if (query.split(" ").length > 3) return { ok: true, json: async () => ({ photos: [] }) };
      return { ok: true, json: async () => ({ photos: [photo(500 + searches.length)] }) };
    }
    return downloadResponse();
  };
  const result = await generateImages(context("short"), {
    fetchImpl, env: { PEXELS_API_KEY: "pexels-key" },
  });
  assert.equal(result.provider, "pexels");
  assert.equal(result.images.filter((img) => img.provider === "pexels").length, 2);
  assert.equal(result.images.filter((img) => img.provider === "mock").length, 1);
  assert.match(result.fallbackReason, /1 scene\(s\) had no usable Pexels stock photo/);
  assert.ok(searches.length > 3, "broadening issued extra searches");
});

test("all scenes miss: honest mock result; auth error throws without leaking key", async () => {
  const empty = async (url) => (url.startsWith("https://api.pexels.com")
    ? { ok: true, json: async () => ({ photos: [] }) }
    : downloadResponse());
  const result = await generateImages(context("short"), {
    fetchImpl: empty, env: { PEXELS_API_KEY: "pexels-key" },
  });
  assert.equal(result.provider, "mock");
  assert.match(result.fallbackReason, /Pexels returned no usable stock photos/);

  const unauthorized = async () => ({
    ok: false, status: 401, json: async () => ({ error: "Invalid API key pexels-secret" }),
  });
  await assert.rejects(
    () => generateImages(context("short"), {
      fetchImpl: unauthorized, env: { PEXELS_API_KEY: "pexels-secret" },
    }),
    (error) => /Pexels search failed/.test(error.message) && !error.message.includes("pexels-secret"),
  );
});

test("IMAGE_PROVIDER=gemini quota-0 falls back to Pexels stock", async () => {
  const fetchImpl = async (url, options = {}) => {
    if (url.includes("generativelanguage.googleapis.com")) {
      const body = JSON.parse(options.body);
      if (body.generationConfig?.responseMimeType === "application/json") {
        return {
          ok: true,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: JSON.stringify({
              prompts: ["a", "b", "c"], queries: ["bank app", "cancel plan", "savings jar"],
            }) }] } }],
          }),
        };
      }
      return {
        ok: false, status: 429,
        json: async () => ({ error: { message: "Quota exceeded, limit: 0" } }),
      };
    }
    if (url.startsWith("https://api.pexels.com/v1/search")) {
      return { ok: true, json: async () => ({ photos: [photo(900 + Math.floor(Math.random() * 50))] }) };
    }
    return downloadResponse();
  };
  const result = await generateImages(context("short"), {
    fetchImpl,
    env: { IMAGE_PROVIDER: "gemini", GEMINI_API_KEY: "g", PEXELS_API_KEY: "p" },
  });
  assert.equal(result.provider, "pexels");
  assert.match(result.fallbackReason, /no free tier.*Pexels stock/);
});
