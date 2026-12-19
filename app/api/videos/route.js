import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../lib/auth.js";
import { createVideo } from "../../../lib/db.js";

export const dynamic = "force-dynamic";

// POST { clientId, format, topicDirection?, title?, keyword?, scheduledDate? }
// Title/idea optional — blank title stores a placeholder the idea stage replaces.

export async function POST(request) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const video = await createVideo(await request.json());
    return NextResponse.json({ video }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
