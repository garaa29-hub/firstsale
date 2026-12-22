// Small fixed-window rate limiter stored in the same table store as the app data.
// Good enough for abuse prevention on one Worker or one Node process.
import { ApiError } from "./errors.js";

export function clientIp(request) {
  const h = request && request.headers;
  if (!h) return "unknown";
  const cf = h.get("cf-connecting-ip");
  if (cf) return String(cf).trim().slice(0, 80);
  const xff = h.get("x-forwarded-for");
  if (xff) return String(xff).split(",")[0].trim().slice(0, 80) || "unknown";
  return "local";
}

/* Count one hit for bucket+key. Throws 429 when the limit is passed. */
export async function rateLimit(ctx, bucket, key, max, windowMs) {
  const id = "rl:" + bucket + ":" + String(key || "anon").slice(0, 160);
  const now = Date.now();
  const doc = await ctx.store.get("rateLimits", id);
  let count = 1;
  let resetAt = now + windowMs;
  if (doc && Number(doc.resetAt) > now) {
    count = Number(doc.count || 0) + 1;
    resetAt = Number(doc.resetAt);
  }
  await ctx.store.put("rateLimits", id, "", { count: count, resetAt: resetAt });
  if (count > max) {
    const secs = Math.max(1, Math.ceil((resetAt - now) / 1000));
    throw new ApiError(429, "rate_limited", "Too many requests. Wait " + secs + " seconds and try again.");
  }
  return count;
}
