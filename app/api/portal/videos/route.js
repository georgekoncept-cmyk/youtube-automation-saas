import { NextResponse } from "next/server";
import { portalCreateVideo } from "../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// POST { format: "long"|"short", topicDirection?, title?, keyword?, scheduledDate? }
// Title/idea are optional: blank means the AI invents both from the niche.
// Creator adds a video to their own channel only; preview accounts are
// rejected server-side with 403 subscription_required.
export async function POST(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const video = await portalCreateVideo(session.clientId, await request.json());
    return NextResponse.json({ video }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error.message, code: error.code || null },
      { status: error.statusCode || 400 },
    );
  }
}
