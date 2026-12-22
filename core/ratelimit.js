// Rate limiter stored in the same table store as the app data.
// One hit per request in a fixed window. Updates are atomic on the Worker (D1 SQL)
// and on Node (the server store updates in one synchronous step). For any other
// store, a per-key in-process queue makes read-modify-write updates run one at a time.
import { ApiError } from "./errors.js";

const TRUSTED_PROXY_VALUES = ["1", "true", "yes"];
const chains = new Map();

function cleanIp(value) {
  const s = String(value || "").trim().slice(0, 80);
  return /^[0-9a-fA-F:.]{2,80}$/.test(s) ? s : "";
}

/* The client IP is used only as a rate-limit key.
   - Cloudflare Workers: Cloudflare sets CF-Connecting-IP. Other headers are client input, so ignore them.
   - Node without TRUST_PROXY: use the socket address that server.js copied into x-firstsale-remote-addr
     (server.js overwrites that header, so a client cannot set it).
   - Node with TRUST_PROXY=1: the app runs behind a trusted proxy. Trust CF-Connecting-IP and the
     right-most X-Forwarded-For entry, which the trusted proxy adds. */
export function clientIp(request, env) {
  const h = request && request.headers;
  if (!h) return "unknown";
  const isNode = !!(env && env.FIRSTSALE_RUNTIME === "node");
  const trustProxy = TRUSTED_PROXY_VALUES.indexOf(String((env && env.TRUST_PROXY) || "").toLowerCase()) !== -1;
  if (!isNode) {
    return cleanIp(h.get("cf-connecting-ip")) || "unknown";
  }
  if (trustProxy) {
    const cf = cleanIp(h.get("cf-connecting-ip"));
    if (cf) return cf;
    const xff = String(h.get("x-forwarded-for") || "").split(",").map(cleanIp).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return cleanIp(h.get("x-firstsale-remote-addr")) || "unknown";
}

/* Run fn only after earlier calls with the same key have finished. */
function serialized(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(function () {});
  chains.set(key, tail);
  tail.then(function () {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

/* Count one hit for bucket+key. Throws 429 when the limit is passed. */
export async function rateLimit(ctx, bucket, key, max, windowMs) {
  const id = "rl:" + bucket + ":" + String(key || "anon").slice(0, 160);
  const now = Date.now();
  let count;
  let resetAt;
  if (ctx.store && typeof ctx.store.incr === "function") {
    const r = await ctx.store.incr("rateLimits", id, windowMs, now);
    count = Number(r && r.count) || 1;
    resetAt = Number(r && r.resetAt) || now + windowMs;
  } else {
    const r = await serialized(id, async function () {
      const doc = await ctx.store.get("rateLimits", id);
      let c = 1;
      let reset = now + windowMs;
      if (doc && Number(doc.resetAt) > now) {
        c = Number(doc.count || 0) + 1;
        reset = Number(doc.resetAt);
      }
      await ctx.store.put("rateLimits", id, "", { count: c, resetAt: reset });
      return { count: c, resetAt: reset };
    });
    count = r.count;
    resetAt = r.resetAt;
  }
  if (count > max) {
    const secs = Math.max(1, Math.ceil((resetAt - now) / 1000));
    throw new ApiError(429, "rate_limited", "Too many requests. Wait " + secs + " seconds and try again.");
  }
  return count;
}
