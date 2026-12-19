import { NextResponse } from "next/server";
import { isAuthenticated } from "../../../../lib/auth.js";
import { sendAdminTestEmail } from "../../../../lib/db.js";

export const dynamic = "force-dynamic";

/**
 * Admin-only diagnostic: send a plain test email through the same
 * provider path as verification codes. Returns the sanitized provider
 * error (admin only — never keys) so a Brevo rejection is visible
 * immediately instead of a generic creator-facing message.
 */
export async function POST(request) {
  if (!isAuthenticated(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const body = await request.json().catch(() => ({}));
    const result = await sendAdminTestEmail(body?.to);
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      { error: error.message, code: error.code || null },
      { status: error.statusCode || 400 },
    );
  }
}
