// Subscription plans, limits, and price setup for FirstSale.
export const PAID_PLANS = ["starter", "growth", "business"];

export const PRICE_ENV = {
  starter: "STRIPE_PRICE_STARTER",
  growth: "STRIPE_PRICE_GROWTH",
  business: "STRIPE_PRICE_BUSINESS"
};

export const LEGACY_CENTS = 500;
export const PRICE_CURRENCY = "eur";

export const PLANS = {
  free: {
    id: "free",
    name: "Free",
    priceCents: 0,
    limits: { products: 1, aiCalls: 10, leads: 25, campaigns: 1, agentReplies: 50, integrations: 0, pages: 2 },
    features: { acquisition: false, advice: false, integrations: false }
  },
  starter: {
    id: "starter",
    name: "Starter",
    priceCents: 1900,
    limits: { products: 5, aiCalls: 100, leads: 250, campaigns: 5, agentReplies: 500, integrations: 1, pages: 5 },
    features: { acquisition: true, advice: true, integrations: true }
  },
  growth: {
    id: "growth",
    name: "Growth",
    priceCents: 4900,
    limits: { products: 25, aiCalls: 500, leads: 2000, campaigns: 25, agentReplies: 3000, integrations: 5, pages: 25 },
    features: { acquisition: true, advice: true, integrations: true }
  },
  business: {
    id: "business",
    name: "Business",
    priceCents: 9900,
    limits: { products: 100, aiCalls: 2000, leads: 10000, campaigns: 100, agentReplies: 15000, integrations: 20, pages: 100 },
    features: { acquisition: true, advice: true, integrations: true }
  }
};

export function planOf(id) {
  return PLANS[id] || PLANS.free;
}

export function publicPlans() {
  return ["free", "starter", "growth", "business"].map(function (id) {
    const p = PLANS[id];
    return { id: p.id, name: p.name, priceCents: p.priceCents, limits: p.limits, features: p.features };
  });
}
