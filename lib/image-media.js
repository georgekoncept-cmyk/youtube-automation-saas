import { isAuthenticated } from "./auth.js";
import { clientSessionFromRequest } from "./portal-auth.js";
import { getVideoImage } from "./db.js";
import { downloadMedia } from "./media-storage.js";

/**
 * Authenticated scene-image handler: admin or owning creator only,
 * other creators get 404. Streams from private Supabase Storage or
 * the DB base64 fallback; service key/public URLs never exposed.
 */
export async function handleVideoImageRequest(request, videoId, index) {
  const admin = isAuthenticated(request);
  const clientSession = admin ? null : clientSessionFromRequest(request);
  if (!admin && !clientSession) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const id = Number(videoId);
  const idx = Number(index);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(idx) || idx < 0) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  let record;
  try {
    record = await getVideoImage(id, idx, { clientId: admin ? null : clientSession.clientId });
  } catch {
    return Response.json({ error: "Could not load image." }, { status: 500 });
  }
  if (!record) return Response.json({ error: "Not found" }, { status: 404 });
  const img = record.image;
  const download = new URL(request.url).searchParams.get("download") === "1";
  const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg" }[img.mimeType] || "png";
  const headers = {
    "Content-Type": img.mimeType || "image/png",
    "Cache-Control": "private, no-store",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="scene-${idx + 1}.${ext}"`,
  };
  if (img.path) {
    try {
      const upstream = await downloadMedia(img.path);
      const length = upstream.headers.get("content-length");
      if (length) headers["Content-Length"] = length;
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch {
      return Response.json({ error: "Image storage unavailable." }, { status: 502 });
    }
  }
  const bytes = Buffer.from(img.data || "", "base64");
  if (!bytes.length) return Response.json({ error: "Not found" }, { status: 404 });
  return new Response(bytes, {
    status: 200,
    headers: { ...headers, "Content-Length": String(bytes.length) },
  });
}
