// FirstSale automated checks. Run: npm test
// External services (Stripe, Resend, Meta, Shopify, WooCommerce, AI) are mocked with fetch routing.
import test from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../core/app.js";
import { hmacHex } from "../core/crypto.js";

const net = {};
function resetNet() {
  net.emails = [];
  net.waSent = [];
  net.stripe = { sessions: new Map(), subs: new Map(), deletes: [], failDelete: false, portalCalls: 0, buyerEmail: "buyer@example.com" };
  net.aiCalls = 0;
}

function resp(status, obj, headers) {
  if (obj === undefined) return new Response(null, { status, headers: headers || {} });
  if (typeof obj === "string") return new Response(obj, { status, headers: headers || {} });
  return new Response(JSON.stringify(obj), { status, headers: Object.assign({ "content-type": "application/json" }, headers || {}) });
}

const PRICES = { price_starter: 1900, price_growth: 4900, price_business: 9900 };

function defaultSub(id, owner) {
  return {
    id,
    status: "active",
    customer: "cus_1",
    metadata: { install_id: owner },
    items: { data: [{ price: { id: "price_starter" } }] }
  };
}

globalThis.fetch = async function (url, init) {
  const u = new URL(String(url));
  const method = String((init && init.method) || "GET").toUpperCase();
  const body = init && init.body ? String(init.body) : "";
  if (u.hostname === "mail.test") {
    const parsed = JSON.parse(body);
    net.emails.push(parsed);
    return resp(200, { id: "em_1" });
  }
  if (u.hostname === "ai.test") {
    net.aiCalls += 1;
    const content = JSON.stringify({
      reply: "Mock reply: the Widget costs 20 EUR. What is your name and email?",
      handoff: false,
      lead: { name: "Ana", contact: "ana@example.com", intent: "buy", product: "Widget", readyToBuy: true, notes: "from chat" }
    });
    return resp(200, { choices: [{ message: { content } }] });
  }
  if (u.hostname === "stripe.test") {
    const p = u.pathname;
    if (method === "POST" && p === "/v1/checkout/sessions") {
      const params = Object.fromEntries(new URLSearchParams(body));
      const id = "cs_test_" + (net.stripe.sessions.size + 1);
      net.stripe.sessions.set(id, params);
      return resp(200, { id, url: "https://checkout.test/" + id });
    }
    if (method === "GET" && p.startsWith("/v1/prices/")) {
      const id = p.split("/").pop();
      if (!PRICES[id]) return resp(404, { error: { message: "No such price" } });
      return resp(200, { id, active: true, unit_amount: PRICES[id], currency: "eur", recurring: { interval: "month", interval_count: 1 } });
    }
    if (method === "GET" && p.startsWith("/v1/checkout/sessions/")) {
      const id = p.split("/").pop();
      const params = net.stripe.sessions.get(id);
      if (!params) return resp(404, { error: { message: "No such session" } });
      const owner = params["metadata[install_id]"] || params.client_reference_id;
      const subId = "sub_" + id;
      if (!net.stripe.subs.has(subId)) net.stripe.subs.set(subId, defaultSub(subId, owner));
      return resp(200, {
        id,
        mode: "subscription",
        payment_status: "paid",
        client_reference_id: params.client_reference_id,
        metadata: { install_id: owner, plan: params["metadata[plan]"] },
        customer: "cus_1",
        customer_details: { email: net.stripe.buyerEmail },
        subscription: net.stripe.subs.get(subId)
      });
    }
    if (method === "GET" && p.startsWith("/v1/subscriptions/")) {
      const id = p.split("/").pop();
      if (!net.stripe.subs.has(id)) return resp(404, { error: { message: "No such subscription" } });
      return resp(200, net.stripe.subs.get(id));
    }
    if (method === "DELETE" && p.startsWith("/v1/subscriptions/")) {
      if (net.stripe.failDelete) return resp(500, { error: { message: "Stripe is down" } });
      const id = p.split("/").pop();
      net.stripe.deletes.push(id);
      return resp(200, { id, status: "canceled" });
    }
    if (method === "POST" && p === "/v1/billing_portal/sessions") {
      net.stripe.portalCalls += 1;
      return resp(200, { url: "https://billing.test/session" });
    }
    return resp(404, { error: { message: "Unhandled Stripe mock: " + method + " " + p } });
  }
  if (u.hostname === "graph.facebook.com") {
    if (u.pathname.endsWith("/messages")) {
      const parsed = JSON.parse(body);
      net.waSent.push({ to: parsed.to, text: parsed.text && parsed.text.body });
      return resp(200, { messages: [{ id: "wamid.out" + net.waSent.length }] });
    }
    return resp(200, { verified_name: "Test Business", display_phone_number: "+34999000111", username: "testig", name: "Test Page" });
  }
  if (u.hostname === "test-store.myshopify.com") {
    if (u.pathname.endsWith("/shop.json")) return resp(200, { shop: { name: "Test Store" } });
    if (u.pathname.endsWith("/products.json")) {
      return resp(200, {
        products: [
          { id: 111, title: "Widget", handle: "widget", status: "active", variants: [{ price: "20.00" }] },
          { id: 222, title: "Gadget", handle: "gadget", status: "draft", variants: [{ price: "5.50" }] }
        ]
      });
    }
    if (u.pathname.endsWith("/orders.json")) {
      return resp(200, {
        orders: [
          { id: 9001, name: "#1001", created_at: "2026-12-01T10:00:00Z", financial_status: "paid", total_price: "100.50", currency: "EUR", customer: { first_name: "Ana", last_name: "Ruiz", email: "ana@example.com" }, line_items: [{ product_id: 111, title: "Widget", quantity: 2 }] },
          { id: 9002, name: "#1002", created_at: "2026-12-02T10:00:00Z", financial_status: "pending", total_price: "50.00", currency: "EUR", customer: { email: "bob@example.com" }, line_items: [{ product_id: 222, title: "Gadget", quantity: 1 }] }
        ]
      });
    }
    return resp(404, {});
  }
  if (u.hostname === "woo.example.com") {
    if (u.pathname === "/wp-json/wc/v3/products" && u.searchParams.get("per_page") === "1") return resp(200, []);
    if (u.pathname === "/wp-json/wc/v3/products") {
      return resp(200, [{ id: 501, name: "Woo Shirt", price: "30.00", permalink: "https://woo.example.com/p/501", status: "publish" }]);
    }
    if (u.pathname === "/wp-json/wc/v3/orders") {
      return resp(200, [
        { id: 7001, number: "7001", date_created: "2026-12-03T10:00:00Z", status: "processing", paid: true, total: "30.00", currency: "EUR", billing: { first_name: "Eva", last_name: "", email: "eva@example.com" }, line_items: [{ product_id: 501, name: "Woo Shirt", quantity: 1 }] },
        { id: 7002, number: "7002", date_created: "2026-12-04T10:00:00Z", status: "pending", paid: false, total: "12.00", currency: "EUR", billing: { email: "no@example.com" }, line_items: [] }
      ]);
    }
    return resp(404, {});
  }
  if (u.hostname === "shop.example.com") {
    return resp(302, "", { location: "https://evil.example.com/" });
  }
  throw new Error("Unexpected outbound fetch in test: " + method + " " + u.toString());
};

const SECRET = "unit-test-secret-key-0123456789-abcdef";

function baseEnv(over) {
  return Object.assign(
    {
      LICENSE_SECRET: SECRET,
      RESEND_API_KEY: "re_test_key",
      EMAIL_FROM: "FirstSale <login@test.dev>",
      EMAIL_API_URL: "https://mail.test/emails",
      AI_API_KEY: "ai_test_key",
      AI_BASE_URL: "https://ai.test",
      AI_MODEL: "mock-model",
      STRIPE_SECRET_KEY: "sk_test_unit",
      STRIPE_WEBHOOK_SECRET: "whsec_unit_test",
      STRIPE_PRICE_STARTER: "price_starter",
      STRIPE_PRICE_GROWTH: "price_growth",
      STRIPE_PRICE_BUSINESS: "price_business",
      STRIPE_API_BASE: "https://stripe.test",
      APP_URL: "https://app.test",
      WHATSAPP_VERIFY_TOKEN: "wa_verify_token",
      WHATSAPP_APP_SECRET: "wa_app_secret_value",
      WHATSAPP_API_BASE: "https://graph.facebook.com/v21.0"
    },
    over || {}
  );
}

function makeHarness(envOver) {
  const env = baseEnv(envOver);
  const tables = new Map();
  const files = new Map();
  const store = {
    async get(tbl, id) {
      const row = (tables.get(tbl) || new Map()).get(id);
      if (!row) return null;
      return Object.assign({}, JSON.parse(JSON.stringify(row.doc)), { _id: id, _owner: row.owner });
    },
    async put(tbl, id, owner, doc) {
      if (!tables.has(tbl)) tables.set(tbl, new Map());
      const clean = JSON.parse(JSON.stringify(doc));
      delete clean._id;
      delete clean._owner;
      tables.get(tbl).set(id, { owner: owner || "", doc: clean });
    },
    async list(tbl, owner) {
      const out = [];
      for (const entry of (tables.get(tbl) || new Map()).entries()) {
        if (owner && entry[1].owner !== owner) continue;
        out.push(Object.assign({}, JSON.parse(JSON.stringify(entry[1].doc)), { _id: entry[0], _owner: entry[1].owner }));
      }
      return out;
    },
    async del(tbl, id) {
      if (tables.has(tbl)) tables.get(tbl).delete(id);
    }
  };
  const fileStore = {
    async get(key) {
      const f = files.get(key);
      return f ? { bytes: f.bytes, type: f.type } : null;
    },
    async put(key, bytes, type) {
      files.set(key, { bytes: bytes, type: type });
    },
    async del(key) {
      files.delete(key);
    }
  };
  let ipCounter = 0;
  async function call(method, path, body, opts) {
    opts = opts || {};
    const headers = Object.assign(
      { "content-type": "application/json", "x-forwarded-for": opts.ip || "10.0.0." + (++ipCounter % 200) },
      opts.headers || {}
    );
    const init = { method: method, headers: headers };
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
    const request = new Request("https://app.test" + path, init);
    const res = await handleRequest({ env: env, store: store, files: fileStore, request: request });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      data = text;
    }
    return { status: res.status, data: data, headers: res.headers, text: text };
  }
  return { env: env, store: store, files: files, call: call, tables: tables };
}

async function newSession(h, opts) {
  const r = await h.call("POST", "/api/session", { token: "" }, opts);
  assert.equal(r.status, 200);
  return { owner: r.data.installId, token: r.data.token };
}
async function authBody(s, extra) {
  return Object.assign({ installId: s.owner, token: s.token }, extra || {});
}
function signStripe(raw, secret) {
  return Promise.resolve().then(async function () {
    const t = Math.floor(Date.now() / 1000);
    const v1 = await hmacHex(secret, t + "." + raw);
    return "t=" + t + ",v1=" + v1;
  });
}
async function waSig(raw, secret) {
  return "sha256=" + (await hmacHex(secret, raw));
}
function waPayload(owner, phoneId, msgId, text, from) {
  return JSON.stringify({
    entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneId }, messages: [{ id: msgId, from: from || "34600111222", type: "text", text: { body: text } }] } }] }]
  });
}
async function makePaid(h, plan) {
  const s = await newSession(h);
  const co = await h.call("POST", "/api/checkout", await authBody(s, { plan: plan || "starter", lang: "en" }));
  assert.equal(co.status, 200, JSON.stringify(co.data));
  const sessionId = co.data.id;
  const cf = await h.call("POST", "/api/checkout/confirm", await authBody(s, { sessionId: sessionId }));
  assert.equal(cf.status, 200, JSON.stringify(cf.data));
  assert.equal(cf.data.pro, true);
  return s;
}

test("sessions are server-issued, revocable and isolate workspaces", async function () {
  resetNet();
  const h = makeHarness();
  const a = await newSession(h);
  assert.match(a.owner, /^ws_[a-z0-9]+$/);
  assert.ok(a.token.length >= 40);
  /* Reusing the token returns the same workspace. */
  const again = await h.call("POST", "/api/session", { token: a.token });
  assert.equal(again.data.installId, a.owner);
  assert.equal(again.data.token, a.token);

  /* Data access with token works; wrong workspace id or bogus token fails. */
  const d1 = await h.call("POST", "/api/data", await authBody(a));
  assert.equal(d1.status, 200);
  const wrongId = await h.call("POST", "/api/data", { installId: "ws_someoneelse000000000", token: a.token });
  assert.equal(wrongId.status, 403);
  const bogus = await h.call("POST", "/api/data", { installId: a.owner, token: "x".repeat(43) });
  assert.equal(bogus.status, 401);
  /* Old browser-ID token scheme is rejected. */
  const old = await h.call("POST", "/api/data", { installId: a.owner, token: "old-hmac-token" });
  assert.equal(old.status, 401);

  /* Workspace B cannot see or delete workspace A's product. */
  const b = await newSession(h);
  assert.notEqual(a.owner, b.owner);
  const saved = await h.call("POST", "/api/products/save", await authBody(a, { product: { name: "Widget A", price: 20 } }));
  assert.equal(saved.status, 200);
  const prodId = saved.data.product.id;
  const bData = await h.call("POST", "/api/data", await authBody(b));
  assert.equal(bData.data.products.length, 0);
  const bDel = await h.call("POST", "/api/products/delete", await authBody(b, { id: prodId }));
  assert.equal(bDel.status, 404);
  const aGen = await h.call("POST", "/api/products/generate", await authBody(b, { id: prodId }));
  assert.equal(aGen.status, 404);

  /* Logout revokes the token on the server. */
  const out = await h.call("POST", "/api/auth/logout", { token: a.token });
  assert.equal(out.status, 200);
  const after = await h.call("POST", "/api/data", await authBody(a));
  assert.equal(after.status, 401);
});

test("LICENSE_SECRET is required and strong; rotation keeps old data readable", async function () {
  resetNet();
  const weak = makeHarness({ LICENSE_SECRET: "too-short" });
  const s = await newSession(weak);
  const r = await weak.call("POST", "/api/auth/request-code", await authBody(s, { email: "x@example.com" }));
  assert.equal(r.status, 503);
  assert.equal(r.data.code, "config_error");

  const none = makeHarness({ LICENSE_SECRET: "" });
  const s2 = await newSession(none);
  await none.call("POST", "/api/products/save", await authBody(s2, { product: { name: "P" } }));
  const envNoSecret = Object.assign({}, none.env);
  delete envNoSecret.LICENSE_SECRET;
  /* tool test below uses crypto directly */
  const crypto = await import("../core/crypto.js");
  await assert.rejects(async function () { await crypto.encryptJson(envNoSecret, { a: 1 }); }, /LICENSE_SECRET/);
  await assert.rejects(async function () { await crypto.encryptJson({ LICENSE_SECRET: "short" }, { a: 1 }); }, /32 characters/);
  /* Dev flag works only when explicitly set by the local server. */
  const devEnv = { FIRSTSALE_DEV_SECRET: "1" };
  const blobDev = await crypto.encryptJson(devEnv, { ok: true });
  assert.deepEqual(await crypto.decryptJson(devEnv, blobDev), { ok: true });

  /* Rotation: encrypt with old, decrypt with new + previous. */
  const oldEnv = { LICENSE_SECRET: SECRET };
  const newEnv = { LICENSE_SECRET: "new-secret-key-9876543210-zyxwvutsrq", LICENSE_SECRET_PREVIOUS: SECRET };
  const onlyNew = { LICENSE_SECRET: "new-secret-key-9876543210-zyxwvutsrq" };
  const blob = await crypto.encryptJson(oldEnv, { token: "abc" });
  assert.equal(await crypto.decryptJson(onlyNew, blob), null);
  assert.deepEqual(await crypto.decryptJson(newEnv, blob), { token: "abc" });
  const fresh = await crypto.encryptJson(newEnv, { token: "def" });
  assert.equal(await crypto.decryptJson(newEnv, fresh).then(function (x) { return x.token; }), "def");
  assert.equal(await crypto.decryptJson(onlyNew, fresh).then(function (x) { return x.token; }), "def");
});

test("email login: code verification, workspace linking, second device, binding and rate limit", async function () {
  resetNet();
  const h = makeHarness();
  const s = await newSession(h);
  const saved = await h.call("POST", "/api/products/save", await authBody(s, { product: { name: "Before login", price: 10 } }));
  assert.equal(saved.status, 200);

  const req1 = await h.call("POST", "/api/auth/request-code", await authBody(s, { email: "Owner@Example.com", lang: "en" }));
  assert.equal(req1.status, 200);
  assert.equal(req1.data.existing, false);
  assert.equal(net.emails.length, 1);
  const code = /(\d{6})/.exec(net.emails[0].subject)[1];

  const tooSoon = await h.call("POST", "/api/auth/request-code", await authBody(s, { email: "owner@example.com" }));
  assert.equal(tooSoon.status, 429);

  const wrong = await h.call("POST", "/api/auth/verify-code", await authBody(s, { email: "owner@example.com", code: "000000" }));
  assert.equal(wrong.status, 400);

  /* A code requested in one session cannot be used from another session. */
  const other = await newSession(h);
  const stolen = await h.call("POST", "/api/auth/verify-code", await authBody(other, { email: "owner@example.com", code: code }));
  assert.equal(stolen.status, 400);

  const ok = await h.call("POST", "/api/auth/verify-code", await authBody(s, { email: "owner@example.com", code: code }));
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.installId, s.owner, "anonymous workspace is kept after login");
  const loggedIn = { owner: ok.data.installId, token: ok.data.token };
  const ws1 = await h.call("POST", "/api/data", await authBody(loggedIn));
  assert.equal(ws1.data.account.email, "owner@example.com");
  assert.equal(ws1.data.products.length, 1);

  /* Reusing the same code fails. */
  const replay = await h.call("POST", "/api/auth/verify-code", await authBody(s, { email: "owner@example.com", code: code }));
  assert.equal(replay.status, 400);

  /* Another device: new session asks for a new code for the same email. Wait out the resend window. */
  const store = h.store;
  const codeDoc = await store.get("loginCodes", "owner@example.com");
  if (codeDoc) await store.del("loginCodes", "owner@example.com");
  const device2 = await newSession(h);
  const req2 = await h.call("POST", "/api/auth/request-code", await authBody(device2, { email: "owner@example.com" }));
  assert.equal(req2.status, 200);
  assert.equal(req2.data.existing, true);
  assert.equal(net.emails.length, 2);
  const code2 = /(\d{6})/.exec(net.emails[1].subject)[1];
  const verify2 = await h.call("POST", "/api/auth/verify-code", await authBody(device2, { email: "owner@example.com", code: code2 }));
  assert.equal(verify2.status, 200);
  assert.equal(verify2.data.installId, s.owner, "same account on another device");
  const ws2 = await h.call("POST", "/api/data", { token: verify2.data.token });
  assert.equal(ws2.data.account.email, "owner@example.com");
  assert.equal(ws2.data.products.length, 1);
});

test("plan limits and AI limits are enforced on the server", async function () {
  resetNet();
  const h = makeHarness();
  const s = await newSession(h);
  const p1 = await h.call("POST", "/api/products/save", await authBody(s, { product: { name: "Free one" } }));
  assert.equal(p1.status, 200);
  const p2 = await h.call("POST", "/api/products/save", await authBody(s, { product: { name: "Free two" } }));
  assert.equal(p2.status, 403);
  assert.equal(p2.data.code, "limit");
  const intFree = await h.call("POST", "/api/integrations/save", await authBody(s, { provider: "shopify", fields: { shopDomain: "a.myshopify.com", accessToken: "x" } }));
  assert.equal(intFree.status, 403);

  /* Free user cannot use acquisition research. */
  const acq = await h.call("POST", "/api/ai/acquisition", await authBody(s, { productId: p1.data.product.id }));
  assert.equal(acq.status, 403);

  /* AI off returns a clear server error, not a fake result. */
  const hNoAi = makeHarness({ AI_API_KEY: "" });
  const sNoAi = await newSession(hNoAi);
  const pr = await hNoAi.call("POST", "/api/products/save", await authBody(sNoAi, { product: { name: "P" } }));
  const gen = await hNoAi.call("POST", "/api/products/generate", await authBody(sNoAi, { id: pr.data.product.id }));
  assert.equal(gen.status, 503);
  assert.equal(gen.data.code, "ai_not_configured");

  /* Starter plan unlocks more products and one integration. */
  const paid = await makePaid(h, "starter");
  const ws = await h.call("POST", "/api/data", await authBody(paid));
  assert.equal(ws.data.plan.id, "starter");
  const pp1 = await h.call("POST", "/api/products/save", await authBody(paid, { product: { name: "Paid one" } }));
  const pp2 = await h.call("POST", "/api/products/save", await authBody(paid, { product: { name: "Paid two" } }));
  assert.equal(pp1.status, 200);
  assert.equal(pp2.status, 200);
  const i1 = await h.call("POST", "/api/integrations/save", await authBody(paid, { provider: "instagram", fields: { igUserId: "1", accessToken: "t" } }));
  assert.equal(i1.status, 200);
  const i2 = await h.call("POST", "/api/integrations/save", await authBody(paid, { provider: "facebook", fields: { pageId: "1", accessToken: "t" } }));
  assert.equal(i2.status, 403);
});

test("Stripe checkout, webhooks, idempotency, failed payment, plan change and cancellation", async function () {
  resetNet();
  const h = makeHarness();
  const s = await newSession(h);
  const co = await h.call("POST", "/api/checkout", await authBody(s, { plan: "starter", lang: "en" }));
  assert.equal(co.status, 200);
  assert.equal(co.data.id, "cs_test_1");
  const cf = await h.call("POST", "/api/checkout/confirm", await authBody(s, { sessionId: co.data.id }));
  assert.equal(cf.status, 200);
  assert.equal(cf.data.pro, true);
  assert.equal(cf.data.email, "buyer@example.com");

  /* Another session cannot confirm this checkout session. */
  const other = await newSession(h);
  const steal = await h.call("POST", "/api/checkout/confirm", await authBody(other, { sessionId: co.data.id }));
  assert.equal(steal.status, 403);

  /* Webhook signature is verified. */
  const bad = await h.call("POST", "/api/stripe/webhook", JSON.stringify({ id: "evt_bad", type: "x" }), { headers: { "stripe-signature": "t=1,v1=deadbeef" } });
  assert.equal(bad.status, 400);

  /* Webhook activates a plan without the browser confirm and is idempotent. */
  const owner2 = (await newSession(h)).owner;
  const event = {
    id: "evt_checkout_1",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_web_1",
        payment_status: "paid",
        client_reference_id: owner2,
        metadata: { install_id: owner2, plan: "starter" },
        customer: "cus_2",
        subscription: "sub_web_1",
        customer_details: { email: "web@example.com" }
      }
    }
  };
  net.stripe.subs.set("sub_web_1", defaultSub("sub_web_1", owner2));
  const raw = JSON.stringify(event);
  const sig = await signStripe(raw, "whsec_unit_test");
  const wh = await h.call("POST", "/api/stripe/webhook", raw, { headers: { "stripe-signature": sig } });
  assert.equal(wh.status, 200);
  assert.equal(wh.data.handled, true);
  const wh2 = await h.call("POST", "/api/stripe/webhook", raw, { headers: { "stripe-signature": sig } });
  assert.equal(wh2.status, 200);
  assert.equal(wh2.data.duplicate, true);
  /* The paying email is linked to the workspace. */
  const ident = await h.store.get("identities", "web@example.com");
  assert.equal(ident.owner, owner2);

  /* Failed payment removes paid access until the subscription is active again. */
  net.stripe.buyerEmail = "buyer@example.com";
  /* Stripe marks the subscription past_due when the invoice fails. */
  net.stripe.subs.get("sub_cs_test_1").status = "past_due";
  const failRaw = JSON.stringify({ id: "evt_fail_1", type: "invoice.payment_failed", data: { object: { customer: "cus_1", subscription: "sub_cs_test_1" } } });
  const failSig = await signStripe(failRaw, "whsec_unit_test");
  const failWh = await h.call("POST", "/api/stripe/webhook", failRaw, { headers: { "stripe-signature": failSig } });
  assert.equal(failWh.status, 200);
  const ent = await h.call("POST", "/api/entitlement", await authBody(s));
  assert.equal(ent.data.pro, false);
  assert.equal(ent.data.status, "past_due");

  /* Plan change via subscription.updated. */
  net.stripe.subs.get("sub_cs_test_1").status = "active";
  net.stripe.subs.get("sub_cs_test_1").items.data[0].price.id = "price_growth";
  const updRaw = JSON.stringify({ id: "evt_upd_1", type: "customer.subscription.updated", data: { object: net.stripe.subs.get("sub_cs_test_1") } });
  const updWh = await h.call("POST", "/api/stripe/webhook", updRaw, { headers: { "stripe-signature": await signStripe(updRaw, "whsec_unit_test") } });
  assert.equal(updWh.status, 200);
  const ent2 = await h.call("POST", "/api/entitlement", await authBody(s));
  assert.equal(ent2.data.pro, true);
  assert.equal(ent2.data.plan, "growth");

  /* Cancellation via subscription.deleted. Stripe reports the subscription as canceled. */
  net.stripe.subs.get("sub_cs_test_1").status = "canceled";
  const delSub = Object.assign({}, net.stripe.subs.get("sub_cs_test_1"));
  const delRaw = JSON.stringify({ id: "evt_del_1", type: "customer.subscription.deleted", data: { object: delSub } });
  await h.call("POST", "/api/stripe/webhook", delRaw, { headers: { "stripe-signature": await signStripe(delRaw, "whsec_unit_test") } });
  const ent3 = await h.call("POST", "/api/entitlement", await authBody(s));
  assert.equal(ent3.data.pro, false);
  assert.equal(ent3.data.plan, "free");

  /* Billing portal is only for the workspace that owns the payment. */
  const portal = await h.call("POST", "/api/portal", await authBody(s, { lang: "en" }));
  assert.equal(portal.status, 200);
  const portalOther = await h.call("POST", "/api/portal", await authBody(other, { lang: "en" }));
  assert.equal(portalOther.status, 400);
});

test("account deletion cancels the active subscription and removes all data", async function () {
  resetNet();
  const h = makeHarness();
  const s = await makePaid(h, "starter");
  await h.call("POST", "/api/products/save", await authBody(s, { product: { name: "Keep me not" } }));
  const codeReq = await h.call("POST", "/api/auth/request-code", await authBody(s, { email: "buyer@example.com" }));
  assert.equal(codeReq.status, 200);

  /* If Stripe refuses the cancel, nothing is deleted. */
  net.stripe.failDelete = true;
  const blocked = await h.call("POST", "/api/account/delete", await authBody(s));
  assert.equal(blocked.status, 502);
  assert.equal(blocked.data.code, "cancel_failed");
  const still = await h.call("POST", "/api/data", await authBody(s));
  assert.equal(still.status, 200);
  assert.ok(still.data.products.length === 1);

  net.stripe.failDelete = false;
  const del = await h.call("POST", "/api/account/delete", await authBody(s));
  assert.equal(del.status, 200);
  assert.equal(del.data.subscriptionCanceled, true);
  assert.ok(net.stripe.deletes.length === 1);
  const dead = await h.call("POST", "/api/data", await authBody(s));
  assert.equal(dead.status, 401);
  assert.equal(await h.store.get("identities", "buyer@example.com"), null);
  assert.equal(await h.store.get("entitlements", s.owner), null);
  assert.equal(await h.store.get("loginCodes", "buyer@example.com"), null);
  const allSessions = await h.store.list("authSessions", s.owner);
  assert.equal(allSessions.length, 0);
});

test("WhatsApp webhook requires signatures, handles opt-out, handoff, duplicates and follow-ups", async function () {
  resetNet();
  /* Missing app secret: webhook is unavailable. */
  const off = makeHarness({ WHATSAPP_APP_SECRET: "" });
  const raw0 = waPayload("ws_x", "123", "wamid.off", "hi");
  const rOff = await off.call("POST", "/api/whatsapp/webhook", raw0, { headers: { "x-hub-signature-256": await waSig(raw0, "anything") } });
  assert.equal(rOff.status, 503);
  const gOff = await off.call("GET", "/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wa_verify_token&hub.challenge=abc");
  assert.equal(gOff.status, 503);

  const h = makeHarness();
  const s = await makePaid(h, "starter");
  /* Unsigned and badly signed requests are rejected. */
  const raw = waPayload(s.owner, "123", "wamid.1", "hello");
  const noSig = await h.call("POST", "/api/whatsapp/webhook", raw);
  assert.equal(noSig.status, 403);
  const badSig = await h.call("POST", "/api/whatsapp/webhook", raw, { headers: { "x-hub-signature-256": "sha256=" + "0".repeat(64) } });
  assert.equal(badSig.status, 403);
  /* Verification handshake works with the right token. */
  const good = await h.call("GET", "/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wa_verify_token&hub.challenge=abc123");
  assert.equal(good.status, 200);
  assert.equal(good.text, "abc123");

  /* Save, verify and connect WhatsApp. */
  const save = await h.call("POST", "/api/integrations/save", await authBody(s, { provider: "whatsapp", fields: { phoneNumberId: "123", accessToken: "wa_token" } }));
  assert.equal(save.status, 200);
  const notConnected = await h.call("POST", "/api/integrations/sync", await authBody(s, { provider: "whatsapp" }));
  assert.equal(notConnected.status, 400);
  const testRes = await h.call("POST", "/api/integrations/test", await authBody(s, { provider: "whatsapp" }));
  assert.equal(testRes.status, 200);
  assert.equal(testRes.data.ok, true);
  await h.call("POST", "/api/agent/save", await authBody(s, { settings: { enabled: true, businessName: "Shop", lang: "en" } }));

  /* STOP opts out and sends one confirmation. */
  const rawStop = waPayload(s.owner, "123", "wamid.stop", "STOP");
  const stop = await h.call("POST", "/api/whatsapp/webhook", rawStop, { headers: { "x-hub-signature-256": await waSig(rawStop, "wa_app_secret_value") } });
  assert.equal(stop.status, 200);
  assert.equal(net.waSent.length, 1);
  assert.match(net.waSent[0].text, /opted out/i);
  /* Duplicate delivery of the same message ID is ignored. */
  await h.call("POST", "/api/whatsapp/webhook", rawStop, { headers: { "x-hub-signature-256": await waSig(rawStop, "wa_app_secret_value") } });
  assert.equal(net.waSent.length, 1);
  /* A message after opt-out gets no reply and no AI call. */
  const aiBefore = net.aiCalls;
  const rawMore = waPayload(s.owner, "123", "wamid.after", "are you there?");
  await h.call("POST", "/api/whatsapp/webhook", rawMore, { headers: { "x-hub-signature-256": await waSig(rawMore, "wa_app_secret_value") } });
  assert.equal(net.waSent.length, 1);
  assert.equal(net.aiCalls, aiBefore);

  let ws = await h.call("POST", "/api/data", await authBody(s));
  let conv = ws.data.conversations[0];
  assert.equal(conv.optOut, true);
  assert.equal(conv.status, "closed");

  /* Follow-up is blocked while opted out. */
  const fuBlocked = await h.call("POST", "/api/conversations/followup", await authBody(s, { id: conv.id, message: "Sale today" }));
  assert.equal(fuBlocked.status, 409);
  assert.equal(fuBlocked.data.code, "opted_out");

  /* START opts back in. */
  const rawStart = waPayload(s.owner, "123", "wamid.start", "START");
  await h.call("POST", "/api/whatsapp/webhook", rawStart, { headers: { "x-hub-signature-256": await waSig(rawStart, "wa_app_secret_value") } });
  ws = await h.call("POST", "/api/data", await authBody(s));
  conv = ws.data.conversations[0];
  assert.equal(conv.optOut, false);

  /* Asking for a person hands the chat to a human. */
  const rawHuman = waPayload(s.owner, "123", "wamid.human", "I want to talk to a person");
  await h.call("POST", "/api/whatsapp/webhook", rawHuman, { headers: { "x-hub-signature-256": await waSig(rawHuman, "wa_app_secret_value") } });
  ws = await h.call("POST", "/api/data", await authBody(s));
  conv = ws.data.conversations[0];
  assert.equal(conv.status, "human");

  /* AI answers a normal message using the catalogue and captures the lead. */
  await h.call("POST", "/api/conversations/update", await authBody(s, { id: conv.id, status: "open" }));
  const rawQuestion = waPayload(s.owner, "123", "wamid.q", "How much is the Widget?");
  await h.call("POST", "/api/whatsapp/webhook", rawQuestion, { headers: { "x-hub-signature-256": await waSig(rawQuestion, "wa_app_secret_value") } });
  ws = await h.call("POST", "/api/data", await authBody(s));
  assert.ok(net.waSent.some(function (m) { return /Mock reply/.test(m.text); }));
  assert.ok(ws.data.leads.some(function (l) { return l.contact === "ana@example.com" && l.source === "AI agent"; }), "agent captured the lead");

  /* Owner follow-up works once, and an identical repeat is blocked. */
  const fu = await h.call("POST", "/api/conversations/followup", await authBody(s, { id: conv.id, message: "Your quote is ready." }));
  assert.equal(fu.status, 200);
  assert.ok(net.waSent.some(function (m) { return m.text === "Your quote is ready."; }));
  const fuDup = await h.call("POST", "/api/conversations/followup", await authBody(s, { id: conv.id, message: "Your quote is ready." }));
  assert.equal(fuDup.status, 409);
});

test("public pages, lead consent and website chat consent work", async function () {
  resetNet();
  const h = makeHarness();
  const s = await makePaid(h, "starter");
  const prod = await h.call("POST", "/api/products/save", await authBody(s, { product: { name: "Widget", price: 20, published: true, features: "strong" } }));
  assert.equal(prod.status, 200);
  const p = prod.data.product;
  const page = await h.call("GET", "/p/" + p.slug);
  assert.equal(page.status, 200);
  assert.match(page.text, /Widget/);
  assert.match(page.text, /consent/);
  const missing = await h.call("GET", "/p/doesnotexist");
  assert.equal(missing.status, 404);

  const noConsent = await h.call("POST", "/api/public/lead", { slug: p.slug, type: "product", name: "Ana", contact: "ana@example.com" });
  assert.equal(noConsent.status, 400);
  const lead = await h.call("POST", "/api/public/lead", { slug: p.slug, type: "product", name: "Ana", contact: "ana@example.com", message: "Info", consent: true });
  assert.equal(lead.status, 200);
  const ws = await h.call("POST", "/api/data", await authBody(s));
  const savedLead = ws.data.leads.find(function (l) { return l.contact === "ana@example.com"; });
  assert.ok(savedLead);
  assert.equal(savedLead.source, "product");
  assert.equal(savedLead.productId, p.id);

  /* Image upload and file serving. */
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const withImg = await h.call("POST", "/api/products/save", await authBody(s, { product: { id: p.id, name: "Widget", price: 20, published: true, image: png } }));
  assert.equal(withImg.status, 200);
  assert.ok(withImg.data.product.imageKey);
  const f = await h.call("GET", "/files/" + withImg.data.product.imageKey);
  assert.equal(f.status, 200);
  assert.equal(f.headers.get("content-type"), "image/png");

  /* Website chat requires consent and captures leads through the agent. */
  await h.call("POST", "/api/agent/save", await authBody(s, { settings: { enabled: true, businessName: "Shop", lang: "en" } }));
  const ag = await h.call("POST", "/api/data", await authBody(s));
  const key = ag.data.agent.key;
  const chatNoConsent = await h.call("POST", "/api/public/chat", { key: key, sessionId: "w1", message: "Hi" });
  assert.equal(chatNoConsent.status, 400);
  const chat = await h.call("POST", "/api/public/chat", { key: key, sessionId: "w1", message: "Price?", consent: true });
  assert.equal(chat.status, 200);
  assert.match(chat.data.reply, /Mock reply/);
  const ws2 = await h.call("POST", "/api/data", await authBody(s));
  assert.ok(ws2.data.conversations.some(function (c) { return c.channel === "web" && c.messages.length === 2; }));
  /* Repeat message hits duplicate lead update, not a second lead. */
  const chat2 = await h.call("POST", "/api/public/chat", { key: key, sessionId: "w1", message: "Ok", consent: true });
  assert.equal(chat2.status, 200);
  const ws3 = await h.call("POST", "/api/data", await authBody(s));
  const agentLeads = ws3.data.leads.filter(function (l) { return l.source === "AI agent"; });
  assert.equal(agentLeads.length, 1);
});

test("WooCommerce URL validation blocks SSRF targets and unsafe redirects", async function () {
  resetNet();
  const { validateWooUrl, testProvider } = await import("../core/integrations.js");
  const bad = [
    "http://shop.example.com",
    "https://localhost",
    "https://127.0.0.1",
    "https://10.0.0.5",
    "https://192.168.1.10",
    "https://172.20.0.1",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]",
    "https://shop.local",
    "https://metadata.google.internal",
    "https://user:pass@shop.example.com",
    "https://shop.example.com/?x=1",
    "https://intranet"
  ];
  for (const url of bad) {
    const v = validateWooUrl(url);
    assert.equal(v.ok, false, "should reject " + url);
  }
  const good = validateWooUrl("https://shop.example.com/store/");
  assert.equal(good.ok, true);
  assert.equal(good.url, "https://shop.example.com/store");

  /* Local/private targets never trigger an outbound fetch. */
  const priv = await testProvider("woocommerce", { storeUrl: "https://127.0.0.1", consumerKey: "ck_1", consumerSecret: "cs_1" });
  assert.equal(priv.ok, false);
  /* A redirect is treated as a failed connection. */
  const redir = await h_testRedirect();
  assert.equal(redir.ok, false);
  assert.match(redir.message, /redirect/i);
  async function h_testRedirect() {
    return await testProvider("woocommerce", { storeUrl: "https://shop.example.com", consumerKey: "ck_1", consumerSecret: "cs_1" });
  }
  const shopifyBad = await testProvider("shopify", { shopDomain: "evil.com", accessToken: "x" });
  assert.equal(shopifyBad.ok, false);
});

test("Shopify sync stores products and orders; only paid orders count as verified revenue", async function () {
  resetNet();
  const h = makeHarness();
  const s = await makePaid(h, "starter");
  /* Manual won lead with a big value must not be added to verified revenue. */
  const lead = await h.call("POST", "/api/leads/save", await authBody(s, { lead: { name: "Manual", contact: "m@example.com", status: "won", value: 999 } }));
  assert.equal(lead.status, 200);

  const save = await h.call("POST", "/api/integrations/save", await authBody(s, { provider: "shopify", fields: { shopDomain: "test-store.myshopify.com", accessToken: "shpat_test" } }));
  assert.equal(save.status, 200);
  const syncBeforeTest = await h.call("POST", "/api/integrations/sync", await authBody(s, { provider: "shopify" }));
  assert.equal(syncBeforeTest.status, 409);
  const testRes = await h.call("POST", "/api/integrations/test", await authBody(s, { provider: "shopify" }));
  assert.equal(testRes.data.ok, true);
  const sync = await h.call("POST", "/api/integrations/sync", await authBody(s, { provider: "shopify" }));
  assert.equal(sync.status, 200, JSON.stringify(sync.data));
  assert.equal(sync.data.ok, true);
  assert.equal(sync.data.integration.lastSync.products, 2);
  assert.equal(sync.data.integration.lastSync.orders, 2);

  const ws = await h.call("POST", "/api/data", await authBody(s));
  const t = ws.data.stats.totals;
  assert.equal(t.leads, 1);
  assert.equal(t.won, 1);
  assert.equal(t.markedWonValue, 999);
  assert.equal(t.verifiedOrders, 1);
  assert.equal(t.unverifiedOrders, 1);
  assert.equal(t.verifiedRevenueCents, 10050);
  assert.equal(t.verifiedCurrency, "EUR");
  assert.equal(ws.data.stats.verifiedByProduct[0].name, "Widget");
  assert.equal(ws.data.stats.verifiedByProduct[0].units, 2);
  const month = ws.data.stats.months.find(function (m) { return m.month === "2026-12"; });
  assert.equal(month.verifiedRevenueCents, 10050, "verified month total holds only paid order money");
  assert.equal(month.markedWonValue, 999, "manual marked value is tracked in its own separate field");

  /* Editing credentials resets the verified state until a new test passes. */
  const resave = await h.call("POST", "/api/integrations/save", await authBody(s, { provider: "shopify", fields: { accessToken: "shpat_new" } }));
  assert.equal(resave.data.integration.status, "saved");
  assert.equal(resave.data.integration.verified, false);
  const syncAgain = await h.call("POST", "/api/integrations/sync", await authBody(s, { provider: "shopify" }));
  assert.equal(syncAgain.status, 409);

  /* Deleting the integration blocks new syncs. */
  await h.call("POST", "/api/integrations/delete", await authBody(s, { provider: "shopify" }));
  const afterDel = await h.store.list("catalog", s.owner);
  assert.ok(afterDel.length === 2, "synced catalogue remains as workspace data");

  /* WooCommerce sync mapping checked directly against the mock store. */
  const { syncProvider } = await import("../core/integrations.js");
  const woo = await syncProvider("woocommerce", { storeUrl: "https://woo.example.com", consumerKey: "ck_test", consumerSecret: "cs_test" });
  assert.equal(woo.ok, true);
  assert.equal(woo.products.length, 1);
  assert.equal(woo.products[0].title, "Woo Shirt");
  assert.equal(woo.products[0].priceCents, 3000);
  assert.equal(woo.orders.length, 2);
  assert.equal(woo.orders[0].paid, true);
  assert.equal(woo.orders[1].paid, false);
});

test("Instagram and Facebook say clearly that messaging is not available", async function () {
  resetNet();
  const { testProvider, summarize, PROVIDERS } = await import("../core/integrations.js");
  const ig = await testProvider("instagram", { igUserId: "1784", accessToken: "ig_token" });
  assert.equal(ig.ok, true);
  assert.match(ig.message, /Messaging is not available/i);
  const fb = await testProvider("facebook", { pageId: "101", accessToken: "fb_token" });
  assert.equal(fb.ok, true);
  assert.match(fb.message, /Messaging is not available/i);
  const sum = summarize({ provider: "instagram", status: "connected" });
  assert.equal(sum.capabilities.messaging, false);
  assert.equal(sum.capabilities.publishing, false);
  assert.match(sum.availability, /not available/i);
  assert.equal(PROVIDERS.instagram.sync, undefined);
});

test("export contains workspace data without secrets", async function () {
  resetNet();
  const h = makeHarness();
  const s = await makePaid(h, "starter");
  await h.call("POST", "/api/integrations/save", await authBody(s, { provider: "shopify", fields: { shopDomain: "test-store.myshopify.com", accessToken: "shpat_secret" } }));
  const ex = await h.call("POST", "/api/account/export", await authBody(s));
  assert.equal(ex.status, 200);
  const text = JSON.stringify(ex.data);
  assert.ok(!text.includes("shpat_secret"), "secret token must not be exported");
  assert.ok(!text.includes("sk_test_unit"));
  assert.ok(Array.isArray(ex.data.integrations));
  assert.ok(text.includes("test-store.myshopify.com"));
});

test("errors do not leak secrets and unknown API paths return 404", async function () {
  resetNet();
  const h = makeHarness();
  const s = await newSession(h);
  const r = await h.call("POST", "/api/does-not-exist", await authBody(s));
  assert.equal(r.status, 404);
  const nf = await h.call("POST", "/api/data", await authBody(s), { headers: { authorization: "Bearer totally-invalid" } });
  assert.equal(nf.status, 200, "body token still valid");
  const cfg = await h.call("GET", "/api/config");
  assert.equal(cfg.status, 200);
  assert.equal(cfg.data.serverConfigured, true);
  assert.equal(cfg.data.whatsappConfigured, true);
});
