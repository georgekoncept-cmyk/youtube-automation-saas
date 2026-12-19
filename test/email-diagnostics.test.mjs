import test from "node:test";
import assert from "node:assert/strict";

delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.BREVO_API_KEY;
delete process.env.RESEND_API_KEY;

const { sendVerificationEmail, sanitizeProviderError } =
  await import("../lib/email-verification.js");
const { recordEmailSendStatus, getEmailStatus, demoStore } =
  await import("../lib/db.js");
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
