import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { processQueue } from "../../../../lib/worker.js";
import { sanitizeAiError } from "../../../../lib/ai.js";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function cronAuthorized(request) {
  const secret = process.env.CRON_SECRET || "";
  if (secret) {
    const header = request.headers.get("authorization") || "";
    const expected = `Bearer ${secret}`;
    const a = Buffer.from(header);
    const b = Buffer.from(expected);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  // Admin session always works (manual test from the dashboard/browser).
  return isAuthenticated(request);
}

// Vercel Cron hits this daily on the free Hobby plan (see vercel.json).
// Set CRON_SECRET in Vercel env so only Vercel Cron (or the admin) can run it.
export async function GET(request) {
  if (!cronAuthorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const summary = await processQueue({ limit: 40 });
    return NextResponse.json({ ok: true, summary });
  } catch (error) {
    return NextResponse.json(
      { error: `Engine run failed: ${sanitizeAiError(error)}` },
      { status: 500 },
    );
  }
}
