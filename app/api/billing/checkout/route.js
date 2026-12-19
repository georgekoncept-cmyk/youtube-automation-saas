import { NextResponse } from "next/server";
import { getAppSetting, getClientForBilling, getPortalVerification, reserveFoundingSpot, setAppSetting, dbMode } from "../../../../lib/db.js";
import { appOrigin, createCheckoutSession, paymentsConfigured } from "../../../../lib/billing.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// Retry checkout for a signed-in pending/past-due creator.
export async function POST(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // Checkout starts only after email confirmation.
  const verification = await getPortalVerification(session.clientId).catch(() => null);
  if (verification && !verification.emailVerified) {
    return NextResponse.json(
      { error: "Confirm your email with the 6-digit code before subscribing.", code: "email_verification_required", next: "/verify-email" },
      { status: 403 },
    );
  }
  try {
    let client = await reserveFoundingSpot(session.clientId);
    if (client.status === "active") {
      return NextResponse.json({ ok: true, alreadyActive: true, checkoutUrl: "/portal" });
    }
    if (!paymentsConfigured()) {
      return NextResponse.json({
        ok: true,
        paymentsConnected: false,
        demoMode: dbMode() === "demo",
        message: "Payments are not connected yet. Your account and dashboard preview are saved — subscribe as soon as checkout is available to unlock production.",
      });
    }
    client = await getClientForBilling(session.clientId);
    const checkout = await createCheckoutSession(client, appOrigin(request), { get: getAppSetting, set: setAppSetting });
    return NextResponse.json({ ok: true, paymentsConnected: true, checkoutUrl: checkout.url });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
