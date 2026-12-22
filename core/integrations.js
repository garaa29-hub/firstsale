// Integration definitions. Each test calls the real provider API with the saved credentials.
import { ApiError } from "./errors.js";

const GRAPH = "https://graph.facebook.com/v21.0";

export const PROVIDERS = {
  shopify: {
    name: "Shopify",
    fields: [
      { k: "shopDomain", label: "Shop domain (your-store.myshopify.com)", secret: false },
      { k: "accessToken", label: "Admin API access token", secret: true }
    ],
    async test(f) {
      const domain = String(f.shopDomain || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) return { ok: false, message: "Use a domain like your-store.myshopify.com." };
      if (!f.accessToken) return { ok: false, message: "Add the Admin API access token." };
      const res = await fetch("https://" + domain + "/admin/api/2024-10/shop.json", { headers: { "X-Shopify-Access-Token": String(f.accessToken) } });
      if (!res.ok) return { ok: false, message: "Shopify refused the connection (status " + res.status + "). Check the token and its scopes." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Connected to " + ((data.shop && data.shop.name) || domain) };
    }
  },
  woocommerce: {
    name: "WooCommerce",
    fields: [
      { k: "storeUrl", label: "Store URL (https://your-store.com)", secret: false },
      { k: "consumerKey", label: "Consumer key (ck_...)", secret: true },
      { k: "consumerSecret", label: "Consumer secret (cs_...)", secret: true }
    ],
    async test(f) {
      const base = String(f.storeUrl || "").trim().replace(/\/+$/, "");
      if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?(\/.*)?$/i.test(base)) return { ok: false, message: "Use a full store URL like https://your-store.com." };
      if (!f.consumerKey || !f.consumerSecret) return { ok: false, message: "Add the consumer key and secret." };
      const auth = btoa(String(f.consumerKey) + ":" + String(f.consumerSecret));
      const res = await fetch(base + "/wp-json/wc/v3/products?per_page=1", { headers: { Authorization: "Basic " + auth } });
      if (!res.ok) return { ok: false, message: "WooCommerce refused the connection (status " + res.status + "). Check the key permissions." };
      return { ok: true, message: "Connected to WooCommerce" };
    }
  },
  whatsapp: {
    name: "WhatsApp Business",
    fields: [
      { k: "phoneNumberId", label: "Phone number ID (Meta app)", secret: false },
      { k: "accessToken", label: "Permanent access token", secret: true }
    ],
    async test(f) {
      if (!f.phoneNumberId || !f.accessToken) return { ok: false, message: "Add the phone number ID and access token." };
      const res = await fetch(GRAPH + "/" + encodeURIComponent(String(f.phoneNumberId)) + "?fields=verified_name,display_phone_number&access_token=" + encodeURIComponent(String(f.accessToken)));
      if (!res.ok) return { ok: false, message: "Meta refused the connection (status " + res.status + "). Check the token." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Connected to " + (data.display_phone_number || data.verified_name || "WhatsApp number") };
    }
  },
  instagram: {
    name: "Instagram",
    fields: [
      { k: "igUserId", label: "Instagram business account ID", secret: false },
      { k: "accessToken", label: "Access token", secret: true }
    ],
    async test(f) {
      if (!f.igUserId || !f.accessToken) return { ok: false, message: "Add the Instagram account ID and access token." };
      const res = await fetch(GRAPH + "/" + encodeURIComponent(String(f.igUserId)) + "?fields=username&access_token=" + encodeURIComponent(String(f.accessToken)));
      if (!res.ok) return { ok: false, message: "Meta refused the connection (status " + res.status + "). Check the token." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Connected to @" + (data.username || f.igUserId) };
    }
  },
  facebook: {
    name: "Facebook",
    fields: [
      { k: "pageId", label: "Facebook page ID", secret: false },
      { k: "accessToken", label: "Page access token", secret: true }
    ],
    async test(f) {
      if (!f.pageId || !f.accessToken) return { ok: false, message: "Add the page ID and access token." };
      const res = await fetch(GRAPH + "/" + encodeURIComponent(String(f.pageId)) + "?fields=name&access_token=" + encodeURIComponent(String(f.accessToken)));
      if (!res.ok) return { ok: false, message: "Meta refused the connection (status " + res.status + "). Check the token." };
      const data = await res.json().catch(function () { return {}; });
      return { ok: true, message: "Connected to " + (data.name || f.pageId) };
    }
  }
};

export function matchesProvider(provider) {
  return typeof provider === "string" && Object.prototype.hasOwnProperty.call(PROVIDERS, provider);
}

export function fieldSpec(provider) {
  return PROVIDERS[provider] ? PROVIDERS[provider].fields : [];
}

function str(v, max) {
  return String(v == null ? "" : v).trim().slice(0, max || 400);
}

export function mergeFields(provider, oldFields, input) {
  const out = Object.assign({}, oldFields || {});
  const spec = fieldSpec(provider);
  spec.forEach(function (f) {
    const raw = input && input[f.k];
    if (raw === undefined || raw === null) return;
    const v = str(raw, 500);
    if (!v) return;
    out[f.k] = v;
  });
  if (provider === "shopify" && out.shopDomain) {
    out.shopDomain = out.shopDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
  }
  if (provider === "woocommerce" && out.storeUrl) out.storeUrl = out.storeUrl.replace(/\/+$/, "");
  return out;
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
    lastTest: (row && row.lastTest) || "",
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
    return { ok: false, message: "Could not reach the provider. Check the connection and try again." };
  }
}
