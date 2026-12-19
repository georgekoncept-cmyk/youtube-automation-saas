import { NextResponse } from "next/server";
import { issueEmailVerificationCode, dbMode } from "../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// POST — resend the 6-digit confirmation code (60s cooldown, hourly
// cap, enforced in lib/db.js). The code itself is only ever returned
// in demo mode; in production it exists solely in the email.
export async function POST(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const result = await issueEmailVerificationCode(session.clientId);
    if (result.alreadyVerified) {
      return NextResponse.json({ ok: true, alreadyVerified: true, next: "/portal" });
    }
    const demo = dbMode() === "demo";
    return NextResponse.json({
      ok: true,
      sent: result.sent,
      emailSendingConfigured: result.emailSendingConfigured,
      retryAfterSeconds: result.retryAfterSeconds,
      message: demo
        ? "Demo mode: use the demo confirmation code shown below."
        : result.sent
          ? "A new code is on its way to your email."
          : result.emailSendingConfigured
            ? "The confirmation email could not be sent. Please try again shortly."
            : "Email sending is not connected yet, so we cannot send your confirmation code — please contact support.",
      ...(result.demoCode ? { demoCode: result.demoCode } : {}),
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: error.message,
        code: error.code || null,
        retryAfterSeconds: error.retryAfterSeconds || null,
      },
      { status: error.statusCode || 400 },
    );
  }
}
