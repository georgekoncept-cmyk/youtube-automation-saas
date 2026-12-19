import { isAuthenticated } from "./auth.js";
import { clientSessionFromRequest } from "./portal-auth.js";
import { getVoiceoverAudio } from "./db.js";
import { downloadMedia, parseRangeHeader } from "./media-storage.js";

/**
 * Authenticated voiceover audio handler (framework-free so it is
 * unit-testable; the Next route is a thin wrapper). Admin session OR
 * the owning creator's session only — another creator's video id
 * returns 404, exactly like a missing video. Audio streams from
 * private Supabase Storage (service key stays server-side) or decodes
 * from the database base64 fallback. Range requests are honored so
 * the browser audio player can seek. `?download=1` = attachment.
 */
export async function handleVoiceoverAudioRequest(request, videoId) {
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
    record = await getVoiceoverAudio(id, {
      clientId: admin ? null : clientSession.clientId,
    });
  } catch {
    return Response.json({ error: "Could not load audio." }, { status: 500 });
  }
  if (!record) return Response.json({ error: "Not found" }, { status: 404 });

  const download = new URL(request.url).searchParams.get("download") === "1";
  const baseHeaders = {
    "Content-Type": "audio/wav",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="voiceover-${id}.wav"`,
  };
  const rangeHeader = request.headers.get("range");

  if (record.audioPath) {
    try {
      const upstream = await downloadMedia(record.audioPath, { range: rangeHeader });
      const headers = { ...baseHeaders };
      for (const name of ["content-length", "content-range"]) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    } catch {
      return Response.json({ error: "Audio storage unavailable." }, { status: 502 });
    }
  }

  const audio = Buffer.from(record.audioData || "", "base64");
  if (!audio.length) return Response.json({ error: "Not found" }, { status: 404 });
  const range = parseRangeHeader(rangeHeader, audio.length);
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "Content-Range": `bytes */${audio.length}` },
    });
  }
  if (range) {
    const slice = audio.subarray(range.start, range.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Length": String(slice.length),
        "Content-Range": `bytes ${range.start}-${range.end}/${audio.length}`,
      },
    });
  }
  return new Response(audio, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(audio.length) },
  });
}
