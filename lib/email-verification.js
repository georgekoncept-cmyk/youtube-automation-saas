import crypto from "node:crypto";

/**
 * Email confirmation codes for self-serve signup.
 *
 * - 6-digit code from crypto.randomInt, shown to the creator only in the
 *   email (or, in demo mode only, in the signup/resend API response so
 *   the local flow is testable — callers must gate that on demo mode).
 * - Only an HMAC-SHA256 hash is stored, peppered with AUTH_SECRET and
 *   bound to the client id, so a database leak does not reveal codes and
 *   a code cannot be replayed against another account.
 * - 10-minute expiry, max 5 wrong attempts, 60-second resend cooldown
 *   (cooldown/rate-limit bookkeeping lives in lib/db.js via auth_attempts).
 *
 * Sending uses the Resend REST API via fetch — no SDK, free-tier safe.
 * Env: RESEND_API_KEY, EMAIL_FROM (defaults to Resend's testing sender,
 * which only delivers to the Resend account owner's own email; a verified
 * domain is required to email arbitrary creators). When the key is unset
 * nothing is sent and the code is never exposed in UI/API/logs — callers
 * surface an honest "email sending is not connected yet" state.
 */

export const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_RESEND_COOLDOWN_SECONDS = 60;
export const EMAIL_CODE_MAX_SENDS_PER_HOUR = 6;

function pepper() {
  return process.env.AUTH_SECRET || "local-demo-only-secret-change-in-production";
}

export function generateEmailCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

export function hashEmailCode(code, clientId) {
  return crypto
    .createHmac("sha256", pepper())
    .update(`email-code:${clientId}:${String(code || "").trim()}`)
    .digest("hex");
}

export function emailCodeMatches(storedHash, code, clientId) {
  if (!storedHash || !code) return false;
  const expected = Buffer.from(hashEmailCode(code, clientId));
  const actual = Buffer.from(String(storedHash));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function emailSendingConfigured() {
  return Boolean(process.env.RESEND_API_KEY);
}

export function emailFrom() {
  return process.env.EMAIL_FROM || "Studio <onboarding@resend.dev>";
}

/**
 * Send the confirmation code. Never throws and never logs the code.
 * Returns { sent, configured } — configured=false means RESEND_API_KEY
 * is unset and no email left the building.
 */
export async function sendVerificationEmail({ to, code, fetchImpl = fetch } = {}) {
  if (!emailSendingConfigured()) return { sent: false, configured: false };
  try {
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: emailFrom(),
        to: [to],
        subject: "Your confirmation code",
        text: [
          "Welcome to your creator studio.",
          "",
          `Your email confirmation code is: ${code}`,
          "",
          "Enter it on the confirmation page to open your dashboard.",
          "The code expires in 10 minutes. If you did not sign up, ignore this email.",
        ].join("\n"),
        html: [
          "<p>Welcome to your creator studio.</p>",
          `<p>Your email confirmation code is: <strong style="font-size:24px;letter-spacing:4px">${code}</strong></p>`,
          "<p>Enter it on the confirmation page to open your dashboard. ",
          "The code expires in 10 minutes. If you did not sign up, ignore this email.</p>",
        ].join(""),
      }),
    });
    return { sent: Boolean(response?.ok), configured: true };
  } catch {
    return { sent: false, configured: true };
  }
}
