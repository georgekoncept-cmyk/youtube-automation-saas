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
 * Sending uses a transactional-email REST API via fetch — no SDK,
 * free-tier safe. Provider selection:
 *   1. Brevo (BREVO_API_KEY) — primary. Brevo lets George verify a
 *      single sender address (e.g. his Gmail) with no domain, so codes
 *      can reach any creator. Sender: EMAIL_FROM_EMAIL (the verified
 *      address) + EMAIL_FROM_NAME (default "Studio").
 *   2. Resend (RESEND_API_KEY) — fallback only, kept working.
 *   3. Neither — nothing is sent and the code is never exposed in
 *      UI/API/logs; callers surface an honest "email sending is not
 *      connected yet" state.
 * For compatibility a legacy EMAIL_FROM="Name <email>" is also parsed
 * for the sender name/address when the split vars are unset.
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

/** Parse a legacy EMAIL_FROM value: "Name <email>", "<email>", or "email". */
export function parseEmailFrom(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const angled = raw.match(/^(.*?)\s*<\s*([^<>\s]+@[^<>\s]+)\s*>$/);
  if (angled) {
    const name = angled[1].trim().replace(/^"|"$/g, "").trim();
    return { name: name || null, email: angled[2].trim() };
  }
  if (/^[^\s<>]+@[^\s<>]+$/.test(raw)) return { name: null, email: raw };
  return null;
}

/**
 * Sender identity: EMAIL_FROM_NAME / EMAIL_FROM_EMAIL win, then the
 * parsed legacy EMAIL_FROM, then the default display name. `email` is
 * null when no sender address is configured (Brevo cannot send then;
 * Resend falls back to its testing sender).
 */
export function emailSender() {
  const parsed = parseEmailFrom(process.env.EMAIL_FROM);
  return {
    name: (process.env.EMAIL_FROM_NAME || "").trim() || parsed?.name || "Studio",
    email: (process.env.EMAIL_FROM_EMAIL || "").trim() || parsed?.email || null,
  };
}

/** "Name <email>" form, for providers that take a single from string. */
export function emailFrom() {
  const sender = emailSender();
  if (sender.email) return `${sender.name} <${sender.email}>`;
  return "Studio <onboarding@resend.dev>";
}

/** Brevo is primary, Resend is the fallback, neither = not connected. */
export function emailProvider() {
  if (process.env.BREVO_API_KEY) return "brevo";
  if (process.env.RESEND_API_KEY) return "resend";
  return null;
}

export function emailSendingConfigured() {
  const provider = emailProvider();
  if (!provider) return false;
  // Brevo requires a verified sender address; without one it would
  // reject every send, so report not-connected instead of pretending.
  if (provider === "brevo") return Boolean(emailSender().email);
  return true;
}

function verificationEmailContent(code) {
  return {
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
  };
}

async function sendViaBrevo({ to, code, fetchImpl }) {
  const sender = emailSender();
  const content = verificationEmailContent(code);
  const response = await fetchImpl("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": process.env.BREVO_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      sender: { name: sender.name, email: sender.email },
      to: [{ email: to }],
      subject: content.subject,
      htmlContent: content.html,
      textContent: content.text,
    }),
  });
  return Boolean(response?.ok);
}

async function sendViaResend({ to, code, fetchImpl }) {
  const content = verificationEmailContent(code);
  const response = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: emailFrom(),
      to: [to],
      subject: content.subject,
      text: content.text,
      html: content.html,
    }),
  });
  return Boolean(response?.ok);
}

/**
 * Send the confirmation code. Never throws and never logs the code.
 * Returns { sent, configured, provider } — configured=false means no
 * usable provider is set up and no email left the building. A provider
 * error (bad key, unverified sender, network) returns sent=false with
 * configured=true so callers can offer resend with a generic message;
 * signup itself must still succeed.
 */
export async function sendVerificationEmail({ to, code, fetchImpl = fetch } = {}) {
  const provider = emailProvider();
  if (!emailSendingConfigured()) return { sent: false, configured: false, provider };
  try {
    const sent = provider === "brevo"
      ? await sendViaBrevo({ to, code, fetchImpl })
      : await sendViaResend({ to, code, fetchImpl });
    return { sent, configured: true, provider };
  } catch {
    return { sent: false, configured: true, provider };
  }
}
