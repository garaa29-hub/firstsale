// Small crypto helpers that work in Workers and Node (Web Crypto).
import { ApiError } from "./errors.js";

const enc = new TextEncoder();
const DEV_SECRET = "firstsale-local-dev-secret-not-for-production";
export const MIN_SECRET_LENGTH = 32;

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

export function randomToken(bytes) {
  const buf = new Uint8Array(bytes || 32);
  crypto.getRandomValues(buf);
  return bytesToB64url(buf);
}

export async function sha256Hex(text) {
  return bytesToHex(await crypto.subtle.digest("SHA-256", enc.encode(String(text))));
}

/* The app secret signs login codes and encrypts integration credentials.
   Production must set LICENSE_SECRET (at least 32 characters). The local server
   sets FIRSTSALE_DEV_SECRET=1 only when it runs outside production without a secret.
   LICENSE_SECRET_PREVIOUS lets old credentials be read during key rotation. */
export function appSecrets(env) {
  const list = [];
  const current = env && typeof env.LICENSE_SECRET === "string" ? env.LICENSE_SECRET.trim() : "";
  const previous = env && typeof env.LICENSE_SECRET_PREVIOUS === "string" ? env.LICENSE_SECRET_PREVIOUS.trim() : "";
  if (current) {
    if (current.length < MIN_SECRET_LENGTH) {
      throw new ApiError(503, "config_error", "Server setup error: LICENSE_SECRET must be at least 32 characters.");
    }
    list.push(current);
  } else if (env && env.FIRSTSALE_DEV_SECRET === "1") {
    list.push(DEV_SECRET);
  } else {
    throw new ApiError(503, "config_error", "Server setup error: set LICENSE_SECRET (at least 32 characters) on the server.");
  }
  if (previous && previous.length >= MIN_SECRET_LENGTH) list.push(previous);
  return list;
}

export function hasUsableSecret(env) {
  try {
    appSecrets(env);
    return true;
  } catch (e) {
    return false;
  }
}

async function deriveKey(secret) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode("firstsale-key:" + secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function loginCodeHash(env, email, code) {
  const secret = appSecrets(env)[0];
  return hmacHex(secret, "login:" + String(email || "").toLowerCase() + ":" + String(code || ""));
}

export async function encryptJson(env, obj) {
  const secret = appSecrets(env)[0];
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, enc.encode(JSON.stringify(obj))));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv, 0);
  all.set(ct, iv.length);
  return "v1:" + bytesToB64(all);
}

export async function decryptJson(env, blob) {
  if (typeof blob !== "string" || !blob) return null;
  const data = blob.startsWith("v1:") ? blob.slice(3) : blob;
  let all;
  try {
    all = b64ToBytes(data);
  } catch (e) {
    return null;
  }
  const iv = all.slice(0, 12);
  const ct = all.slice(12);
  let secrets;
  try {
    secrets = appSecrets(env);
  } catch (e) {
    return null;
  }
  for (const secret of secrets) {
    try {
      const key = await deriveKey(secret);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, ct);
      return JSON.parse(new TextDecoder().decode(plain));
    } catch (e) {
      /* try the previous key */
    }
  }
  return null;
}
