import { NextResponse } from "next/server";
import { applyPaymentEvent, getAppSetting, setAppSetting } from "../../../../lib/db.js";
import {
  scheduleSetupFeeSwitch, verifyPolarSignature, verifyStripeSignature,
} from "../../../../lib/billing.js";

export const dynamic = "force-dynamic";

// Payment webhook: the ONLY path that activates a subscription.
// Polar (primary, merchant of record) sends Standard Webhooks headers
// (webhook-id/-timestamp/-signature) verified with
// POLAR_WEBHOOK_SECRET; the event id doubles as the idempotency key
// in payment_events. Stripe headers are still accepted as a dormant
// fallback if STRIPE_WEBHOOK_SECRET is set. George registers this URL
// in Polar: https://<app>/api/billing/webhook
export async function POST(request) {
  const rawBody = await request.text();
  const polarSecret = process.env.POLAR_WEBHOOK_SECRET;
  const stripeSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const polarHeaders = {
    "webhook-id": request.headers.get("webhook-id"),
    "webhook-timestamp": request.headers.get("webhook-timestamp"),
    "webhook-signature": request.headers.get("webhook-signature"),
  };
  let provider = null;
  if (polarHeaders["webhook-signature"]) {
    if (!polarSecret) {
      return NextResponse.json({ error: "Webhook secret not configured." }, { status: 503 });
    }
    if (!verifyPolarSignature(rawBody, polarHeaders, polarSecret)) {
      return NextResponse.json({ error: "Invalid signature." }, { status: 403 });
    }
    provider = "polar";
  } else if (request.headers.get("stripe-signature")) {
    if (!stripeSecret) {
      return NextResponse.json({ error: "Webhook secret not configured." }, { status: 503 });
    }
    if (!verifyStripeSignature(rawBody, request.headers.get("stripe-signature"), stripeSecret)) {
      return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
    }
    provider = "stripe";
  } else {
    return NextResponse.json({ error: "Missing signature." }, { status: 400 });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid payload." }, { status: 400 });
  }
  // Polar payloads have no id field; webhook-id is the dedupe key.
  if (provider === "polar" && !event.id) event.id = polarHeaders["webhook-id"];

  try {
    const result = await applyPaymentEvent(event);
    // First-month products bundle plan + $250 setup (Polar checkout
    // products are options, not bundles). Once active, schedule the
    // regular plan price from next period. Attempted on every
    // delivery (even duplicates) until scheduled; a failure returns
    // 500 so Polar retries.
    if (provider === "polar"
        && ["subscription.active", "order.paid"].includes(event.type)
        && process.env.POLAR_ACCESS_TOKEN) {
      const subscription = event.type === "order.paid"
        ? event.data.subscription
        : event.data;
      if (subscription?.id) {
        await scheduleSetupFeeSwitch(subscription, {
          get: getAppSetting, set: setAppSetting,
        });
      }
    }
    return NextResponse.json({ received: true, ...result }, { status: 202 });
  } catch (error) {
    // Non-2xx makes Polar retry delivery; idempotency makes that safe.
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
