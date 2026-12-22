// FirstSale — email login. A one-time code sent by email lets a user open the same workspace on another device.
import { ApiError } from "./errors.js";
import { accountToken, loginCodeHash, safeEqual } from "./crypto.js";
import { isEmailConfigured, sendLoginCode } from "./email.js";

const INSTALL_RE = /^[A-Za-z0-9_-]{16,80}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const CODE_TTL_MS = 15 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

function normalizeEmail(v) {
  const email = String(v == null ? "" : v).trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : "";
}

function newAccountOwner() {
  const chars = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let s = "acct_";
  for (let i = 0; i < bytes.length; i++) s += chars[bytes[i] % chars.length];
  return s;
}

function sixDigitCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(n).padStart(6, "0");
}

async function checkInstall(ctx, body) {
  const installId = body && body.installId;
  const token = body && body.token;
  if (typeof installId !== "string" || !INSTALL_RE.test(installId) || typeof token !== "string") {
    throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
  }
  if (!safeEqual(token, await accountToken(ctx.env, installId))) {
    throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
  }
  return installId;
}

export async function accountEmail(ctx, owner) {
  const rows = await ctx.store.list("identities", owner);
  return rows.length ? rows[0].email || "" : "";
}

/* Link a payment email to the workspace, so the plan is not lost when the browser is cleared. Does not overwrite an email that already belongs to another workspace. */
export async function linkEmail(store, rawEmail, owner) {
  const email = normalizeEmail(rawEmail);
  if (!email || !owner) return { email: "", linked: false, taken: false };
  /* A workspace with an email already keeps that email and its plan. */
  const mine = await store.list("identities", owner);
  if (mine.length) return { email: mine.some(function (r) { return r.email === email; }) ? email : (mine[0].email || ""), linked: true, taken: false };
  const existing = await store.get("identities", email);
  if (existing && existing.owner) return { email: email, linked: false, taken: true };
  await store.put("identities", email, owner, { email: email, owner: owner, createdAt: new Date().toISOString() });
  return { email: email, linked: true, taken: false };
}

export async function requestLoginCode(ctx, body) {
  const email = normalizeEmail(body && body.email);
  if (!email) throw new ApiError(400, "invalid_email", "Enter a valid email address.");
  const installId = await checkInstall(ctx, body);
  if (!isEmailConfigured(ctx.env)) {
    throw new ApiError(503, "email_not_configured", "Email login is not connected yet. The owner must add RESEND_API_KEY on the server.");
  }
  const identity = await ctx.store.get("identities", email);
  let owner;
  if (identity && identity.owner) {
    /* Known email: always open the account that owns it. */
    owner = identity.owner;
  } else {
    /* New email: attach the current workspace if this browser is anonymous. If this browser already belongs to another email, start a separate account. */
    const linked = await ctx.store.list("identities", installId);
    owner = linked.length ? newAccountOwner() : installId;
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

export async function verifyLoginCode(ctx, body) {
  const email = normalizeEmail(body && body.email);
  if (!email) throw new ApiError(400, "invalid_email", "Enter a valid email address.");
  await checkInstall(ctx, body);
  const code = String((body && body.code) || "").trim();
  if (!/^\d{6}$/.test(code)) throw new ApiError(400, "invalid_code", "Enter the 6-digit code from the email.");
  const doc = await ctx.store.get("loginCodes", email);
  if (!doc) throw new ApiError(400, "code_expired", "That code has expired. Ask for a new one.");
  if (Date.now() > Number(doc.expiresAt)) {
    await ctx.store.del("loginCodes", email);
    throw new ApiError(400, "code_expired", "That code has expired. Ask for a new one.");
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
  return { ok: true, email: email, installId: owner, token: await accountToken(ctx.env, owner) };
}
