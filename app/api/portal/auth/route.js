import { NextResponse } from "next/server";
import { getPortalVerification, verifyClientLogin } from "../../../../lib/db.js";
import {
  clearedClientSessionCookie,
  clientSessionCookie,
  clientSessionFromRequest,
  createClientSessionToken,
} from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const session = clientSessionFromRequest(request);
  return NextResponse.json({ authenticated: Boolean(session) });
}

// POST { email, password } — generic error, no user enumeration.
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const result = await verifyClientLogin(body.email, body.password).catch(() => null);
  if (!result) {
    return NextResponse.json(
      { error: "Email or password is incorrect." },
      { status: 401 },
    );
  }
  // Unverified creators go back to the confirmation screen (resend
  // available there); verified creators land in their dashboard.
  const verification = await getPortalVerification(result.clientId).catch(() => null);
  const response = NextResponse.json({
    ok: true,
    emailVerified: verification ? verification.emailVerified : true,
    next: verification && !verification.emailVerified ? "/verify-email" : "/portal",
  });
  response.headers.set(
    "Set-Cookie",
    clientSessionCookie(createClientSessionToken(result.clientId)),
  );
  return response;
}

export async function DELETE() {
  const response = NextResponse.json({ ok: true });
  response.headers.set("Set-Cookie", clearedClientSessionCookie());
  return response;
}
