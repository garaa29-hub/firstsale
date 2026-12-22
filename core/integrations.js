// Integration definitions. Tests call the real provider API with the saved credentials.
// Sync pulls products and orders from Shopify and WooCommerce. Instagram and Facebook
// are connection checks only and say so clearly.
import { ApiError } from "./errors.js";

const GRAPH = "https://graph.facebook.com/v21.0";
const TIMEOUT_MS = 10000;

/* ---------- safe outbound HTTP ---------- */

function isPrivateHost(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".home.arpa")) return true;
  if (h === "metadata.google.internal" || h === "metadata" || h === "[::1]" || h === "::1") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.startsWith("[") || h.indexOf(":") !== -1) return true; /* no raw IPv6 literals */
  return false;
}

/* WooCommerce store URL: HTTPS only, public domain name, no embedded credentials. */
export function validateWooUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return { ok: false, message: "Add your store URL." };
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return { ok: false, message: "Use a full store URL like https://your-store.com." };
  }
  if (u.protocol !== "https:") return { ok: false, message: "WooCommerce needs an HTTPS store URL." };
  if (u.username || u.password) return { ok: false, message: "Do not put a user name or password in the store URL." };
  if (u.search || u.hash) return { ok: false, message: "Use only the base store URL, without query text." };
  const host = u.hostname.toLowerCase();
  if (host.indexOf(".") === -1 || isPrivateHost(host)) {
    return { ok: false, message: "Use a public store domain. Local and private addresses are not allowed." };
  }
  const port = u.port ? ":" + u.port : "";
  return { ok: true, url: "https://" + host + port + u.pathname.replace(/\/+$/, "") };
}

async function safeFetch(url, init) {
  let u;
  try {
    u = new URL(url);
  } catch (e) {
    throw new Error("bad_url");
  }
  if (u.protocol !== "https:") throw new Error("https_required");
  if (isPrivateHost(u.hostname)) throw new Error("private_host");
  const opts = Object.assign({}, init || {}, { redirect: "manual" });
  if (!opts.signal) opts.signal = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetch(u.toString(), opts);
  if (res.status >= 300 && res.status < 400) throw new Error("unsafe_redirect");
  return res;
}

function mergeFields(provider, oldFields, input) {
  const out = Object.assign({}, oldFields || {});
  const spec = fieldSpec(provider);
  spec.forEach(function (f) {
    const raw = input && input[f.k];
    if (raw === undefined || raw === null) return;
    const v = String(raw == null ? "" : raw).trim().slice(0, 500);
    if (!v) return;
    out[f.k] = v;
  });
  if (provider === "shopify" && out.shopDomain) {
    out.shopDomain = out.shopDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
  }
  if (provider === "woocommerce" && out.storeUrl) out.storeUrl = out.storeUrl.replace(/\/+$/, "");
  return out;
}

function shopifyBase(domain) {
  const d = String(domain || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(d)) return null;
  return d;
}

/* ---------- providers ---------- */

export const PROVIDERS = {
  shopify: {
    name: "Shopify",
    capabilities: { verify: true, syncProducts: true, syncOrders: true },
    fields: [
      { k: "shopDomain", label: "Shop domain (your-store.myshopify.com)", secret: false },
      { k: "accessToken", label: "Admin API access token", secret: true }
    ],
    async test(f) {
      const domain = shopifyBase(f.shopDomain);
      if (!domain) return { ok: false, message: "Use a domain like your-store.myshopify.com." };
      if (!f.accessToken) return { ok: false, message: "Add the Admin API access token." };
      const res = await safeFetch("https://" + domain + "/admin/api/2024-10/shop.json", { headers: { "X-Shopify-Access-Token": String(f.accessToken) } });
      if (!res.ok) return { ok: false, message: "Shopify refused the connection (status " + res.status + "). Check the token and its scopes." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Connected to " + ((data.shop && data.shop.name) || domain) };
    },
    async sync(f) {
      const domain = shopifyBase(f.shopDomain);
      if (!domain || !f.accessToken) return { ok: false, message: "Save and test the Shopify connection first." };
      const headers = { "X-Shopify-Access-Token": String(f.accessToken) };
      const base = "https://" + domain + "/admin/api/2024-10";
      const pRes = await safeFetch(base + "/products.json?limit=100&fields=id,title,handle,status,variants,images", { headers: headers });
      if (!pRes.ok) return { ok: false, message: "Shopify refused the product request (status " + pRes.status + "). Check read_products scope." };
      const pData = await pRes.json().catch(function () { return {}; });
      const products = (Array.isArray(pData.products) ? pData.products : []).map(function (p) {
        const prices = (Array.isArray(p.variants) ? p.variants : []).map(function (v) { return Number(v.price); }).filter(function (n) { return Number.isFinite(n); });
        return {
          externalId: String(p.id),
          title: String(p.title || "").slice(0, 300),
          priceCents: prices.length ? Math.round(Math.min.apply(null, prices) * 100) : 0,
          currency: "",
          url: "https://" + domain + "/products/" + String(p.handle || ""),
          active: p.status === "active"
        };
      });
      const oRes = await safeFetch(base + "/orders.json?status=any&limit=100&fields=id,name,number,created_at,financial_status,total_price,currency,customer,line_items", { headers: headers });
      if (!oRes.ok) return { ok: false, message: "Shopify refused the order request (status " + oRes.status + "). Check read_orders scope." };
      const oData = await oRes.json().catch(function () { return {}; });
      const orders = (Array.isArray(oData.orders) ? oData.orders : []).map(function (o) {
        const c = o.customer || {};
        return {
          externalId: String(o.id),
          number: String(o.name || o.number || o.id),
          createdAt: o.created_at || "",
          status: String(o.financial_status || "unknown"),
          paid: o.financial_status === "paid",
          totalCents: Math.round(Number(o.total_price || 0) * 100),
          currency: String(o.currency || "").toUpperCase(),
          customerName: [c.first_name, c.last_name].filter(Boolean).join(" ").slice(0, 160),
          customerEmail: String(c.email || "").slice(0, 254),
          items: (Array.isArray(o.line_items) ? o.line_items : []).map(function (li) {
            return { externalId: String(li.product_id || ""), title: String(li.title || "").slice(0, 300), quantity: Number(li.quantity) || 0 };
          })
        };
      });
      return { ok: true, message: "Synced " + products.length + " products and " + orders.length + " orders from Shopify.", products: products, orders: orders };
    }
  },
  woocommerce: {
    name: "WooCommerce",
    capabilities: { verify: true, syncProducts: true, syncOrders: true },
    fields: [
      { k: "storeUrl", label: "Store URL (https://your-store.com)", secret: false },
      { k: "consumerKey", label: "Consumer key (ck_...)", secret: true },
      { k: "consumerSecret", label: "Consumer secret (cs_...)", secret: true }
    ],
    async test(f) {
      const v = validateWooUrl(f.storeUrl);
      if (!v.ok) return { ok: false, message: v.message };
      if (!f.consumerKey || !f.consumerSecret) return { ok: false, message: "Add the consumer key and secret." };
      const auth = btoa(String(f.consumerKey) + ":" + String(f.consumerSecret));
      const res = await safeFetch(v.url + "/wp-json/wc/v3/products?per_page=1", { headers: { Authorization: "Basic " + auth } });
      if (!res.ok) return { ok: false, message: "WooCommerce refused the connection (status " + res.status + "). Check the key permissions." };
      return { ok: true, message: "Connected to WooCommerce" };
    },
    async sync(f) {
      const v = validateWooUrl(f.storeUrl);
      if (!v.ok || !f.consumerKey || !f.consumerSecret) return { ok: false, message: "Save and test the WooCommerce connection first." };
      const auth = "Basic " + btoa(String(f.consumerKey) + ":" + String(f.consumerSecret));
      const headers = { Authorization: auth };
      const pRes = await safeFetch(v.url + "/wp-json/wc/v3/products?per_page=100&status=any", { headers: headers });
      if (!pRes.ok) return { ok: false, message: "WooCommerce refused the product request (status " + pRes.status + "). Check the key permissions." };
      const pData = await pRes.json().catch(function () { return []; });
      const products = (Array.isArray(pData) ? pData : []).map(function (p) {
        return {
          externalId: String(p.id),
          title: String(p.name || "").slice(0, 300),
          priceCents: Math.round(Number(p.price || 0) * 100),
          currency: "",
          url: String(p.permalink || ""),
          active: p.status === "publish"
        };
      });
      const oRes = await safeFetch(v.url + "/wp-json/wc/v3/orders?per_page=100&status=any", { headers: headers });
      if (!oRes.ok) return { ok: false, message: "WooCommerce refused the order request (status " + oRes.status + "). Check the key permissions." };
      const oData = await oRes.json().catch(function () { return []; });
      const orders = (Array.isArray(oData) ? oData : []).map(function (o) {
        const b = o.billing || {};
        return {
          externalId: String(o.id),
          number: String(o.number || o.id),
          createdAt: o.date_created || "",
          status: String(o.status || "unknown"),
          paid: o.paid === true,
          totalCents: Math.round(Number(o.total || 0) * 100),
          currency: String(o.currency || "").toUpperCase(),
          customerName: [b.first_name, b.last_name].filter(Boolean).join(" ").slice(0, 160),
          customerEmail: String(b.email || "").slice(0, 254),
          items: (Array.isArray(o.line_items) ? o.line_items : []).map(function (li) {
            return { externalId: String(li.product_id || ""), title: String(li.name || "").slice(0, 300), quantity: Number(li.quantity) || 0 };
          })
        };
      });
      return { ok: true, message: "Synced " + products.length + " products and " + orders.length + " orders from WooCommerce.", products: products, orders: orders };
    }
  },
  whatsapp: {
    name: "WhatsApp Business",
    capabilities: { verify: true, messaging: true },
    fields: [
      { k: "phoneNumberId", label: "Phone number ID (Meta app)", secret: false },
      { k: "accessToken", label: "Permanent access token", secret: true }
    ],
    async test(f) {
      if (!f.phoneNumberId || !f.accessToken) return { ok: false, message: "Add the phone number ID and access token." };
      const res = await safeFetch(GRAPH + "/" + encodeURIComponent(String(f.phoneNumberId)) + "?fields=verified_name,display_phone_number&access_token=" + encodeURIComponent(String(f.accessToken)));
      if (!res.ok) return { ok: false, message: "Meta refused the connection (status " + res.status + "). Check the token." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Connected to " + (data.display_phone_number || data.verified_name || "WhatsApp number") };
    }
  },
  instagram: {
    name: "Instagram",
    capabilities: { verify: true, messaging: false, publishing: false },
    availability: "Connection check only. Reading or sending Instagram messages and publishing posts are not available.",
    fields: [
      { k: "igUserId", label: "Instagram business account ID", secret: false },
      { k: "accessToken", label: "Access token", secret: true }
    ],
    async test(f) {
      if (!f.igUserId || !f.accessToken) return { ok: false, message: "Add the Instagram account ID and access token." };
      const res = await safeFetch(GRAPH + "/" + encodeURIComponent(String(f.igUserId)) + "?fields=username&access_token=" + encodeURIComponent(String(f.accessToken)));
      if (!res.ok) return { ok: false, message: "Meta refused the connection (status " + res.status + "). Check the token." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Account check passed for @" + (data.username || f.igUserId) + ". Messaging is not available." };
    }
  },
  facebook: {
    name: "Facebook",
    capabilities: { verify: true, messaging: false, publishing: false },
    availability: "Connection check only. Reading or sending Facebook messages and publishing posts are not available.",
    fields: [
      { k: "pageId", label: "Facebook page ID", secret: false },
      { k: "accessToken", label: "Page access token", secret: true }
    ],
    async test(f) {
      if (!f.pageId || !f.accessToken) return { ok: false, message: "Add the page ID and access token." };
      const res = await safeFetch(GRAPH + "/" + encodeURIComponent(String(f.pageId)) + "?fields=name&access_token=" + encodeURIComponent(String(f.accessToken)));
      if (!res.ok) return { ok: false, message: "Meta refused the connection (status " + res.status + "). Check the token." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Page check passed for " + (data.name || f.pageId) + ". Messaging is not available." };
    }
  }
};

export function matchesProvider(provider) {
  return typeof provider === "string" && Object.prototype.hasOwnProperty.call(PROVIDERS, provider);
}

export function fieldSpec(provider) {
  return PROVIDERS[provider] ? PROVIDERS[provider].fields : [];
}

export function publicFields(provider, fields) {
  const out = {};
  fieldSpec(provider).forEach(function (f) {
    if (!f.secret && fields && fields[f.k]) out[f.k] = fields[f.k];
  });
  return out;
}

export function summarize(row) {
  const provider = row && row.provider;
  const info = PROVIDERS[provider];
  return {
    provider: provider,
    name: info ? info.name : provider,
    status: (row && row.status) || "saved",
    verified: !!(row && row.status === "connected"),
    lastTest: (row && row.lastTest) || "",
    lastSync: (row && row.lastSync) || null,
    capabilities: info && info.capabilities ? info.capabilities : {},
    availability: info && info.availability ? info.availability : "",
    fields: (row && row.publicFields) || {},
    updatedAt: (row && row.updatedAt) || ""
  };
}

export function maskSummary(row) {
  return summarize(row);
}

export async function testProvider(provider, fields) {
  const info = PROVIDERS[provider];
  if (!info) throw new ApiError(400, "bad_provider", "Unknown integration.");
  const missing = info.fields.some(function (f) {
    return !fields || !fields[f.k];
  });
  if (missing) return { ok: false, message: "Fill all fields and save first." };
  try {
    return await info.test(fields);
  } catch (e) {
    const msg = e && e.message === "unsafe_redirect"
      ? "The store redirected the request. Use the final HTTPS store address."
      : e && e.message === "private_host"
        ? "The store address points to a private network. Use a public HTTPS domain."
        : "Could not reach the provider. Check the connection and try again.";
    return { ok: false, message: msg };
  }
}

export async function syncProvider(provider, fields) {
  const info = PROVIDERS[provider];
  if (!info) throw new ApiError(400, "bad_provider", "Unknown integration.");
  if (!info.sync) return { ok: false, message: "This provider does not support data sync." };
  const missing = info.fields.some(function (f) {
    return !fields || !fields[f.k];
  });
  if (missing) return { ok: false, message: "Save and test the connection first." };
  try {
    return await info.sync(fields);
  } catch (e) {
    const msg = e && e.message === "unsafe_redirect"
      ? "The store redirected the request. Use the final HTTPS store address."
      : e && e.message === "private_host"
        ? "The store address points to a private network. Use a public HTTPS domain."
        : "Could not reach the provider to sync. Check the connection and try again.";
    return { ok: false, message: msg };
  }
}

export { mergeFields, isPrivateHost };
