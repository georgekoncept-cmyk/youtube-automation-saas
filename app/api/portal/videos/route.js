import { NextResponse } from "next/server";
import { portalCreateVideo } from "../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";
import { triggerVideoProcessing } from "../../../../lib/worker.js";

export const dynamic = "force-dynamic";
// The immediate engine pass below can include an FFmpeg Short render.
export const maxDuration = 60;

// POST { format: "long"|"short", topicDirection?, title?, keyword?, scheduledDate? }
// Title/idea are optional: blank means the AI invents both from the niche.
// Creator adds a video to their own channel only; preview accounts are
// rejected server-side with 403 subscription_required. Subscribed
// creators need no admin approval: generation starts immediately
// (hands-off by default) and the response carries the engine summary;
// if the pass cannot run, the video stays queued for cron/Run engine.
export async function POST(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const video = await portalCreateVideo(session.clientId, await request.json());
    const engine = await triggerVideoProcessing(video.id);
    return NextResponse.json({ video, engine, queued: !engine }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error.message, code: error.code || null },
      { status: error.statusCode || 400 },
    );
  }
}
