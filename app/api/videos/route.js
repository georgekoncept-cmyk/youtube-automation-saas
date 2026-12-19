import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../lib/auth.js";
import { createVideo } from "../../../lib/db.js";
import { triggerVideoProcessing } from "../../../lib/worker.js";

export const dynamic = "force-dynamic";
// The immediate engine pass below can include an FFmpeg Short render.
export const maxDuration = 60;

// POST { clientId, format, topicDirection?, title?, keyword?, scheduledDate? }
// Title/idea optional — blank title stores a placeholder the idea stage replaces.
// Generation starts immediately for active clients (no approval step);
// if the pass cannot run, the video stays queued for cron/Run engine.
export async function POST(request) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const video = await createVideo(await request.json());
    const engine = await triggerVideoProcessing(video.id);
    return NextResponse.json({ video, engine, queued: !engine }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
