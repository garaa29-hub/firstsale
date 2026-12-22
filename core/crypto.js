// Small crypto helpers that work in Workers and Node (Web Crypto).
const enc = new TextEncoder();

export function bytesToB64url(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function bytesToB64(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}

export function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function bytesToHex(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}

export async function hmacKey(secret) {
  const raw = typeof secret === "string" ? enc.encode(secret) : secret;
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function hmacRaw(secret, text) {
  const key = await hmacKey(secret);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

export async function hmacHex(secret, text) {
  return bytesToHex(await hmacRaw(secret, text));
}

export function safeEqual(a, b) {
  a = String(a == null ? "" : a);
  b = String(b == null ? "" : b);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

async function appSecret(env) {
  const custom = (env.LICENSE_SECRET || "").trim();
  if (custom) return enc.encode(custom);
  const sk = (env.STRIPE_SECRET_KEY || "").trim();
  if (sk) return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("firstsale-license:" + sk)));
  return enc.encode("firstsale-local-dev-secret");
}

export async function accountToken(env, installId) {
  return bytesToB64url(await hmacRaw(await appSecret(env), "account:" + installId));
}

export async function loginCodeHash(env, email, code) {
  return hmacHex(await appSecret(env), "login:" + String(email || "").toLowerCase() + ":" + String(code || ""));
}

export async function encryptJson(env, obj) {
  const secret = await appSecret(env);
  const digest = await crypto.subtle.digest("SHA-256", secret);
  const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, enc.encode(JSON.stringify(obj))));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv, 0);
  all.set(ct, iv.length);
  return bytesToB64(all);
}

export async function decryptJson(env, blob) {
  try {
    const secret = await appSecret(env);
    const digest = await crypto.subtle.digest("SHA-256", secret);
    const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["decrypt"]);
    const all = b64ToBytes(blob);
    const iv = all.slice(0, 12);
    const ct = all.slice(12);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, ct);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch (e) {
    return null;
  }
}
