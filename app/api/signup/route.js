import { NextResponse } from "next/server";
import { signupClient, issueEmailVerificationCode, dbMode } from "../../../lib/db.js";
import {
  clientSessionCookie, createClientSessionToken,
} from "../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// Self-serve signup: creates a pending_payment, email-unverified
// account, emails a 6-digit confirmation code, and signs the creator
// in with a restricted session. Checkout does NOT start here — after
// confirming email they land in the preview dashboard and subscribe
// from there. Activation still happens only via the Stripe webhook.
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "";
  let client;
  try {
    client = await signupClient(body, { ip });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  let verification = { sent: false, emailSendingConfigured: false };
  try {
    verification = await issueEmailVerificationCode(client.id, { initial: true });
  } catch {
    // Account exists; the verify page offers resend. Never fail signup
    // (or leak the code) because email delivery hiccuped.
    verification = { sent: false, emailSendingConfigured: false };
  }

  const demo = dbMode() === "demo";
  const message = demo
    ? "Account created. Demo mode: use the demo confirmation code shown on the next screen."
    : verification.sent
      ? "Account created. We emailed you a 6-digit confirmation code — enter it to open your dashboard."
      : verification.emailSendingConfigured
        ? "Account created, but the confirmation email could not be sent. Use 'Resend code' on the next screen."
        : "Account created. Email sending is not connected yet, so we cannot send your confirmation code — please contact support.";

  const response = NextResponse.json({
    ok: true,
    status: client.status,
    plan: client.plan,
    founding: client.founding,
    next: "/verify-email",
    emailVerification: {
      required: true,
      sent: verification.sent,
      emailSendingConfigured: verification.emailSendingConfigured,
      // Demo mode only — issueEmailVerificationCode never returns the
      // code against a real database.
      ...(verification.demoCode ? { demoCode: verification.demoCode } : {}),
    },
    message,
  });
  response.headers.set(
    "Set-Cookie",
    clientSessionCookie(createClientSessionToken(client.id)),
  );
  return response;
}
