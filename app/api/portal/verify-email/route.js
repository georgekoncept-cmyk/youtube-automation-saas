import { NextResponse } from "next/server";
import { verifyEmailCode } from "../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// POST { code } — confirm the 6-digit email code for the session
// creator. On success they land in the preview dashboard (/portal)
// and subscribe from there.
export async function POST(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const body = await request.json().catch(() => ({}));
    const result = await verifyEmailCode(session.clientId, body.code);
    return NextResponse.json({ ok: true, next: "/portal", ...result });
  } catch (error) {
    return NextResponse.json(
      { error: error.message, code: error.code || null },
      { status: error.statusCode || 400 },
    );
  }
}
