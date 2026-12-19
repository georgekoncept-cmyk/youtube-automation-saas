import { NextResponse } from "next/server";
import { getClientForBilling, reserveFoundingSpot, simulateDemoPayment, dbMode } from "../../../../lib/db.js";
import { appOrigin, createCheckoutSession, stripeConfigured } from "../../../../lib/billing.js";
import { clientSessionFromRequest } from "../../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// Retry checkout for a signed-in pending/past-due creator.
export async function POST(request) {
  const session = clientSessionFromRequest(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    let client = await reserveFoundingSpot(session.clientId);
    if (client.status === "active") {
      return NextResponse.json({ ok: true, alreadyActive: true, checkoutUrl: "/portal" });
    }
    if (!stripeConfigured()) {
      return NextResponse.json({
        ok: true,
        paymentsConnected: false,
        demoMode: dbMode() === "demo",
        message: "Payments are not connected yet. Your account is saved and your dashboard will unlock as soon as checkout is available and payment is confirmed.",
      });
    }
    client = await getClientForBilling(session.clientId);
    const checkout = await createCheckoutSession(client, appOrigin(request));
    return NextResponse.json({ ok: true, paymentsConnected: true, checkoutUrl: checkout.url });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }
}
