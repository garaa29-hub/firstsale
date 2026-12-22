// FirstSale — server-issued sessions and email login.
// A session token is random, stored hashed on the server, expires, and can be revoked.
// Email login sends a one-time code; a correct code opens the account that owns that email.
import { ApiError } from "./errors.js";
import { loginCodeHash, safeEqual, randomToken, sha256Hex } from "./crypto.js";
import { isEmailConfigured, sendLoginCode } from "./email.js";

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,120}$/;
const CODE_TTL_MS = 15 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function normalizeEmail(v) {
  const email = String(v == null ? "" : v).trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : "";
}

export function newOwner() {
  const chars = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let s = "ws_";
  for (let i = 0; i < bytes.length; i++) s += chars[bytes[i] % chars.length];
  return s;
}

function sixDigitCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(n).padStart(6, "0");
}

/* ---------- sessions ---------- */

export async function createSession(ctx, owner, email) {
  const token = randomToken(32);
  const id = await sha256Hex(token);
  const now = Date.now();
  const doc = {
    owner: owner,
    email: email || "",
    createdAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
    expiresAt: now + SESSION_TTL_MS
  };
  await ctx.store.put("authSessions", id, owner, doc);
  return { token: token, id: id, expiresAt: doc.expiresAt };
}

/* Returns { owner, email, id, doc } for a valid, live token, or null. */
export async function resolveSession(ctx, token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  const id = await sha256Hex(token);
  const doc = await ctx.store.get("authSessions", id);
  if (!doc || !doc.owner) return null;
  if (doc.revokedAt) return null;
  if (Number(doc.expiresAt || 0) <= Date.now()) return null;
  /* Keep lastSeenAt fresh without writing on every call. */
  const seen = Date.parse(doc.lastSeenAt || "") || 0;
  if (Date.now() - seen > 60 * 60 * 1000) {
    try {
      await ctx.store.put("authSessions", id, doc.owner, Object.assign({}, doc, { lastSeenAt: new Date().toISOString() }));
    } catch (e) {
      /* not critical */
    }
  }
  return { owner: doc.owner, email: doc.email || "", id: id, expiresAt: Number(doc.expiresAt) };
}

export async function revokeSession(ctx, session) {
  if (!session || !session.id) return;
  const doc = await ctx.store.get("authSessions", session.id);
  if (!doc) return;
  doc.revokedAt = new Date().toISOString();
  await ctx.store.put("authSessions", session.id, session.owner || "", doc);
}

export async function revokeOwnerSessions(ctx, owner) {
  const rows = await ctx.store.list("authSessions", owner);
  for (const row of rows) {
    if (row._id && !row.revokedAt) {
      await ctx.store.put("authSessions", row._id, owner, Object.assign({}, row, { revokedAt: new Date().toISOString() }));
    }
  }
}

export async function deleteOwnerSessions(ctx, owner) {
  const rows = await ctx.store.list("authSessions", owner);
  for (const row of rows) {
    if (row._id) await ctx.store.del("authSessions", row._id);
  }
}

/* ---------- email link ---------- */

export async function accountEmail(ctx, owner) {
  const rows = await ctx.store.list("identities", owner);
  return rows.length ? rows[0].email || "" : "";
}

/* Link a payment email to the workspace, so the plan is not lost when the browser is cleared.
   Does not overwrite an email that already belongs to another workspace. */
export async function linkEmail(store, rawEmail, owner) {
  const email = normalizeEmail(rawEmail);
  if (!email || !owner) return { email: "", linked: false, taken: false };
  const mine = await store.list("identities", owner);
  if (mine.length) return { email: mine.some(function (r) { return r.email === email; }) ? email : (mine[0].email || ""), linked: true, taken: false };
  const existing = await store.get("identities", email);
  if (existing && existing.owner) return { email: email, linked: false, taken: true };
  await store.put("identities", email, owner, { email: email, owner: owner, createdAt: new Date().toISOString() });
  return { email: email, linked: true, taken: false };
}

/* ---------- email login ---------- */

export async function requestLoginCode(ctx, body, session) {
  const email = normalizeEmail(body && body.email);
  if (!email) throw new ApiError(400, "invalid_email", "Enter a valid email address.");
  if (!session) throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
  if (!isEmailConfigured(ctx.env)) {
    throw new ApiError(503, "email_not_configured", "Email login is not connected yet. The owner must add RESEND_API_KEY on the server.");
  }
  const identity = await ctx.store.get("identities", email);
  let owner;
  if (identity && identity.owner) {
    /* Known email: always open the account that owns it. */
    owner = identity.owner;
  } else {
    /* New email: attach the current workspace if it has no email yet. Otherwise start a new account. */
    const linked = await ctx.store.list("identities", session.owner);
    owner = linked.length ? newOwner() : session.owner;
  }
  const previous = await ctx.store.get("loginCodes", email);
  const now = Date.now();
  if (previous && previous.lastSentAt && now - Number(previous.lastSentAt) < RESEND_MS) {
    throw new ApiError(429, "rate_limited", "Please wait a minute before asking for a new code.");
  }
  const code = sixDigitCode();
  const doc = {
    email: email,
    owner: owner,
    sessionId: session.id,
    codeHash: await loginCodeHash(ctx.env, email, code),
    expiresAt: now + CODE_TTL_MS,
    attempts: 0,
    lastSentAt: now,
    createdAt: new Date(now).toISOString()
  };
  await ctx.store.put("loginCodes", email, owner, doc);
  const sent = await sendLoginCode(ctx.env, { to: email, code: code, lang: body.lang });
  if (!sent.ok) {
    await ctx.store.del("loginCodes", email);
    if (sent.error === "not_configured") {
      throw new ApiError(503, "email_not_configured", "Email login is not connected yet. The owner must add RESEND_API_KEY on the server.");
    }
    throw new ApiError(502, "email_send_failed", "We could not send the email. Try again later.");
  }
  return { ok: true, email: email, existing: !!identity, expiresInMinutes: 15 };
}

export async function verifyLoginCode(ctx, body, session) {
  const email = normalizeEmail(body && body.email);
  if (!email) throw new ApiError(400, "invalid_email", "Enter a valid email address.");
  if (!session) throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
  const code = String((body && body.code) || "").trim();
  if (!/^\d{6}$/.test(code)) throw new ApiError(400, "invalid_code", "Enter the 6-digit code from the email.");
  const doc = await ctx.store.get("loginCodes", email);
  if (!doc) throw new ApiError(400, "code_expired", "That code has expired. Ask for a new one.");
  if (Date.now() > Number(doc.expiresAt)) {
    await ctx.store.del("loginCodes", email);
    throw new ApiError(400, "code_expired", "That code has expired. Ask for a new one.");
  }
  if (doc.sessionId && doc.sessionId !== session.id) {
    throw new ApiError(400, "invalid_code", "Ask for a new code on this browser.");
  }
  if (Number(doc.attempts || 0) >= MAX_ATTEMPTS) {
    await ctx.store.del("loginCodes", email);
    throw new ApiError(400, "too_many_codes", "Too many attempts. Ask for a new code.");
  }
  const hash = await loginCodeHash(ctx.env, email, code);
  if (!safeEqual(hash, doc.codeHash || "")) {
    doc.attempts = Number(doc.attempts || 0) + 1;
    await ctx.store.put("loginCodes", email, doc.owner || "", doc);
    throw new ApiError(400, "invalid_code", "That code is not correct. Check the email and try again.");
  }
  await ctx.store.del("loginCodes", email);
  const identity = await ctx.store.get("identities", email);
  let owner;
  if (identity && identity.owner) {
    owner = identity.owner;
  } else {
    owner = doc.owner;
    await ctx.store.put("identities", email, owner, { email: email, owner: owner, createdAt: new Date().toISOString() });
  }
  /* The browser now works as the email account. Drop the anonymous session if it changed. */
  if (session.owner !== owner) await revokeSession(ctx, session);
  const fresh = await createSession(ctx, owner, email);
  return { ok: true, email: email, installId: owner, token: fresh.token };
}
