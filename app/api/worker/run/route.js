import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { processQueue } from "../../../../lib/worker.js";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// POST { limit? } — admin-only manual engine trigger (dashboard button).
export async function POST(request) {
  if (!isAuthenticated(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const body = await request.json().catch(() => ({}));
    const summary = await processQueue({ limit: body.limit ?? 25 });
    return NextResponse.json({ ok: true, summary });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
