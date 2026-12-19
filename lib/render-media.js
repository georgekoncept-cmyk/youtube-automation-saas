import { isAuthenticated } from "./auth.js";
import { clientSessionFromRequest } from "./portal-auth.js";
import { getRenderedVideo } from "./db.js";
import { downloadMedia, parseRangeHeader } from "./media-storage.js";

/**
 * Authenticated rendered-MP4 handler (framework-free so it is
 * unit-testable; the Next route is a thin wrapper). Admin session OR
 * the owning creator's session only — another creator's video id
 * returns 404, exactly like a missing video. The MP4 streams from
 * private Supabase Storage (service key stays server-side) or decodes
 * from the database base64 fallback. Range requests are honored so
 * the browser video player can seek. `?download=1` = attachment.
 */
export async function handleRenderedVideoRequest(request, videoId) {
  const admin = isAuthenticated(request);
  const clientSession = admin ? null : clientSessionFromRequest(request);
  if (!admin && !clientSession) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const id = Number(videoId);
  if (!Number.isInteger(id) || id <= 0) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  let record;
  try {
    record = await getRenderedVideo(id, {
      clientId: admin ? null : clientSession.clientId,
    });
  } catch {
    return Response.json({ error: "Could not load video." }, { status: 500 });
  }
  if (!record) return Response.json({ error: "Not found" }, { status: 404 });

  const download = new URL(request.url).searchParams.get("download") === "1";
  const baseHeaders = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="video-${id}.mp4"`,
  };
  const rangeHeader = request.headers.get("range");

  if (record.renderedVideoPath) {
    try {
      const upstream = await downloadMedia(record.renderedVideoPath, { range: rangeHeader });
      const headers = { ...baseHeaders };
      for (const name of ["content-length", "content-range"]) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch {
      return Response.json({ error: "Video storage unavailable." }, { status: 502 });
    }
  }

  const mp4 = Buffer.from(record.renderedVideoData || "", "base64");
  if (!mp4.length) return Response.json({ error: "Not found" }, { status: 404 });
  const range = parseRangeHeader(rangeHeader, mp4.length);
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${mp4.length}` },
    });
  }
  if (range) {
    const slice = mp4.subarray(range.start, range.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Length": String(slice.length),
        "Content-Range": `bytes ${range.start}-${range.end}/${mp4.length}`,
      },
    });
  }
  return new Response(mp4, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(mp4.length) },
  });
}
