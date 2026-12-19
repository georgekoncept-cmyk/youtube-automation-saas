import { NextResponse } from "next/server";
import { applyPaymentEvent } from "../../../../lib/db.js";
import { verifyStripeSignature } from "../../../../lib/billing.js";

export const dynamic = "force-dynamic";

// Stripe webhook: the ONLY path that activates a subscription.
// Signature-verified with STRIPE_WEBHOOK_SECRET; events are idempotent
// via the payment_events table.
export async function POST(request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: "Webhook secret not configured." },
      { status: 503 },
    );
  }
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature");
  if (!verifyStripeSignature(rawBody, signature, secret)) {
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }
  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid payload." }, { status: 400 });
  }
  try {
    const result = await applyPaymentEvent(event);
    return NextResponse.json({ received: true, ...result });
  } catch (error) {
    // Non-2xx makes Stripe retry delivery; idempotency makes that safe.
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
