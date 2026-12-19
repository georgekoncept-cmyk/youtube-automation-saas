import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Demo mode: no DATABASE_URL/POSTGRES_URL, no Brevo/Resend/Stripe keys.
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.BREVO_API_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;
delete process.env.EMAIL_FROM_NAME;
delete process.env.EMAIL_FROM_EMAIL;
delete process.env.STRIPE_SECRET_KEY;

const {
  signupClient, getPortalState, getPortalVerification,
  issueEmailVerificationCode, verifyEmailCode, assertPortalCanUse,
  portalApproveVideo, portalRequestChanges, updatePortalSettings,
  simulateDemoPayment, createClientInvite, acceptClientInvite,
  backfillLegacyEmailVerification, ensureDemoJobs, demoStore,
  EMAIL_VERIFICATION_MIGRATION_SQL,
} = await import("../lib/db.js");
const {
  generateEmailCode, hashEmailCode, emailCodeMatches,
  sendVerificationEmail, emailSendingConfigured, emailProvider,
  emailSender, parseEmailFrom,
  EMAIL_CODE_TTL_MS, EMAIL_CODE_MAX_ATTEMPTS,
} = await import("../lib/email-verification.js");

const EMAIL_ENV_KEYS = [
  "BREVO_API_KEY", "RESEND_API_KEY",
  "EMAIL_FROM", "EMAIL_FROM_NAME", "EMAIL_FROM_EMAIL",
];
function withEmailEnv(vars, fn) {
  return async () => {
    for (const key of EMAIL_ENV_KEYS) delete process.env[key];
    Object.assign(process.env, vars);
    try {
      await fn();
    } finally {
      for (const key of EMAIL_ENV_KEYS) delete process.env[key];
    }
  };
}
const { clientAccess } = await import("../lib/domain.js");

function resetStore() {
  globalThis.__ytDemoStore = {
    clients: [], videos: [], jobs: [], activity: [],
    paymentEvents: [], authAttempts: [],
    nextClientId: 1, nextVideoId: 1, nextJobId: 1, nextActivityId: 1,
  };
  return ensureDemoJobs(demoStore());
}

const signup = (overrides = {}) => ({
  name: "Preview Creator", email: "preview@test.local", password: "password-123",
  channelName: "Preview Channel", channelUrl: "", niche: "Finance",
  plan: "growth", founding: false, ...overrides,
});

async function signupAndIssue(overrides = {}, ip = "7.7.7.7") {
  const client = await signupClient(signup(overrides), { ip });
  const issued = await issueEmailVerificationCode(client.id, { initial: true });
  return { client, issued };
}

test("public pages contain no admin links or text", () => {
  const publicPages = [
    "app/page.js",
    "app/signup/page.js",
    "app/portal/login/page.js",
    "app/portal/invite/[token]/page.js",
    "app/verify-email/page.js",
    "components/Portal.js",
  ];
  for (const path of publicPages) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /admin/i, `${path} must not mention admin`);
    assert.doesNotMatch(source, /href="\/login"/, `${path} must not link the login page`);
    assert.doesNotMatch(source, /href="\/admin"/, `${path} must not link the back office`);
  }
  const landing = readFileSync(new URL("../app/page.js", import.meta.url), "utf8");
  assert.match(landing, /Creator login/);
  assert.match(landing, /Get started/);
});

test("code primitives: 6 digits, hashed storage, bound to client", () => {
  for (let i = 0; i < 50; i += 1) assert.match(generateEmailCode(), /^\d{6}$/);
  const hash = hashEmailCode("123456", 42);
  assert.notEqual(hash, "123456");
  assert.equal(emailCodeMatches(hash, "123456", 42), true);
  assert.equal(emailCodeMatches(hash, "123457", 42), false);
  assert.equal(emailCodeMatches(hash, "123456", 43), false); // other account
  assert.equal(EMAIL_CODE_TTL_MS, 10 * 60 * 1000);
  assert.equal(EMAIL_CODE_MAX_ATTEMPTS, 5);
});

test("email sending: unconfigured sends nothing and exposes no code", async () => {
  assert.equal(emailProvider(), null);
  assert.equal(emailSendingConfigured(), false);
  let called = false;
  const result = await sendVerificationEmail({
    to: "a@test.local",
    code: "123456",
    fetchImpl: async () => { called = true; return { ok: true }; },
  });
  assert.equal(called, false);
  assert.deepEqual(result, { sent: false, configured: false, provider: null, providerError: null });
  assert.doesNotMatch(JSON.stringify(result), /123456/);
});

test("email sending: Brevo posts the transactional shape with api-key header", withEmailEnv(
  {
    BREVO_API_KEY: "xkeysib-test",
    EMAIL_FROM_EMAIL: "george@example.com",
    EMAIL_FROM_NAME: "George Studio",
  },
  async () => {
    assert.equal(emailProvider(), "brevo");
    assert.equal(emailSendingConfigured(), true);
    let seen;
    const result = await sendVerificationEmail({
      to: "creator@test.local",
      code: "654321",
      fetchImpl: async (url, options) => {
        seen = { url, options };
        return { ok: true, status: 201 };
      },
    });
    assert.deepEqual(result, { sent: true, configured: true, provider: "brevo", providerError: null });
    assert.equal(seen.url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(seen.options.method, "POST");
    assert.equal(seen.options.headers["api-key"], "xkeysib-test");
    assert.equal(seen.options.headers["Content-Type"], "application/json");
    const body = JSON.parse(seen.options.body);
    assert.deepEqual(body.sender, { name: "George Studio", email: "george@example.com" });
    assert.deepEqual(body.to, [{ email: "creator@test.local" }]);
    assert.equal(body.subject, "Your confirmation code");
    assert.match(body.textContent, /654321/);
    assert.match(body.textContent, /expires in 10 minutes/);
    assert.match(body.htmlContent, /654321/);
  },
));

test("email sending: Brevo wins over Resend when both keys are set", withEmailEnv(
  {
    BREVO_API_KEY: "xkeysib-test",
    RESEND_API_KEY: "re_test_key",
    EMAIL_FROM_EMAIL: "george@example.com",
  },
  async () => {
    assert.equal(emailProvider(), "brevo");
    let seenUrl;
    const result = await sendVerificationEmail({
      to: "creator@test.local",
      code: "111222",
      fetchImpl: async (url) => { seenUrl = url; return { ok: true }; },
    });
    assert.equal(result.provider, "brevo");
    assert.equal(seenUrl, "https://api.brevo.com/v3/smtp/email");
    // Default display name when EMAIL_FROM_NAME is unset.
    assert.equal(emailSender().name, "Studio");
  },
));

test("email sending: legacy EMAIL_FROM is parsed for the Brevo sender", withEmailEnv(
  { BREVO_API_KEY: "xkeysib-test", EMAIL_FROM: "George Studio <george@example.com>" },
  async () => {
    assert.deepEqual(parseEmailFrom("George Studio <george@example.com>"), {
      name: "George Studio", email: "george@example.com",
    });
    assert.deepEqual(parseEmailFrom("george@example.com"), {
      name: null, email: "george@example.com",
    });
    assert.equal(parseEmailFrom("not an address"), null);
    assert.equal(emailSendingConfigured(), true);
    let seen;
    await sendVerificationEmail({
      to: "creator@test.local",
      code: "333444",
      fetchImpl: async (url, options) => { seen = { url, options }; return { ok: true }; },
    });
    const body = JSON.parse(seen.options.body);
    assert.deepEqual(body.sender, { name: "George Studio", email: "george@example.com" });
  },
));

test("email sending: Brevo key without a sender address is not configured", withEmailEnv(
  { BREVO_API_KEY: "xkeysib-test" },
  async () => {
    assert.equal(emailProvider(), "brevo");
    assert.equal(emailSendingConfigured(), false);
    let called = false;
    const result = await sendVerificationEmail({
      to: "creator@test.local",
      code: "555666",
      fetchImpl: async () => { called = true; return { ok: true }; },
    });
    assert.equal(called, false);
    assert.deepEqual(result, { sent: false, configured: false, provider: "brevo", providerError: null });
    assert.doesNotMatch(JSON.stringify(result), /555666/);
  },
));

test("email sending: Brevo error response and network failure never throw", withEmailEnv(
  { BREVO_API_KEY: "xkeysib-test", EMAIL_FROM_EMAIL: "george@example.com" },
  async () => {
    const rejected = await sendVerificationEmail({
      to: "creator@test.local",
      code: "777888",
      fetchImpl: async () => ({ ok: false, status: 400 }),
    });
    assert.equal(rejected.sent, false);
    assert.equal(rejected.configured, true);
    assert.equal(rejected.provider, "brevo");
    assert.equal(rejected.providerError.status, 400);
    const offline = await sendVerificationEmail({
      to: "creator@test.local",
      code: "777888",
      fetchImpl: async () => { throw new Error("network down"); },
    });
    assert.equal(offline.sent, false);
    assert.equal(offline.providerError.code, "network_error");
    assert.doesNotMatch(JSON.stringify([rejected, offline]), /777888/);
  },
));

test("email sending: Resend remains the fallback with the code in the email only", withEmailEnv(
  { RESEND_API_KEY: "re_test_key" },
  async () => {
    assert.equal(emailProvider(), "resend");
    assert.equal(emailSendingConfigured(), true);
    let seen;
    const result = await sendVerificationEmail({
      to: "creator@test.local",
      code: "654321",
      fetchImpl: async (url, options) => {
        seen = { url, options };
        return { ok: true };
      },
    });
    assert.deepEqual(result, { sent: true, configured: true, provider: "resend", providerError: null });
    assert.equal(seen.url, "https://api.resend.com/emails");
    assert.match(seen.options.headers.Authorization, /^Bearer /);
    const body = JSON.parse(seen.options.body);
    assert.deepEqual(body.to, ["creator@test.local"]);
    assert.match(body.text, /654321/);
  },
));

test("unverified signup gets verification info only, no dashboard data", async () => {
  const store = resetStore();
  const { client, issued } = await signupAndIssue();
  assert.match(issued.demoCode, /^\d{6}$/); // demo mode only
  assert.equal(issued.sent, false); // no email provider key in tests
  assert.equal(issued.emailSendingConfigured, false);

  // Even with a video on file, nothing leaks before confirmation.
  const now = new Date().toISOString();
  store.videos.push({
    id: 1, clientId: client.id, title: "Secret Video", keyword: "kw",
    stage: "script", approvalStatus: "pending", scheduledDate: null,
    youtubeUrl: "", notes: "", isDemo: true, publishedAt: null, createdAt: now,
  });
  ensureDemoJobs(store);

  const state = await getPortalState(client.id);
  assert.equal(state.access.level, "unverified");
  assert.equal(state.verification.required, true);
  assert.equal(state.verification.email, "preview@test.local");
  assert.equal(state.videos.length, 0);
  assert.equal(state.activity.length, 0);
  assert.equal(state.client.emailCodeHash, undefined);

  const verification = await getPortalVerification(client.id);
  assert.equal(verification.emailVerified, false);

  await assert.rejects(
    () => assertPortalCanUse(client.id),
    (error) => error.code === "email_verification_required" && error.statusCode === 403,
  );
});

test("wrong codes count attempts; 5th wrong invalidates the code", async () => {
  resetStore();
  const { client, issued } = await signupAndIssue();
  const wrong = issued.demoCode === "000000" ? "000001" : "000000";
  for (let i = 1; i < EMAIL_CODE_MAX_ATTEMPTS; i += 1) {
    await assert.rejects(
      () => verifyEmailCode(client.id, wrong),
      (error) => error.code === "invalid_code",
    );
  }
  await assert.rejects(
    () => verifyEmailCode(client.id, wrong),
    (error) => error.code === "code_attempts_exhausted",
  );
  // Even the correct code is dead now; a fresh one is required.
  await assert.rejects(
    () => verifyEmailCode(client.id, issued.demoCode),
    (error) => error.code === "code_expired",
  );
  assert.equal((await getPortalVerification(client.id)).emailVerified, false);
});

test("expired code is rejected; malformed code never counts as attempt", async () => {
  const store = resetStore();
  const { client, issued } = await signupAndIssue();
  await assert.rejects(
    () => verifyEmailCode(client.id, "12345"),
    (error) => error.code === "invalid_code_format",
  );
  const record = store.clients.find((c) => c.id === client.id);
  record.emailCodeExpiresAt = new Date(Date.now() - 1000).toISOString();
  await assert.rejects(
    () => verifyEmailCode(client.id, issued.demoCode),
    (error) => error.code === "code_expired",
  );
});

test("resend cooldown, then new code replaces the old one", async () => {
  const store = resetStore();
  const { client, issued } = await signupAndIssue();
  await assert.rejects(
    () => issueEmailVerificationCode(client.id),
    (error) => error.code === "code_cooldown" && error.retryAfterSeconds > 0,
  );
  // Simulate the cooldown passing.
  for (const attempt of store.authAttempts) attempt.at -= 61000;
  const resent = await issueEmailVerificationCode(client.id);
  assert.match(resent.demoCode, /^\d{6}$/);
  if (resent.demoCode !== issued.demoCode) {
    await assert.rejects(
      () => verifyEmailCode(client.id, issued.demoCode),
      (error) => error.code === "invalid_code",
    );
  }
  const result = await verifyEmailCode(client.id, resent.demoCode);
  assert.equal(result.verified, true);
  assert.equal((await getPortalVerification(client.id)).emailVerified, true);
});

test("verified preview: full dashboard visible, mutations 403, subscribe unlocks", async () => {
  const store = resetStore();
  const { client, issued } = await signupAndIssue();
  await verifyEmailCode(client.id, issued.demoCode);

  const now = new Date().toISOString();
  store.videos.push({
    id: 1, clientId: client.id, title: "Preview Video", keyword: "kw",
    stage: "script", approvalStatus: "pending", scheduledDate: null,
    youtubeUrl: "", notes: "", isDemo: true, publishedAt: null, createdAt: now,
  });
  ensureDemoJobs(store);

  const state = await getPortalState(client.id);
  assert.equal(state.access.level, "preview");
  assert.equal(state.access.canUse, false);
  assert.equal(state.verification.required, false);
  assert.equal(state.videos.length, 1); // data visible in preview
  assert.equal(state.summary.approvalsWaiting, 1);
  assert.equal(state.client.channelName, "Preview Channel");
  assert.equal(state.client.monthlyPrice, 500);

  const subscriptionRequired = (error) =>
    error.code === "subscription_required" && error.statusCode === 403;
  await assert.rejects(() => portalApproveVideo(client.id, 1), subscriptionRequired);
  await assert.rejects(() => portalRequestChanges(client.id, 1, "note"), subscriptionRequired);
  await assert.rejects(
    () => updatePortalSettings(client.id, { channelName: "New Name" }),
    subscriptionRequired,
  );
  assert.equal(store.videos[0].approvalStatus, "pending"); // untouched

  // Subscribe (demo simulation) -> full use.
  await simulateDemoPayment(client.id);
  const active = await getPortalState(client.id);
  assert.equal(active.access.level, "full");
  assert.equal(active.access.canUse, true);
  const approved = await portalApproveVideo(client.id, 1);
  assert.equal(approved.stage, "voiceover");
  const settings = await updatePortalSettings(client.id, {
    channelName: "Preview Channel", channelUrl: "", niche: "Finance",
    voiceStyle: "Warm", topicsToAvoid: "", approvalMode: "script",
  });
  assert.equal(settings.voiceStyle, "Warm");
});

test("invite acceptance verifies email even for an unverified record", async () => {
  const store = resetStore();
  const now = new Date().toISOString();
  store.clients.push({
    id: 1, name: "Invited Creator", email: "invited@test.local",
    loginEmail: null, passwordHash: null, inviteTokenHash: null,
    inviteExpiresAt: null, emailVerifiedAt: null, emailCodeHash: null,
    emailCodeExpiresAt: null, emailCodeAttempts: 0,
    channelName: "Invited Channel", channelUrl: "", niche: "Tech",
    plan: "growth", founding: false, status: "active", monthlyPrice: 500,
    quota: 8, setupFee: 250, notes: "", voiceStyle: "", topicsToAvoid: "",
    approvalMode: "script", isDemo: true, createdAt: now,
  });
  store.nextClientId = 2;
  const invite = await createClientInvite(1);
  await acceptClientInvite(invite.token, "invited-secret-1");
  assert.equal((await getPortalVerification(1)).emailVerified, true);
  const state = await getPortalState(1);
  assert.equal(state.access.level, "full");
});

test("legacy backfill: pre-feature clients verified, pending signups stay unverified", () => {
  const legacy = { id: 1, status: "active" }; // no emailVerifiedAt field at all
  const pending = { id: 2, status: "pending_payment", emailVerifiedAt: null };
  const store = { clients: [legacy, pending] };
  backfillLegacyEmailVerification(store);
  assert.ok(legacy.emailVerifiedAt);
  assert.equal(pending.emailVerifiedAt, null);
  assert.equal(clientAccess(legacy).level, "full");
  assert.equal(clientAccess(pending).level, "unverified");
  // Plain records without the field (fixtures/legacy) are never gated.
  assert.equal(clientAccess({ status: "active" }).level, "full");
});

test("migration SQL backfills only when the column is first added", () => {
  assert.match(EMAIL_VERIFICATION_MIGRATION_SQL, /email_verified_at/);
  assert.match(EMAIL_VERIFICATION_MIGRATION_SQL, /email_code_hash/);
  assert.match(EMAIL_VERIFICATION_MIGRATION_SQL, /email_code_expires_at/);
  assert.match(EMAIL_VERIFICATION_MIGRATION_SQL, /email_code_attempts/);
  // Conditional: backfill inside the column-missing branch only, so
  // re-running never verifies a pending signup.
  const missingBranch = EMAIL_VERIFICATION_MIGRATION_SQL.split("ELSE")[0];
  assert.match(missingBranch, /UPDATE clients SET email_verified_at = now\(\)/);
  const elseBranch = EMAIL_VERIFICATION_MIGRATION_SQL.split("ELSE")[1];
  assert.doesNotMatch(elseBranch, /UPDATE clients SET email_verified_at/);
});
