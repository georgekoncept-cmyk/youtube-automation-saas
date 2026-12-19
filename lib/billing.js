import crypto from "node:crypto";
import { PLANS, SETUP_FEE, FOUNDING_PRICE } from "./domain.js";

/**
 * Billing via REST APIs directly (fetch). Polar is primary (see below);
 * Stripe remains only as a dormant fallback when Polar is unset.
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
export async function createCheckoutSession(client, origin, cache) {
  if (polarConfigured()) return createPolarCheckout(client, origin, cache);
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
  if (polarConfigured()) {
    if (!client.providerCustomerId && client.paymentProvider !== "polar") return { noCustomer: true };
    return createPolarPortalSession(client, origin);
  }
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

/* ---------------- Polar (primary; merchant of record) ----------------
 * George is in Nigeria where Stripe is unavailable; Polar charges
 * clients worldwide in USD and handles sales tax/VAT as merchant of
 * record. Verified against docs.polar.sh (API version 2026-10):
 *  - POST /v1/checkouts/ {products:[id], external_customer_id,
 *    customer_email, success_url, metadata, discount_id,
 *    allow_discount_codes, currency}. Multiple products are OPTIONS,
 *    not a bundle — so the $250 setup fee is folded into first-month
 *    product variants (plan + setup), and on activation a
 *    next_period subscription update schedules the regular plan price
 *    from month 2 (no proration charge/credit).
 *  - Founding: percentage discount, basis_points 3000 (30%),
 *    duration repeating, duration_in_months 3 on Growth $500 =>
 *    $350 for 3 months, then $500 automatically. Setup waived.
 *  - Products/discount auto-created via API (POST /v1/products/,
 *    POST /v1/discounts/) and cached (settings table via caller
 *    callbacks); existing catalog entries are found by metadata
 *    studio_key / name search before creating, so redeploys and
 *    cache loss do not duplicate products.
 *  - Webhooks: Standard Webhooks headers webhook-id /
 *    webhook-timestamp / webhook-signature (v1,<base64 HMAC-SHA256 of
 *    "{id}.{timestamp}.{body}">). Secrets issued on/after
 *    2026-09-08 use the whsec_ base64-decoded key; older secrets use
 *    UTF-8 bytes of the full string — verification tries both, like
 *    Polar's SDK. Events: subscription.active/updated/cycled/
 *    past_due/canceled/uncanceled/revoked/paused/resumed, order.paid.
 *  - Customer portal: POST /v1/customer-sessions/
 *    {external_customer_id, return_url} -> customer_portal_url.
 *  - Sandbox: https://sandbox-api.polar.sh, production:
 *    https://api.polar.sh, selected by POLAR_ENVIRONMENT.
 * Env (Vercel only): POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET,
 * POLAR_ENVIRONMENT (sandbox|production, default production),
 * optional POLAR_PRODUCT_LAUNCH/GROWTH/SCALE overrides.
 */

export const POLAR_API_VERSION = "2026-10";

export function polarConfigured() {
  return Boolean(process.env.POLAR_ACCESS_TOKEN);
}

export function polarEnvironment() {
  return process.env.POLAR_ENVIRONMENT === "sandbox" ? "sandbox" : "production";
}

export function polarApiBase() {
  return polarEnvironment() === "sandbox"
    ? "https://sandbox-api.polar.sh"
    : "https://api.polar.sh";
}

/** Polar primary; Stripe only as dormant fallback when Polar unset. */
export function billingProvider() {
  if (polarConfigured()) return "polar";
  if (stripeConfigured()) return "stripe";
  return null;
}

export function paymentsConfigured() {
  return billingProvider() !== null;
}

export const POLAR_CATALOG = [
  { key: "launch", name: "YouTube Automation — Launch plan", dollars: PLANS.launch.price, description: `${PLANS.launch.quota} videos/month, hands-off idea to published.` },
  { key: "growth", name: "YouTube Automation — Growth plan", dollars: PLANS.growth.price, description: `${PLANS.growth.quota} videos/month, hands-off idea to published.` },
  { key: "scale", name: "YouTube Automation — Scale plan", dollars: PLANS.scale.price, description: `${PLANS.scale.quota} videos/month, hands-off idea to published.` },
  { key: "launch_first", name: "YouTube Automation — Launch plan (first month incl. setup)", dollars: PLANS.launch.price + SETUP_FEE, description: `First month: Launch plan $${PLANS.launch.price} + one-time setup $${SETUP_FEE}. Renews at $${PLANS.launch.price}/month from month 2.` },
  { key: "growth_first", name: "YouTube Automation — Growth plan (first month incl. setup)", dollars: PLANS.growth.price + SETUP_FEE, description: `First month: Growth plan $${PLANS.growth.price} + one-time setup $${SETUP_FEE}. Renews at $${PLANS.growth.price}/month from month 2.` },
  { key: "scale_first", name: "YouTube Automation — Scale plan (first month incl. setup)", dollars: PLANS.scale.price + SETUP_FEE, description: `First month: Scale plan $${PLANS.scale.price} + one-time setup $${SETUP_FEE}. Renews at $${PLANS.scale.price}/month from month 2.` },
];

export const POLAR_FOUNDING_DISCOUNT_NAME = "Founding Growth — $350/mo for 3 months";

async function polarRequest(path, params, { method = "POST", fetchImpl = fetch } = {}) {
  const token = process.env.POLAR_ACCESS_TOKEN;
  if (!token) throw new Error("payments_not_connected");
  const response = await fetchImpl(`${polarApiBase()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Polar-Version": POLAR_API_VERSION,
      "Content-Type": "application/json",
    },
    body: method === "GET" ? undefined : JSON.stringify(params || {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.detail;
    const message = (typeof detail === "string" && detail)
      || data?.error?.message
      || `Polar request failed (${response.status})`;
    const error = new Error(message);
    error.status = response.status;
    error.polarDetail = detail;
    throw error;
  }
  return data;
}

function productEnvOverride(key) {
  const map = {
    launch: process.env.POLAR_PRODUCT_LAUNCH,
    growth: process.env.POLAR_PRODUCT_GROWTH,
    scale: process.env.POLAR_PRODUCT_SCALE,
  };
  return map[key] || null;
}

/**
 * Ensure the Polar catalog exists. `cache` is {get, set} async
 * callbacks persisting a JSON object (settings table in production,
 * in-memory in tests/demo). Returns {products:{key:id}, discountId}.
 */
export async function ensurePolarCatalog(cache = {}, { fetchImpl = fetch } = {}) {
  const cacheKey = `polar_catalog_${polarEnvironment()}`;
  let cached = {};
  try { cached = (await cache.get?.(cacheKey)) || {}; } catch { cached = {}; }
  const products = { ...(cached.products || {}) };
  let discountId = cached.discountId || null;
  let dirty = false;

  const missing = POLAR_CATALOG.filter((item) => !products[item.key] && !productEnvOverride(item.key));
  if (missing.length) {
    // Find already-created products by metadata before creating new ones.
    const listed = await polarRequest("/v1/products/?limit=100&is_archived=false", null, { method: "GET", fetchImpl })
      .catch(() => ({ items: [] }));
    for (const item of missing) {
      const found = (listed.items || []).find(
        (p) => p.metadata?.studio_key === item.key || p.name === item.name,
      );
      if (found) { products[item.key] = found.id; dirty = true; }
    }
    for (const item of missing) {
      if (products[item.key]) continue;
      const created = await polarRequest("/v1/products/", {
        name: item.name,
        description: item.description,
        recurring_interval: "month",
        recurring_interval_count: 1,
        prices: [{ amount_type: "fixed", price_amount: item.dollars * 100, price_currency: "usd" }],
        metadata: { studio_key: item.key },
      }, { fetchImpl });
      products[item.key] = created.id;
      dirty = true;
    }
  }
  for (const item of POLAR_CATALOG) {
    const override = productEnvOverride(item.key);
    if (override) products[item.key] = override;
  }

  if (!discountId) {
    const listed = await polarRequest(
      `/v1/discounts/?limit=100&query=${encodeURIComponent("Founding Growth")}`,
      null, { method: "GET", fetchImpl },
    ).catch(() => ({ items: [] }));
    const found = (listed.items || []).find(
      (d) => d.metadata?.studio_key === "founding_growth" || d.name === POLAR_FOUNDING_DISCOUNT_NAME,
    );
    if (found) {
      discountId = found.id;
    } else {
      const created = await polarRequest("/v1/discounts/", {
        name: POLAR_FOUNDING_DISCOUNT_NAME,
        type: "percentage",
        basis_points: 3000,
        duration: "repeating",
        duration_in_months: 3,
        products: [products.growth],
        max_redemptions_per_customer: 1,
        metadata: { studio_key: "founding_growth" },
      }, { fetchImpl });
      discountId = created.id;
    }
    dirty = true;
  }

  if (dirty) {
    try { await cache.set?.(cacheKey, { products, discountId }); } catch { /* cache is an optimization */ }
  }
  return { products, discountId };
}

/** Pure Polar checkout payload; exported for tests. */
export function polarCheckoutParams(client, origin, catalog) {
  const founding = Boolean(client.founding) && client.plan === "growth";
  const productKey = founding ? "growth" : `${client.plan}_first`;
  const params = {
    products: [catalog.products[productKey]],
    external_customer_id: String(client.id),
    customer_email: client.loginEmail || client.email,
    customer_name: client.name || undefined,
    currency: "usd",
    allow_discount_codes: false,
    success_url: `${origin}/portal?checkout=success`,
    return_url: `${origin}/portal`,
    metadata: {
      clientId: String(client.id),
      plan: client.plan,
      founding: founding ? "true" : "false",
      setupFeeIncluded: founding ? "false" : "true",
      productKey,
    },
  };
  if (founding) params.discount_id = catalog.discountId;
  return params;
}

export async function createPolarCheckout(client, origin, cache, { fetchImpl = fetch } = {}) {
  const catalog = await ensurePolarCatalog(cache, { fetchImpl });
  const checkout = await polarRequest(
    "/v1/checkouts/",
    polarCheckoutParams(client, origin, catalog),
    { fetchImpl },
  );
  return { url: checkout.url, sessionId: checkout.id, provider: "polar" };
}

/**
 * After a first-month (plan+setup) subscription activates, schedule
 * the switch to the regular plan product at next period so month 2+
 * bills the plan price only. No-op when already scheduled/regular.
 */
export async function scheduleSetupFeeSwitch(subscription, cache, { fetchImpl = fetch } = {}) {
  const meta = subscription?.metadata || {};
  if (meta.setupFeeIncluded !== "true" || !meta.plan) return { skipped: true };
  if (subscription.pending_update) return { skipped: true, alreadyScheduled: true };
  const catalog = await ensurePolarCatalog(cache, { fetchImpl });
  const regularId = catalog.products[meta.plan];
  if (!regularId || subscription.product_id === regularId) return { skipped: true };
  await polarRequest(`/v1/subscriptions/${subscription.id}`, {
    product_id: regularId,
    proration_behavior: "next_period",
  }, { method: "PATCH", fetchImpl });
  return { scheduled: true, productId: regularId };
}

export async function createPolarPortalSession(client, origin, { fetchImpl = fetch } = {}) {
  const session = await polarRequest("/v1/customer-sessions/", {
    external_customer_id: String(client.id),
    return_url: `${origin}/portal`,
  }, { fetchImpl });
  return { url: session.customer_portal_url, provider: "polar" };
}

/**
 * Verify a Polar (Standard Webhooks) signature. Tries both key
 * derivations Polar documents: base64-decoded whsec_ secret (new)
 * and UTF-8 bytes of the full secret string (pre-2026-09-08).
 */
export function verifyPolarSignature(rawBody, headers, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  const id = headers?.["webhook-id"];
  const timestamp = headers?.["webhook-timestamp"];
  const signature = headers?.["webhook-signature"];
  if (!rawBody || !id || !timestamp || !signature || !secret) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > 300) return false;
  const signed = `${id}.${timestamp}.${rawBody}`;
  const keys = [];
  if (String(secret).startsWith("whsec_")) {
    try { keys.push(Buffer.from(String(secret).slice(6), "base64")); } catch { /* ignore */ }
  }
  keys.push(Buffer.from(String(secret), "utf8"));
  const candidates = String(signature).split(" ")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("v1,"))
    .map((part) => part.slice(3));
  return keys.some((key) => {
    const expected = crypto.createHmac("sha256", key).update(signed).digest();
    return candidates.some((candidate) => {
      try {
        const given = Buffer.from(candidate, "base64");
        return given.length === expected.length && crypto.timingSafeEqual(given, expected);
      } catch { return false; }
    });
  });
}

/** Test helper: sign like Polar (new whsec_ scheme). */
export function signPolarPayload(rawBody, secret, id, timestamp = Math.floor(Date.now() / 1000)) {
  const key = String(secret).startsWith("whsec_")
    ? Buffer.from(String(secret).slice(6), "base64")
    : Buffer.from(String(secret), "utf8");
  const signature = crypto.createHmac("sha256", key)
    .update(`${id}.${timestamp}.${rawBody}`).digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${signature}`,
  };
}
