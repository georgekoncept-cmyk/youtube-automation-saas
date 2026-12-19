import { NextResponse } from "next/server";
import { signupClient } from "../../../lib/db.js";
import { appOrigin, createCheckoutSession, stripeConfigured } from "../../../lib/billing.js";
import {
  clientSessionCookie, createClientSessionToken,
} from "../../../lib/portal-auth.js";

export const dynamic = "force-dynamic";

// Pay-first signup: creates a pending_payment account, signs the creator
// in (portal stays locked), and redirects to Stripe Checkout when keys
// are configured. Activation happens only via the Stripe webhook.
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "";
  let client;
  try {
    client = await signupClient(body, { ip });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  let checkoutUrl = null;
  let message = null;
  if (stripeConfigured()) {
    try {
      const checkout = await createCheckoutSession(client, appOrigin(request));
      checkoutUrl = checkout.url || null;
    } catch (error) {
      message = `Account created, but checkout could not start (${error.message}). Log in to your creator dashboard and use Complete payment to retry.`;
    }
  } else {
    message = "Account created. Payments are not connected yet, so your dashboard stays locked until checkout is available — log in to your creator dashboard to complete payment later.";
  }

  const response = NextResponse.json({
    ok: true,
    status: client.status,
    plan: client.plan,
    founding: client.founding,
    checkoutUrl,
    paymentsConnected: stripeConfigured(),
    message,
  });
  response.headers.set(
    "Set-Cookie",
    clientSessionCookie(createClientSessionToken(client.id)),
  );
  return response;
}
