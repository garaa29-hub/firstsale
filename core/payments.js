// FirstSale — Stripe subscriptions, plan entitlements, and billing portal.
import { ApiError } from "./errors.js";
import { PLANS, PAID_PLANS, PRICE_ENV, LEGACY_CENTS, PRICE_CURRENCY } from "./plans.js";
import { accountToken, safeEqual, hmacHex } from "./crypto.js";
import { linkEmail } from "./auth.js";

const SESSION_RE = /^cs_[A-Za-z0-9_]+$/;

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
  const init = { method: method, headers: { Authorization: "Bearer " + c.secretKey } };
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
    throw new ApiError(502, "stripe_error", "Payment service error: " + msg);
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
async function getRecord(store, installId) {
  return await store.get("entitlements", installId);
}

async function setRecord(store, installId, patch) {
  const prev = (await getRecord(store, installId)) || {};
  const rec = Object.assign({}, prev, patch, { updatedAt: new Date().toISOString() });
  await store.put("entitlements", installId, installId, rec);
  return rec;
}

async function checkOwnerToken(env, installId, token) {
  const expected = await accountToken(env, installId);
  return safeEqual(token, expected);
}

/* ---------- checkout ---------- */
export async function createCheckout(env, store, opts) {
  const installId = opts.installId;
  const plan = opts.plan;
  if (!(await checkOwnerToken(env, installId, opts.token))) {
    throw new ApiError(403, "not_owner", "This payment belongs to a different browser.");
  }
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
    client_reference_id: installId,
    "metadata[install_id]": installId,
    "metadata[plan]": plan,
    "subscription_data[metadata][install_id]": installId,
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
  const installId = opts.installId;
  if (!(await checkOwnerToken(env, installId, opts.token))) {
    throw new ApiError(403, "not_owner", "This payment belongs to a different browser.");
  }
  if (!isConfigured(env)) throw new ApiError(503, "not_configured", "Payments are not set up yet.");
  if (typeof opts.sessionId !== "string" || !SESSION_RE.test(opts.sessionId)) {
    throw new ApiError(400, "bad_session", "Missing checkout session.");
  }
  const session = await stripe(
    env,
    "GET",
    "/v1/checkout/sessions/" + encodeURIComponent(opts.sessionId) + "?expand[]=subscription"
  );
  if (session.client_reference_id !== installId) {
    throw new ApiError(403, "not_owner", "This payment belongs to a different browser.");
  }
  const metaOwner = session.metadata && session.metadata.install_id;
  if (metaOwner && metaOwner !== installId) {
    throw new ApiError(403, "not_owner", "This payment belongs to a different browser.");
  }
  if (session.mode !== "subscription") {
    throw new ApiError(400, "bad_session", "This is not a monthly subscription payment.");
  }

  const sub = await subscriptionFrom(env, session.subscription);
  const status = sub && sub.status ? sub.status : "inactive";
  if (session.payment_status !== "paid" || !(status === "active" || status === "trialing")) {
    return { pro: false, plan: "free", status: session.payment_status === "paid" ? status : "unpaid", token: "" };
  }

  const paidPlan = planFromSubscription(env, sub);
  if (!paidPlan) {
    throw new ApiError(403, "price_mismatch", "This payment is not for one of the current plans.");
  }

  const customerId = idOf(session.customer) || idOf(sub.customer);
  const paidEmail = (session.customer_details && session.customer_details.email) || session.customer_email || "";
  await setRecord(store, installId, {
    status: "active",
    plan: paidPlan,
    customerId: customerId,
    subscriptionId: sub.id || idOf(session.subscription),
    sessionId: session.id || opts.sessionId,
    email: paidEmail
  });
  /* Tie the plan to the email used at checkout right away. */
  const linked = await linkEmail(store, paidEmail, installId);
  return {
    pro: true,
    plan: paidPlan,
    status: "active",
    token: await accountToken(env, installId),
    email: linked.email,
    emailLinked: linked.linked,
    emailTaken: linked.taken
  };
}

/* ---------- billing portal ---------- */
export async function createPortal(env, store, opts) {
  if (!isConfigured(env)) throw new ApiError(503, "not_configured", "Payments are not set up yet.");
  if (!(await checkOwnerToken(env, opts.installId, opts.token))) {
    throw new ApiError(403, "not_owner", "This payment belongs to a different browser.");
  }
  const rec = await getRecord(store, opts.installId);
  if (!rec || !rec.customerId) {
    throw new ApiError(400, "no_customer", "No active payment was found for this browser.");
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

/* ---------- entitlement check ---------- */
export async function checkEntitlement(env, store, installId, token) {
  if (!(await checkOwnerToken(env, installId, token))) {
    return { pro: false, plan: "free", status: "none" };
  }
  const rec = await getRecord(store, installId);
  if (!rec || !rec.subscriptionId) return { pro: false, plan: "free", status: "none" };

  let status = rec.status || "inactive";
  if (isConfigured(env)) {
    try {
      const sub = await stripe(env, "GET", "/v1/subscriptions/" + encodeURIComponent(rec.subscriptionId));
      if (sub && sub.status) {
        status = sub.status;
        const paidPlan = planFromSubscription(env, sub);
        if (paidPlan && paidPlan !== rec.plan) await setRecord(store, installId, { plan: paidPlan });
      }
      if (status !== rec.status) await setRecord(store, installId, { status: status });
    } catch (e) {
      status = rec.status || "inactive";
    }
  }
  const active = status === "active" || status === "trialing";
  const planId = active ? (rec.plan && PLANS[rec.plan] ? rec.plan : "starter") : "free";
  return { pro: active, plan: planId, status: status };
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

async function installForSubscription(env, store, sub) {
  const meta = sub && sub.metadata && sub.metadata.install_id;
  if (meta && /^[A-Za-z0-9_-]{16,80}$/.test(meta)) return meta;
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
  let handled = false;

  if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
    const installId = (obj.metadata && obj.metadata.install_id) || obj.client_reference_id;
    if (obj.payment_status === "paid" && /^[A-Za-z0-9_-]{16,80}$/.test(installId || "")) {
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
      await setRecord(store, installId, {
        status: status,
        plan: PLANS[plan] ? plan : "starter",
        customerId: idOf(obj.customer),
        subscriptionId: idOf(obj.subscription),
        sessionId: obj.id || "",
        email: paidEmail
      });
      await linkEmail(store, paidEmail, installId);
      handled = true;
    }
  } else if (
    type === "customer.subscription.created" ||
    type === "customer.subscription.updated" ||
    type === "customer.subscription.deleted"
  ) {
    const installId = await installForSubscription(env, store, obj);
    if (installId) {
      const prev = (await getRecord(store, installId)) || {};
      const plan = planFromSubscription(env, obj) || (obj.metadata && obj.metadata.plan) || prev.plan || "starter";
      await setRecord(store, installId, {
        status: type === "customer.subscription.deleted" ? "canceled" : obj.status || "inactive",
        plan: PLANS[plan] ? plan : "starter",
        subscriptionId: idOf(obj) || prev.subscriptionId || "",
        customerId: idOf(obj.customer) || prev.customerId || ""
      });
      handled = true;
    }
  } else if (type === "invoice.payment_failed") {
    const customerId = idOf(obj.customer);
    if (customerId) {
      const rows = await store.list("entitlements");
      const rec = rows.find(function (r) {
        return r.customerId === customerId;
      });
      if (rec && rec._id) {
        await setRecord(store, rec._id, { status: "past_due" });
        handled = true;
      }
    }
  }

  return { received: true, handled: handled };
}

export { LEGACY_CENTS };
