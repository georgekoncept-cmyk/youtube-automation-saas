import crypto from "node:crypto";

/**
 * Creator portal auth primitives.
 *
 * - Passwords: scrypt with a per-password random salt, stored as
 *   `scrypt$N$r$p$saltB64$hashB64`. Verified with timingSafeEqual.
 * - Invite tokens: 32 random bytes, shown to the admin exactly once in the
 *   invite URL; only the SHA-256 hash is stored, with a 7-day expiry and
 *   single use (hash cleared when the password is set).
 * - Sessions: HMAC-signed cookie (AUTH_SECRET) with role "client" and the
 *   clientId baked in server-side. A client token can never satisfy the
 *   admin check (different cookie name AND different role), and vice versa.
 */

export const CLIENT_SESSION_COOKIE = "yt_client_session";
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

function secret() {
  return process.env.AUTH_SECRET || "local-demo-only-secret-change-in-production";
}

/* ---------------- passwords ---------------- */

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, {
    N: 16384, r: 8, p: 1,
  });
  return ["scrypt", 16384, 8, 1, salt.toString("base64"), hash.toString("base64")].join("$");
}

export function verifyPassword(password, stored) {
  if (!password || !stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  try {
    const expected = Buffer.from(hashB64, "base64");
    const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, "base64"), expected.length, {
      N: Number(n), r: Number(r), p: Number(p),
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ---------------- invite tokens ---------------- */

export function createInviteToken(now = new Date()) {
  const token = crypto.randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: hashInviteToken(token),
    expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
  };
}

export function hashInviteToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

export function inviteIsValid(storedHash, expiresAt, token, now = new Date()) {
  if (!storedHash || !token) return false;
  const a = Buffer.from(hashInviteToken(token));
  const b = Buffer.from(String(storedHash));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  if (expiresAt && new Date(expiresAt).getTime() < now.getTime()) return false;
  return true;
}

/* ---------------- client sessions ---------------- */

function sign(payload) {
  return crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
}

export function createClientSessionToken(clientId) {
  const payload = Buffer.from(
    JSON.stringify({
      role: "client",
      clientId: Number(clientId),
      exp: Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS,
    }),
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** Returns { clientId } for a valid client token, otherwise null. */
export function verifyClientSessionToken(token) {
  if (!token || typeof token !== "string") return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = sign(payload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.role !== "client" || !Number.isFinite(data.clientId)) return null;
    if (!(data.exp > Math.floor(Date.now() / 1000))) return null;
    return { clientId: Number(data.clientId) };
  } catch {
    return null;
  }
}

export function clientSessionFromRequest(request) {
  const cookie = request.headers.get("cookie") || "";
  const match = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CLIENT_SESSION_COOKIE}=`));
  if (!match) return null;
  return verifyClientSessionToken(
    decodeURIComponent(match.slice(CLIENT_SESSION_COOKIE.length + 1)),
  );
}

export function clientSessionCookie(token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${CLIENT_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_SECONDS}${secure}`;
}

export function clearedClientSessionCookie() {
  return `${CLIENT_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
