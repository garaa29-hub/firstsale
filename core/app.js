// FirstSale — main API and public pages. Shared by the hosted Worker and the local Node server.
import { ApiError } from "./errors.js";
import { PLANS, PAID_PLANS, planOf, publicPlans } from "./plans.js";
import * as payments from "./payments.js";
import { callAi, parseJson, isAiConfigured } from "./ai.js";
import { safeEqual, hmacHex, hasUsableSecret } from "./crypto.js";
import { productPage, campaignPage, messagePage } from "./pages.js";
import { matchesProvider, maskSummary, mergeFields, publicFields, testProvider, syncProvider, validateWooUrl, PROVIDERS } from "./integrations.js";
import { encryptJson, decryptJson } from "./crypto.js";
import { isEmailConfigured } from "./email.js";
import { requestLoginCode, verifyLoginCode, accountEmail, createSession, resolveSession, revokeSession, deleteOwnerSessions, newOwner } from "./auth.js";
import { rateLimit, clientIp } from "./ratelimit.js";

export const PRIVACY_VERSION = "2026-12-22";
export const TABLE_TABLES = ["products", "leads", "campaigns", "conversations", "agents", "integrations", "usage", "advice", "entitlements", "sessions", "orders", "catalog"];
const IMPORT_TABLES = ["products", "leads", "campaigns", "conversations", "agents", "integrations", "usage", "advice", "entitlements", "sessions", "orders", "catalog", "identities"];

/* ---------- small helpers ---------- */
function json(status, obj, cors) {
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  if (cors) {
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  }
  return new Response(JSON.stringify(obj), { status: status, headers: headers });
}

function html(status, body) {
  return new Response(body, { status: status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}

async function readText(request, limit) {
  const text = await request.text();
  if (text.length > limit) throw new ApiError(413, "too_large", "Request is too large.");
  return text;
}

async function readJson(request) {
  const text = await readText(request, 2 * 1024 * 1024);
  if (!text.length) return {};
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch (e) {
    throw new ApiError(400, "bad_json", "Invalid request.");
  }
}

function uid() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

function slugId() {
  const chars = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += chars[bytes[i] % chars.length];
  return s;
}

function str(v, max) {
  return String(v == null ? "" : v).trim().slice(0, max || 300);
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback == null ? 0 : fallback;
}

function strList(v, maxItems) {
  if (!Array.isArray(v)) return [];
  return v.map(function (x) { return str(x, 500); }).filter(Boolean).slice(0, maxItems || 10);
}

function monthKey() {
  return new Date().toISOString().slice(0, 7);
}

/* ---------- auth and plan ---------- */
async function sessionFrom(ctx, body) {
  let token = body && body.token;
  if (!token) {
    const authz = ctx.request.headers.get("authorization") || "";
    if (/^Bearer\s+/i.test(authz)) token = authz.replace(/^Bearer\s+/i, "").trim();
  }
  return await resolveSession(ctx, token);
}

async function auth(ctx, body) {
  const session = await sessionFrom(ctx, body);
  if (!session) throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
  /* The browser may send its workspace ID too. It must match the session owner. */
  if (body && typeof body.installId === "string" && body.installId && body.installId !== session.owner) {
    throw new ApiError(403, "not_owner", "This session does not belong to that workspace.");
  }
  return session;
}

async function planInfo(ctx, owner) {
  const ent = await payments.checkEntitlement(ctx.env, ctx.store, owner);
  return { planId: ent.plan || "free", status: ent.status || "none", ent: ent };
}

async function usageOf(ctx, owner) {
  const doc = await ctx.store.get("usage", owner + ":" + monthKey());
  return (doc && doc.counts) || {};
}

async function incUsage(ctx, owner, key) {
  const id = owner + ":" + monthKey();
  const doc = (await ctx.store.get("usage", id)) || {};
  const counts = Object.assign({}, doc.counts || {});
  counts[key] = (counts[key] || 0) + 1;
  await ctx.store.put("usage", id, owner, { counts: counts });
  return counts;
}

async function countOwned(ctx, table, owner) {
  return (await ctx.store.list(table, owner)).length;
}

async function limitError(ctx, owner, planId, table, limitKey, label) {
  const limit = PLANS[planId].limits[limitKey];
  if (limit <= 0) {
    throw new ApiError(403, "limit", label + " needs a higher plan. Open Billing to upgrade.");
  }
  const count = await countOwned(ctx, table, owner);
  if (count >= limit) {
    throw new ApiError(403, "limit", "Plan limit reached (" + limit + " " + label.toLowerCase() + "). Upgrade your plan to add more.");
  }
}

async function aiGenerate(ctx, owner, planId, opts, counterKey) {
  if (!isAiConfigured(ctx.env)) {
    throw new ApiError(503, "ai_not_configured", "AI is not connected yet. The owner must add AI_API_KEY on the server.");
  }
  const key = counterKey || "aiCalls";
  const limit = PLANS[planId].limits[key];
  const counts = await usageOf(ctx, owner);
  if ((counts[key] || 0) >= limit) {
    throw new ApiError(
      403,
      "limit",
      key === "agentReplies"
        ? "The sales agent reached its monthly message limit. Upgrade your plan."
        : "Monthly AI limit reached (" + limit + "). Upgrade your plan or wait for next month."
    );
  }
  const out = await callAi(ctx.env, opts);
  await incUsage(ctx, owner, key);
  return out;
}

function langWord(lang) {
  return lang === "es" ? "Spanish (Spain)" : "English";
}

/* ---------- workspace data ---------- */
/* Sales numbers separate manual pipeline from verified money.
   - Leads: people who wrote in or were added by hand.
   - Won (manual): the owner marked a lead as won. This is not verified revenue.
   - Verified orders: paid orders synced from a connected store (Shopify or WooCommerce).
   Only verified orders add up to verified revenue. */
function computeStats(leads, campaigns, products, agents, orders, catalog) {
  orders = Array.isArray(orders) ? orders : [];
  catalog = Array.isArray(catalog) ? catalog : [];
  const byStatus = { new: 0, contacted: 0, interested: 0, won: 0, lost: 0 };
  let markedWonValue = 0;
  let pipeline = 0;
  leads.forEach(function (l) {
    if (byStatus[l.status] === undefined) byStatus[l.status] = 0;
    byStatus[l.status] += 1;
    const value = num(l.value, 0);
    if (l.status === "won") markedWonValue += value;
    else if (l.status !== "lost") pipeline += value;
  });
  const total = leads.length;
  const wonCount = byStatus.won || 0;
  const conversionRate = total ? Math.round((wonCount / total) * 1000) / 10 : 0;

  const verified = orders.filter(function (o) { return o.verified === true; });
  let verifiedRevenueCents = 0;
  const currencies = {};
  const perProduct = {};
  const titleByExternal = {};
  catalog.forEach(function (c) {
    titleByExternal[c.provider + ":" + c.externalId] = c.title;
  });
  verified.forEach(function (o) {
    verifiedRevenueCents += Math.round(num(o.totalCents, 0));
    if (o.currency) currencies[o.currency] = true;
    const seenTitles = {};
    (Array.isArray(o.items) ? o.items : []).forEach(function (it) {
      const name = titleByExternal[(o.provider || "") + ":" + it.externalId] || it.title || "Unnamed product";
      if (!perProduct[name]) perProduct[name] = { name: name, orders: 0, units: 0 };
      perProduct[name].units += num(it.quantity, 0);
      if (!seenTitles[name]) {
        perProduct[name].orders += 1;
        seenTitles[name] = true;
      }
    });
  });
  const curList = Object.keys(currencies);
  const verifiedCurrency = curList.length > 1 ? "MIXED" : curList[0] || "EUR";
  const verifiedByProduct = Object.keys(perProduct).map(function (k) { return perProduct[k]; })
    .sort(function (a, b) { return b.orders - a.orders || b.units - a.units; });

  const productStats = products.map(function (p) {
    const pLeads = leads.filter(function (l) { return l.productId === p.id; });
    const pWon = pLeads.filter(function (l) { return l.status === "won"; });
    return {
      id: p.id,
      name: p.name,
      leads: pLeads.length,
      won: pWon.length,
      markedWonValue: pWon.reduce(function (s, l) { return s + num(l.value, 0); }, 0),
      conversionRate: pLeads.length ? Math.round((pWon.length / pLeads.length) * 1000) / 10 : 0
    };
  });
  productStats.sort(function (a, b) { return b.markedWonValue - a.markedWonValue || b.won - a.won; });

  const campaignStats = campaigns.map(function (c) {
    const cLeads = leads.filter(function (l) { return l.campaignId === c.id; });
    const cWon = cLeads.filter(function (l) { return l.status === "won"; });
    return {
      id: c.id,
      name: c.name,
      leads: cLeads.length,
      won: cWon.length,
      markedWonValue: cWon.reduce(function (s, l) { return s + num(l.value, 0); }, 0),
      conversionRate: cLeads.length ? Math.round((cWon.length / cLeads.length) * 1000) / 10 : 0
    };
  });

  const months = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const key = d.toISOString().slice(0, 7);
    months.push({ month: key, leads: 0, won: 0, markedWonValue: 0, verifiedRevenueCents: 0, verifiedOrders: 0 });
  }
  leads.forEach(function (l) {
    const key = String(l.createdAt || "").slice(0, 7);
    const row = months.find(function (m) { return m.month === key; });
    if (!row) return;
    row.leads += 1;
    if (l.status === "won") {
      row.won += 1;
      row.markedWonValue += num(l.value, 0);
    }
  });
  verified.forEach(function (o) {
    const key = String(o.createdAt || "").slice(0, 7);
    const row = months.find(function (m) { return m.month === key; });
    if (!row) return;
    row.verifiedOrders += 1;
    row.verifiedRevenueCents += Math.round(num(o.totalCents, 0));
  });

  const followUps = leads
    .filter(function (l) { return l.nextFollowUp && l.status !== "won" && l.status !== "lost"; })
    .sort(function (a, b) { return String(a.nextFollowUp).localeCompare(String(b.nextFollowUp)); });

  return {
    totals: {
      leads: total,
      open: total - wonCount - (byStatus.lost || 0),
      won: wonCount,
      conversionRate: conversionRate,
      markedWonValue: markedWonValue,
      pipelineValue: pipeline,
      verifiedOrders: verified.length,
      unverifiedOrders: orders.length - verified.length,
      verifiedRevenueCents: verifiedRevenueCents,
      verifiedCurrency: verifiedCurrency,
      products: products.length,
      campaigns: campaigns.length,
      conversations: 0,
      published: products.filter(function (p) { return p.published; }).length + campaigns.filter(function (c) { return c.published; }).length,
      hasAgent: !!(agents && agents.length && agents[0].enabled),
      syncedProducts: catalog.length
    },
    byStatus: byStatus,
    months: months,
    productStats: productStats,
    campaignStats: campaignStats,
    verifiedByProduct: verifiedByProduct.slice(0, 10),
    followUps: followUps.slice(0, 10)
  };
}

async function buildWorkspace(ctx, owner, lang) {
  void lang;
  const pinfo = await planInfo(ctx, owner);
  const plan = planOf(pinfo.planId);
  const results = await Promise.all([
    ctx.store.list("products", owner),
    ctx.store.list("leads", owner),
    ctx.store.list("campaigns", owner),
    ctx.store.list("conversations", owner),
    ctx.store.list("agents", owner),
    ctx.store.list("integrations", owner),
    ctx.store.get("advice", owner),
    usageOf(ctx, owner),
    ctx.store.list("orders", owner),
    ctx.store.list("catalog", owner)
  ]);
  const products = results[0].sort(function (a, b) { return String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")); });
  const leads = results[1].sort(function (a, b) { return String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")); });
  const campaigns = results[2].sort(function (a, b) { return String(b.createdAt || "").localeCompare(String(a.createdAt || "")); });
  const conversations = results[3].sort(function (a, b) { return String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")); });
  const agents = results[4];
  const integrations = results[5].map(maskSummary);
  const advice = results[6] || null;
  const counts = results[7] || {};
  const orders = results[8] || [];
  const catalog = results[9] || [];
  const agent = agents[0] || null;
  const stats = computeStats(leads, campaigns, products, agents, orders, catalog);
  stats.totals.conversations = conversations.length;

      return {
    account: { email: await accountEmail(ctx, owner), emailConfigured: isEmailConfigured(ctx.env) },
    plan: { id: plan.id, name: plan.name, status: pinfo.status, limits: plan.limits, features: plan.features },
    usage: {
      aiCalls: counts.aiCalls || 0,
      agentReplies: counts.agentReplies || 0,
      limits: { aiCalls: plan.limits.aiCalls, agentReplies: plan.limits.agentReplies },
      month: monthKey()
    },
    products: products,
    leads: leads,
    campaigns: campaigns,
    conversations: conversations.map(function (c) {
      return {
        id: c.id,
        channel: c.channel,
        contactName: c.contactName || "",
        contact: c.contact || "",
        status: c.status || "open",
        productId: c.productId || "",
        leadId: c.leadId || "",
        optOut: !!c.optOut,
        lastError: c.lastError || "",
        messages: Array.isArray(c.messages) ? c.messages.slice(-40) : [],
        createdAt: c.createdAt,
        updatedAt: c.updatedAt
      };
    }),
    agent: agent ? { key: agent.key, enabled: !!agent.enabled, businessName: agent.businessName || "", tone: agent.tone || "", lang: agent.lang || "en", welcome: agent.welcome || "", instructions: agent.instructions || "" } : null,
    integrations: integrations,
    advice: advice,
    stats: stats,
    baseUrl: payments.baseUrl(ctx.env, ctx.request)
  };
}

/* ---------- products ---------- */
function cleanProductFields(p, lang) {
  return {
    name: str(p.name, 140),
    category: str(p.category, 40) || "digital",
    audience: str(p.audience, 300),
    price: Math.max(0, num(p.price, 0)),
    features: str(p.features, 1200),
    lang: lang === "es" ? "es" : "en",
    published: !!p.published
  };
}

async function saveProduct(ctx, owner, planId, body) {
  const input = body.product || {};
  const id = str(input.id, 40);
  let existing = null;
  if (id) {
    existing = await ctx.store.get("products", id);
    if (!existing || existing._owner !== owner) throw new ApiError(404, "not_found", "Product not found.");
  } else {
    await limitError(ctx, owner, planId, "products", "products", "Products");
  }
  const fields = cleanProductFields(input, body.lang);
  if (!fields.name) throw new ApiError(400, "bad_input", "Add a product name.");

  const doc = existing ? Object.assign({}, existing) : Object.assign({ id: id || uid(), slug: slugId(), createdAt: new Date().toISOString() }, fields);
  if (existing) {
    Object.assign(doc, fields);
    if (input.description !== undefined) doc.description = str(input.description, 4000);
    if (input.bullets !== undefined) doc.bullets = strList(input.bullets, 10);
    if (input.pricing !== undefined) doc.pricing = input.pricing;
    if (input.page !== undefined) doc.page = input.page;
  }

  // Publishing counts against the page limit.
  if (doc.published) {
    const pinfo = await planInfo(ctx, owner);
    const limit = planOf(pinfo.planId).limits.pages;
    const [prods, camps] = await Promise.all([ctx.store.list("products", owner), ctx.store.list("campaigns", owner)]);
    const publishedCount =
      prods.filter(function (p2) { return p2.published && p2.id !== doc.id; }).length +
      camps.filter(function (c2) { return c2.published; }).length;
    if (publishedCount + 1 > limit) {
      doc.published = false;
      if (!existing || !existing.published) {
        throw new ApiError(403, "limit", "Page limit reached (" + limit + "). Unpublish a page or upgrade your plan.");
      }
    }
  }

  // Image upload (data URL -> file storage).
  if (typeof input.image === "string" && input.image) {
    const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(input.image);
    if (!m) throw new ApiError(400, "bad_image", "Use a PNG, JPG or WebP image.");
    const bytes = Uint8Array.from(atob(m[2]), function (c) { return c.charCodeAt(0); });
    if (bytes.length > 1500000) throw new ApiError(413, "too_large", "Image is too large. Use an image under 1.5 MB.");
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    const key = "p_" + doc.id + "_" + Date.now().toString(36) + "." + ext;
    await ctx.files.put(key, bytes, "image/" + (ext === "jpg" ? "jpeg" : ext));
    if (doc.imageKey && doc.imageKey !== key) {
      try { await ctx.files.del(doc.imageKey); } catch (e) { /* ignore */ }
    }
    doc.imageKey = key;
  } else if (input.image === null && doc.imageKey) {
    try { await ctx.files.del(doc.imageKey); } catch (e) { /* ignore */ }
    doc.imageKey = "";
  }

  doc.updatedAt = new Date().toISOString();
  await ctx.store.put("products", doc.id, owner, doc);
  return doc;
}

function sanitizeGeneratedProduct(g) {
  const out = {};
  if (typeof g.description === "string") out.description = str(g.description, 4000);
  if (Array.isArray(g.bullets)) out.bullets = strList(g.bullets, 10);
  else if (typeof g.sellingPoints !== "undefined" && Array.isArray(g.sellingPoints)) out.bullets = strList(g.sellingPoints, 10);
  if (g.pricing && typeof g.pricing === "object") {
    out.pricing = {
      suggested: Math.max(0, num(g.pricing.suggested, 0)),
      min: Math.max(0, num(g.pricing.min, 0)),
      max: Math.max(0, num(g.pricing.max, 0)),
      reason: str(g.pricing.reason, 800)
    };
  }
  if (g.page && typeof g.page === "object") {
    out.page = {
      headline: str(g.page.headline, 200),
      subheadline: str(g.page.subheadline, 400),
      about: str(g.page.about, 2500),
      benefits: strList(g.page.benefits, 8),
      cta: str(g.page.cta, 80)
    };
  }
  return out;
}

async function generateProduct(ctx, owner, planId, body) {
  const product = await ctx.store.get("products", str(body.id, 40));
  if (!product || product._owner !== owner) throw new ApiError(404, "not_found", "Save the product first, then generate.");
  const lang = body.lang === "es" ? "es" : "en";
  const system =
    "You are a senior e-commerce copywriter and pricing consultant for small businesses. Write in " + langWord(lang) + ". " +
    "Return ONLY a JSON object, no text around it. Schema: " +
    "{\"description\":string (2 short paragraphs), \"bullets\":[5 selling points, short strings], " +
    "\"pricing\":{\"suggested\":number in EUR, \"min\":number, \"max\":number, \"reason\":string}, " +
    "\"page\":{\"headline\":string, \"subheadline\":string, \"about\":string, \"benefits\":[5 strings], \"cta\":string (short button text)}}. " +
    "Do not invent certifications or guarantees. Keep pricing realistic for the market.";
  const user = JSON.stringify({
    product: product.name,
    category: product.category,
    targetAudience: product.audience,
    currentPriceEUR: product.price,
    features: product.features
  });
  const text = await aiGenerate(ctx, owner, planId, { system: system, user: user, maxTokens: 1400 });
  const parsed = parseJson(text);
  if (!parsed) throw new ApiError(502, "ai_bad_answer", "The AI answer could not be read. Try again.");
  const gen = sanitizeGeneratedProduct(parsed);
  Object.assign(product, gen, { lang: lang, updatedAt: new Date().toISOString() });
  await ctx.store.put("products", product.id, owner, product);
  return product;
}

/* ---------- leads ---------- */
function cleanLead(input) {
  const status = ["new", "contacted", "interested", "won", "lost"].indexOf(input.status) !== -1 ? input.status : "new";
  return {
    name: str(input.name, 120),
    contact: str(input.contact, 160),
    channel: str(input.channel, 60),
    source: str(input.source, 60) || "manual",
    productId: str(input.productId, 40),
    campaignId: str(input.campaignId, 40),
    status: status,
    value: Math.max(0, num(input.value, 0)),
    notes: str(input.notes, 2000),
    nextFollowUp: /^\d{4}-\d{2}-\d{2}/.test(String(input.nextFollowUp || "")) ? String(input.nextFollowUp).slice(0, 10) : ""
  };
}

async function saveLead(ctx, owner, planId, body) {
  const input = body.lead || {};
  const id = str(input.id, 40);
  let existing = null;
  if (id) {
    existing = await ctx.store.get("leads", id);
    if (!existing || existing._owner !== owner) throw new ApiError(404, "not_found", "Lead not found.");
  } else {
    await limitError(ctx, owner, planId, "leads", "leads", "Leads");
  }
  const fields = cleanLead(input);
  if (existing && input.source === undefined) fields.source = existing.source || "manual";
  if (existing && input.campaignId === undefined) fields.campaignId = existing.campaignId || "";
  if (!fields.name && !fields.contact) throw new ApiError(400, "bad_input", "Add a name or a contact.");
  const doc = existing ? Object.assign({}, existing, fields) : Object.assign({ id: id || uid(), createdAt: new Date().toISOString() }, fields);
  doc.updatedAt = new Date().toISOString();
  await ctx.store.put("leads", doc.id, owner, doc);
  return doc;
}

/* ---------- campaigns and acquisition ---------- */
async function generateCampaign(ctx, owner, planId, body) {
  const product = await ctx.store.get("products", str(body.productId, 40));
  if (!product || product._owner !== owner) throw new ApiError(404, "not_found", "Choose a product first.");
  await limitError(ctx, owner, planId, "campaigns", "campaigns", "Campaigns");
  const lang = body.lang === "es" ? "es" : "en";
  const target = Math.max(1, num(body.targetRevenue, 500));
  const days = Math.min(90, Math.max(1, Math.round(num(body.days, 14))));
  const system =
    "You are a growth marketer for small businesses. Write in " + langWord(lang) + ". Return ONLY a JSON object. Schema: " +
    "{\"name\":string, \"summary\":string, \"goal\":string, \"milestones\":[{\"day\":number,\"action\":string}], " +
    "\"landing\":{\"headline\":string,\"subheadline\":string,\"benefits\":[5 strings],\"cta\":string}, " +
    "\"promos\":[{\"channel\":string,\"text\":string} x5], \"followUps\":[{\"when\":string,\"subject\":string,\"text\":string} x4]}. " +
    "Make the plan realistic for the budget and time. No fake claims.";
  const user = JSON.stringify({
    product: { name: product.name, price: product.price, description: product.description || "", bullets: product.bullets || [], audience: product.audience },
    targetRevenueEUR: target,
    days: days
  });
  const text = await aiGenerate(ctx, owner, planId, { system: system, user: user, maxTokens: 1600 });
  const g = parseJson(text);
  if (!g) throw new ApiError(502, "ai_bad_answer", "The AI answer could not be read. Try again.");

  const landingIn = g.landing && typeof g.landing === "object" ? g.landing : {};
  const campaign = {
    id: uid(),
    slug: slugId(),
    name: str(g.name, 160) || product.name + " campaign",
    productId: product.id,
    targetRevenue: target,
    days: days,
    summary: str(g.summary, 2000),
    goal: str(g.goal, 600),
    milestones: (Array.isArray(g.milestones) ? g.milestones : []).slice(0, 20).map(function (m) {
      return { day: Math.max(1, Math.round(num(m.day, 1))), action: str(m.action, 500) };
    }),
    landing: {
      headline: str(landingIn.headline, 200),
      subheadline: str(landingIn.subheadline, 400),
      benefits: strList(landingIn.benefits, 8),
      cta: str(landingIn.cta, 80)
    },
    promos: (Array.isArray(g.promos) ? g.promos : []).slice(0, 10).map(function (p) {
      return { channel: str(p.channel, 80), text: str(p.text, 1500) };
    }),
    followUps: (Array.isArray(g.followUps) ? g.followUps : []).slice(0, 10).map(function (f) {
      return { when: str(f.when, 60), subject: str(f.subject, 160), text: str(f.text, 1500) };
    }),
    lang: lang,
    published: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  // Auto-publish the landing page when the page limit allows it.
  const prods = await ctx.store.list("products", owner);
  const camps = await ctx.store.list("campaigns", owner);
  const published = prods.filter(function (p) { return p.published; }).length + camps.filter(function (c) { return c.published; }).length;
  if (published < PLANS[planId].limits.pages) campaign.published = true;

  await ctx.store.put("campaigns", campaign.id, owner, campaign);
  return campaign;
}

async function saveCampaign(ctx, owner, body) {
  const input = body.campaign || {};
  const existing = await ctx.store.get("campaigns", str(input.id, 40));
  if (!existing || existing._owner !== owner) throw new ApiError(404, "not_found", "Campaign not found.");
  const doc = Object.assign({}, existing);
  if (input.name !== undefined) doc.name = str(input.name, 160) || doc.name;
  if (input.published !== undefined) {
    if (input.published && !doc.published) {
      const pinfo = await planInfo(ctx, owner);
      const limit = planOf(pinfo.planId).limits.pages;
      const [prods, camps] = await Promise.all([ctx.store.list("products", owner), ctx.store.list("campaigns", owner)]);
      const published = prods.filter(function (p) { return p.published; }).length + camps.filter(function (c) { return c.published && c.id !== doc.id; }).length;
      if (published + 1 > limit) throw new ApiError(403, "limit", "Page limit reached (" + limit + "). Unpublish a page or upgrade your plan.");
    }
    doc.published = !!input.published;
  }
  doc.updatedAt = new Date().toISOString();
  await ctx.store.put("campaigns", doc.id, owner, doc);
  return doc;
}

async function generateAcquisition(ctx, owner, planId, body) {
  const product = await ctx.store.get("products", str(body.productId, 40));
  if (!product || product._owner !== owner) throw new ApiError(404, "not_found", "Choose a product first.");
  if (!PLANS[planId].features.acquisition) {
    throw new ApiError(403, "limit", "Customer research needs the Starter plan or higher. Open Billing to upgrade.");
  }
  const lang = body.lang === "es" ? "es" : "en";
  const system =
    "You are a customer acquisition strategist for small businesses. Write in " + langWord(lang) + ". Return ONLY a JSON object. Schema: " +
    "{\"personas\":[{\"name\":string,\"who\":string,\"where\":[4 strings],\"message\":string} x2], " +
    "\"channels\":[{\"name\":string,\"steps\":[3-4 strings],\"budget\":string} x4], \"quickWins\":[4 strings]}. " +
    "Use free or low-cost channels that a non-technical owner can do alone.";
  const user = JSON.stringify({ product: product.name, audience: product.audience, price: product.price, features: product.features });
  const text = await aiGenerate(ctx, owner, planId, { system: system, user: user, maxTokens: 1400 });
  const g = parseJson(text);
  if (!g) throw new ApiError(502, "ai_bad_answer", "The AI answer could not be read. Try again.");
  const clean = {
    personas: (Array.isArray(g.personas) ? g.personas : []).slice(0, 5).map(function (p) {
      return { name: str(p.name, 100), who: str(p.who, 500), where: strList(p.where, 8), message: str(p.message, 700) };
    }),
    channels: (Array.isArray(g.channels) ? g.channels : []).slice(0, 8).map(function (c) {
      return { name: str(c.name, 100), steps: strList(c.steps, 8), budget: str(c.budget, 120) };
    }),
    quickWins: strList(g.quickWins, 8),
    generatedAt: new Date().toISOString()
  };
  product.acquisition = clean;
  product.updatedAt = new Date().toISOString();
  await ctx.store.put("products", product.id, owner, product);
  return product;
}

async function generateAdvice(ctx, owner, planId, body, workspace) {
  if (!PLANS[planId].features.advice) {
    throw new ApiError(403, "limit", "AI advice needs the Starter plan or higher. Open Billing to upgrade.");
  }
  const s = workspace.stats;
  const system =
    "You are a sales coach for small businesses. Write in " + langWord(body.lang === "es" ? "es" : "en") + ". " +
    "Use only the real numbers given. Do not invent results. Return ONLY a JSON object. Schema: " +
    "{\"summary\":string, \"recommendations\":[{\"title\":string,\"why\":string,\"action\":string,\"priority\":\"high\"|\"medium\"|\"low\"} x4], \"nextSteps\":[3 strings]}.";
  const user = JSON.stringify({
    totals: s.totals,
    byStatus: s.byStatus,
    bestProducts: s.productStats.slice(0, 5),
    campaigns: s.campaignStats.slice(0, 5),
    usage: workspace.usage,
    plan: workspace.plan.id
  });
  const text = await aiGenerate(ctx, owner, planId, { system: system, user: user, maxTokens: 1200 });
  const g = parseJson(text);
  if (!g) throw new ApiError(502, "ai_bad_answer", "The AI answer could not be read. Try again.");
  const advice = {
    summary: str(g.summary, 1500),
    recommendations: (Array.isArray(g.recommendations) ? g.recommendations : []).slice(0, 8).map(function (r) {
      const pr = r && r.priority === "high" ? "high" : r && r.priority === "high" ? "high" : "";
      void pr;
      return {
        title: str(r.title, 160),
        why: str(r.why, 600),
        action: str(r.action, 800),
        priority: r.priority === "high" ? "high" : r.priority === "low" ? "low" : "medium"
      };
    }),
    nextSteps: strList(g.nextSteps, 6),
    lang: body.lang === "es" ? "es" : "en",
    generatedAt: new Date().toISOString()
  };
  await ctx.store.put("advice", owner, owner, advice);
  return advice;
}

/* ---------- AI sales agent ---------- */
async function getOrCreateAgent(ctx, owner) {
  let agent = await ctx.store.get("agents", owner);
  if (!agent) {
    agent = {
      key: "ag_" + uid(),
      enabled: false,
      businessName: "",
      tone: "friendly",
      lang: "es",
      welcome: "",
      instructions: "",
      createdAt: new Date().toISOString()
    };
    await ctx.store.put("agents", owner, owner, agent);
  }
  return agent;
}

const OPT_OUT_RE = /^\s*(stop|unsubscribe|baja|darme de baja|no mas mensajes|no quiero mas mensajes)\b/i;
const HANDOFF_RE = /\b(human|real person|(talk|speak) to (a person|someone|a human)|humano|persona real|hablar con (alguien|una persona))\b/i;

function agentSystemPrompt(agent, products, lang, syncedCatalog) {
  const catalog = products.slice(0, 20).map(function (p) {
    return {
      name: p.name,
      priceEUR: p.price,
      description: p.description || "",
      sellingPoints: p.bullets || [],
      pageHeadline: (p.page && p.page.headline) || ""
    };
  });
  const storeCatalog = (syncedCatalog || []).filter(function (c) { return c.active !== false; }).slice(0, 30).map(function (c) {
    return { name: c.title, priceEUR: c.priceCents ? c.priceCents / 100 : 0, store: c.provider };
  });
  return (
    "You are the AI sales agent for " + (agent.businessName || "this business") + ". " +
    "Write in " + langWord(lang) + ". Tone: " + (agent.tone || "friendly") + ". " +
    "Answer questions about the products with the catalog below. Recommend the best product. Handle objections with honesty. " +
    "When the customer wants to buy, ask for their name and email or phone to confirm the order. Never invent prices, stock or promises. " +
    "If the customer asks for a person, cannot be helped, or complains, set handoff to true. " +
    "Owner instructions: " + (agent.instructions || "none") + ". " +
    "Catalog: " + JSON.stringify({ workspace: catalog, connectedStore: storeCatalog }) + ". " +
    "Return ONLY a JSON object: {\"reply\": string (the message shown to the customer), " +
    "\"handoff\": boolean (true when a person should take over), " +
    "\"lead\": {\"name\": string, \"contact\": string, \"intent\": string, \"product\": string, \"readyToBuy\": boolean, \"notes\": string}}. " +
    "Use empty strings when the customer did not give the data yet."
  );
}

async function agentReply(ctx, opts) {
  const agent = opts.agent;
  const owner = opts.owner;
  const products = await ctx.store.list("products", owner);
  const catalog = await ctx.store.list("catalog", owner);
  const text = await aiGenerate(
    ctx,
    owner,
    opts.planId,
    {
      system: agentSystemPrompt(agent, products, opts.lang, catalog),
      history: (opts.history || []).slice(-12),
      user: opts.message,
      maxTokens: 700
    },
    "agentReplies"
  );
  const g = parseJson(text);
  if (!g) return { reply: str(text, 2000), lead: null, handoff: false };
  const rawLead = g.lead && typeof g.lead === "object" ? g.lead : {};
  const lead = {
    name: str(rawLead.name, 120),
    contact: str(rawLead.contact, 160),
    intent: str(rawLead.intent, 120),
    product: str(rawLead.product, 140),
    readyToBuy: !!rawLead.readyToBuy,
    notes: str(rawLead.notes, 600)
  };
  return { reply: str(g.reply, 3000), lead: lead, handoff: !!g.handoff };
}

function limitText(lang, key) {
  if (key === "agentReplies") {
    return lang === "es"
      ? "El asistente no está disponible ahora mismo. Déjanos tu email o teléfono y te responderemos pronto."
      : "The assistant is not available right now. Leave your email or phone and we will reply soon.";
  }
  return lang === "es" ? "El asistente no está disponible ahora mismo." : "The assistant is not available right now.";
}

async function captureAgentLead(ctx, owner, planId, conversation, lead, channel) {
  if (!lead) return conversation;
  if (!lead.name && !lead.contact && !lead.readyToBuy) return conversation;
  try {
    let rec = conversation.leadId ? await ctx.store.get("leads", conversation.leadId) : null;
    if (!rec) {
      const count = await countOwned(ctx, "leads", owner);
      if (count >= PLANS[planId].limits.leads) return conversation;
      rec = {
        id: uid(),
        status: "new",
        value: 0,
        source: "AI agent",
        createdAt: new Date().toISOString()
      };
    }
    const fields = {
      name: lead.name || rec.name || "",
      contact: lead.contact || rec.contact || "",
      channel: rec.channel || channel,
      source: rec.source || "AI agent",
      productId: rec.productId || "",
      campaignId: rec.campaignId || "",
      status: lead.readyToBuy ? "interested" : rec.status || "new",
      value: num(rec.value, 0),
      notes: [rec.notes, lead.intent, lead.product, lead.notes].filter(Boolean).join(" · ").slice(-1800),
      nextFollowUp: rec.nextFollowUp || "",
      updatedAt: new Date().toISOString()
    };
    Object.assign(rec, fields);
    await ctx.store.put("leads", rec.id, owner, rec);
    conversation.leadId = rec.id;
  } catch (e) {
    /* Lead capture must not break the chat. */
  }
  return conversation;
}

async function ensureAgentConversation(ctx, owner, channel, sessionId, contactName, contact, productId) {
  const sessionKey = owner + ":" + channel + ":" + sessionId;
  const link = await ctx.store.get("sessions", sessionKey);
  if (link && link.conversationId) {
    const c = await ctx.store.get("conversations", link.conversationId);
    if (c && c._owner === owner) return c;
  }
  const conv = {
    id: uid(),
    channel: channel,
    sessionKey: sessionKey,
    contactName: contactName || "",
    contact: contact || "",
    status: "open",
    productId: productId || "",
    leadId: "",
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  await ctx.store.put("sessions", sessionKey, owner, { conversationId: conv.id });
  return conv;
}

/* ---------- public chat (widget + WhatsApp) ---------- */
function optOutText(lang) {
  return lang === "es"
    ? "Te hemos dado de baja. No recibirás más mensajes. Escribe STOP para confirmar o START para volver a hablar."
    : "You are opted out. You will not get more messages. Reply START to talk again.";
}

function optInText(lang) {
  return lang === "es" ? "Gracias. Volvemos a hablar." : "Thank you. We can talk again.";
}

function humanHoldingText(lang) {
  return lang === "es"
    ? "Gracias. Una persona del equipo te responderá pronto."
    : "Thank you. A person from the team will reply soon.";
}

const OPT_IN_RE = /^\s*(start|alta|unstop)\b/i;

/* Shared agent step for web chat and WhatsApp. Returns { reply, lead, handoff, error }.
   It never throws for AI errors; the caller stores the error so the owner can see failed chats. */
async function runAgentTurn(ctx, owner, agent, planId, lang, history, message) {
  if (!isAiConfigured(ctx.env)) return { reply: limitText(lang, "ai_not_configured"), lead: null, handoff: false, error: "ai_not_configured" };
  try {
    const out = await agentReply(ctx, { owner: owner, planId: planId, agent: agent, lang: lang, history: history, message: message });
    return { reply: out.reply, lead: out.lead, handoff: out.handoff, error: "" };
  } catch (e) {
    if (e instanceof ApiError && e.code === "limit") return { reply: limitText(lang, "agentReplies"), lead: null, handoff: false, error: "agent_limit" };
    return { reply: limitText(lang, "ai_error"), lead: null, handoff: false, error: "ai_error" };
  }
}

async function publicChat(ctx, body) {
  const key = str(body.key, 60);
  const message = str(body.message, 1500);
  const sessionId = str(body.sessionId, 80);
  if (!key || !message || !sessionId) throw new ApiError(400, "bad_input", "Missing chat data.");
  if (body.consent !== true) throw new ApiError(400, "consent", "Consent is required to chat.");
  await rateLimit(ctx, "public_chat", clientIp(ctx.request, ctx.env), 30, 10 * 60 * 1000);
  const agents = await ctx.store.list("agents");
  const agent = agents.find(function (a) { return a.key === key; });
  if (!agent || !agent.enabled) throw new ApiError(404, "no_agent", "The chat is not available.");
  const owner = agent._owner;
  const lang = body.lang === "es" ? "es" : agent.lang === "es" ? "es" : "en";
  const pinfo = await planInfo(ctx, owner);
  const planId = pinfo.planId;

  const conv = await ensureAgentConversation(ctx, owner, "web", sessionId, str(body.name, 120), str(body.contact, 160), str(body.productId, 40));
  const now = new Date().toISOString();
  conv.messages = (conv.messages || []).concat({ role: "user", text: message, at: now });

  let reply = "";
  if (OPT_OUT_RE.test(message)) {
    conv.optOut = true;
    conv.status = "closed";
    conv.lastError = "";
    reply = optOutText(lang);
  } else if (OPT_IN_RE.test(message)) {
    conv.optOut = false;
    conv.status = "open";
    reply = optInText(lang);
  } else if (conv.optOut) {
    reply = optOutText(lang);
  } else if (conv.status === "human") {
    /* The owner took over this chat. Save the message and wait for a person. */
    reply = humanHoldingText(lang);
  } else if (HANDOFF_RE.test(message)) {
    conv.status = "human";
    conv.lastError = "";
    reply = humanHoldingText(lang);
  } else {
    const out = await runAgentTurn(ctx, owner, agent, planId, lang, conv.messages.slice(0, -1), message);
    reply = out.reply;
    conv.lastError = out.error ? "Last reply failed: " + out.error : "";
    if (out.handoff) conv.status = "human";
    else if (out.lead && out.lead.readyToBuy) conv.status = "order";
    await captureAgentLead(ctx, owner, planId, conv, out.lead, "Website chat");
  }
  if (conv.status !== "closed" && conv.status !== "human" && conv.status !== "order") conv.status = "open";
  conv.messages.push({ role: "assistant", text: reply, at: new Date().toISOString() });
  conv.updatedAt = new Date().toISOString();
  await ctx.store.put("conversations", conv.id, owner, conv);
  return { reply: reply, conversationId: conv.id };
}

/* ---------- public lead form ---------- */
async function publicLead(ctx, body) {
  if (body.consent !== true) throw new ApiError(400, "consent", "Consent is required.");
  await rateLimit(ctx, "public_lead", clientIp(ctx.request, ctx.env), 15, 10 * 60 * 1000);
  const slug = str(body.slug, 40);
  const type = body.type === "campaign" ? "campaign" : "product";
  const name = str(body.name, 120);
  const contact = str(body.contact, 160);
  if (!name || !contact) throw new ApiError(400, "bad_input", "Add your name and contact.");

  let owner = "";
  let product = null;
  let campaign = null;
  if (type === "product") {
    const products = await ctx.store.list("products");
    product = products.find(function (p) { return p.slug === slug && p.published; });
    if (!product) throw new ApiError(404, "not_found", "This page is not available.");
    owner = product._owner;
  } else {
    const camps = await ctx.store.list("campaigns");
    campaign = camps.find(function (c) { return c.slug === slug && c.published; });
    if (!campaign) throw new ApiError(404, "not_found", "This page is not available.");
    owner = campaign._owner;
    if (campaign.productId) {
      const p = await ctx.store.get("products", campaign.productId);
      if (p && p._owner === owner) product = p;
    }
  }
  const pinfo = await planInfo(ctx, owner);
  const planId = pinfo.planId;
  const leadCount = await countOwned(ctx, "leads", owner);
  if (leadCount >= PLANS[planId].limits.leads) {
    throw new ApiError(403, "lead_limit", "This form is full right now. Please contact the business directly.");
  }
  const now = new Date().toISOString();
  const lead = {
    id: uid(),
    name: name,
    contact: contact,
    channel: type === "campaign" ? "Landing page" : "Product page",
    source: type === "campaign" ? "landing" : "product",
    productId: product ? product.id : "",
    campaignId: campaign ? campaign.id : "",
    status: "new",
    value: product ? num(product.price, 0) : 0,
    notes: str(body.message, 700),
    nextFollowUp: "",
    /* Evidence of the consent given on the public form: when and under which policy version. */
    consentAt: now,
    consentPrivacyVersion: PRIVACY_VERSION,
    createdAt: now,
    updatedAt: now
  };
  await ctx.store.put("leads", lead.id, owner, lead);

  const lang = body.lang === "es" || (product && product.lang === "es") || (campaign && campaign.lang === "es") ? "es" : "en";
  const text = lang === "es"
    ? "Gracias, " + name + ". Hemos recibido tu mensaje y te responderemos pronto."
    : "Thank you, " + name + ". We received your message and will reply soon.";
  return { ok: true, message: text };
}

/* ---------- WhatsApp (Meta Cloud API) ---------- */
function whatsappReady(env) {
  return !!((env.WHATSAPP_VERIFY_TOKEN || "").trim() && (env.WHATSAPP_APP_SECRET || "").trim());
}

async function whatsappGet(ctx, url) {
  const token = (ctx.env.WHATSAPP_VERIFY_TOKEN || "").trim();
  const mode = url.searchParams.get("hub.mode");
  const verify = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge") || "";
  if (!whatsappReady(ctx.env)) return json(503, { error: "WhatsApp is not configured. Add WHATSAPP_VERIFY_TOKEN and WHATSAPP_APP_SECRET on the server." });
  if (mode === "subscribe" && verify && safeEqual(verify, token)) {
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return json(403, { error: "Forbidden." });
}

async function sendWhatsapp(env, phoneId, accessToken, to, text) {
  const base = String(env.WHATSAPP_API_BASE || "https://graph.facebook.com/v21.0").replace(/\/+$/, "");
  try {
    const res = await fetch(base + "/" + encodeURIComponent(phoneId) + "/messages", {
      method: "POST",
      headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: to, type: "text", text: { body: text } }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) return { ok: false, error: "WhatsApp send failed (status " + res.status + ")" };
    return { ok: true, error: "" };
  } catch (e) {
    return { ok: false, error: "WhatsApp send failed (network error)" };
  }
}

async function whatsappPost(ctx, request) {
  const raw = await readText(request, 512 * 1024);
  const appSecret = (ctx.env.WHATSAPP_APP_SECRET || "").trim();
  /* The signature check is mandatory. No secret means no webhook. */
  if (!whatsappReady(ctx.env)) return json(503, { error: "WhatsApp is not configured." });
  const header = request.headers.get("x-hub-signature-256") || "";
  const expected = "sha256=" + (await hmacHex(appSecret, raw));
  if (!header || !safeEqual(header, expected)) return json(403, { error: "Bad signature." });
  /* Excess requests get a 429 and are not processed. Meta retries later with backoff, and the limiter
     counts each retry, so retries cannot create an uncontrolled processing loop. */
  await rateLimit(ctx, "whatsapp_webhook", clientIp(ctx.request, ctx.env), 300, 10 * 60 * 1000);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    return json(400, { error: "Invalid body." });
  }
  try {
    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change && change.value;
        if (!value) continue;
        const phoneId = value.metadata && value.metadata.phone_number_id;
        const msgs = Array.isArray(value.messages) ? value.messages : [];
        if (!phoneId || !msgs.length) continue;
        const rows = await ctx.store.list("integrations");
        let match = null;
        let fields = null;
        for (const row of rows) {
          if (row.provider !== "whatsapp") continue;
          const f = await decryptIntegration(ctx.env, row);
          if (f && f.phoneNumberId === phoneId && f.accessToken) {
            match = row;
            fields = f;
            break;
          }
        }
        if (!match || !fields) continue;
        const owner = match._owner;
        for (const m of msgs) {
          if (m.type !== "text" || !m.text || !m.text.body || !m.from) continue;
          const msgId = String(m.id || "");
          if (!/^[A-Za-z0-9_.-]{4,120}$/.test(msgId)) continue;
          const dedupeId = owner + ":" + msgId;
          /* Meta can deliver the same message twice. Keep each message ID only once. */
          if (await ctx.store.get("waMessages", dedupeId)) continue;
          await ctx.store.put("waMessages", dedupeId, owner, { at: new Date().toISOString() });
          try {
            const agent = await getOrCreateAgent(ctx, owner);
            const lang = agent.lang === "en" ? "en" : "es";
            const pinfo = await planInfo(ctx, owner);
            const planId = pinfo.planId;
            const conv = await ensureAgentConversation(ctx, owner, "whatsapp", String(m.from), "", "+" + String(m.from), "");
            const body = str(m.text.body, 1500);
            conv.messages = (conv.messages || []).concat({ role: "user", text: body, at: new Date().toISOString() });
            let reply = "";
            if (OPT_OUT_RE.test(body)) {
              conv.optOut = true;
              conv.status = "closed";
              conv.lastError = "";
              reply = optOutText(lang);
            } else if (OPT_IN_RE.test(body)) {
              conv.optOut = false;
              conv.status = "open";
              reply = optInText(lang);
            } else if (conv.optOut) {
              /* Respect the opt-out: no reply, no AI call. */
              conv.updatedAt = new Date().toISOString();
              await ctx.store.put("conversations", conv.id, owner, conv);
              continue;
            } else if (conv.status === "human") {
              reply = humanHoldingText(lang);
            } else if (HANDOFF_RE.test(body)) {
              conv.status = "human";
              conv.lastError = "";
              reply = humanHoldingText(lang);
            } else {
              const out = await runAgentTurn(ctx, owner, agent, planId, lang, conv.messages.slice(0, -1), body);
              reply = out.reply;
              conv.lastError = out.error ? "Last reply failed: " + out.error : "";
              if (out.handoff) conv.status = "human";
              else if (out.lead && out.lead.readyToBuy) conv.status = "order";
              await captureAgentLead(ctx, owner, planId, conv, out.lead, "WhatsApp");
            }
            if (conv.status !== "closed" && conv.status !== "human" && conv.status !== "order") conv.status = "open";
            const sent = await sendWhatsapp(ctx.env, phoneId, fields.accessToken, m.from, reply);
            if (!sent.ok) conv.lastError = sent.error;
            conv.messages.push({ role: "assistant", text: reply, at: new Date().toISOString(), failed: !sent.ok });
            conv.updatedAt = new Date().toISOString();
            await ctx.store.put("conversations", conv.id, owner, conv);
          } catch (e) {
            console.error("WhatsApp message error:", e && (e.code || e.message || "unknown"));
          }
        }
      }
    }
  } catch (e) {
    console.error("WhatsApp webhook error:", e && (e.code || e.message || "unknown"));
  }
  return json(200, { received: true });
}

/* ---------- integrations ---------- */
async function decryptIntegration(env, row) {
  const { decryptJson } = await import("./crypto.js");
  if (!row || !row.fieldsEnc) return null;
  const f = await decryptJson(env, row.fieldsEnc);
  return f && typeof f === "object" ? f : null;
}

/* ---------- account data rights ---------- */
async function exportAccount(ctx, owner) {
  const out = { exportedAt: new Date().toISOString(), accountId: owner, email: await accountEmail(ctx, owner) };
  for (const table of TABLE_TABLES) {
    if (table === "integrations") {
      out.integrations = (await ctx.store.list("integrations", owner)).map(maskSummary);
    } else {
      out[table] = await ctx.store.list(table, owner);
    }
  }
  return out;
}

/* Deletes all workspace data and cancels a live Stripe subscription first.
   If Stripe cannot be reached, nothing is deleted and the user sees a clear error. */
async function deleteAccount(ctx, owner) {
  const cancel = await payments.cancelForDeletion(ctx.env, ctx.store, owner);
  const products = await ctx.store.list("products", owner);
  for (const p of products) {
    if (p.imageKey) {
      try { await ctx.files.del(p.imageKey); } catch (e) { /* ignore */ }
    }
  }
  for (const table of TABLE_TABLES) {
    const rows = await ctx.store.list(table, owner);
    for (const row of rows) {
      if (row._id) await ctx.store.del(table, row._id);
    }
  }
  const extra = await ctx.store.list("waMessages", owner);
  for (const row of extra) {
    if (row._id) await ctx.store.del("waMessages", row._id);
  }
  const identities = await ctx.store.list("identities", owner);
  for (const row of identities) {
    if (row._id) await ctx.store.del("identities", row._id);
  }
  const codes = await ctx.store.list("loginCodes");
  for (const row of codes) {
    if (row.owner === owner && row._id) await ctx.store.del("loginCodes", row._id);
  }
  await deleteOwnerSessions(ctx, owner);
  return { ok: true, subscriptionCanceled: cancel.canceled };
}

/* ---------- API router ---------- */
async function handleApi(ctx, pathname) {
  const req = ctx.request;
  const method = req.method;

  if (pathname === "/api/config" && method === "GET") {
    const available = payments.planAvailability(ctx.env);
    return json(200, {
      paymentsConfigured: payments.isConfigured(ctx.env),
      aiConfigured: isAiConfigured(ctx.env),
      emailConfigured: isEmailConfigured(ctx.env),
      whatsappConfigured: whatsappReady(ctx.env),
      serverConfigured: hasUsableSecret(ctx.env),
      planPrices: available,
      plans: publicPlans()
    });
  }
  if (pathname === "/api/auth/request-code" && method === "POST") {
    const body = await readJson(req);
    const session = await sessionFrom(ctx, body);
    if (!session) throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
    await rateLimit(ctx, "auth_request", clientIp(req, ctx.env), 10, 10 * 60 * 1000);
    return json(200, await requestLoginCode(ctx, body, session));
  }
  if (pathname === "/api/auth/verify-code" && method === "POST") {
    const body = await readJson(req);
    const session = await sessionFrom(ctx, body);
    if (!session) throw new ApiError(401, "bad_session", "Session expired. Reload the page.");
    await rateLimit(ctx, "auth_verify", clientIp(req, ctx.env), 20, 10 * 60 * 1000);
    return json(200, await verifyLoginCode(ctx, body, session));
  }
  if (pathname === "/api/auth/logout" && method === "POST") {
    const body = await readJson(req);
    const session = await sessionFrom(ctx, body);
    if (session) await revokeSession(ctx, session);
    return json(200, { ok: true });
  }
  if (pathname === "/api/session" && method === "POST") {
    const body = await readJson(req);
    await rateLimit(ctx, "session_new", clientIp(req, ctx.env), 120, 10 * 60 * 1000);
    /* Reuse the caller's live session when it exists. Otherwise start a new anonymous workspace. */
    const existing = await sessionFrom(ctx, body);
    if (existing) return json(200, { installId: existing.owner, token: body.token, email: existing.email });
    const owner = newOwner();
    const fresh = await createSession(ctx, owner, "");
    return json(200, { installId: owner, token: fresh.token, email: "" });
  }
  if (pathname === "/api/entitlement" && method === "POST") {
    const body = await readJson(req);
    const session = await sessionFrom(ctx, body);
    if (!session) return json(200, { pro: false, plan: "free", status: "none" });
    return json(200, await payments.checkEntitlement(ctx.env, ctx.store, session.owner));
  }
  if (pathname === "/api/stripe/webhook" && method === "POST") {
    const raw = await readText(req, 1024 * 1024);
    return json(200, await payments.handleWebhook(ctx.env, ctx.store, raw, req.headers.get("stripe-signature") || ""));
  }
  if (pathname === "/api/checkout" && method === "POST") {
    const body = await readJson(req);
    const session = await auth(ctx, body);
    await rateLimit(ctx, "checkout", session.owner, 10, 60 * 1000);
    return json(200, await payments.createCheckout(ctx.env, ctx.store, {
      owner: session.owner,
      plan: body.plan,
      lang: body.lang,
      request: req
    }));
  }
  if (pathname === "/api/checkout/confirm" && method === "POST") {
    const body = await readJson(req);
    const session = await auth(ctx, body);
    return json(200, await payments.confirmCheckout(ctx.env, ctx.store, { sessionId: body.sessionId, owner: session.owner }));
  }
  if (pathname === "/api/portal" && method === "POST") {
    const body = await readJson(req);
    const session = await auth(ctx, body);
    return json(200, await payments.createPortal(ctx.env, ctx.store, { owner: session.owner, lang: body.lang, request: req }));
  }

  /* ----- everything below needs a verified session ----- */
  if (method !== "POST") throw new ApiError(404, "not_found", "Not found.");
  const body = await readJson(req);
  const session = await auth(ctx, body);
  const owner = session.owner;
  const pinfo = await planInfo(ctx, owner);
  const planId = pinfo.planId;

  if (pathname === "/api/data") {
    return json(200, await buildWorkspace(ctx, owner, body.lang));
  }
  if (pathname === "/api/products/save") {
    return json(200, { product: await saveProduct(ctx, owner, planId, body) });
  }
  if (pathname === "/api/products/generate") {
    await rateLimit(ctx, "ai", owner, 30, 60 * 1000);
    return json(200, { product: await generateProduct(ctx, owner, planId, body) });
  }
  if (pathname === "/api/products/delete") {
    const product = await ctx.store.get("products", str(body.id, 40));
    if (!product || product._owner !== owner) throw new ApiError(404, "not_found", "Product not found.");
    if (product.imageKey) {
      try { await ctx.files.del(product.imageKey); } catch (e) { /* ignore */ }
    }
    await ctx.store.del("products", product.id);
    return json(200, { ok: true });
  }
  if (pathname === "/api/ai/acquisition") {
    await rateLimit(ctx, "ai", owner, 30, 60 * 1000);
    return json(200, { product: await generateAcquisition(ctx, owner, planId, body) });
  }
  if (pathname === "/api/ai/advice") {
    await rateLimit(ctx, "ai", owner, 30, 60 * 1000);
    const ws = await buildWorkspace(ctx, owner, body.lang);
    return json(200, { advice: await generateAdvice(ctx, owner, planId, body, ws) });
  }
  if (pathname === "/api/leads/save") {
    return json(200, { lead: await saveLead(ctx, owner, planId, body) });
  }
  if (pathname === "/api/leads/delete") {
    const lead = await ctx.store.get("leads", str(body.id, 40));
    if (!lead || lead._owner !== owner) throw new ApiError(404, "not_found", "Lead not found.");
    await ctx.store.del("leads", lead.id);
    return json(200, { ok: true });
  }
  if (pathname === "/api/campaigns/generate") {
    await rateLimit(ctx, "ai", owner, 30, 60 * 1000);
    return json(200, { campaign: await generateCampaign(ctx, owner, planId, body) });
  }
  if (pathname === "/api/campaigns/save") {
    return json(200, { campaign: await saveCampaign(ctx, owner, body) });
  }
  if (pathname === "/api/campaigns/delete") {
    const c = await ctx.store.get("campaigns", str(body.id, 40));
    if (!c || c._owner !== owner) throw new ApiError(404, "not_found", "Campaign not found.");
    await ctx.store.del("campaigns", c.id);
    return json(200, { ok: true });
  }
  if (pathname === "/api/agent/save") {
    const agent = await getOrCreateAgent(ctx, owner);
    const s = body.settings || {};
    if (s.enabled !== undefined) agent.enabled = !!s.enabled;
    if (s.businessName !== undefined) agent.businessName = str(s.businessName, 140);
    if (s.tone !== undefined) agent.tone = str(s.tone, 60) || "friendly";
    if (s.lang !== undefined) agent.lang = s.lang === "en" ? "en" : "es";
    if (s.welcome !== undefined) agent.welcome = str(s.welcome, 400);
    if (s.instructions !== undefined) agent.instructions = str(s.instructions, 1500);
    agent.updatedAt = new Date().toISOString();
    await ctx.store.put("agents", owner, owner, agent);
    return json(200, { agent: agent });
  }
  if (pathname === "/api/conversations/update") {
    const conv = await ctx.store.get("conversations", str(body.id, 40));
    if (!conv || conv._owner !== owner) throw new ApiError(404, "not_found", "Conversation not found.");
    if (["open", "order", "closed", "human"].indexOf(body.status) !== -1) conv.status = body.status;
    conv.updatedAt = new Date().toISOString();
    await ctx.store.put("conversations", conv.id, owner, conv);
    return json(200, { ok: true });
  }
  if (pathname === "/api/conversations/followup") {
    /* Owner-sent follow-up. Only on WhatsApp chats that did not opt out, to a verified number. */
    const conv = await ctx.store.get("conversations", str(body.id, 40));
    if (!conv || conv._owner !== owner) throw new ApiError(404, "not_found", "Conversation not found.");
    if (conv.channel !== "whatsapp") throw new ApiError(400, "bad_channel", "Follow-ups are only available for WhatsApp conversations.");
    if (conv.optOut) throw new ApiError(409, "opted_out", "This customer opted out. You cannot send more messages.");
    const text = str(body.message, 900);
    if (!text) throw new ApiError(400, "bad_input", "Write the follow-up message.");
    const phone = String(conv.contact || "").replace(/[^0-9]/g, "");
    if (phone.length < 8 || phone.length > 15) throw new ApiError(400, "bad_contact", "This conversation has no valid phone number.");
    await rateLimit(ctx, "followup", owner, 20, 10 * 60 * 1000);
    const last = (conv.messages || []).slice(-1)[0];
    if (last && last.followUp && last.text === text && Date.now() - Date.parse(last.at || 0) < 5 * 60 * 1000) {
      throw new ApiError(409, "duplicate", "This message was just sent. Change the text or wait.");
    }
    const integration = await ctx.store.get("integrations", owner + ":whatsapp");
    if (!integration || integration.status !== "connected") throw new ApiError(409, "not_connected", "Test and connect WhatsApp first.");
    const fields = await decryptIntegration(ctx.env, integration);
    if (!fields || !fields.phoneNumberId || !fields.accessToken) throw new ApiError(409, "not_connected", "WhatsApp credentials are missing. Save and test them again.");
    const sent = await sendWhatsapp(ctx.env, fields.phoneNumberId, fields.accessToken, phone, text);
    const msg = { role: "assistant", text: text, at: new Date().toISOString(), followUp: true, failed: !sent.ok };
    conv.messages = (conv.messages || []).concat(msg);
    if (!sent.ok) conv.lastError = sent.error;
    else conv.lastError = "";
    conv.updatedAt = new Date().toISOString();
    await ctx.store.put("conversations", conv.id, owner, conv);
    if (!sent.ok) throw new ApiError(502, "send_failed", sent.error + ". Try again.");
    return json(200, { ok: true, message: msg });
  }
  if (pathname === "/api/integrations/save" || pathname === "/api/integrations/test" || pathname === "/api/integrations/delete" || pathname === "/api/integrations/sync") {
    const provider = str(body.provider, 40);
    if (!matchesProvider(provider)) throw new ApiError(400, "bad_provider", "Unknown integration.");
    const existing = await ctx.store.get("integrations", owner + ":" + provider);
    if (pathname === "/api/integrations/delete") {
      if (existing) await ctx.store.del("integrations", owner + ":" + provider);
      return json(200, { ok: true });
    }
    if (!PLANS[planId].features.integrations || PLANS[planId].limits.integrations <= 0) {
      throw new ApiError(403, "limit", "Integrations need the Starter plan or higher. Open Billing to upgrade.");
    }
    const existingFields = existing ? await decryptIntegration(ctx.env, existing) : null;
    if (pathname === "/api/integrations/save") {
      if (!existing) {
        const rows = await ctx.store.list("integrations", owner);
        if (rows.length >= PLANS[planId].limits.integrations) {
          throw new ApiError(403, "limit", "This plan allows " + PLANS[planId].limits.integrations + " integrations. Upgrade to connect more.");
        }
      }
      const merged = mergeFields(provider, existingFields || {}, body.fields || {});
      /* Do not store an empty connection. All listed fields are needed for the connection test. */
      const missingFields = PROVIDERS[provider].fields.some(function (f) { return !merged[f.k]; });
      if (missingFields) throw new ApiError(400, "bad_input", "Fill all fields and save first.");
      if (provider === "woocommerce" && merged.storeUrl) {
        const v = validateWooUrl(merged.storeUrl);
        if (!v.ok) throw new ApiError(400, "bad_url", v.message);
      }
      if (provider === "shopify" && merged.shopDomain && !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(merged.shopDomain)) {
        throw new ApiError(400, "bad_url", "Use a domain like your-store.myshopify.com.");
      }
      const changed = JSON.stringify(merged) !== JSON.stringify(existingFields || {});
      const fieldsEnc = await encryptJson(ctx.env, merged);
      const stillVerified = !!(existing && existing.status === "connected" && !changed);
      const doc = {
        provider: provider,
        fieldsEnc: fieldsEnc,
        publicFields: publicFields(provider, merged),
        status: stillVerified ? "connected" : "saved",
        lastTest: stillVerified ? existing.lastTest || "" : "",
        lastSync: stillVerified ? existing.lastSync || null : null,
        updatedAt: new Date().toISOString()
      };
      await ctx.store.put("integrations", owner + ":" + provider, owner, doc);
      return json(200, { integration: maskSummary(doc) });
    }
    if (!existing) throw new ApiError(400, "not_saved", "Save the connection first.");
    const fields = existingFields || {};
    if (pathname === "/api/integrations/test") {
      await rateLimit(ctx, "int_test", owner, 12, 60 * 1000);
      const { ok, message } = await testProvider(provider, fields);
      existing.status = ok ? "connected" : "error";
      existing.lastTest = message;
      existing.updatedAt = new Date().toISOString();
      await ctx.store.put("integrations", owner + ":" + provider, owner, existing);
      return json(200, { ok: ok, message: message, integration: maskSummary(existing) });
    }
    /* sync */
    const info = PROVIDERS[provider];
    if (!info || !info.sync) throw new ApiError(400, "no_sync", "This provider does not support data sync.");
    if (existing.status !== "connected") throw new ApiError(409, "not_connected", "Test the connection first. Sync works only after a successful test.");
    await rateLimit(ctx, "int_sync", owner, 6, 60 * 1000);
    const result = await syncProvider(provider, fields);
    if (!result.ok) {
      existing.lastSync = { at: new Date().toISOString(), ok: false, message: result.message };
      await ctx.store.put("integrations", owner + ":" + provider, owner, existing);
      return json(200, { ok: false, message: result.message, integration: maskSummary(existing) });
    }
    const now = new Date().toISOString();
    const [oldCatalog, oldOrders] = await Promise.all([ctx.store.list("catalog", owner), ctx.store.list("orders", owner)]);
    const newCatalogIds = {};
    for (const p of result.products || []) {
      const ext = String(p.externalId || "").slice(0, 80);
      if (!ext) continue;
      const id = owner + ":" + provider + ":" + ext;
      newCatalogIds[id] = true;
      await ctx.store.put("catalog", id, owner, {
        provider: provider,
        externalId: ext,
        title: p.title,
        priceCents: Math.max(0, num(p.priceCents, 0)),
        currency: p.currency || "",
        url: String(p.url || "").slice(0, 500),
        active: p.active !== false,
        updatedAt: now
      });
    }
    /* Products that were not in this sync are kept but marked inactive. This keeps them
       for product mapping in old orders, and fully deleted products drop out of the active list. */
    for (const row of oldCatalog) {
      if (row.provider !== provider || !row._id) continue;
      if (!newCatalogIds[row._id] && row.active !== false) {
        await ctx.store.put("catalog", row._id, owner, Object.assign({}, row, { active: false, updatedAt: now }));
      }
    }
    for (const o of result.orders || []) {
      const ext = String(o.externalId || "").slice(0, 80);
      if (!ext) continue;
      const id = owner + ":" + provider + ":" + ext;
      const prev = oldOrders.find(function (x) { return x._id === id; });
      await ctx.store.put("orders", id, owner, {
        provider: provider,
        externalId: ext,
        number: o.number || ext,
        createdAt: o.createdAt || now,
        status: o.status || "unknown",
        paid: o.paid === true,
        verified: o.paid === true,
        totalCents: Math.max(0, num(o.totalCents, 0)),
        currency: o.currency || "",
        customerName: o.customerName || "",
        customerEmail: o.customerEmail || "",
        items: (o.items || []).slice(0, 100),
        firstSyncedAt: prev && prev.firstSyncedAt || now,
        updatedAt: now
      });
    }
    /* Orders from earlier syncs are kept, even when a limited sync does not return them.
       This keeps verified revenue history stable and avoids missing records. */
    existing.lastSync = {
      at: now,
      ok: true,
      message: result.message,
      products: (result.products || []).length,
      orders: (result.orders || []).length,
      truncated: !!result.truncated,
      limited: !!result.truncated
    };
    await ctx.store.put("integrations", owner + ":" + provider, owner, existing);
    return json(200, { ok: true, message: result.message, integration: maskSummary(existing) });
  }
  if (pathname === "/api/account/export") {
    return json(200, await exportAccount(ctx, owner));
  }
  if (pathname === "/api/account/delete") {
    return json(200, await deleteAccount(ctx, owner));
  }

  throw new ApiError(404, "not_found", "Not found.");
}

/* ---------- files, public pages, entry ---------- */
const FILE_TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

async function serveFile(ctx, key) {
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) return new Response("Not found", { status: 404 });
  const file = await ctx.files.get(key);
  if (!file) return new Response("Not found", { status: 404 });
  const ext = key.split(".").pop().toLowerCase();
  return new Response(file.bytes, {
    status: 200,
    headers: {
      "Content-Type": file.type || FILE_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "public, max-age=86400"
    }
  });
}

async function servePublicPage(ctx, pathname) {
  const isProduct = pathname.startsWith("/p/");
  const slug = pathname.slice(3).replace(/\/+$/, "");
  if (!slug) return html(404, messagePage("Not found", "This page is not available.", "en"));
  const table = isProduct ? "products" : "campaigns";
  const rows = await ctx.store.list(table);
  const doc = rows.find(function (r) { return r.slug === slug && r.published; });
  if (!doc) return html(404, messagePage("Página no encontrada / Page not found", "Este enlace no existe o no está publicado. / This link does not exist or is not published.", "es"));
  const owner = doc._owner;
  const agent = await ctx.store.get("agents", owner);
  const base = payments.baseUrl(ctx.env, ctx.request);
  if (isProduct) return html(200, productPage(doc, agent, base, doc.lang));
  let product = null;
  if (doc.productId) {
    product = await ctx.store.get("products", doc.productId);
    if (product && product._owner !== owner) product = null;
  }
  return html(200, campaignPage(doc, product, agent, base));
}

export async function handleRequest(ctx) {
  const request = ctx.request;
  const url = new URL(request.url);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (e) {
    return json(400, { error: "Bad request." });
  }

  try {
    if (pathname.startsWith("/files/")) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      return await serveFile(ctx, pathname.slice(7));
    }
    if (pathname === "/api/whatsapp/webhook") {
      if (request.method === "GET") return await whatsappGet(ctx, url);
      if (request.method === "POST") return await whatsappPost(ctx, request);
      return json(405, { error: "Method not allowed." });
    }
    if (pathname.startsWith("/api/public/")) {
      if (request.method === "OPTIONS") return json(204, {}, true);
      if (request.method !== "POST") return json(404, { error: "Not found." }, true);
      if (pathname === "/api/public/chat") {
        const body = await readJson(request);
        return json(200, await publicChat(ctx, body), true);
      }
      if (pathname === "/api/public/lead") {
        const body = await readJson(request);
        try {
          return json(200, await publicLead(ctx, body), true);
        } catch (err) {
          if (err instanceof ApiError && err.code === "lead_limit") {
            return json(403, { error: "lead_limit", message: err.message }, true);
          }
          throw err;
        }
      }
      return json(404, { error: "Not found." }, true);
    }
    if (pathname.startsWith("/p/") || pathname.startsWith("/l/")) {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      return await servePublicPage(ctx, pathname);
    }
    if (pathname.startsWith("/api/")) {
      return await handleApi(ctx, pathname);
    }
    return null;
  } catch (err) {
    const known = err instanceof ApiError;
    if (!known) console.error("Server error:", err && (err.stack || err.message || err));
    const status = known ? err.status : 500;
    const message = known ? err.message : "Server error. Try again.";
    return json(status, { error: message, code: known ? err.code : "server_error" }, pathname.startsWith("/api/public/"));
  }
}
