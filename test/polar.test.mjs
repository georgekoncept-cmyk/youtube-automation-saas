import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.STRIPE_SECRET_KEY;
process.env.POLAR_ACCESS_TOKEN = "polar_test_token";
process.env.POLAR_ENVIRONMENT = "sandbox";

const {
  billingProvider, polarApiBase, ensurePolarCatalog, polarCheckoutParams,
  createPolarCheckout, scheduleSetupFeeSwitch, verifyPolarSignature,
  signPolarPayload, POLAR_CATALOG,
} = await import("../lib/billing.js");
const {
  signupClient, applyPaymentEvent, getState, demoStore, ensureDemoJobs,
  issueEmailVerificationCode, verifyEmailCode, getPortalState,
} = await import("../lib/db.js");

function resetStore() {
  globalThis.__ytDemoStore = {
    clients: [], videos: [], jobs: [], activity: [],
    paymentEvents: [], authAttempts: [],
    nextClientId: 1, nextVideoId: 1, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

const signup = (overrides = {}) => ({
  name: "Polar Creator", email: "polar@test.local", password: "password-123",
  channelName: "Polar Channel", channelUrl: "", niche: "Finance",
  plan: "growth", founding: false, ...overrides,
});

async function signupVerified(overrides = {}, ip = "8.8.8.8") {
  const client = await signupClient(signup(overrides), { ip });
  const issued = await issueEmailVerificationCode(client.id, { initial: true });
  await verifyEmailCode(client.id, issued.demoCode);
  return client;
}

function mockPolarFetch(calls) {
  return async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method: options.method || "GET", body, headers: options.headers });
    const json = (data, status = 200) => ({
      ok: status < 300, status, json: async () => data,
    });
    if (url.includes("/v1/products/?")) return json({ items: [] });
    if (url.endsWith("/v1/products/")) {
      return json({ id: `prod_${body.metadata.studio_key}` }, 201);
    }
    if (url.includes("/v1/discounts/?")) return json({ items: [] });
    if (url.endsWith("/v1/discounts/")) return json({ id: "disc_founding" }, 201);
    if (url.endsWith("/v1/checkouts/")) {
      return json({ id: "chk_1", url: "https://sandbox.polar.sh/checkout/chk_1" }, 201);
    }
    if (url.includes("/v1/subscriptions/")) return json({ id: "sub_1" });
    if (url.endsWith("/v1/customer-sessions/")) {
      return json({ customer_portal_url: "https://sandbox.polar.sh/org/portal?token=x" }, 201);
    }
    return json({ detail: "not found" }, 404);
  };
}

test("provider selection: Polar primary, sandbox base URL", () => {
  assert.equal(billingProvider(), "polar");
  assert.equal(polarApiBase(), "https://sandbox-api.polar.sh");
});

test("catalog auto-creates products + founding discount and caches ids", async () => {
  const calls = [];
  const cacheStore = {};
  const cache = {
    get: async (k) => cacheStore[k] || null,
    set: async (k, v) => { cacheStore[k] = v; },
  };
  const catalog = await ensurePolarCatalog(cache, { fetchImpl: mockPolarFetch(calls) });
  assert.equal(Object.keys(catalog.products).length, POLAR_CATALOG.length);
  assert.equal(catalog.products.growth_first, "prod_growth_first");
  assert.equal(catalog.discountId, "disc_founding");

  const created = calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/products/"));
  const growthFirst = created.find((c) => c.body.metadata.studio_key === "growth_first");
  assert.equal(growthFirst.body.prices[0].price_amount, 75000); // $500 + $250 setup
  assert.equal(growthFirst.body.prices[0].price_currency, "usd");
  assert.equal(growthFirst.body.recurring_interval, "month");
  const discount = calls.find((c) => c.url.endsWith("/v1/discounts/"));
  assert.equal(discount.body.basis_points, 3000);
  assert.equal(discount.body.duration, "repeating");
  assert.equal(discount.body.duration_in_months, 3);
  assert.deepEqual(discount.body.products, ["prod_growth"]);

  // Second call hits cache: no new product creation.
  const calls2 = [];
  await ensurePolarCatalog(cache, { fetchImpl: mockPolarFetch(calls2) });
  assert.equal(calls2.length, 0);
});

test("checkout payload: first-month product, founding uses Growth + discount", async () => {
  const catalog = {
    products: { growth: "prod_growth", growth_first: "prod_growth_first", launch_first: "prod_launch_first" },
    discountId: "disc_founding",
  };
  const regular = polarCheckoutParams(
    { id: 7, plan: "growth", founding: false, loginEmail: "a@b.co", name: "A" },
    "https://app.example", catalog,
  );
  assert.deepEqual(regular.products, ["prod_growth_first"]);
  assert.equal(regular.external_customer_id, "7");
  assert.equal(regular.customer_email, "a@b.co");
  assert.equal(regular.currency, "usd");
  assert.equal(regular.allow_discount_codes, false);
  assert.equal(regular.metadata.setupFeeIncluded, "true");
  assert.equal(regular.discount_id, undefined);
  assert.match(regular.success_url, /\/portal\?checkout=success$/);

  const founding = polarCheckoutParams(
    { id: 8, plan: "growth", founding: true, loginEmail: "f@b.co", name: "F" },
    "https://app.example", catalog,
  );
  assert.deepEqual(founding.products, ["prod_growth"]);
  assert.equal(founding.discount_id, "disc_founding");
  assert.equal(founding.metadata.setupFeeIncluded, "false");

  const calls = [];
  const cacheStore = { polar_catalog_sandbox: { products: catalog.products, discountId: catalog.discountId } };
  const checkout = await createPolarCheckout(
    { id: 7, plan: "growth", founding: false, loginEmail: "a@b.co", name: "A" },
    "https://app.example",
    { get: async (k) => cacheStore[k], set: async () => {} },
    { fetchImpl: mockPolarFetch(calls) },
  );
  assert.match(checkout.url, /sandbox\.polar\.sh/);
  assert.equal(calls[0].headers.Authorization, "Bearer polar_test_token");
  assert.equal(calls[0].headers["Polar-Version"], "2026-10");
});

test("setup-fee switch schedules regular product next period, once", async () => {
  const calls = [];
  const cacheStore = {
    polar_catalog_sandbox: {
      products: { growth: "prod_growth", growth_first: "prod_growth_first" },
      discountId: "disc_founding",
    },
  };
  const cache = { get: async (k) => cacheStore[k], set: async () => {} };
  const sub = {
    id: "sub_1", product_id: "prod_growth_first", pending_update: null,
    metadata: { clientId: "7", plan: "growth", setupFeeIncluded: "true" },
  };
  const result = await scheduleSetupFeeSwitch(sub, cache, { fetchImpl: mockPolarFetch(calls) });
  assert.equal(result.scheduled, true);
  const patch = calls.find((c) => c.method === "PATCH");
  assert.ok(patch, "expected a subscription PATCH call");
  assert.deepEqual(patch.body, { product_id: "prod_growth", proration_behavior: "next_period" });

  const again = await scheduleSetupFeeSwitch(
    { ...sub, pending_update: { product_id: "prod_growth" } }, cache,
    { fetchImpl: mockPolarFetch([]) },
  );
  assert.equal(again.skipped, true);
});

test("webhook signature: Standard Webhooks verify, tamper/expiry rejected", () => {
  const secret = `whsec_${Buffer.from("test-secret-key").toString("base64")}`;
  const body = JSON.stringify({ type: "subscription.active", data: { id: "sub_1" } });
  const now = Math.floor(Date.now() / 1000);
  const headers = signPolarPayload(body, secret, "msg_1", now);
  assert.equal(verifyPolarSignature(body, headers, secret, now), true);
  assert.equal(verifyPolarSignature(`${body}x`, headers, secret, now), false);
  assert.equal(verifyPolarSignature(body, headers, "whsec_d3Jvbmc=", now), false);
  const old = signPolarPayload(body, secret, "msg_1", now - 3600);
  assert.equal(verifyPolarSignature(body, old, secret, now), false);
});

test("Polar subscription.active activates once; duplicate ignored; MRR counts", async () => {
  resetStore();
  const client = await signupVerified();
  const periodEnd = new Date(Date.now() + 30 * 86400000).toISOString();
  const event = {
    id: "msg_active_1",
    type: "subscription.active",
    data: {
      id: "sub_polar_1", customer_id: "cus_polar_1", status: "active",
      product_id: "prod_growth_first", current_period_end: periodEnd,
      cancel_at_period_end: false,
      metadata: { clientId: String(client.id), plan: "growth", setupFeeIncluded: "true" },
      customer: { external_id: String(client.id), email: client.email },
    },
  };
  const first = await applyPaymentEvent(event);
  assert.equal(first.handled, true);
  const duplicate = await applyPaymentEvent(event);
  assert.equal(duplicate.duplicate, true);

  const state = await getState();
  const stored = state.clients.find((c) => c.id === client.id);
  assert.equal(stored.status, "active");
  assert.equal(stored.paymentProvider, "polar");
  assert.equal(stored.providerSubscriptionId, "sub_polar_1");
  assert.equal(state.summary.mrr, 500);

  const portal = await getPortalState(client.id);
  assert.equal(portal.access.canUse, true);
});

test("Polar past_due, canceled-until-period-end, revoked sync", async () => {
  resetStore();
  const client = await signupVerified({ email: "sync@test.local" }, "8.8.4.4");
  const base = {
    id: "sub_polar_2", customer_id: "cus_polar_2",
    metadata: { clientId: String(client.id), plan: "growth" },
    customer: { external_id: String(client.id) },
  };
  await applyPaymentEvent({ id: "m1", type: "subscription.active", data: { ...base, status: "active", current_period_end: new Date(Date.now() + 86400000).toISOString() } });
  await applyPaymentEvent({ id: "m2", type: "subscription.past_due", data: { ...base, status: "past_due" } });
  let stored = (await getState()).clients.find((c) => c.id === client.id);
  assert.equal(stored.status, "past_due");

  const periodEnd = new Date(Date.now() + 10 * 86400000).toISOString();
  await applyPaymentEvent({ id: "m3", type: "subscription.canceled", data: { ...base, status: "active", cancel_at_period_end: true, ends_at: periodEnd, current_period_end: periodEnd } });
  stored = (await getState()).clients.find((c) => c.id === client.id);
  assert.equal(stored.status, "cancelled");
  assert.equal(stored.cancelAtPeriodEnd, true);
  assert.equal((await getPortalState(client.id)).access.canUse, true);

  await applyPaymentEvent({ id: "m4", type: "subscription.revoked", data: { ...base, status: "canceled", ended_at: new Date().toISOString() } });
  stored = (await getState()).clients.find((c) => c.id === client.id);
  assert.equal(stored.status, "cancelled");
  assert.equal((await getPortalState(client.id)).access.canUse, false);
});

test("incomplete subscription does not activate; order.paid does", async () => {
  resetStore();
  const client = await signupVerified({ email: "inc@test.local" }, "8.8.8.1");
  await applyPaymentEvent({
    id: "m_inc", type: "subscription.created",
    data: { id: "sub_inc", customer_id: "cus_inc", status: "incomplete", metadata: { clientId: String(client.id) } },
  });
  let stored = (await getState()).clients.find((c) => c.id === client.id);
  assert.equal(stored.status, "pending_payment");

  await applyPaymentEvent({
    id: "m_paid", type: "order.paid",
    data: {
      id: "ord_1", status: "paid", subscription_id: "sub_inc", customer_id: "cus_inc",
      metadata: { clientId: String(client.id) },
      subscription: { id: "sub_inc", current_period_end: new Date(Date.now() + 30 * 86400000).toISOString(), metadata: { clientId: String(client.id) } },
    },
  });
  stored = (await getState()).clients.find((c) => c.id === client.id);
  assert.equal(stored.status, "active");
  assert.equal(stored.paymentProvider, "polar");
});

test("user-facing pages mention Polar, never Stripe", () => {
  for (const file of ["app/signup/page.js", "components/Portal.js", "components/Dashboard.js", "app/page.js"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /stripe/i, `${file} still mentions Stripe`);
  }
  const portal = readFileSync(new URL("../components/Portal.js", import.meta.url), "utf8");
  assert.match(portal, /Polar/);
});
