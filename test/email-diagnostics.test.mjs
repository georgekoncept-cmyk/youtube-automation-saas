import test from "node:test";
import assert from "node:assert/strict";

delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.BREVO_API_KEY;
delete process.env.RESEND_API_KEY;

const { sendVerificationEmail, sendEmail, sanitizeProviderError } =
  await import("../lib/email-verification.js");
const {
  recordEmailSendStatus, getEmailStatus, demoStore, sendAdminTestEmail,
  signupClient, issueEmailVerificationCode, ensureDemoJobs,
} = await import("../lib/db.js");
const { createSessionToken, isAuthenticated, SESSION_COOKIE } =
  await import("../lib/auth.js");
import { readFile } from "node:fs/promises";

function withBrevoEnv(fn) {
  return async () => {
    const saved = { ...process.env };
    process.env.BREVO_API_KEY = "xkeysib-secret-test-key";
    process.env.EMAIL_FROM_EMAIL = "george@example.com";
    process.env.EMAIL_FROM_NAME = "George Studio";
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    try {
      await fn(errors);
    } finally {
      console.error = originalError;
      for (const k of ["BREVO_API_KEY", "EMAIL_FROM_EMAIL", "EMAIL_FROM_NAME"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };
}

test("provider error capture: status/code/message, sanitized, logged without secrets", withBrevoEnv(async (errors) => {
  const result = await sendVerificationEmail({
    to: "creator@test.local",
    code: "123456",
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      json: async () => ({
        code: "unauthorized",
        message: "Key not found: xkeysib-secret-test-key code 123456 " + "x".repeat(400),
      }),
    }),
  });
  assert.equal(result.sent, false);
  assert.equal(result.configured, true);
  assert.equal(result.provider, "brevo");
  assert.equal(result.providerError.status, 401);
  assert.equal(result.providerError.code, "unauthorized");
  assert.match(result.providerError.message, /Key not found/);
  assert.ok(result.providerError.message.length <= 300);
  const serialized = JSON.stringify(result) + JSON.stringify(errors);
  assert.doesNotMatch(serialized, /123456/);
  assert.doesNotMatch(serialized, /xkeysib-secret-test-key/);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1].status, 401);
}));

test("sanitizeProviderError truncates and redacts", () => {
  const out = sanitizeProviderError("a 999888 " + "b".repeat(500), "999888");
  assert.ok(out.length <= 300);
  assert.doesNotMatch(out, /999888/);
});

test("persistence: recordEmailSendStatus updates getEmailStatus (demo)", withBrevoEnv(async () => {
  demoStore().emailSendStatus = null;
  const before = await getEmailStatus();
  assert.equal(before.provider, "brevo");
  assert.equal(before.configured, true);
  assert.equal(before.senderEmail, "george@example.com");
  assert.equal(before.lastResult, null);

  await recordEmailSendStatus({
    sent: false, configured: true, provider: "brevo",
    providerError: { status: 400, code: "invalid_parameter", message: "sender not verified" },
  });
  const failed = await getEmailStatus();
  assert.equal(failed.lastResult, "failed");
  assert.match(failed.lastError, /HTTP 400/);
  assert.match(failed.lastError, /sender not verified/);
  assert.ok(failed.lastAttemptAt);
  assert.doesNotMatch(JSON.stringify(failed), /xkeysib/);

  await recordEmailSendStatus({ sent: true, configured: true, provider: "brevo", providerError: null });
  const sent = await getEmailStatus();
  assert.equal(sent.lastResult, "sent");
  assert.equal(sent.lastError, null);
}));

test("email-status endpoint: admin session required (route guard + auth check)", withBrevoEnv(async () => {
  // Route handler itself needs Next runtime; guard wiring is checked in
  // source here and exercised live in the demo smoke test (401/200).
  const routeSource = await readFile(
    new URL("../app/api/admin/email-status/route.js", import.meta.url), "utf8",
  );
  assert.match(routeSource, /isAuthenticated\(request\)/);
  assert.match(routeSource, /status: 401/);
  assert.match(routeSource, /getEmailStatus\(\)/);

  const fakeRequest = (cookie) => ({
    headers: { get: (name) => (name === "cookie" ? cookie : null) },
  });
  assert.equal(isAuthenticated(fakeRequest(null)), false);
  assert.equal(isAuthenticated(fakeRequest("yt_client_session=whatever")), false);
  const token = createSessionToken();
  assert.equal(
    isAuthenticated(fakeRequest(`${SESSION_COOKIE}=${encodeURIComponent(token)}`)),
    true,
  );

  const body = await getEmailStatus();
  assert.equal(body.provider, "brevo");
  assert.equal(body.configured, true);
  assert.equal(body.senderEmail, "george@example.com");
  assert.equal(body.senderName, "George Studio");
  assert.ok("lastAttemptAt" in body && "lastResult" in body && "lastError" in body);
  assert.doesNotMatch(JSON.stringify(body), /xkeysib/);
}));

test("sendEmail: generic content via Brevo, verification path unchanged", withBrevoEnv(async () => {
  const calls = [];
  const ok = await sendEmail({
    to: "creator@test.local",
    subject: "Studio email test",
    text: "hello",
    html: "<p>hello</p>",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 201, json: async () => ({}) };
    },
  });
  assert.deepEqual(
    { sent: ok.sent, configured: ok.configured, provider: ok.provider, providerError: ok.providerError },
    { sent: true, configured: true, provider: "brevo", providerError: null },
  );
  assert.equal(calls[0].url, "https://api.brevo.com/v3/smtp/email");
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.subject, "Studio email test");
  assert.equal(body.textContent, "hello");
  assert.equal(body.htmlContent, "<p>hello</p>");
  assert.deepEqual(body.to, [{ email: "creator@test.local" }]);
  assert.deepEqual(body.sender, { name: "George Studio", email: "george@example.com" });

  // Verification emails still carry the code subject/body through sendEmail.
  const codeCall = await sendVerificationEmail({
    to: "creator@test.local",
    code: "654321",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 201, json: async () => ({}) };
    },
  });
  assert.equal(codeCall.sent, true);
  const codeBody = JSON.parse(calls[1].options.body);
  assert.equal(codeBody.subject, "Your confirmation code");
  assert.match(codeBody.textContent, /654321/);
}));

test("admin test email: success and failure shapes, status recorded, no key leakage", withBrevoEnv(async () => {
  demoStore().emailSendStatus = null;
  demoStore().authAttempts = (demoStore().authAttempts || [])
    .filter((a) => a.kind !== "email_test");

  const ok = await sendAdminTestEmail("George@Example.com", {
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.subject, "Studio email test");
      assert.match(body.textContent, /Sent at: \d{4}-\d{2}-\d{2}T/);
      return { ok: true, status: 201, json: async () => ({}) };
    },
  });
  assert.equal(ok.sent, true);
  assert.equal(ok.configured, true);
  assert.equal(ok.provider, "brevo");
  assert.equal(ok.providerError, null);
  assert.equal(ok.to, "george@example.com");
  assert.equal((await getEmailStatus()).lastResult, "sent");

  const failed = await sendAdminTestEmail("george@example.com", {
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        code: "invalid_parameter",
        message: "sender not verified xkeysib-secret-test-key",
      }),
    }),
  });
  assert.equal(failed.sent, false);
  assert.equal(failed.configured, true);
  assert.equal(failed.providerError.status, 400);
  assert.equal(failed.providerError.code, "invalid_parameter");
  assert.match(failed.providerError.message, /sender not verified/);
  assert.doesNotMatch(JSON.stringify(failed), /xkeysib-secret-test-key/);
  const status = await getEmailStatus();
  assert.equal(status.lastResult, "failed");
  assert.match(status.lastError, /sender not verified/);
  assert.doesNotMatch(JSON.stringify(status), /xkeysib/);
}));

test("admin test email: validation, rate limit, unconfigured, route guard", async () => {
  await assert.rejects(
    () => sendAdminTestEmail("not-an-email"),
    (error) => error.code === "invalid_email" && error.statusCode === 400,
  );
  await assert.rejects(
    () => sendAdminTestEmail(""),
    (error) => error.code === "invalid_email",
  );

  // No provider keys in this test: honest not-configured, nothing sent.
  const unconfigured = await sendAdminTestEmail("someone@example.com", {
    fetchImpl: async () => { throw new Error("fetch must not be called"); },
  });
  assert.equal(unconfigured.sent, false);
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.provider, null);
  assert.equal(unconfigured.providerError, null);
  assert.equal((await getEmailStatus()).lastResult, "not_configured");

  // Rate limit: 10/hour per recipient via auth_attempts kind=email_test.
  const store = ensureDemoJobs(demoStore());
  for (let i = 0; i < 10; i += 1) {
    store.authAttempts.push({ kind: "email_test", identifier: "limited@example.com", at: Date.now() });
  }
  await assert.rejects(
    () => sendAdminTestEmail("limited@example.com"),
    (error) => error.code === "rate_limited" && error.statusCode === 429,
  );

  const routeSource = await readFile(
    new URL("../app/api/admin/email-test/route.js", import.meta.url), "utf8",
  );
  assert.match(routeSource, /isAuthenticated\(request\)/);
  assert.match(routeSource, /status: 401/);
  assert.match(routeSource, /sendAdminTestEmail\(body\?\.to\)/);
});

test("cooldown-blocked resend does not overwrite recorded send status", async () => {
  globalThis.__ytDemoStore = {
    clients: [], videos: [], jobs: [], activity: [],
    paymentEvents: [], authAttempts: [],
    nextClientId: 1, nextVideoId: 1, nextJobId: 1, nextActivityId: 1,
  };
  ensureDemoJobs(demoStore());
  const client = await signupClient({
    name: "Cooldown Creator", email: "cooldown@test.local",
    password: "password-123", channelName: "Cooldown Channel",
    channelUrl: "", niche: "Finance", plan: "growth", founding: false,
  }, { ip: "9.9.9.9" });
  // Initial issue records a status (not_configured: no keys in this test).
  await issueEmailVerificationCode(client.id, { initial: true });
  const recorded = { ...(await getEmailStatus()) };
  assert.equal(recorded.lastResult, "not_configured");
  assert.ok(recorded.lastAttemptAt);

  // Resend inside the 60s cooldown throws before any send attempt, so
  // the recorded status must remain exactly as the initial attempt left it.
  await assert.rejects(
    () => issueEmailVerificationCode(client.id),
    (error) => error.code === "code_cooldown" && error.retryAfterSeconds > 0,
  );
  const after = await getEmailStatus();
  assert.equal(after.lastResult, recorded.lastResult);
  assert.equal(after.lastAttemptAt, recorded.lastAttemptAt);
  assert.equal(after.lastError, recorded.lastError);
});
