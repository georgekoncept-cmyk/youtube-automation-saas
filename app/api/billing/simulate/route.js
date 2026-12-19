import { NextResponse } from "next/server";
import { dbMode, getPortalVerification, simulateDemoPayment } from "../../../../lib/db.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// DEMO ONLY: simulate a successful payment so the full pay-first flow can
// be previewed locally. Refuses outright in Postgres/production mode.
export async function POST(request) {
  if (dbMode() !== "demo") {
    return NextResponse.json(
      { error: "Simulated payments are only available in demo mode." },
      { status: 403 },
    );
  }
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const verification = await getPortalVerification(session.clientId).catch(() => null);
  if (verification && !verification.emailVerified) {
    return NextResponse.json(
      { error: "Confirm your email with the 6-digit code before simulating payment.", code: "email_verification_required", next: "/verify-email" },
      { status: 403 },
    );
  }
  try {
    const result = await simulateDemoPayment(session.clientId);
    return NextResponse.json({ ok: true, demo: true, ...result });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
