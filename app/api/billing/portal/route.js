import { NextResponse } from "next/server";
import { getClientForBilling, getPortalVerification } from "../../../../lib/db.js";
import { appOrigin, createBillingPortalSession, paymentsConfigured } from "../../../../lib/billing.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// Polar-hosted billing portal (update card, cancel) for signed-in creators.
export async function POST(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const verification = await getPortalVerification(session.clientId).catch(() => null);
  if (verification && !verification.emailVerified) {
    return NextResponse.json(
      { error: "Confirm your email with the 6-digit code first.", code: "email_verification_required", next: "/verify-email" },
      { status: 403 },
    );
  }
  if (!paymentsConfigured()) {
    return NextResponse.json({
      ok: true, paymentsConnected: false,
      message: "Payments are not connected yet, so there is no billing portal to open.",
    });
  }
  try {
    const client = await getClientForBilling(session.clientId);
    const portal = await createBillingPortalSession(client, appOrigin(request));
    if (portal.noCustomer) {
      return NextResponse.json(
        { error: "No billing account yet. Complete checkout first." },
        { status: 400 },
      );
    }
    return NextResponse.json({ ok: true, url: portal.url });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
