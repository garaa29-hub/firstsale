// FirstSale — Stripe subscriptions, plan entitlements, and billing portal.
// Every billing action needs the owner from a verified server session.
import { ApiError } from "./errors.js";
import { PLANS, PAID_PLANS, PRICE_ENV, LEGACY_CENTS, PRICE_CURRENCY } from "./plans.js";
import { safeEqual, hmacHex, sha256Hex } from "./crypto.js";
import { linkEmail } from "./auth.js";

const SESSION_RE = /^cs_[A-Za-z0-9_]+$/;
const OWNER_RE = /^[A-Za-z0-9_-]{16,80}$/;

function cfg(env) {
  return {
    secretKey: (env.STRIPE_SECRET_KEY || "").trim(),
    webhookSecret: (env.STRIPE_WEBHOOK_SECRET || "").trim(),
    appUrl: (env.APP_URL || "").trim().replace(/\/+$/, ""),
    apiBase: (env.STRIPE_API_BASE || "https://api.stripe.com").replace(/\/+$/, "")
  };
}

function priceIdFor(env, plan) {
  const id = (env[PRICE_ENV[plan]] || "").trim();
  return /^price_[A-Za-z0-9]+$/.test(id) ? id : "";
}

function legacyPriceId(env) {
  const id = (env.STRIPE_PRICE_ID || "").trim();
  return /^price_[A-Za-z0-9]+$/.test(id) ? id : "";
}

export function planAvailability(env) {
  const out = {};
  PAID_PLANS.forEach(function (p) {
    out[p] = !!priceIdFor(env, p);
  });
  return out;
}

export function isConfigured(env) {
  const c = cfg(env);
  if (!/^sk_(test|live)_/.test(c.secretKey)) return false;
  return PAID_PLANS.some(function (p) {
    return !!priceIdFor(env, p);
  });
}

/* ---------- Stripe API ---------- */
async function stripe(env, method, apiPath, params) {
  const c = cfg(env);
  const init = { method: method, headers: { Authorization: "Bearer " + c.secretKey }, signal: AbortSignal.timeout(15000) };
  if (params) {
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(params).toString();
  }
  let res;
  try {
    res = await fetch(c.apiBase + apiPath, init);
  } catch (e) {
    throw new ApiError(502, "stripe_unreachable", "Could not reach the payment service. Try again.");
  }
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }
  if (!res.ok) {
    const msg = (data.error && data.error.message) || "Payment service error";
    const err = new ApiError(502, "stripe_error", "Payment service error: " + msg);
    err.stripeStatus = res.status;
    throw err;
  }
  return data;
}

function idOf(v) {
  return typeof v === "string" ? v : v && v.id ? v.id : "";
}

function moneyText(cents) {
  return "€" + (cents / 100).toFixed(2);
}

async function assertPlanPrice(env, plan) {
  const priceId = priceIdFor(env, plan);
  if (!priceId) throw new ApiError(503, "plan_not_configured", "This plan is not set up yet.");
  const price = await stripe(env, "GET", "/v1/prices/" + encodeURIComponent(priceId));
  const cents = PLANS[plan].priceCents;
  const ok =
    price &&
    price.active !== false &&
    price.unit_amount === cents &&
    String(price.currency || "").toLowerCase() === PRICE_CURRENCY &&
    price.recurring &&
    price.recurring.interval === "month" &&
    (price.recurring.interval_count === undefined || price.recurring.interval_count === 1);
  if (!ok) {
    throw new ApiError(
      500,
      "price_mismatch",
      "Payment setup error: the Stripe price for " + PLANS[plan].name + " must be a " + moneyText(cents) + " EUR monthly recurring price."
    );
  }
  return price;
}

export function baseUrl(env, request) {
  const c = cfg(env);
  if (c.appUrl) return c.appUrl;
  const h = request.headers;
  const protoRaw = String(h.get("x-forwarded-proto") || new URL(request.url).protocol.replace(":", "")).split(",")[0].trim();
  const proto = protoRaw === "https" ? "https" : "http";
  const host = String(h.get("x-forwarded-host") || h.get("host") || new URL(request.url).host).split(",")[0].trim();
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
    throw new ApiError(500, "bad_host", "Payment setup error: set APP_URL to your public site address.");
  }
  return proto + "://" + host;
}

/* ---------- entitlements ---------- */
async function getRecord(store, owner) {
  return await store.get("entitlements", owner);
}

async function setRecord(store, owner, patch) {
  const prev = (await getRecord(store, owner)) || {};
  const rec = Object.assign({}, prev, patch, { updatedAt: new Date().toISOString() });
  await store.put("entitlements", owner, owner, rec);
  return rec;
}

function checkOwner(owner) {
  if (typeof owner !== "string" || !OWNER_RE.test(owner)) {
    throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
  }
}

/* ---------- checkout ---------- */
export async function createCheckout(env, store, opts) {
  const owner = opts.owner;
  const plan = opts.plan;
  checkOwner(owner);
  if (PAID_PLANS.indexOf(plan) === -1) throw new ApiError(400, "bad_plan", "Unknown plan.");
  if (!/^sk_(test|live)_/.test(cfg(env).secretKey)) {
    throw new ApiError(503, "not_configured", "Payments are not set up yet.");
  }
  await assertPlanPrice(env, plan);

  const base = baseUrl(env, opts.request);
  const priceId = priceIdFor(env, plan);
  const params = {
    mode: "subscription",
    locale: opts.lang === "es" ? "es" : "auto",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    client_reference_id: owner,
    "metadata[install_id]": owner,
    "metadata[plan]": plan,
    "subscription_data[metadata][install_id]": owner,
    "subscription_data[metadata][plan]": plan,
    success_url: base + "/?checkout=success&session_id={CHECKOUT_SESSION_ID}",
    cancel_url: base + "/?checkout=cancel"
  };
  const session = await stripe(env, "POST", "/v1/checkout/sessions", params);
  if (!session || !session.url) throw new ApiError(502, "stripe_error", "Could not start checkout. Try again.");
  return { url: session.url, id: session.id };
}

async function subscriptionFrom(env, value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    return await stripe(env, "GET", "/v1/subscriptions/" + encodeURIComponent(value));
  } catch (e) {
    if (e.code === "stripe_unreachable") throw e;
    return null;
  }
}

function planFromSubscription(env, sub) {
  const items = sub && sub.items && Array.isArray(sub.items.data) ? sub.items.data : [];
  for (const it of items) {
    const pid = it && it.price && it.price.id;
    if (!pid) continue;
    for (const p of PAID_PLANS) {
      if (pid === priceIdFor(env, p)) return p;
    }
    if (pid === legacyPriceId(env)) return "starter";
  }
  return "";
}

export async function confirmCheckout(env, store, opts) {
  const owner = opts.owner;
  checkOwner(owner);
  if (!isConfigured(env)) throw new ApiError(503, "not_configured", "Payments are not set up yet.");
  if (typeof opts.sessionId !== "string" || !SESSION_RE.test(opts.sessionId)) {
    throw new ApiError(400, "bad_session", "Missing checkout session.");
  }
  const session = await stripe(
    env,
    "GET",
    "/v1/checkout/sessions/" + encodeURIComponent(opts.sessionId) + "?expand[]=subscription"
  );
  if (session.client_reference_id !== owner) {
    throw new ApiError(403, "not_owner", "This payment belongs to a different account.");
  }
  const metaOwner = session.metadata && session.metadata.install_id;
  if (metaOwner && metaOwner !== owner) {
    throw new ApiError(403, "not_owner", "This payment belongs to a different account.");
  }
  if (session.mode !== "subscription") {
    throw new ApiError(400, "bad_session", "This is not a monthly subscription payment.");
  }

  const sub = await subscriptionFrom(env, session.subscription);
  const status = sub && sub.status ? sub.status : "inactive";
  if (session.payment_status !== "paid" || !(status === "active" || status === "trialing")) {
    return { pro: false, plan: "free", status: session.payment_status === "paid" ? status : "unpaid" };
  }

  const paidPlan = planFromSubscription(env, sub);
  if (!paidPlan) {
    throw new ApiError(403, "price_mismatch", "This payment is not for one of the current plans.");
  }

  const customerId = idOf(session.customer) || idOf(sub.customer);
  const paidEmail = (session.customer_details && session.customer_details.email) || session.customer_email || "";
  await setRecord(store, owner, {
    status: "active",
    plan: paidPlan,
    customerId: customerId,
    subscriptionId: sub.id || idOf(session.subscription),
    sessionId: session.id || opts.sessionId,
    email: paidEmail
  });
  /* Tie the plan to the email used at checkout right away. */
  const linked = await linkEmail(store, paidEmail, owner);
  return {
    pro: true,
    plan: paidPlan,
    status: "active",
    email: linked.email,
    emailLinked: linked.linked,
    emailTaken: linked.taken
  };
}

/* ---------- billing portal ---------- */
export async function createPortal(env, store, opts) {
  const owner = opts.owner;
  checkOwner(owner);
  if (!isConfigured(env)) throw new ApiError(503, "not_configured", "Payments are not set up yet.");
  const rec = await getRecord(store, owner);
  if (!rec || !rec.customerId) {
    throw new ApiError(400, "no_customer", "No active payment was found for this account.");
  }
  const base = baseUrl(env, opts.request);
  const params = {
    customer: rec.customerId,
    return_url: base + "/?portal=return",
    locale: opts.lang === "es" ? "es" : "auto"
  };
  let session;
  try {
    session = await stripe(env, "POST", "/v1/billing_portal/sessions", params);
  } catch (e) {
    console.error("Could not open billing portal:", e.message);
    throw new ApiError(502, "portal_failed", "Could not open the billing page. Try again.");
  }
  if (!session || !session.url) throw new ApiError(502, "portal_failed", "Could not open the billing page. Try again.");
  return { url: session.url };
}

/* Cancel a live subscription when the account is deleted. Returns { canceled }. */
export async function cancelForDeletion(env, store, owner) {
  const rec = await getRecord(store, owner);
  if (!rec || !rec.subscriptionId) return { canceled: false };
  if (rec.status === "canceled" || rec.status === "incomplete_expired") return { canceled: false };
  if (!/^sk_(test|live)_/.test(cfg(env).secretKey)) {
    throw new ApiError(503, "not_configured", "This account has a paid plan, but payments are not set up on the server. Contact support to cancel it before deleting the data.");
  }
  try {
    await stripe(env, "DELETE", "/v1/subscriptions/" + encodeURIComponent(rec.subscriptionId));
  } catch (e) {
    const msg = String(e && e.message || "").toLowerCase();
    if (e && e.stripeStatus === 404) return { canceled: false };
    if (msg.indexOf("canceled") !== -1 || msg.indexOf("cancel") !== -1) return { canceled: false };
    throw new ApiError(502, "cancel_failed", "We could not cancel the active subscription, so the data was not deleted. Try again or cancel it from Manage subscription first.");
  }
  return { canceled: true };
}

/* ---------- entitlement check ---------- */
export async function checkEntitlement(env, store, owner) {
  if (typeof owner !== "string" || !OWNER_RE.test(owner)) {
    return { pro: false, plan: "free", status: "none" };
  }
  const rec = await getRecord(store, owner);
  if (!rec || !rec.subscriptionId) return { pro: false, plan: "free", status: "none" };

  let status = rec.status || "inactive";
  let planId = rec.plan || "";
  if (isConfigured(env)) {
    try {
      const sub = await stripe(env, "GET", "/v1/subscriptions/" + encodeURIComponent(rec.subscriptionId));
      if (sub && sub.status) {
        status = sub.status;
        const paidPlan = planFromSubscription(env, sub);
        if (paidPlan) planId = paidPlan;
      }
    } catch (e) {
      status = rec.status || "inactive";
    }
  }
  const patch = {};
  if (status !== rec.status) patch.status = status;
  if (planId && planId !== rec.plan) patch.plan = planId;
  if (Object.keys(patch).length) await setRecord(store, owner, patch);
  const active = status === "active" || status === "trialing";
  const plan = active ? (planId && PLANS[planId] ? planId : "starter") : "free";
  return { pro: active, plan: plan, status: status };
}

/* ---------- webhook ---------- */
export async function verifyWebhookSignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  let timestamp = null;
  const sigs = [];
  String(header).split(",").forEach(function (part) {
    const i = part.indexOf("=");
    if (i === -1) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") timestamp = v;
    else if (k === "v1") sigs.push(v);
  });
  if (!timestamp || !sigs.length || !/^\d+$/.test(timestamp)) return false;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > 300) return false;
  const expected = await hmacHex(secret, timestamp + "." + rawBody);
  return sigs.some(function (sig) {
    return safeEqual(sig, expected);
  });
}

async function ownerForSubscription(env, store, sub) {
  const meta = sub && sub.metadata && sub.metadata.install_id;
  if (meta && OWNER_RE.test(meta)) return meta;
  const subId = idOf(sub);
  const customerId = idOf(sub && sub.customer);
  const rows = await store.list("entitlements");
  for (const rec of rows) {
    if ((subId && rec.subscriptionId === subId) || (customerId && rec.customerId === customerId)) return rec._id || "";
  }
  return "";
}

export async function handleWebhook(env, store, rawText, signatureHeader) {
  const c = cfg(env);
  if (!/^whsec_/.test(c.webhookSecret)) {
    throw new ApiError(503, "webhook_not_configured", "Webhook is not set up.");
  }
  if (!(await verifyWebhookSignature(rawText, signatureHeader, c.webhookSecret))) {
    throw new ApiError(400, "bad_signature", "Invalid webhook signature.");
  }

  let event;
  try {
    event = JSON.parse(rawText);
  } catch (e) {
    throw new ApiError(400, "bad_json", "Invalid webhook body.");
  }
  const type = event && event.type;
  const obj = (event && event.data && event.data.object) || {};
  const eventId = String((event && event.id) || "") || "sha256_" + (await sha256Hex(rawText));
  if (!/^[A-Za-z0-9_]{6,120}$/.test(eventId)) throw new ApiError(400, "bad_event", "Invalid webhook event.");
  /* Stripe can send the same event more than once. Handle each event ID only once. */
  const seen = await store.get("stripeEvents", eventId);
  if (seen) return { received: true, handled: false, duplicate: true };
  let handled = false;

  if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
    const owner = (obj.metadata && obj.metadata.install_id) || obj.client_reference_id;
    if (obj.payment_status === "paid" && OWNER_RE.test(owner || "")) {
      let plan = (obj.metadata && obj.metadata.plan) || "";
      let status = "active";
      try {
        const sub = await subscriptionFrom(env, obj.subscription);
        if (sub && sub.status) status = sub.status;
        const p = planFromSubscription(env, sub);
        if (p) plan = p;
      } catch (e) {
        /* keep metadata plan */
      }
      const paidEmail = (obj.customer_details && obj.customer_details.email) || obj.customer_email || "";
      await setRecord(store, owner, {
        status: status,
        plan: PLANS[plan] ? plan : "starter",
        customerId: idOf(obj.customer),
        subscriptionId: idOf(obj.subscription),
        sessionId: obj.id || "",
        email: paidEmail
      });
      await linkEmail(store, paidEmail, owner);
      handled = true;
    }
  } else if (
    type === "customer.subscription.created" ||
    type === "customer.subscription.updated" ||
    type === "customer.subscription.deleted"
  ) {
    const owner = await ownerForSubscription(env, store, obj);
    if (owner) {
      const prev = (await getRecord(store, owner)) || {};
      const plan = planFromSubscription(env, obj) || (obj.metadata && obj.metadata.plan) || prev.plan || "starter";
      await setRecord(store, owner, {
        status: type === "customer.subscription.deleted" ? "canceled" : obj.status || "inactive",
        plan: PLANS[plan] ? plan : "starter",
        subscriptionId: idOf(obj) || prev.subscriptionId || "",
        customerId: idOf(obj.customer) || prev.customerId || ""
      });
      handled = true;
    }
  } else if (type === "invoice.payment_failed" || type === "invoice.payment_action_required") {
    const subId = idOf(obj.subscription);
    const customerId = idOf(obj.customer);
    if (subId || customerId) {
      const rows = await store.list("entitlements");
      const rec = rows.find(function (r) {
        return (subId && r.subscriptionId === subId) || (customerId && r.customerId === customerId);
      });
      if (rec && rec._id) {
        await setRecord(store, rec._id, { status: "past_due" });
        handled = true;
      }
    }
  } else if (type === "invoice.paid" || type === "invoice.payment_succeeded") {
    /* A paid renewal (or a retry after a failed payment) restores an active plan. */
    const subId = idOf(obj.subscription);
    const customerId = idOf(obj.customer);
    if (subId || customerId) {
      const rows = await store.list("entitlements");
      const rec = rows.find(function (r) {
        return (subId && r.subscriptionId === subId) || (customerId && r.customerId === customerId);
      });
      if (rec && rec._id) {
        let status = "active";
        let plan = rec.plan || "starter";
        if (subId && isConfigured(env)) {
          try {
            const sub = await stripe(env, "GET", "/v1/subscriptions/" + encodeURIComponent(subId));
            if (sub && sub.status) status = sub.status;
            const paidPlan = planFromSubscription(env, sub);
            if (paidPlan) plan = paidPlan;
          } catch (e) {
            /* keep active status; the entitlement check will refresh from Stripe later */
          }
        }
        await setRecord(store, rec._id, { status: status, plan: PLANS[plan] ? plan : "starter" });
        handled = true;
      }
    }
  }

  await store.put("stripeEvents", eventId, "", { type: type || "", handled: handled, at: new Date().toISOString() });
  return { received: true, handled: handled };
}

export { LEGACY_CENTS };
