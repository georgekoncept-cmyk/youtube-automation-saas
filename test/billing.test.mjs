import test from "node:test";
import assert from "node:assert/strict";

// Demo mode: no DATABASE_URL/POSTGRES_URL, no Stripe keys in tests.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.STRIPE_SECRET_KEY;

const {
  signupClient, getPortalState, getState, applyPaymentEvent,
  simulateDemoPayment, foundingSpotsRemaining, validateSignup, demoStore,
  ensureDemoJobs, issueEmailVerificationCode, verifyEmailCode,
} = await import("../lib/db.js");

// Signup -> email code -> verified preview (the order creators follow).
async function signupVerified(overrides = {}, ip = "9.9.9.9") {
  const client = await signupClient(signup(overrides), { ip });
  const issued = await issueEmailVerificationCode(client.id, { initial: true });
  await verifyEmailCode(client.id, issued.demoCode);
  return client;
}
const { checkoutParams, verifyStripeSignature, signStripePayload, stripeForm } =
  await import("../lib/billing.js");
const { clientPricing, summarize, clientAccess } = await import("../lib/domain.js");
const { processQueue } = await import("../lib/worker.js");

function resetStore() {
  const now = new Date().toISOString();
  globalThis.__ytDemoStore = {
    clients: [], videos: [], jobs: [], activity: [],
    paymentEvents: [], authAttempts: [],
    nextClientId: 1, nextVideoId: 1, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

const signup = (overrides = {}) => ({
  name: "Test Creator", email: "creator@test.local", password: "password-123",
  channelName: "Test Channel", channelUrl: "", niche: "Finance",
  plan: "growth", founding: false, ...overrides,
});

test("signup validation: founding is Growth-only, fields enforced", () => {
  assert.throws(() => validateSignup(signup({ plan: "launch", founding: true })), /Growth/);
  assert.throws(() => validateSignup(signup({ email: "nope" })), /valid email/);
  assert.throws(() => validateSignup(signup({ password: "short" })), /at least 8/);
  assert.equal(clientPricing("launch", true).monthlyPrice, 250);
  assert.equal(clientPricing("growth", true).monthlyPrice, 350);
  assert.equal(clientPricing("growth", true).setupFee, 0);
});

test("signup creates pending_payment client, excluded from MRR, verify then preview", async () => {
  resetStore();
  const client = await signupClient(signup(), { ip: "1.2.3.4" });
  assert.equal(client.status, "pending_payment");
  assert.equal(client.monthlyPrice, 500);
  assert.equal(client.quota, 8);
  assert.equal(client.emailVerified, false);

  const state = await getState();
  assert.equal(state.summary.mrr, 0);
  assert.equal(state.summary.activeClients, 0);
  assert.equal(state.clients.length, 1);

  // Before email confirmation: no dashboard data, only verification.
  let portal = await getPortalState(client.id);
  assert.equal(portal.access.level, "unverified");
  assert.equal(portal.verification.required, true);
  assert.equal(portal.videos.length, 0);

  // After the 6-digit code: full dashboard preview, features unusable.
  const issued = await issueEmailVerificationCode(client.id, { initial: true });
  await verifyEmailCode(client.id, issued.demoCode);
  portal = await getPortalState(client.id);
  assert.equal(portal.access.level, "preview");
  assert.equal(portal.access.canUse, false);
  assert.equal(portal.access.locked, true); // worker/mutation gate
  assert.equal(portal.client.channelName, "Test Channel");

  // Duplicate email gets a generic error.
  await assert.rejects(() => signupClient(signup(), { ip: "5.6.7.8" }), /could not create/);
});

test("founding reservation cap: 3 spots, 4th founding signup refused", async () => {
  resetStore();
  for (let i = 1; i <= 3; i += 1) {
    const c = await signupClient(
      signup({ email: `founder${i}@test.local`, founding: true }),
      { ip: `10.0.0.${i}` },
    );
    assert.equal(c.monthlyPrice, 350);
    assert.equal(c.setupFee, 0);
    assert.ok(c.foundingReservedUntil);
  }
  assert.equal(await foundingSpotsRemaining(), 0);
  await assert.rejects(
    () => signupClient(signup({ email: "founder4@test.local", founding: true }), { ip: "10.0.0.4" }),
    /founding spots are taken/,
  );
  // Regular Growth still works.
  const regular = await signupClient(signup({ email: "regular@test.local" }), { ip: "10.0.0.5" });
  assert.equal(regular.monthlyPrice, 500);
  assert.equal(regular.setupFee, 250);
});

test("checkout params: setup fee line item; founding coupon on $500 price", () => {
  const regular = checkoutParams(
    { id: 7, plan: "launch", founding: false, loginEmail: "a@test.local" },
    "https://example.com",
  );
  assert.equal(regular.mode, "subscription");
  assert.equal(regular.line_items.length, 2);
  assert.equal(regular.line_items[0].price_data.unit_amount, 25000);
  assert.equal(regular.line_items[1].price_data.unit_amount, 25000);
  assert.equal(regular.metadata.clientId, "7");

  const founding = checkoutParams(
    { id: 8, plan: "growth", founding: true, loginEmail: "b@test.local" },
    "https://example.com",
    { foundingCoupon: true },
  );
  assert.equal(founding.line_items.length, 1); // setup waived
  assert.equal(founding.line_items[0].price_data.unit_amount, 50000);
  assert.equal(founding.discounts[0].coupon, "founding-growth-30-off-3mo");

  const encoded = stripeForm(regular).toString();
  assert.match(encoded, /line_items%5B0%5D%5Bprice_data%5D/);
});

test("webhook signature: valid passes, tampered/old fails", () => {
  const secret = "whsec_test";
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
  const now = Math.floor(Date.now() / 1000);
  assert.equal(verifyStripeSignature(body, signStripePayload(body, secret, now), secret, now), true);
  assert.equal(verifyStripeSignature(`${body}x`, signStripePayload(body, secret, now), secret, now), false);
  assert.equal(verifyStripeSignature(body, signStripePayload(body, secret, now - 3600), secret, now), false);
  assert.equal(verifyStripeSignature(body, signStripePayload(body, "wrong", now), secret, now), false);
});

test("webhook activation is idempotent; duplicate does not double-count", async () => {
  resetStore();
  const client = await signupVerified({}, "2.2.2.2");
  const event = {
    id: "evt_checkout_1",
    type: "checkout.session.completed",
    data: { object: {
      customer: "cus_1", subscription: "sub_1",
      metadata: { clientId: String(client.id) },
      current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
    } },
  };
  const first = await applyPaymentEvent(event);
  assert.equal(first.handled, true);
  const second = await applyPaymentEvent(event);
  assert.equal(second.duplicate, true);

  const portal = await getPortalState(client.id);
  assert.equal(portal.access.level, "full");
  assert.equal(portal.access.locked, false);
  assert.equal(portal.client.status, "active");
  const state = await getState();
  assert.equal(state.summary.mrr, 500);
  assert.equal(state.summary.activeClients, 1);
});

test("past_due grace full use, then preview; subscription deleted cancels", async () => {
  resetStore();
  const client = await signupVerified({}, "3.3.3.3");
  await simulateDemoPayment(client.id);
  await applyPaymentEvent({
    id: "evt_fail_1", type: "invoice.payment_failed",
    data: { object: { metadata: { clientId: String(client.id) } } },
  });
  let portal = await getPortalState(client.id);
  assert.equal(portal.client.status, "past_due");
  assert.equal(portal.access.locked, false); // within grace
  assert.match(portal.access.banner, /payment failed/i);

  const store = demoStore();
  const record = store.clients.find((c) => c.id === client.id);
  record.currentPeriodEnd = new Date(Date.now() - 30 * 86400000).toISOString();
  portal = await getPortalState(client.id);
  assert.equal(portal.access.level, "preview"); // visible, not usable
  assert.equal(portal.access.canUse, false);
  assert.equal(clientAccess(record).reason, "past_due_expired");

  await applyPaymentEvent({
    id: "evt_del_1", type: "customer.subscription.deleted",
    data: { object: { metadata: { clientId: String(client.id) } } },
  });
  portal = await getPortalState(client.id);
  assert.equal(portal.client.status, "cancelled");
});

test("worker gating: pending client skipped, quota enforced", async () => {
  const store = resetStore();
  const pending = await signupVerified({ plan: "launch" }, "4.4.4.4");
  const now = new Date().toISOString();
  const mkVideo = (id, clientId) => ({
    id, clientId, title: `Video ${id}`, keyword: "kw", stage: "idea",
    approvalStatus: "not_needed", scheduledDate: null, youtubeUrl: "",
    notes: "", isDemo: true, publishedAt: null, createdAt: now,
  });
  store.videos.push(mkVideo(1, pending.id));
  ensureDemoJobs(store);
  let summary = await processQueue({ limit: 25 });
  assert.equal(summary.processed, 0);
  assert.equal(summary.gated, 1);
  assert.equal(store.videos[0].stage, "idea");

  // Activate, then exceed Launch quota (4): only first 4 videos eligible.
  await simulateDemoPayment(pending.id);
  for (let id = 2; id <= 6; id += 1) store.videos.push(mkVideo(id, pending.id));
  ensureDemoJobs(store);
  summary = await processQueue({ limit: 25 });
  // Multi-stage chaining: the 4 in-quota videos advance hands-off in
  // one pass; the 2 over-quota videos never start.
  assert.ok(summary.processed >= 4);
  assert.equal(summary.gated, 2);
  assert.equal(store.videos.filter((v) => v.stage === "idea").length, 2);
  assert.equal(store.videos.filter((v) => v.stage !== "idea").length, 4);
});

test("MRR counts active only; founding summary counts paid/reserved", () => {
  const clients = [
    { status: "active", monthlyPrice: 500, founding: false },
    { status: "pending_payment", monthlyPrice: 500, founding: true, foundingReservedUntil: new Date(Date.now() + 600000).toISOString() },
    { status: "past_due", monthlyPrice: 250, founding: false },
    { status: "pending_payment", monthlyPrice: 350, founding: true, foundingReservedUntil: new Date(Date.now() - 600000).toISOString() },
  ];
  const summary = summarize(clients, []);
  assert.equal(summary.mrr, 500);
  assert.equal(summary.foundingUsed, 1);
});
