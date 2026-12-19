/**
 * Private media storage on Supabase Storage (REST, no SDK).
 *
 * Voiceover WAVs (and later images/clips/renders) live in a PRIVATE
 * bucket. The app uploads/downloads server-side with the service-role
 * key; browsers only ever reach audio through the authenticated
 * /api/media/[videoId]/audio route. The service key and storage URLs
 * are never exposed to clients, logs, or error messages.
 *
 * Env:
 * - SUPABASE_SERVICE_ROLE_KEY  (secret; Vercel only)
 * - SUPABASE_URL               (https://<project-ref>.supabase.co;
 *                               derived from POSTGRES_URL/DATABASE_URL
 *                               when unset — see deriveSupabaseUrl)
 * - SUPABASE_MEDIA_BUCKET      (default "media", auto-created private)
 */

import { fetchWithTimeout } from "./fetch-timeout.js";

function clean(value) {
  return String(value || "").trim();
}

/**
 * Derive the Supabase project URL from a Postgres connection string.
 * Supabase pooler usernames look like `postgres.<project-ref>` and
 * direct hosts like `db.<project-ref>.supabase.co`; both yield
 * `https://<project-ref>.supabase.co`. Returns "" when it cannot tell
 * (non-Supabase Postgres) so the caller can ask for SUPABASE_URL.
 */
export function deriveSupabaseUrl(connectionString) {
  try {
    const url = new URL(String(connectionString || ""));
    const username = decodeURIComponent(url.username || "");
    const poolerRef = username.match(/^postgres\.([a-z0-9-]+)$/i)?.[1];
    if (poolerRef) return `https://${poolerRef}.supabase.co`;
    const directRef = url.hostname.match(/^db\.([a-z0-9-]+)\.supabase\.co$/i)?.[1];
    if (directRef) return `https://${directRef}.supabase.co`;
    return "";
  } catch {
    return "";
  }
}

export function mediaStorageConfig(env = process.env) {
  const serviceKey = clean(env.SUPABASE_SERVICE_ROLE_KEY);
  const explicitUrl = clean(env.SUPABASE_URL).replace(/\/+$/, "");
  const derivedUrl = explicitUrl
    ? ""
    : deriveSupabaseUrl(env.POSTGRES_URL || env.DATABASE_URL || "");
  const url = explicitUrl || derivedUrl;
  const bucket = clean(env.SUPABASE_MEDIA_BUCKET) || "media";
  return {
    configured: Boolean(serviceKey && url),
    url: url || null,
    urlSource: explicitUrl ? "env" : derivedUrl ? "derived" : null,
    bucket,
    serviceKey: serviceKey || null,
  };
}

/** Safe-to-show status: never includes the service key. */
export function mediaStorageStatus(env = process.env) {
  const config = mediaStorageConfig(env);
  return {
    configured: config.configured,
    bucket: config.bucket,
    urlSource: config.urlSource,
    label: config.configured
      ? `Supabase Storage · private bucket "${config.bucket}"`
      : "Media storage not connected",
  };
}

function storageHeaders(config, extra = {}) {
  return {
    apikey: config.serviceKey,
    Authorization: `Bearer ${config.serviceKey}`,
    ...extra,
  };
}

async function storageError(response, action, config) {
  let detail = "";
  try {
    const data = await response.clone().json();
    detail = data?.message || data?.error || "";
  } catch {
    try { detail = (await response.text()).slice(0, 200); } catch { detail = ""; }
  }
  let message = `Media storage ${action} failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}`;
  if (config?.serviceKey) message = message.split(config.serviceKey).join("[redacted]");
  return new Error(message.replace(/\s+/g, " ").slice(0, 300));
}

function encodePath(path) {
  return String(path).split("/").map(encodeURIComponent).join("/");
}

/**
 * Ensure the private bucket exists. Creates it (public: false) when
 * missing; if it exists but is public, flips it private — voiceover
 * audio must never be world-readable. Best-effort on the flip: upload
 * still proceeds and the app route remains the only intended door.
 */
export async function ensureMediaBucket({ fetchImpl = fetch, env = process.env } = {}) {
  const config = mediaStorageConfig(env);
  if (!config.configured) throw new Error("Media storage is not connected.");
  const bucketUrl = `${config.url}/storage/v1/bucket/${encodeURIComponent(config.bucket)}`;
  const existing = await fetchWithTimeout(fetchImpl, bucketUrl, { headers: storageHeaders(config) },
    { timeoutMs: 15_000, label: "Media storage bucket check" });
  if (existing.ok) {
    const data = await existing.json().catch(() => ({}));
    if (data?.public) {
      await fetchWithTimeout(fetchImpl, bucketUrl, {
        method: "PUT",
        headers: storageHeaders(config, { "Content-Type": "application/json" }),
        body: JSON.stringify({ public: false }),
      }, { timeoutMs: 15_000, label: "Media storage bucket update" }).catch(() => null);
    }
    return { bucket: config.bucket, created: false };
  }
  if (existing.status !== 404 && existing.status !== 400) {
    throw await storageError(existing, "bucket check", config);
  }
  const created = await fetchWithTimeout(fetchImpl, `${config.url}/storage/v1/bucket`, {
    method: "POST",
    headers: storageHeaders(config, { "Content-Type": "application/json" }),
    body: JSON.stringify({ id: config.bucket, name: config.bucket, public: false }),
  }, { timeoutMs: 15_000, label: "Media storage bucket create" });
  if (!created.ok) throw await storageError(created, "bucket create", config);
  return { bucket: config.bucket, created: true };
}

/** Upload bytes to the private bucket (upsert). Returns the path. */
export async function uploadMedia(path, bytes, {
  contentType = "audio/wav", fetchImpl = fetch, env = process.env, ensureBucket = true,
} = {}) {
  const config = mediaStorageConfig(env);
  if (!config.configured) throw new Error("Media storage is not connected.");
  if (ensureBucket) await ensureMediaBucket({ fetchImpl, env });
  const response = await fetchWithTimeout(fetchImpl,
    `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodePath(path)}`,
    {
      method: "POST",
      headers: storageHeaders(config, {
        "Content-Type": contentType,
        "x-upsert": "true",
        "cache-control": "private, max-age=0",
      }),
      body: bytes,
    },
    { timeoutMs: 45_000, label: "Media storage upload" },
  );
  if (!response.ok) throw await storageError(response, "upload", config);
  return { path, bucket: config.bucket, bytes: bytes.length };
}

/**
 * Download bytes (or a byte range) from the private bucket. Returns
 * the raw fetch Response so the media route can stream it through
 * with Range support. Throws a sanitized error on failure.
 */
export async function downloadMedia(path, { range = null, fetchImpl = fetch, env = process.env } = {}) {
  const config = mediaStorageConfig(env);
  if (!config.configured) throw new Error("Media storage is not connected.");
  const headers = storageHeaders(config);
  if (range) headers.Range = range;
  const response = await fetchWithTimeout(fetchImpl,
    `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodePath(path)}`,
    { headers },
    { timeoutMs: 30_000, label: "Media storage download" },
  );
  if (!response.ok && response.status !== 206) {
    throw await storageError(response, "download", config);
  }
  return response;
}

/**
 * Parse an HTTP Range header against a known size.
 * Returns { start, end } inclusive, "unsatisfiable", or null when the
 * header is absent/invalid (serve the whole body).
 */
export function parseRangeHeader(header, size) {
  if (!header || !Number.isFinite(size) || size <= 0) return null;
  const match = String(header).trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!suffix) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (start >= size) return "unsatisfiable";
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (end < start) return "unsatisfiable";
  return { start, end };
}
