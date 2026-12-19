import crypto from "node:crypto";
import { PLANS, SETUP_FEE, FOUNDING_PRICE } from "./domain.js";

/**
 * Stripe billing via the REST API directly (fetch + form encoding).
 * No SDK dependency: checkout sessions, billing portal sessions, coupons,
 * and webhook signature verification are all small, stable surfaces, and
 * avoiding the SDK keeps the free-tier deploy lean and auditable.
 *
 * Keys come from Vercel env vars only (STRIPE_SECRET_KEY,
 * STRIPE_WEBHOOK_SECRET). When unset, every function degrades honestly:
 * signup still creates a pending_payment account and checkout reports
 * "payments not connected yet" instead of pretending to charge anyone.
 *
 * Founding price reversion: the subscription is created on the regular
 * Growth price ($500/mo) with a 30%-off coupon lasting 3 months, so
 * months 1-3 bill $350 and month 4+ bills $500 automatically. Setup fee
 * line item is omitted for founding. If coupon creation is unavailable,
 * checkout falls back to a $350 price and the README documents that
 * George must adjust the price after month 3 (flagged in metadata).
 */

const STRIPE_API = "https://api.stripe.com/v1";
export const FOUNDING_COUPON_ID = "founding-growth-30-off-3mo";

export function stripeConfigured() {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

export function appOrigin(request) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  if (request) {
    const url = new URL(request.url);
    return url.origin;
  }
  return "http://localhost:3000";
}

/** Flatten nested objects/arrays into Stripe's form encoding. */
export function stripeForm(params, prefix = "", out = new URLSearchParams()) {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item && typeof item === "object") stripeForm(item, `${name}[${i}]`, out);
        else out.append(`${name}[${i}]`, String(item));
      });
    } else if (typeof value === "object") {
      stripeForm(value, name, out);
    } else {
      out.append(name, String(value));
    }
  }
  return out;
}

async function stripeRequest(path, params, { method = "POST" } = {}) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("payments_not_connected");
  const response = await fetch(`${STRIPE_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: method === "GET" ? undefined : stripeForm(params || {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || `Stripe request failed (${response.status})`;
    const error = new Error(message);
    error.stripeCode = data?.error?.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

/** Pure checkout-session params; exported for tests. */
export function checkoutParams(client, origin, { foundingCoupon = true } = {}) {
  const plan = PLANS[client.plan] || PLANS.growth;
  const founding = Boolean(client.founding) && client.plan === "growth";
  const monthlyDollars = founding && !foundingCoupon ? FOUNDING_PRICE : plan.price;
  const lineItems = [
    {
      price_data: {
        currency: "usd",
        product_data: {
          name: `YouTube Automation — ${plan.label} plan${founding ? " (founding)" : ""}`,
          description: `${plan.quota} videos/month, hands-off idea to published.`,
        },
        unit_amount: monthlyDollars * 100,
        recurring: { interval: "month" },
      },
      quantity: 1,
    },
  ];
  if (!founding) {
    lineItems.push({
      price_data: {
        currency: "usd",
        product_data: { name: "One-time setup fee" },
        unit_amount: SETUP_FEE * 100,
      },
      quantity: 1,
    });
  }
  const params = {
    mode: "subscription",
    customer_email: client.loginEmail || client.email,
    client_reference_id: String(client.id),
    line_items: lineItems,
    success_url: `${origin}/portal?checkout=success`,
    cancel_url: `${origin}/portal?checkout=cancelled`,
    metadata: {
      clientId: String(client.id),
      plan: client.plan,
      founding: founding ? "true" : "false",
      foundingCoupon: founding && foundingCoupon ? "true" : "false",
    },
    subscription_data: {
      metadata: {
        clientId: String(client.id),
        plan: client.plan,
        founding: founding ? "true" : "false",
      },
    },
  };
  if (founding && foundingCoupon) {
    params.discounts = [{ coupon: FOUNDING_COUPON_ID }];
  }
  return params;
}

async function ensureFoundingCoupon() {
  try {
    await stripeRequest("/coupons", {
      id: FOUNDING_COUPON_ID,
      percent_off: 30,
      duration: "repeating",
      duration_in_months: 3,
      name: "Founding Growth — $350/mo for 3 months",
    });
    return true;
  } catch (error) {
    // Already exists is success; anything else -> caller falls back.
    if (/already exists/i.test(error.message) || error.stripeCode === "resource_already_exists") {
      return true;
    }
    return false;
  }
}

/**
 * Create a hosted Checkout session for a pending client.
 * Returns { url } or { paymentsNotConnected: true } when no key is set.
 */
export async function createCheckoutSession(client, origin) {
  if (!stripeConfigured()) return { paymentsNotConnected: true };
  const founding = Boolean(client.founding) && client.plan === "growth";
  let foundingCoupon = false;
  if (founding) foundingCoupon = await ensureFoundingCoupon();
  const session = await stripeRequest(
    "/checkout/sessions",
    checkoutParams(client, origin, { foundingCoupon }),
  );
  return { url: session.url, sessionId: session.id, foundingCoupon };
}

export async function createBillingPortalSession(client, origin) {
  if (!stripeConfigured()) return { paymentsNotConnected: true };
  if (!client.providerCustomerId) return { noCustomer: true };
  const session = await stripeRequest("/billing_portal/sessions", {
    customer: client.providerCustomerId,
    return_url: `${origin}/portal`,
  });
  return { url: session.url };
}

/**
 * Verify a Stripe webhook signature (t=...,v1=...) with HMAC-SHA256 over
 * `${t}.${rawBody}`, constant-time compare, 5-minute tolerance.
 */
export function verifyStripeSignature(rawBody, signatureHeader, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!rawBody || !signatureHeader || !secret) return false;
  const parts = Object.fromEntries(
    String(signatureHeader).split(",").map((part) => {
      const [k, ...rest] = part.split("=");
      return [k.trim(), rest.join("=")];
    }),
  );
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(nowSeconds - timestamp) > 300) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const candidates = String(signatureHeader)
    .split(",")
    .filter((part) => part.trim().startsWith("v1="))
    .map((part) => part.trim().slice(3));
  return candidates.some((candidate) => {
    const a = Buffer.from(candidate);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

export function signStripePayload(rawBody, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${signature}`;
}
