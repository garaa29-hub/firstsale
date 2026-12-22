/* FirstSale — app logic. Data and translations live in data.js. */

/* The €5/month payment runs on the server with Stripe Checkout.
   Pro is unlocked only after the server confirms the payment. */
const KEY = "firstsale.v1";
const app = document.getElementById("app");

let paymentsConfigured = null;
let aiConfigured = false;
let appConfig = { paymentsConfigured: false, aiConfigured: false, plans: [], planPrices: {} };
let ws = null;
let wsLoading = false;
let wsError = "";
let pendingImage = undefined;
let editingProductId = "";
let creativePreview = null;
let crmEditId = "";
let loginState = { email: "", code: "", sent: false, error: "" };

/* ---------- state ---------- */
function defaultState() {
  return {
    onboarded: false,
    tab: "home",
    lang: "",
    biz: { name: "", category: "digital", product: "", customer: "", price: "" },
    planDone: [],
    leads: [],
    installId: "",
    proToken: "",
    pro: false,
    plan: "",
    consent: false,
    consentAt: ""
  };
}

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaultState();
    const s = Object.assign(defaultState(), JSON.parse(raw));
    /* Never trust a saved Pro flag. Pro turns on only after the server verifies payment. */
    s.pro = false;
    return s;
  } catch (e) {
    return defaultState();
  }
}

let state = load();

function save() {
  try {
    const data = Object.assign({}, state);
    delete data.pro;
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch (e) {
    /* storage can be blocked; the app still works for this visit */
  }
}

function pickLang() {
  if (state.lang === "en" || state.lang === "es") return state.lang;
  const nav = (navigator.language || "en").toLowerCase();
  return nav.indexOf("es") === 0 ? "es" : "en";
}

function applyLang() {
  setLang(state.lang);
  document.documentElement.lang = state.lang;
  document.title = t("docTitle");
  const meta = document.querySelector('meta[name="description"]');
  if (meta) meta.setAttribute("content", t("heroLead"));
}

function ensureInstallId() {
  if (!state.installId) {
    state.installId = window.crypto && crypto.randomUUID
      ? crypto.randomUUID()
      : "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    save();
  }
  return state.installId;
}

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {})
    });
  } catch (e) {
    throw new Error(t("errReachServer"));
  }
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }
  if (!res.ok) {
    const mapped = tError(data.error);
    if (mapped) throw new Error(mapped);
    if (data.code === "limit") throw new Error(t("errLimitMsg"));
    if (data.code === "ai_not_configured") throw new Error(t("errAiOff"));
    if (data.code === "email_not_configured") throw new Error(t("errEmailOff"));
    if (state.lang === "en" && data.error) throw new Error(data.error);
    throw new Error(t("errGeneric"));
  }
  return data;
}

/* ---------- helpers ---------- */
function esc(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

function money(n) {
  const v = Number(n) || 0;
  const whole = Math.abs(v - Math.round(v)) < 0.005;
  const loc = state.lang === "es" ? "es-ES" : "en-US";
  return "€" + v.toLocaleString(loc, whole ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/* Verified revenue comes only from paid orders synced from a connected store.
   It is shown in cents so the numbers stay exact. */
function verifiedMoney(cents, currency) {
  const v = (Number(cents) || 0) / 100;
  if (currency && currency !== "EUR") {
    if (currency === "MIXED") return v.toFixed(2) + " " + t("mixedCurrency");
    return v.toFixed(2) + " " + currency;
  }
  return money(v);
}

function fill(s) {
  const b = state.biz;
  return String(s)
    .replace(/\{product\}/g, b.product || t("yourProduct"))
    .replace(/\{customer\}/g, b.customer || t("yourCustomer"))
    .replace(/\{price\}/g, b.price ? money(b.price) : t("yourPrice"));
}

let toastTimer;
function toast(msg) {
  const tEl = document.getElementById("toast");
  if (!tEl) return;
  tEl.textContent = msg;
  tEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { tEl.classList.remove("show"); }, 2000);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t("toastCopied"));
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast(t("toastCopied"));
    } catch (err) {
      toast(t("toastCopyFail"));
    }
    ta.remove();
  }
}

function langSwitch() {
  return (
    '<div class="lang-switch" role="group" aria-label="' + esc(t("langAria")) + '">' +
      ["en", "es"].map(function (l) {
        const on = state.lang === l;
        return '<button type="button" class="' + (on ? "active" : "") + '" data-action="lang" data-lang="' + l + '" aria-pressed="' + on + '">' + l.toUpperCase() + "</button>";
      }).join("") +
    "</div>"
  );
}

/* ---------- welcome / setup ---------- */
function renderWelcome() {
  const b = state.biz;
  const editing = state.onboarded;
  const cat = b.category || "digital";
  const cats = Object.keys(CATEGORIES).map(function (id) {
    const c = CATEGORIES[id];
    return (
      '<label class="cat"><input type="radio" name="category" value="' + id + '"' + (cat === id ? " checked" : "") + ">" +
      "<span><strong>" + esc(c.label) + "</strong><small>" + esc(c.hint) + "</small></span></label>"
    );
  }).join("");

  return (
    '<div class="welcome">' +
      '<header class="welcome-bar">' +
        '<div class="brand"><span class="brand-mark">$</span>FirstSale</div>' +
        '<div class="welcome-tools">' +
          langSwitch() +
          (editing ? '<button class="btn ghost small" data-action="cancel-setup">' + esc(t("backDashboard")) + "</button>" : "") +
        "</div>" +
      "</header>" +
      '<section class="hero">' +
        '<div class="hero-copy">' +
          '<p class="eyebrow">' + esc(t("eyebrowWelcome")) + "</p>" +
          "<h1>" + t("heroTitleHtml") + "</h1>" +
          '<p class="hero-lead">' + esc(t("heroLead")) + "</p>" +
          '<ul class="hero-points">' +
            "<li>" + icon("check", 16) + "<span>" + esc(t("heroPoint1")) + "</span></li>" +
            "<li>" + icon("check", 16) + "<span>" + esc(t("heroPoint2")) + "</span></li>" +
            "<li>" + icon("check", 16) + "<span>" + esc(t("heroPoint3")) + "</span></li>" +
          "</ul>" +
          '<p class="works-with">' + esc(t("worksFor")) + " " +
            Object.keys(CATEGORIES).map(function (id) { return "<span>" + esc(CATEGORIES[id].label) + "</span>"; }).join("") +
          "</p>" +
          loginCardHTML() +
        "</div>" +
        '<form class="setup-card" id="setupForm">' +
          "<h2>" + esc(editing ? t("editBizTitle") : t("setupTitle")) + "</h2>" +
          '<p class="muted">' + esc(t("setupLead")) + "</p>" +
          '<label class="field">' + esc(t("nameLabel")) + ' <span class="opt">' + esc(t("optional")) + "</span>" +
            '<input class="input" name="name" value="' + esc(b.name) + '" placeholder="' + esc(t("namePlaceholder")) + '" autocomplete="name"></label>' +
          '<fieldset class="field"><legend>' + esc(t("sellLabel")) + '</legend><div class="cat-grid">' + cats + "</div></fieldset>" +
          '<label class="field">' + esc(t("productLabel")) +
            '<input class="input" name="product" value="' + esc(b.product) + '" placeholder="' + esc(t("productPlaceholder")) + '" required></label>' +
          '<label class="field">' + esc(t("customerLabel")) +
            '<input class="input" name="customer" value="' + esc(b.customer) + '" placeholder="' + esc(t("customerPlaceholder")) + '" required></label>' +
          '<label class="field">' + esc(t("priceLabel")) +
            '<input class="input" name="price" type="number" min="1" step="0.01" value="' + esc(b.price) + '" placeholder="' + esc(t("pricePlaceholder")) + '" required></label>' +
          '<label class="check consent"><input type="checkbox" name="consent"' + (state.consent ? " checked" : "") + ' required> <span>' + esc(t("setupConsent")) + ' <a href="/privacy" target="_blank" rel="noopener">' + esc(t("privacyLink")) + '</a></span></label>' +
          '<button class="btn block" type="submit">' + esc(editing ? t("saveChanges") : t("buildPlan")) + " " + icon("arrow", 16) + "</button>" +
        "</form>" +
      "</section>" +
      '<div class="toast" id="toast" role="status" aria-live="polite"></div>' +
    "</div>"
  );
}

/* ---------- shell ---------- */
function navButton(n, mobile) {
  const active = state.tab === n.id;
  const pill = n.pro && !state.pro ? '<span class="pro-pill">PRO</span>' : "";
  if (mobile) {
    return (
      '<button class="mnav-item' + (active ? " active" : "") + '" data-action="nav" data-tab="' + n.id + '">' +
      icon(n.icon, 20) + "<span>" + esc(n.short) + "</span></button>"
    );
  }
  return (
    '<button class="nav-item' + (active ? " active" : "") + '" data-action="nav" data-tab="' + n.id + '">' +
    icon(n.icon, 19) + "<span>" + esc(n.label) + "</span>" + pill + "</button>"
  );
}

function sidebarHTML() {
  const b = state.biz;
  const catLabel = (CATEGORIES[b.category] && CATEGORIES[b.category].label) || "";
  const plan = state.pro
    ? "<strong>" + esc(t("proActiveTitle")) + "</strong><p>" + esc(planTitle(planId())) + "</p>"
    : "<strong>" + esc(t("proPriceTitle")) + "</strong><p>" + esc(ws ? planTitle(planId()) + " · " + t("planPages") + " " + ws.stats.totals.published + "/" + planLimits().pages : t("proPriceText")) + "</p>";
  return (
    '<div class="brand"><span class="brand-mark">$</span>FirstSale</div>' +
    '<div class="side-biz"><span class="dot"></span><div><strong>' + esc(b.product || t("yourBusiness")) + "</strong><small>" + esc(catLabel) + "</small></div></div>" +
    '<nav class="nav">' + NAV.map(function (n) { return navButton(n, false); }).join("") + "</nav>" +
    '<div class="side-plan">' + plan + '<button class="btn light block" data-action="nav" data-tab="billing">' + esc(t("seePlans")) + "</button></div>"
  );
}

function mobileNavHTML() {
  return NAV.map(function (n) { return navButton(n, true); }).join("");
}

/* ---------- home ---------- */
function viewHome() {
  const b = state.biz;
  const plan = buildPlan(b);
  const doneCount = plan.filter(function (p) { return state.planDone.indexOf(p.day) !== -1; }).length;
  const next = plan.find(function (p) { return state.planDone.indexOf(p.day) === -1; });

  const nextStep = next
    ? '<section class="next-step"><div>' +
        '<p class="next-eyebrow">' + esc(t("nextStepLabel", { day: next.day })) + "</p>" +
        '<h2 class="next-title">' + esc(fill(next.title)) + "</h2>" +
        '<p class="next-text">' + esc(fill(next.text)) + "</p></div>" +
        '<button class="btn light" data-action="toggle-day" data-day="' + next.day + '">' + esc(t("markDone")) + "</button></section>"
    : '<section class="next-step"><div>' +
        '<p class="next-eyebrow">' + esc(t("allDoneLabel")) + "</p>" +
        '<h2 class="next-title">' + esc(t("planCompleteTitle")) + "</h2>" +
        '<p class="next-text">' + esc(t("planCompleteText")) + "</p></div></section>";

  const items = plan.map(function (p) {
    const done = state.planDone.indexOf(p.day) !== -1;
    return (
      '<div class="plan-item' + (done ? " done" : "") + '">' +
        '<div class="day">' + p.day + "</div>" +
        '<div class="plan-body"><h3>' + esc(fill(p.title)) + "</h3>" +
        '<p class="muted">' + esc(fill(p.text)) + "</p>" +
        '<span class="plan-tip">' + esc(t("tipPrefix")) + " " + esc(fill(p.tip)) + "</span></div>" +
        '<button class="plan-check" data-action="toggle-day" data-day="' + p.day + '" aria-label="' + esc(t("markDayAria", { day: p.day })) + '" aria-pressed="' + done + '">' + icon("check", 15) + "</button>" +
      "</div>"
    );
  }).join("");

  return (
    "<header class=\"page-head\"><div>" +
      '<p class="eyebrow">' + esc(t("dashEyebrow")) + "</p>" +
      "<h1>" + esc(b.name ? t("hiName", { name: b.name }) : t("welcomeBack")) + "</h1>" +
    "</div>" +
    '<button class="btn ghost small" data-action="edit-biz">' + esc(t("editBusiness")) + "</button></header>" +
    nextStep +
    (ws ? '<div class="stat-row four">' +
      '<div class="stat"><span>' + esc(t("statPlanDone")) + "</span><strong>" + doneCount + " / 7</strong></div>" +
      '<div class="stat"><span>' + esc(t("insEnquiries")) + "</span><strong>" + ws.stats.totals.leads + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("dashRevenue")) + "</span><strong>" + verifiedMoney(ws.stats.totals.verifiedRevenueCents, ws.stats.totals.verifiedCurrency) + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("dashConversion")) + "</span><strong>" + ws.stats.totals.conversionRate + "%</strong></div>" +
    "</div>" + homeAdviceHTML() : "") +
    '<div class="copy-wrap offer-line"><div>' +
      '<p class="eyebrow">' + esc(t("offerEyebrow")) + "</p>" +
      '<p class="offer-sentence copy-text">' + esc(t("offerSentence", { product: b.product, customer: b.customer, price: money(b.price) })) + "</p></div>" +
      '<button class="btn ghost small" data-action="copy">' + icon("copy", 15) + " " + esc(t("copy")) + "</button></div>" +
    '<div class="section-title"><h2>' + esc(t("planTitle")) + "</h2><small>" + esc(t("doneOf7", { done: doneCount })) + "</small></div>" +
    '<div class="plan">' + items + "</div>"
  );
}

/* ---------- find customers ---------- */
function viewCustomers() {
  const b = state.biz;
  const chans = CHANNELS[b.category] || CHANNELS.digital;
  const scripts = getScripts();

  const channelCards = chans.map(function (c) {
    return (
      '<article class="card channel">' +
        '<div class="channel-head"><h3>' + esc(c.name) + '</h3><span class="time">' + esc(c.time) + '</span></div>' +
        '<p class="where">' + esc(fill(c.where)) + '</p>' +
        '<ol class="steps">' +
          c.steps.map(function (s, i) { return '<li><b>' + (i + 1) + '</b><span>' + esc(fill(s)) + '</span></li>'; }).join('') +
        '</ol>' +
      '</article>'
    );
  }).join('');

  const scriptCards = scripts.map(function (s) {
    return (
      '<article class="card script-card copy-wrap">' +
        '<div class="script-head"><div><h3>' + esc(s.title) + '</h3><p class="muted">' + esc(s.desc) + '</p></div>' +
        '<button class="btn ghost small" data-action="copy">' + icon('copy', 15) + ' ' + esc(t('copy')) + '</button></div>' +
        '<div class="script-text copy-text">' + esc(fill(s.text)) + '</div>' +
        '<p class="script-note">' + icon('bulb', 14) + '<span>' + esc(s.note) + '</span></p>' +
      '</article>'
    );
  }).join('');

  return (
    '<header class="page-head"><div>' +
      '<p class="eyebrow">' + esc(t("customersEyebrow")) + "</p>" +
      "<h1>" + esc(t("customersTitle", { customer: b.customer })) + "</h1>" +
      '<p class="muted">' + esc(t("customersLead")) + "</p>" +
    "</div></header>" +
    '<div class="grid-2">' + channelCards + '</div>' +
    '<div class="section-title"><h2>' + esc(t("whatToSay")) + "</h2><small>" + esc(t("whatToSayNote")) + "</small></div>" +
    '<div class="stack">' + scriptCards + "</div>"
  );
}

/* ---------- offer & price ---------- */
function viewOffer() {
  const price = state.biz.price || 25;
  return (
    '<header class="page-head"><div>' +
      '<p class="eyebrow">' + esc(t("offerPageEyebrow")) + "</p>" +
      "<h1>" + esc(t("offerPageTitle")) + "</h1>" +
      '<p class="muted">' + esc(t("offerPageLead")) + "</p>" +
    "</div></header>" +
    '<div class="stack">' +
      '<section class="card"><div class="calc">' +
        '<div class="calc-inputs">' +
          '<label class="field">' + esc(t("calcPriceLabel")) + '<input class="input" id="calcPrice" type="number" min="0" step="1" value="' + esc(price) + '"></label>' +
          '<label class="field">' + esc(t("calcCostLabel")) + '<input class="input" id="calcCost" type="number" min="0" step="1" value="0"></label>' +
          '<label class="field">' + esc(t("calcGoalLabel")) + '<input class="input" id="calcGoal" type="number" min="0" step="50" value="1000"></label>' +
          '<button class="btn soft small" data-action="save-price">' + esc(t("savePriceBtn")) + '</button>' +
        '</div>' +
        '<div class="calc-out">' +
          '<div class="result-grid">' +
            '<div class="result"><span>' + esc(t("outProfit")) + '</span><strong id="outProfit">–</strong></div>' +
            '<div class="result"><span>' + esc(t("outMargin")) + '</span><strong id="outMargin">–</strong></div>' +
            '<div class="result"><span>' + esc(t("outMonth")) + '</span><strong id="outMonth">–</strong></div>' +
            '<div class="result"><span>' + esc(t("outWeek")) + '</span><strong id="outWeek">–</strong></div>' +
          '</div>' +
          '<p class="calc-tip" id="outTip"></p>' +
        '</div>' +
      '</div></section>' +
      '<section class="card">' +
        '<h2>' + esc(t("rulesTitle")) + '</h2>' +
        '<ol class="rules">' +
          '<li class="rule"><b>1</b><div><strong>' + esc(t("rule1Title")) + '</strong><p>' + esc(t("rule1Text")) + '</p></div></li>' +
          '<li class="rule"><b>2</b><div><strong>' + esc(t("rule2Title")) + '</strong><p>' + esc(t("rule2Text")) + '</p></div></li>' +
          '<li class="rule"><b>3</b><div><strong>' + esc(t("rule3Title")) + '</strong><p>' + esc(t("rule3Text")) + '</p></div></li>' +
          '<li class="rule"><b>4</b><div><strong>' + esc(t("rule4Title")) + '</strong><p>' + esc(t("rule4Text")) + '</p></div></li>' +
        '</ol>' +
      '</section>' +
    '</div>'
  );
}

function updateCalc() {
  const price = Number((document.getElementById('calcPrice') || {}).value) || 0;
  const cost = Number((document.getElementById('calcCost') || {}).value) || 0;
  const goal = Number((document.getElementById('calcGoal') || {}).value) || 0;
  const profit = Math.max(0, price - cost);
  const margin = price > 0 ? Math.round((profit / price) * 100) : 0;
  const month = profit > 0 && goal > 0 ? Math.ceil(goal / profit) : 0;
  const week = month > 0 ? Math.ceil(month / 4.3) : 0;

  const set = function (id, text) { const el = document.getElementById(id); if (el) el.textContent = text; };
  set('outProfit', money(profit));
  set('outMargin', margin + '%');
  set('outMonth', month ? String(month) : '–');
  set('outWeek', week ? String(week) : '–');

  let tip;
  if (price <= 0) tip = t('tipAddPrice');
  else if (profit <= 0) tip = t('tipCostHigh');
  else if (margin < 50) tip = t('tipLowMargin');
  else if (!goal) tip = t('tipAddGoal');
  else tip = t('tipHealthy', { goal: money(goal), month: month, week: week });
  set('outTip', tip);
}

/* ---------- sales tracker (Pro) ---------- */
function viewTracker() {
  const leads = state.leads;
  const interested = leads.filter(function (l) { return l.status === 'interested'; });
  const won = leads.filter(function (l) { return l.status === 'won'; });
  const wonValue = won.reduce(function (s, l) { return s + (Number(l.value) || 0); }, 0);
  const openCount = leads.filter(function (l) { return l.status !== 'won' && l.status !== 'lost'; }).length;

  const options = function (current) {
    return STATUSES.map(function (s) {
      return '<option value="' + s.id + '"' + (s.id === current ? ' selected' : '') + '>' + esc(s.label) + '</option>';
    }).join('');
  };

  const rows = leads.map(function (l) {
    const where = l.where ? esc(l.where) + ' · ' : '';
    const initial = esc((l.name || '?').trim().charAt(0).toUpperCase() || '?');
    return (
      '<div class="lead">' +
        '<span class="avatar">' + initial + '</span>' +
        '<div class="lead-main"><strong>' + esc(l.name) + '</strong><small>' + where + money(l.value) + '</small></div>' +
        '<select class="status-select st-' + esc(l.status) + '" data-action="lead-status" data-id="' + esc(l.id) + '" aria-label="' + esc(t("leadStatusAria", { name: l.name })) + '">' + options(l.status) + '</select>' +
        '<button class="icon-btn" data-action="lead-delete" data-id="' + esc(l.id) + '" aria-label="' + esc(t("leadDeleteAria")) + '">' + icon('x', 16) + '</button>' +
      '</div>'
    );
  }).join('');

  const list = leads.length
    ? '<div class="lead-list">' + rows + '</div>'
    : '<div class="empty">' + t("trackerEmpty") + '</div>';

  return (
    '<header class="page-head"><div>' +
      '<p class="eyebrow">' + esc(t("trackerEyebrow")) + '</p>' +
      '<h1>' + esc(t("trackerTitle")) + '</h1>' +
      '<p class="muted">' + esc(t("trackerLead")) + '</p>' +
    '</div></header>' +
    '<div class="stat-row four">' +
      '<div class="stat"><span>' + esc(t("statTotalLeads")) + '</span><strong>' + leads.length + '</strong></div>' +
      '<div class="stat"><span>' + esc(t("statOpen")) + '</span><strong>' + openCount + '</strong></div>' +
      '<div class="stat"><span>' + esc(t("statInTalks")) + '</span><strong>' + interested.length + '</strong></div>' +
      '<div class="stat"><span>' + esc(t("statMoneyWon")) + '</span><strong>' + money(wonValue) + '</strong></div>' +
    '</div>' +
    '<section class="card"><form class="lead-form" id="leadForm">' +
      '<label class="field">' + esc(t("leadName")) + '<input class="input" name="name" placeholder="' + esc(t("leadNamePh")) + '" required></label>' +
      '<label class="field">' + esc(t("leadWhere")) + '<input class="input" name="where" placeholder="' + esc(t("leadWherePh")) + '"></label>' +
      '<label class="field">' + esc(t("leadValue")) + '<input class="input" name="value" type="number" min="0" step="1" value="' + esc(state.biz.price) + '"></label>' +
      '<button class="btn" type="submit">' + icon('plus', 16) + ' ' + esc(t("addLead")) + '</button>' +
    '</form>' + list + '</section>' +
    '<p class="small-note">' + esc(t("trackerNote")) + '</p>'
  );
}

/* ---------- content ideas (Pro) ---------- */
function viewIdeas() {
  const cards = IDEAS.map(function (it, i) {
    return (
      '<article class="card idea">' +
        '<span class="idea-num">' + (i + 1) + '</span>' +
        '<h3>' + esc(it.title) + '</h3>' +
        '<p class="muted">' + esc(fill(it.text)) + '</p>' +
      '</article>'
    );
  }).join('');
  return (
    '<header class="page-head"><div>' +
      '<p class="eyebrow">' + esc(t("ideasEyebrow")) + '</p>' +
      '<h1>' + esc(t("ideasTitle")) + '</h1>' +
      '<p class="muted">' + esc(t("ideasLead")) + '</p>' +
    '</div></header>' +
    '<div class="ideas">' + cards + '</div>'
  );
}

/* ---------- plan & billing ---------- */
function feats(list) {
  return list.map(function (f) { return '<li>' + icon('check', 15) + '<span>' + esc(f) + '</span></li>'; }).join('');
}

/* ---------- plan helpers ---------- */
function planLimits() {
  return (ws && ws.plan && ws.plan.limits) || { products: 1, aiCalls: 10, leads: 25, campaigns: 1, agentReplies: 50, integrations: 0, pages: 2 };
}
function planId() {
  return (ws && ws.plan && ws.plan.id) || "free";
}
function hasFeature(f) {
  return !!(ws && ws.plan && ws.plan.features && ws.plan.features[f]);
}
function planTitle(id) {
  const key = "plan_" + id;
  const loc = t(key);
  if (loc && loc !== key) return loc;
  const p = (appConfig.plans || []).find(function (x) { return x.id === id; });
  return p ? p.name : id === "free" ? t("freePlanName") : id;
}
function sourceLabel(src) {
  const map = { manual: "sourceManual", product: "sourceProduct", landing: "sourceLanding", "AI agent": "sourceAgent" };
  return map[src] ? t(map[src]) : src || t("sourceManual");
}
function priceText(cents) {
  const v = (Number(cents) || 0) / 100;
  return "€" + (Number.isInteger(v) ? v : v.toFixed(2));
}
function productById(id) {
  return ws && ws.products ? ws.products.find(function (p) { return p.id === id; }) : null;
}
function statusLabel(id) {
  const s = STATUSES.find(function (x) { return x.id === id; });
  return s ? s.label : id;
}
function wsAuth() {
  return { installId: ensureInstallId(), token: state.proToken, lang: state.lang };
}
async function reload() {
  await loadWorkspace();
  render();
}
async function runAction(btn, fn) {
  if (btn) btn.disabled = true;
  try {
    await fn();
  } catch (e) {
    toast((e && e.message) || t("errGeneric"));
  } finally {
    if (btn && btn.isConnected) btn.disabled = false;
  }
}

function viewBilling() {
  const current = planId();
  const limits = planLimits();
  const usage = ws.usage || { aiCalls: 0, agentReplies: 0 };
  const totals = ws.stats.totals;
  const plans = appConfig.plans && appConfig.plans.length ? appConfig.plans : [];
  const usageRows = [
    [t("planUsageAi"), usage.aiCalls, limits.aiCalls],
    [t("planUsageReplies"), usage.agentReplies, limits.agentReplies],
    [t("planUsageProducts"), ws.products.length, limits.products],
    [t("planUsageLeads"), totals.leads, limits.leads],
    [t("planUsageCampaigns"), ws.campaigns.length, limits.campaigns],
    [t("planPages"), totals.published, limits.pages],
    [t("planIntegrations"), ws.integrations.length, limits.integrations]
  ];
  const usageCards = usageRows.map(function (r) {
    const pct = r[2] ? Math.min(100, Math.round((r[1] / r[2]) * 100)) : 100;
    return '<div class="usage-cell"><span>' + esc(r[0]) + '</span><strong>' + r[1] + ' / ' + r[2] + '</strong><div class="meter"><i style="width:' + pct + '%"></i></div></div>';
  }).join("");

  const cards = plans.map(function (p) {
    const isCurrent = p.id === current;
    const isFree = p.id === "free";
    const pName = planTitle(p.id);
    let action;
    if (isCurrent) {
      action = '<button class="btn ghost block" disabled>' + esc(t("planCurrentBtn")) + '</button>';
    } else if (current === "free" && !isFree) {
      if (paymentsConfigured === true && appConfig.planPrices && appConfig.planPrices[p.id]) {
        action = '<button class="btn block" data-action="subscribe" data-plan="' + esc(p.id) + '">' + esc(t("planChoose", { plan: pName, price: Math.round(p.priceCents / 100) })) + '</button>';
      } else {
        action = '<button class="btn ghost block" disabled>' + esc(t("planNotAvailable")) + '</button>';
      }
    } else {
      action = '<button class="btn ghost block" disabled>' + esc(priceText(p.priceCents) + (p.priceCents ? " " + t("perMonthShort") : "")) + '</button>';
    }
    const l = p.limits;
    const feats = [
      t("planUsageProducts") + ": " + l.products,
      t("planUsageAi") + ": " + l.aiCalls,
      t("planUsageLeads") + ": " + l.leads,
      t("planUsageCampaigns") + ": " + l.campaigns,
      t("planUsageReplies") + ": " + l.agentReplies,
      t("planPages") + ": " + l.pages,
      t("planIntegrations") + ": " + l.integrations
    ].map(function (f) { return '<li>' + icon('check', 15) + '<span>' + esc(f) + '</span></li>'; }).join("");
    return '<article class="card plan-card' + (isCurrent ? ' pro' : '') + '"><p class="eyebrow">' + esc(pName) + '</p>' +
      '<p class="price"><strong>' + (p.priceCents ? priceText(p.priceCents) : "€0") + '</strong><span>' + esc(p.priceCents ? t("perMonthShort") : t("forever")) + '</span></p>' +
      '<ul class="features">' + feats + '</ul>' + action + '</article>';
  }).join("");

  let manage;
  if (current !== "free") {
    manage = '<div class="card note"><p class="muted">' + esc(t("planPricesNote")) + '</p>' +
      (state.proToken ? '<button class="btn soft" data-action="portal">' + esc(t("planManageBtn")) + '</button>' : '') + '</div>';
  } else if (paymentsConfigured === true) {
    manage = '<div class="card note"><p class="muted"><strong>' + esc(t("secureNoteStrong")) + '</strong> ' + esc(t("secureNote")) + '</p></div>';
  } else {
    manage = '<div class="card note dashed"><p class="muted"><strong>' + esc(t("notConnectedStrong")) + '</strong> ' + t("notConnectedNote") + '</p></div>';
  }

  const consent = state.consentAt ? '<p class="muted">' + esc(t("consentInfo", { date: String(state.consentAt).slice(0, 10) })) + '</p>' : '';
  return (
    '<header class="page-head"><div><p class="eyebrow">' + esc(t("billingEyebrow")) + '</p><h1>' + esc(t("billingTitle")) + '</h1>' +
      '<p class="muted">' + esc(t("billingLead")) + '</p></div></header>' +
    loginCardHTML() +
    '<section class="card"><h2>' + esc(t("planUsageTitle")) + ' — ' + esc(planTitle(current)) + '</h2>' +
      '<div class="usage-grid">' + usageCards + '</div></section>' +
    '<div class="plans four">' + cards + '</div>' + manage +
    '<section class="card"><h2>' + esc(t("privacyTitle")) + '</h2><p class="muted">' + esc(t("privacyText")) + '</p>' + consent +
      '<p><a class="link" href="/privacy" target="_blank" rel="noopener">' + esc(t("privacyLink")) + '</a></p>' +
      '<div class="row-actions"><button class="btn ghost small" data-action="export-data">' + esc(t("exportDataBtn")) + '</button>' +
      '<button class="btn ghost small" data-action="delete-data">' + esc(t("deleteDataBtn")) + '</button></div></section>'
  );
}

/* ---------- email login ---------- */
function loginCardHTML() {
  const acct = (ws && ws.account) || { email: "", emailConfigured: false };
  if (acct.email) {
    return '<section class="card login-card"><h2>' + esc(t("loginTitle")) + '</h2>' +
      '<p><strong>' + esc(t("loginSignedInAs", { email: acct.email })) + '</strong></p>' +
      '<p class="muted">' + esc(t("loginSignedInNote")) + '</p>' +
      (acct.emailConfigured
        ? '<div class="row-actions"><button class="btn ghost small" type="button" data-action="logout-email">' + esc(t("loginSignOut")) + '</button></div>'
        : '<div class="notice warn">' + esc(t("loginLinkedNotReady")) + '</div>') +
      '</section>';
  }
  let body;
  if (!state.proToken) {
    body = '<p class="muted">' + esc(t("loading")) + '</p>';
  } else if (!acct.emailConfigured) {
    body = '<p class="muted">' + esc(t("loginLead")) + '</p><div class="notice warn">' + esc(t("errEmailOff")) + '</div>';
  } else if (!loginState.sent) {
    body = '<p class="muted">' + esc(t("loginLead")) + '</p>' +
      '<form id="loginForm" class="stack">' +
      '<label class="field">' + esc(t("loginEmailLabel")) + '<input class="input" type="email" name="email" value="' + esc(loginState.email) + '" placeholder="' + esc(t("loginEmailPh")) + '" autocomplete="email" required></label>' +
      '<button class="btn" type="submit">' + esc(t("loginSendBtn")) + '</button></form>';
  } else {
    body = '<p class="muted">' + esc(t("loginCodeSent", { email: loginState.email })) + '</p>' +
      '<form id="loginForm" class="stack">' +
      '<label class="field">' + esc(t("loginCodeLabel")) + '<input class="input" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" value="' + esc(loginState.code) + '" placeholder="' + esc(t("loginCodePh")) + '" autocomplete="one-time-code" required></label>' +
      '<button class="btn" type="submit">' + esc(t("loginVerifyBtn")) + '</button>' +
      '<button class="btn ghost small" type="button" data-action="login-reset">' + esc(t("loginChangeEmail")) + '</button></form>';
  }
  return '<section class="card login-card"><h2>' + esc(t("loginTitle")) + '</h2>' + body +
    (loginState.error ? '<div class="notice warn">' + esc(loginState.error) + '</div>' : '') + '</section>';
}

async function submitLoginForm(form) {
  const btn = form.querySelector('button[type="submit"]');
  const f = new FormData(form);
  loginState.error = "";
  if (!loginState.sent) {
    const email = String(f.get("email") || "").trim();
    loginState.email = email;
    if (btn) btn.disabled = true;
    try {
      const res = await api("/api/auth/request-code", { email: email, installId: ensureInstallId(), token: state.proToken, lang: state.lang });
      loginState.email = res.email || email;
      loginState.sent = true;
      loginState.code = "";
      render();
      toast(t("loginCodeSent", { email: loginState.email }));
    } catch (e) {
      loginState.error = e.message || t("errGeneric");
      render();
      toast(loginState.error);
    }
    return;
  }
  const code = String(f.get("code") || "").trim();
  loginState.code = code;
  if (btn) btn.disabled = true;
  try {
    const res = await api("/api/auth/verify-code", { email: loginState.email, code: code, installId: ensureInstallId(), token: state.proToken });
    state.installId = res.installId;
    state.proToken = res.token;
    save();
    loginState = { email: "", code: "", sent: false, error: "" };
    const wasOnboarded = state.onboarded;
    await loadWorkspace();
    if (!wasOnboarded) { state.onboarded = true; state.tab = "home"; }
    render();
    toast(t("loginWelcome"));
  } catch (e) {
    loginState.error = e.message || t("errGeneric");
    render();
    toast(loginState.error);
  }
}

function viewLocked(title, text) {
  let action;
  if (paymentsConfigured === true) {
    action = '<button class="btn" data-action="subscribe">' + esc(t("unlockProBtn")) + ' ' + icon('arrow', 16) + '</button>' +
      '<p class="small-note">' + esc(t("unlockSecureNote")) + '</p>';
  } else if (paymentsConfigured === null) {
    action = '<button class="btn" disabled>' + esc(t("checkingSetup")) + '</button>';
  } else {
    action = '<button class="btn" disabled>' + esc(t("paymentsNotSetUpBtn")) + '</button>' +
      '<p class="small-note">' + esc(t("lockedNotConnected")) + '</p>';
  }
  return (
    '<section class="card locked">' +
      '<div class="lock-icon">' + icon('lock', 26) + '</div>' +
      '<p class="eyebrow">' + esc(t("proToolEyebrow")) + '</p>' +
      '<h1>' + esc(title) + '</h1>' +
      '<p class="muted">' + esc(text) + '</p>' +
      action +
    '</section>'
  );
}

/* ---------- render ---------- */
function renderTab(tab) {
  if (tab === 'products') return viewProducts();
  if (tab === 'campaigns') return viewCampaigns();
  if (tab === 'agent') return viewAgent();
  if (tab === 'crm') return viewCrm();
  if (tab === 'insights') return viewInsights();
  if (tab === 'integrations') return viewIntegrations();
  if (tab === 'customers') return viewCustomers();
  if (tab === 'offer') return viewOffer();
  if (tab === 'tracker') return state.pro ? viewTracker() : viewLocked(t('lockedTrackerTitle'), t('lockedTrackerText'));
  if (tab === 'ideas') return state.pro ? viewIdeas() : viewLocked(t('lockedIdeasTitle'), t('lockedIdeasText'));
  if (tab === 'billing') return viewBilling();
  return viewHome();
}

function render() {
  save();
  applyLang();
  if (!state.onboarded || state.tab === 'setup') {
    app.innerHTML = renderWelcome();
    return;
  }
  if (!ws) {
    app.innerHTML = '<div class="welcome"><div class="setup-card"><p class="muted">' + esc(wsError || t("loading")) + '</p>' +
      (wsError ? '<button class="btn" data-action="retry-boot">' + esc(t("retry")) + '</button>' : '') + '</div></div>';
    return;
  }
  app.innerHTML =
    '<div class="shell">' +
      '<aside class="sidebar">' + sidebarHTML() + '</aside>' +
      '<main class="main"><div class="top-tools">' + langSwitch() + '</div>' + renderTab(state.tab) + '</main>' +
    '</div>' +
    '<nav class="mobile-nav">' + mobileNavHTML() + '</nav>' +
    '<div class="toast" id="toast" role="status" aria-live="polite"></div>';
  if (state.tab === 'offer') updateCalc();
}

/* ---------- events ---------- */
document.addEventListener('click', function (e) {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;

  if (a === 'nav') {
    state.tab = el.dataset.tab;
    editingProductId = "";
    pendingImage = undefined;
    creativePreview = null;
    crmEditId = "";
    render();
    window.scrollTo(0, 0);
  } else if (a === 'retry-boot') {
    boot();
  } else if (a === 'lang') {
    const lang = el.dataset.lang;
    if (lang !== state.lang) {
      state.lang = lang;
      render();
    }
  } else if (a === 'edit-biz') {
    state.tab = 'setup';
    render();
    window.scrollTo(0, 0);
  } else if (a === 'cancel-setup') {
    state.tab = 'home';
    render();
    window.scrollTo(0, 0);
  } else if (a === 'toggle-day') {
    const d = Number(el.dataset.day);
    if (state.planDone.indexOf(d) === -1) state.planDone = state.planDone.concat(d);
    else state.planDone = state.planDone.filter(function (x) { return x !== d; });
    render();
  } else if (a === 'copy') {
    const wrap = el.closest('.copy-wrap');
    const node = wrap ? wrap.querySelector('.copy-text') : null;
    if (node) copyText(node.innerText.trim());
  } else if (a === 'save-price') {
    const input = document.getElementById('calcPrice');
    const v = Number(input ? input.value : 0);
    if (v > 0) {
      state.biz.price = String(v);
      render();
      toast(t('toastPriceUpdated'));
    } else {
      toast(t('toastAddPriceFirst'));
    }
  } else if (a === 'subscribe') {
    startCheckout(el, el.dataset.plan);
  } else if (a === 'portal') {
    startPortal(el);
  } else if (a === 'product-save-ai') {
    const form = document.getElementById('productForm');
    if (form) saveProductForm(form, true);
  } else if (a === 'new-product') {
    editingProductId = "";
    pendingImage = undefined;
    render();
    window.scrollTo(0, 0);
  } else if (a === 'edit-product') {
    editingProductId = el.dataset.id || "";
    pendingImage = undefined;
    creativePreview = null;
    render();
    window.scrollTo(0, 0);
  } else if (a === 'product-publish') {
    const prod = productById(el.dataset.id);
    if (prod) runAction(el, async function () {
      await api('/api/products/save', Object.assign(wsAuth(), { product: { id: prod.id, name: prod.name, category: prod.category, audience: prod.audience, price: prod.price, features: prod.features, lang: prod.lang || state.lang, published: !prod.published } }));
      await reload();
    });
  } else if (a === 'delete-product') {
    if (window.confirm(t('deleteProductConfirm'))) runAction(el, async function () {
      await api('/api/products/delete', Object.assign(wsAuth(), { id: el.dataset.id }));
      if (editingProductId === el.dataset.id) editingProductId = "";
      await reload();
    });
  } else if (a === 'product-ai') {
    runAction(el, async function () {
      await api('/api/products/generate', Object.assign(wsAuth(), { id: el.dataset.id }));
      await reload();
    });
  } else if (a === 'creative') {
    const prod = productById(el.dataset.id);
    if (prod) { creativePreview = { productId: prod.id, format: el.dataset.format === 'story' ? 'story' : 'square' }; render(); }
  } else if (a === 'creative-close') {
    creativePreview = null;
    render();
  } else if (a === 'creative-download') {
    const prod = productById(el.dataset.id);
    if (prod) {
      const svg = buildCreativeSvg(prod, el.dataset.format === 'story' ? 'story' : 'square');
      const blob = new Blob([svg], { type: 'image/svg+xml' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'creative-' + (prod.slug || 'product') + '.svg';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    }
  } else if (a === 'acquisition') {
    runAction(el, async function () {
      await api('/api/ai/acquisition', Object.assign(wsAuth(), { productId: el.dataset.id }));
      await reload();
    });
  } else if (a === 'campaign-publish') {
    const c = ws.campaigns.find(function (x) { return x.id === el.dataset.id; });
    if (c) runAction(el, async function () {
      await api('/api/campaigns/save', Object.assign(wsAuth(), { campaign: { id: c.id, published: !c.published } }));
      await reload();
    });
  } else if (a === 'delete-campaign') {
    if (window.confirm(t('campConfirm'))) runAction(el, async function () {
      await api('/api/campaigns/delete', Object.assign(wsAuth(), { id: el.dataset.id }));
      await reload();
    });
  } else if (a === 'conv-status') {
    runAction(el, async function () {
      await api('/api/conversations/update', Object.assign(wsAuth(), { id: el.dataset.id, status: el.dataset.status }));
      await reload();
    });
  } else if (a === 'copy-text') {
    copyText(el.dataset.text || '');
  } else if (a === 'crm-edit') {
    crmEditId = el.dataset.id || "";
    render();
    window.scrollTo(0, 0);
  } else if (a === 'crm-cancel') {
    crmEditId = "";
    render();
  } else if (a === 'login-reset') {
    loginState = { email: loginState.email, code: "", sent: false, error: "" };
    render();
  } else if (a === 'logout-email') {
    if (window.confirm(t('loginSignOutConfirm'))) runAction(el, async function () {
      try {
        await api('/api/auth/logout', { token: state.proToken });
      } catch (e) {
        /* clearing local data still signs out this browser */
      }
      const lang = state.lang;
      localStorage.removeItem(KEY);
      state = defaultState();
      state.lang = lang;
      ws = null;
      wsError = "";
      editingProductId = "";
      pendingImage = undefined;
      creativePreview = null;
      crmEditId = "";
      loginState = { email: "", code: "", sent: false, error: "" };
      await boot();
      toast(t('loginSignedOut'));
    });
  } else if (a === 'crm-delete') {
    if (window.confirm(t('crmConfirm'))) runAction(el, async function () {
      await api('/api/leads/delete', Object.assign(wsAuth(), { id: el.dataset.id }));
      if (crmEditId === el.dataset.id) crmEditId = "";
      await reload();
      toast(t('leadDeleted'));
    });
  } else if (a === 'advice') {
    runAction(el, async function () {
      await api('/api/ai/advice', wsAuth());
      await reload();
    });
  } else if (a === 'int-sync') {
    const card = el.closest('.int-card');
    if (card) runAction(el, async function () {
      const res = await api('/api/integrations/sync', Object.assign(wsAuth(), { provider: card.dataset.provider }));
      toast(res && res.ok ? res.message : (res && res.message) || t('intSyncFailed'));
      await reload();
    });
  } else if (a === 'conv-followup') {
    const conv = ws.conversations.find(function (x) { return x.id === el.dataset.id; });
    if (!conv) return;
    const text = window.prompt(t('followUpPrompt'), '');
    if (!text || !text.trim()) return;
    runAction(el, async function () {
      await api('/api/conversations/followup', Object.assign(wsAuth(), { id: conv.id, message: text.trim() }));
      toast(t('followUpSent'));
      await reload();
    });
  } else if (a === 'int-save') {
    saveIntegration(el.closest('.int-card'), el, false);
  } else if (a === 'int-test') {
    saveIntegration(el.closest('.int-card'), el, true);
  } else if (a === 'int-delete') {
    const card = el.closest('.int-card');
    if (card && window.confirm(t('intDeleteConfirm'))) runAction(el, async function () {
      await api('/api/integrations/delete', Object.assign(wsAuth(), { provider: card.dataset.provider }));
      await reload();
    });
  } else if (a === 'export-data') {
    runAction(el, async function () {
      const data = await api('/api/account/export', wsAuth());
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'firstsale-data.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast(t('dataExported'));
    });
  } else if (a === 'delete-data') {
    if (window.confirm(t('deleteConfirm'))) runAction(el, async function () {
      const res = await api('/api/account/delete', wsAuth());
      const lang = state.lang;
      localStorage.removeItem(KEY);
      state = defaultState();
      state.lang = lang;
      ws = null;
      editingProductId = "";
      pendingImage = undefined;
      creativePreview = null;
      crmEditId = "";
      toast(res && res.subscriptionCanceled ? t('dataDeletedSub') : t('dataDeleted'));
      await boot();
    });
  } else if (a === 'remove-image') {
    pendingImage = "";
    render();
  } else if (a === 'toggle-image-input') {
    const inp = document.getElementById('productImage');
    if (inp) inp.click();
  } else if (a === 'lead-delete') {
    state.leads = state.leads.filter(function (l) { return l.id !== el.dataset.id; });
    render();
    toast(t('toastLeadRemoved'));
  }
});

document.addEventListener('change', function (e) {
  if (e.target && e.target.id === 'productImage') {
    readImageFile(e.target.files && e.target.files[0]);
    return;
  }
  const crmSel = e.target.closest('[data-action="crm-status"]');
  if (crmSel) {
    const lead = ws ? ws.leads.find(function (l) { return l.id === crmSel.dataset.id; }) : null;
    if (!lead) return;
    runAction(crmSel, async function () {
      await api('/api/leads/save', Object.assign(wsAuth(), { lead: { id: lead.id, name: lead.name, contact: lead.contact, channel: lead.channel, source: lead.source, productId: lead.productId, campaignId: lead.campaignId, value: lead.value, notes: lead.notes, nextFollowUp: lead.nextFollowUp, status: crmSel.value } }));
      await reload();
    });
    return;
  }
  const el = e.target.closest('[data-action="lead-status"]');
  if (!el) return;
  const lead = state.leads.find(function (l) { return l.id === el.dataset.id; });
  if (!lead) return;
  lead.status = el.value;
  render();
});

document.addEventListener('input', function (e) {
  const id = e.target && e.target.id;
  if (id === 'calcPrice' || id === 'calcCost' || id === 'calcGoal') updateCalc();
});

document.addEventListener('submit', function (e) {
  const form = e.target;

  if (form.id === 'setupForm') {
    e.preventDefault();
    const f = new FormData(form);
    const wasOnboarded = state.onboarded;
    if (f.get('consent') !== 'on') {
      toast(t('setupConsentRequired'));
      return;
    }
    if (!state.consent) {
      state.consent = true;
      state.consentAt = new Date().toISOString();
    }
    state.biz = {
      name: String(f.get('name') || '').trim(),
      category: String(f.get('category') || 'digital'),
      product: String(f.get('product') || '').trim(),
      customer: String(f.get('customer') || '').trim(),
      price: String(f.get('price') || '').trim()
    };
    state.onboarded = true;
    state.tab = 'home';
    if (!wasOnboarded) state.planDone = [];
    render();
    window.scrollTo(0, 0);
    if (wasOnboarded) toast(t('toastBizSaved'));
  } else if (form.id === 'leadForm') {
    e.preventDefault();
    const f = new FormData(form);
    const name = String(f.get('name') || '').trim();
    if (!name) { toast(t('toastAddNameFirst')); return; }
    const value = Number(f.get('value'));
    state.leads.unshift({
      id: Math.random().toString(36).slice(2, 10),
      name: name,
      where: String(f.get('where') || '').trim(),
      value: value > 0 ? value : Number(state.biz.price) || 0,
      status: 'new'
    });
    render();
    toast(t('toastLeadAdded'));
    const again = document.querySelector('#leadForm input[name="name"]');
    if (again) again.focus();
  } else if (form.id === 'productForm') {
    e.preventDefault();
    saveProductForm(form, false);
  } else if (form.id === 'campaignForm') {
    e.preventDefault();
    generateCampaignForm(form);
  } else if (form.id === 'agentForm') {
    e.preventDefault();
    saveAgentForm(form);
  } else if (form.id === 'crmLeadForm') {
    e.preventDefault();
    saveCrmLeadForm(form);
  } else if (form.id === 'loginForm') {
    e.preventDefault();
    submitLoginForm(form);
  }
});

/* ---------- AI Product Studio ---------- */
function xmlEsc(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c];
  });
}

function wrapSvg(text, maxChars, maxLines) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (let i = 0; i < words.length; i++) {
    const next = (line + " " + words[i]).trim();
    if (next.length > maxChars && line) {
      lines.push(line);
      line = words[i];
      if (lines.length >= maxLines) break;
    } else {
      line = next;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines;
}

function svgText(lines, x, y, size, lineHeight, fill, weight, anchor) {
  return lines.map(function (ln, i) {
    return '<text x="' + x + '" y="' + (y + i * lineHeight) + '" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="' + size + '" font-weight="' + (weight || 700) + '" fill="' + fill + '" text-anchor="' + (anchor || "start") + '">' + xmlEsc(ln) + '</text>';
  }).join("");
}

function buildCreativeSvg(p, format) {
  const story = format === "story";
  const W = 1080;
  const H = story ? 1920 : 1080;
  const page = p.page || {};
  const headline = page.headline || p.name || "";
  const sub = page.subheadline || "";
  const cta = page.cta || "";
  const imgH = p.imageKey ? (story ? 700 : 500) : 0;
  let out = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">';
  out += '<rect width="' + W + '" height="' + H + '" fill="#0f7a4b"/>';
  let y = 80;
  if (imgH) {
    out += '<defs><clipPath id="r"><rect x="60" y="70" width="960" height="' + imgH + '" rx="36"/></clipPath></defs>';
    out += '<image href="' + xmlEsc(ws.baseUrl + "/files/" + p.imageKey) + '" x="60" y="70" width="960" height="' + imgH + '" preserveAspectRatio="xMidYMid slice" clip-path="url(#r)"/>';
    y = 70 + imgH + 100;
  }
  const hlSize = story ? 84 : 76;
  const hlLines = wrapSvg(headline, 18, 3);
  out += svgText(hlLines, W / 2, y, hlSize, hlSize + 10, "#ffffff", 800, "middle");
  y += hlLines.length * (hlSize + 10) + 16;
  if (sub) {
    const subLines = wrapSvg(sub, 42, 3);
    out += svgText(subLines, W / 2, y, 36, 46, "#d9f2e3", 500, "middle");
    y += subLines.length * 46 + 20;
  }
  if (p.price) {
    out += '<text x="' + W / 2 + '" y="' + (y + 54) + '" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="92" font-weight="800" fill="#ffd98a" text-anchor="middle">' + xmlEsc("€" + p.price) + "</text>";
    y += 100;
  }
  const btnY = Math.max(y + 30, H - 190);
  if (cta) {
    out += '<rect x="' + (W / 2 - 240) + '" y="' + btnY + '" width="480" height="104" rx="24" fill="#ffffff"/>';
    const ctaLine = wrapSvg(cta, 26, 1)[0] || cta;
    out += '<text x="' + W / 2 + '" y="' + (btnY + 66) + '" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="42" font-weight="800" fill="#0b5a37" text-anchor="middle">' + xmlEsc(ctaLine) + "</text>";
  }
  out += "</svg>";
  return out;
}

function aiNote() {
  return aiConfigured ? "" : '<div class="notice warn">' + esc(t("aiNotConnected")) + "</div>";
}

function productContentHTML(p) {
  const page = p.page || {};
  const bullets = Array.isArray(p.bullets) ? p.bullets : [];
  const pricing = p.pricing || null;
  const has = !!(p.description || bullets.length || pricing || (page && (page.headline || page.about)));
  let out = "";
  if (has) {
    out += '<div class="gen-block">';
    if (p.description) out += '<p class="eyebrow">' + esc(t("genDescription")) + '</p><p>' + esc(p.description) + "</p>";
    if (bullets.length) out += '<p class="eyebrow">' + esc(t("genBullets")) + '</p><ul class="bullets">' + bullets.map(function (b) { return "<li>" + icon("check", 14) + "<span>" + esc(b) + "</span></li>"; }).join("") + "</ul>";
    if (pricing && pricing.suggested) {
      out += '<div class="price-tip"><strong>' + esc(t("suggestedPrice")) + ": " + money(pricing.suggested) + "</strong><span>" + esc(t("priceRange")) + ": " + money(pricing.min) + " – " + money(pricing.max) + '</span><p class="muted">' + esc(pricing.reason || "") + "</p></div>";
    }
    if (page.headline || page.about) {
      out += '<p class="eyebrow">' + esc(t("genPage")) + '</p><div class="page-copy"><strong>' + esc(page.headline || "") + "</strong>" +
        (page.subheadline ? "<span>" + esc(page.subheadline) + "</span>" : "") +
        (page.about ? '<p class="muted">' + esc(page.about) + "</p>" : "") +
        (Array.isArray(page.benefits) && page.benefits.length ? '<ul class="bullets">' + page.benefits.map(function (bf) { return "<li>" + icon("check", 14) + "<span>" + esc(bf) + "</span></li>"; }).join("") + "</ul>" : "") +
        (page.cta ? '<em class="cta-pill">' + esc(page.cta) + "</em>" : "") + "</div>";
    }
    out += "</div>";
  }
  out += '<div class="row-actions">' +
    '<button class="btn soft small" data-action="product-ai" data-id="' + esc(p.id) + '"' + (aiConfigured ? "" : " disabled") + ">" + esc(has ? t("regenerateAi") : t("generateAi")) + "</button>" +
    '<button class="btn ghost small" data-action="creative" data-id="' + esc(p.id) + '" data-format="square">' + esc(t("creativeSquare")) + "</button>" +
    '<button class="btn ghost small" data-action="creative" data-id="' + esc(p.id) + '" data-format="story">' + esc(t("creativeStory")) + "</button>" +
    "</div>";
  return out;
}

function acquisitionHTML(p) {
  const a = p.acquisition;
  if (a) {
    return '<div class="gen-block"><p class="eyebrow">' + esc(t("acquisitionTitle")) + "</p>" +
      (Array.isArray(a.personas) && a.personas.length ? '<p class="eyebrow">' + esc(t("personas")) + "</p>" + a.personas.map(function (x) {
        return '<div class="persona"><strong>' + esc(x.name) + '</strong><p class="muted">' + esc(x.who) + "</p>" +
          (Array.isArray(x.where) && x.where.length ? '<p class="small-note">' + esc(t("whereToFind")) + ": " + esc(x.where.join(", ")) + "</p>" : "") +
          (x.message ? "<p>" + esc(x.message) + "</p>" : "") + "</div>";
      }).join("") : "") +
      (Array.isArray(a.channels) && a.channels.length ? '<p class="eyebrow">' + esc(t("channelsTitle")) + "</p>" + a.channels.map(function (c) {
        return '<div class="persona"><strong>' + esc(c.name) + (c.budget ? ' · <span class="muted">' + esc(c.budget) + "</span>" : "") + "</strong>" +
          (Array.isArray(c.steps) && c.steps.length ? '<ol class="steps">' + c.steps.map(function (s, i) { return "<li><b>" + (i + 1) + "</b><span>" + esc(s) + "</span></li>"; }).join("") + "</ol>" : "") + "</div>";
      }).join("") : "") +
      (Array.isArray(a.quickWins) && a.quickWins.length ? '<p class="eyebrow">' + esc(t("quickWins")) + '</p><ul class="bullets">' + a.quickWins.map(function (w) { return "<li>" + icon("check", 14) + "<span>" + esc(w) + "</span></li>"; }).join("") + "</ul>" : "") +
      '<div class="row-actions"><button class="btn ghost small" data-action="acquisition" data-id="' + esc(p.id) + '"' + (aiConfigured ? "" : " disabled") + ">" + esc(t("regenerateAi")) + "</button></div></div>";
  }
  if (hasFeature("acquisition")) {
    return '<div class="row-actions"><button class="btn soft small" data-action="acquisition" data-id="' + esc(p.id) + '"' + (aiConfigured ? "" : " disabled") + ">" + esc(t("acquisitionBtn")) + "</button></div>";
  }
  return '<p class="small-note">' + esc(t("acquisitionLocked")) + "</p>";
}

function productCardHTML(p) {
  const link = ws.baseUrl + "/p/" + p.slug;
  const catLabel = (CATEGORIES[p.category] && CATEGORIES[p.category].label) || p.category || "";
  let creative = "";
  if (creativePreview && creativePreview.productId === p.id) {
    const svg = buildCreativeSvg(p, creativePreview.format);
    creative = '<div class="creative-box"><div class="row-between"><h3>' + esc(t("creativeTitle")) + " · " + esc(creativePreview.format === "story" ? t("creativeStory") : t("creativeSquare")) + "</h3>" +
      '<div class="row-actions"><button class="btn soft small" data-action="creative-download" data-id="' + esc(p.id) + '" data-format="' + esc(creativePreview.format) + '">' + esc(t("downloadSvg")) + "</button>" +
      '<button class="btn ghost small" data-action="creative-close">×</button></div></div>' +
      '<img class="creative-img" alt="creative" src="data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) + '"></div>';
  }
  return '<article class="card product-card">' +
    '<div class="product-head">' + (p.imageKey ? '<img class="thumb" src="/files/' + esc(p.imageKey) + '" alt="">' : '<div class="thumb placeholder">' + icon("box", 22) + "</div>") +
      '<div class="product-main"><div class="row-between"><h3>' + esc(p.name) + '</h3><span class="badge' + (p.published ? " ok" : "") + '">' + esc(p.published ? t("published") : t("draft")) + "</span></div>" +
      '<p class="muted">' + esc(catLabel) + (p.audience ? " · " + esc(p.audience) : "") + " · <strong>" + money(p.price) + "</strong></p></div></div>" +
    '<div class="row-actions">' +
      '<button class="btn ghost small" data-action="edit-product" data-id="' + esc(p.id) + '">' + esc(t("editProduct")) + "</button>" +
      '<button class="btn ghost small" data-action="product-publish" data-id="' + esc(p.id) + '">' + esc(p.published ? t("unpublish") : t("publish")) + "</button>" +
      (p.published ? '<a class="btn soft small" target="_blank" rel="noopener" href="/p/' + esc(p.slug) + '">' + esc(t("viewPage")) + '</a><button class="btn ghost small" data-action="copy-text" data-text="' + esc(link) + '">' + esc(t("copyLink")) + "</button>" : "") +
      '<button class="btn ghost small" data-action="delete-product" data-id="' + esc(p.id) + '">' + esc(t("deleteProduct")) + "</button>" +
    "</div>" + productContentHTML(p) + creative + acquisitionHTML(p) + "</article>";
}

function viewProducts() {
  const ed = editingProductId ? productById(editingProductId) : null;
  const b = state.biz;
  const name = ed ? ed.name : editingProductId ? "" : b.product || "";
  const audience = ed ? ed.audience || "" : b.customer || "";
  const price = ed ? ed.price : b.price || "";
  const cat = ed ? ed.category : b.category || "digital";
  const features = ed ? ed.features || "" : "";
  const img = pendingImage !== undefined ? pendingImage : ed && ed.imageKey ? "/files/" + ed.imageKey : "";
  const cats = Object.keys(CATEGORIES).map(function (id) {
    return '<option value="' + esc(id) + '"' + (id === cat ? " selected" : "") + ">" + esc(CATEGORIES[id].label) + "</option>";
  }).join("");
  const limits = planLimits();

  const formHTML =
    '<section class="card"><h2>' + esc(editingProductId ? t("editProduct") : t("newProduct")) + "</h2>" +
    '<form id="productForm" class="stack">' +
      '<div class="form-grid">' +
        '<label class="field">' + esc(t("productName")) + '<input class="input" name="name" value="' + esc(name) + '" required maxlength="140"></label>' +
        '<label class="field">' + esc(t("productCategory")) + '<select class="input" name="category">' + cats + "</select></label>" +
        '<label class="field">' + esc(t("productAudience")) + '<input class="input" name="audience" value="' + esc(audience) + '" maxlength="300"></label>' +
        '<label class="field">' + esc(t("productPrice")) + '<input class="input" name="price" type="number" min="0" step="0.01" value="' + esc(price) + '" required></label>' +
      "</div>" +
      '<label class="field">' + esc(t("productFeatures")) + '<textarea class="input textarea" name="features" rows="3" maxlength="1200">' + esc(features) + "</textarea></label>" +
      '<div class="field">' + esc(t("productImage")) +
        '<div class="image-row">' +
          (img ? '<img class="thumb big" src="' + esc(img) + '" alt="">' : '<div class="thumb big placeholder">' + icon("box", 24) + "</div>") +
          '<div><div class="row-actions"><input id="productImage" type="file" accept="image/png,image/jpeg,image/webp" hidden>' +
          '<button class="btn ghost small" type="button" data-action="toggle-image-input">' + esc(t("uploadImage")) + "</button>" +
          (img ? '<button class="btn ghost small" type="button" data-action="remove-image" aria-label="' + esc(t("removeImage")) + '">×</button>' : "") +
          '</div><p class="small-note">' + esc(t("imageNote")) + "</p></div>" +
        "</div></div>" +
      '<div class="row-actions">' +
        '<button class="btn" type="submit">' + esc(t("saveProduct")) + "</button>" +
        '<button class="btn soft" type="button" data-action="product-save-ai"' + (aiConfigured ? "" : " disabled") + ">" + esc(t("saveAndGenerate")) + "</button>" +
        (editingProductId ? '<button class="btn ghost" type="button" data-action="new-product">' + esc(t("newProduct")) + "</button>" : "") +
      "</div>" +
    "</form>" + aiNote() + "</section>";

  const list = ws.products.length
    ? ws.products.map(productCardHTML).join("")
    : '<div class="empty">' + esc(t("noProducts")) + "</div>";

  return (
    '<header class="page-head"><div><p class="eyebrow">' + esc(t("eyebrowStudio")) + '</p><h1>' + esc(t("studioTitle")) + '</h1><p class="muted">' + esc(t("studioLead")) + "</p></div>" +
    '<span class="badge">' + esc(t("productUsage", { count: ws.products.length, limit: limits.products })) + "</span></header>" +
    formHTML +
    '<div class="section-title"><h2>' + esc(t("studioTitle")) + "</h2><small>" + esc(t("aiUsageNote", { count: ws.usage.aiCalls, limit: ws.usage.limits.aiCalls })) + "</small></div>" +
    '<div class="stack">' + list + "</div>"
  );
}

/* ---------- AI Sales Campaigns ---------- */
function viewCampaigns() {
  const opts = ws.products.length
    ? ws.products.map(function (p, i) {
        return '<option value="' + esc(p.id) + '"' + (i === 0 ? " selected" : "") + ">" + esc(p.name) + "</option>";
      }).join("")
    : '<option value="">—</option>';
  const form =
    '<section class="card"><form id="campaignForm" class="form-grid campaign-form">' +
      '<label class="field">' + esc(t("campProduct")) + '<select class="input" name="productId" required>' + opts + "</select></label>" +
      '<label class="field">' + esc(t("campTarget")) + '<input class="input" name="targetRevenue" type="number" min="1" step="1" value="500"></label>' +
      '<label class="field">' + esc(t("campDays")) + '<input class="input" name="days" type="number" min="1" max="90" step="1" value="14"></label>' +
      '<div class="field"><button class="btn" type="submit"' + (aiConfigured ? "" : " disabled") + ">" + esc(t("campGenerate")) + "</button></div>" +
    "</form>" + aiNote() + "</section>";

  const list = ws.campaigns.length
    ? ws.campaigns.map(function (c) {
        const landing = c.landing || {};
        const prod = productById(c.productId);
        const link = ws.baseUrl + "/l/" + c.slug;
        return '<article class="card campaign-card">' +
          '<div class="row-between"><div><h3>' + esc(c.name) + '</h3><p class="muted">' + esc(prod ? prod.name : "") + " · " + esc(t("campTarget")) + ": " + money(c.targetRevenue) + " · " + c.days + " " + esc(t("campDays").toLowerCase()) + "</p></div>" +
          '<span class="badge' + (c.published ? " ok" : "") + '">' + esc(c.published ? t("published") : t("draft")) + "</span></div>" +
          '<div class="row-actions">' +
            '<button class="btn ghost small" data-action="campaign-publish" data-id="' + esc(c.id) + '">' + esc(c.published ? t("campUnpublish") : t("campPublish")) + "</button>" +
            (c.published ? '<a class="btn soft small" target="_blank" rel="noopener" href="/l/' + esc(c.slug) + '">' + esc(t("campLandingLink")) + '</a><button class="btn ghost small" data-action="copy-text" data-text="' + esc(link) + '">' + esc(t("copyLink")) + "</button>" : "") +
            '<button class="btn ghost small" data-action="delete-campaign" data-id="' + esc(c.id) + '">' + esc(t("campDelete")) + "</button>" +
          "</div>" +
          (c.summary ? "<p>" + esc(c.summary) + "</p>" : "") +
          (c.goal ? '<p class="small-note"><strong>' + esc(t("campGoal")) + ":</strong> " + esc(c.goal) + "</p>" : "") +
          (Array.isArray(c.milestones) && c.milestones.length ? '<p class="eyebrow">' + esc(t("campMilestones")) + '</p><ol class="steps">' + c.milestones.map(function (m) { return "<li><b>" + m.day + "</b><span>" + esc(m.action) + "</span></li>"; }).join("") + "</ol>" : "") +
          (landing.headline ? '<p class="eyebrow">' + esc(t("campLanding")) + '</p><div class="page-copy"><strong>' + esc(landing.headline) + "</strong>" +
            (landing.subheadline ? "<span>" + esc(landing.subheadline) + "</span>" : "") +
            (Array.isArray(landing.benefits) && landing.benefits.length ? '<ul class="bullets">' + landing.benefits.map(function (b) { return "<li>" + icon("check", 14) + "<span>" + esc(b) + "</span></li>"; }).join("") + "</ul>" : "") +
            (landing.cta ? '<em class="cta-pill">' + esc(landing.cta) + "</em>" : "") + "</div>" : "") +
          (Array.isArray(c.promos) && c.promos.length ? '<p class="eyebrow">' + esc(t("campPromos")) + "</p><div class=\"stack\">" + c.promos.map(function (pr) {
            return '<div class="copy-wrap promo"><div class="row-between"><span class="badge">' + esc(pr.channel || "") + '</span><button class="btn ghost small" data-action="copy">' + icon("copy", 14) + " " + esc(t("copy")) + '</button></div><div class="script-text copy-text">' + esc(pr.text) + "</div></div>";
          }).join("") + "</div>" : "") +
          (Array.isArray(c.followUps) && c.followUps.length ? '<p class="eyebrow">' + esc(t("campFollowUps")) + "</p><div class=\"stack\">" + c.followUps.map(function (f) {
            return '<div class="copy-wrap promo"><div class="row-between"><span class="badge">' + esc(f.when || "") + " · " + esc(f.subject || "") + '</span><button class="btn ghost small" data-action="copy">' + icon("copy", 14) + " " + esc(t("copy")) + '</button></div><div class="script-text copy-text">' + esc(f.text) + "</div></div>";
          }).join("") + "</div>" : "") +
          "</article>";
      }).join("")
    : '<div class="empty">' + esc(t("noCampaigns")) + "</div>";

  return (
    '<header class="page-head"><div><p class="eyebrow">' + esc(t("eyebrowCampaigns")) + '</p><h1>' + esc(t("campTitle")) + '</h1><p class="muted">' + esc(t("campLead")) + "</p></div>" +
    '<span class="badge">' + ws.campaigns.length + " / " + planLimits().campaigns + "</span></header>" +
    form +
    '<div class="section-title"><h2>' + esc(t("campList")) + "</h2></div>" +
    '<div class="stack">' + list + "</div>"
  );
}

/* ---------- AI Sales Agent ---------- */
function viewAgent() {
  const a = ws.agent || { enabled: false, businessName: state.biz.name || "", tone: "friendly", lang: state.lang, welcome: "", instructions: "" };
  const selected = function (v, cur) { return v === cur ? " selected" : ""; };
  const key = a.key || "";
  const snippet = key ? '<script src="' + ws.baseUrl + '/widget.js" data-key="' + key + '" defer></script>' : "";
  const embed = key
    ? '<div class="card copy-wrap"><h3>' + esc(t("embedTitle")) + '</h3><p class="muted">' + esc(t("embedNote")) + "</p>" +
      '<div class="row-between"><code class="snippet copy-text">' + esc(snippet) + '</code><button class="btn ghost small" data-action="copy">' + icon("copy", 14) + " " + esc(t("copySnippet")) + "</button></div>" +
      '<p class="small-note">' + esc(t("agentKey")) + ": <code>" + esc(key) + "</code> · " + esc(t("webhookUrl")) + ": <code>" + esc(ws.baseUrl) + "/api/whatsapp/webhook</code></p>" +
      '<p class="small-note">' + esc(t("whatsappNote")) + "</p></div>"
    : "";

  const convs = ws.conversations.length
    ? ws.conversations.map(function (c) {
        const st = c.status === "order" ? t("convStatusOrder") : c.status === "closed" ? t("convStatusClosed") : c.status === "human" ? t("convStatusHuman") : t("convStatusOpen");
        const chLabel = c.channel === "whatsapp" ? t("convWhatsApp") : t("convWebChat");
        const badgeCls = c.optOut ? " bad" : c.status === "order" || c.status === "human" ? " warn" : c.status === "closed" ? "" : " ok";
        return '<article class="card conv-card"><div class="row-between"><div><h3>' + esc(c.contactName || c.contact || chLabel) + '</h3><p class="muted">' + esc(chLabel) + (c.contact ? " · " + esc(c.contact) : "") + "</p></div>" +
          '<span class="badge' + badgeCls + '">' + esc(c.optOut ? t("convOptOut") : st) + "</span></div>" +
          (c.lastError ? '<p class="small-note">' + esc(t("convLastError")) + ": " + esc(c.lastError) + "</p>" : "") +
          '<details class="conv-details"><summary>' + esc(t("convMessages", { count: c.messages.length })) + "</summary>" + c.messages.map(function (m) {
            return '<div class="chat-msg ' + (m.role === "user" ? "user" : "bot") + '">' + esc(m.text) + (m.failed ? ' <em>(' + esc(t("convSendFailed")) + ")</em>" : "") + "</div>";
          }).join("") + "</details>" +
          '<div class="row-actions">' +
            (c.status === "closed" ? '<button class="btn ghost small" data-action="conv-status" data-id="' + esc(c.id) + '" data-status="open">' + esc(t("markOpen")) + "</button>" : '<button class="btn ghost small" data-action="conv-status" data-id="' + esc(c.id) + '" data-status="closed">' + esc(t("markClosed")) + "</button>") +
            (c.status === "human" ? '<button class="btn soft small" data-action="conv-status" data-id="' + esc(c.id) + '" data-status="open">' + esc(t("markOpen")) + "</button>" : "") +
            (c.channel === "whatsapp" && !c.optOut ? '<button class="btn soft small" data-action="conv-followup" data-id="' + esc(c.id) + '">' + esc(t("followUpBtn")) + "</button>" : "") +
            (c.leadId ? '<button class="btn soft small" data-action="nav" data-tab="crm">' + esc(t("openLead")) + "</button>" : "") +
          "</div></article>";
      }).join("")
    : '<div class="empty">' + esc(t("noConversations")) + "</div>";

  return (
    '<header class="page-head"><div><p class="eyebrow">' + esc(t("eyebrowAgent")) + '</p><h1>' + esc(t("agentTitle")) + '</h1><p class="muted">' + esc(t("agentLead")) + "</p></div>" +
    '<span class="badge">' + esc(t("agentLimitNote", { count: ws.usage.agentReplies, limit: ws.usage.limits.agentReplies })) + "</span></header>" +
    '<section class="card"><form id="agentForm" class="stack">' +
      '<label class="check"><input type="checkbox" name="enabled"' + (a.enabled ? " checked" : "") + "> <span>" + esc(t("agentEnabled")) + "</span></label>" +
      (!a.enabled && key ? '<p class="small-note">' + esc(t("agentOff")) + "</p>" : "") +
      '<div class="form-grid">' +
        '<label class="field">' + esc(t("agentBusiness")) + '<input class="input" name="businessName" value="' + esc(a.businessName || "") + '" maxlength="140"></label>' +
        '<label class="field">' + esc(t("agentTone")) + '<select class="input" name="tone"><option value="friendly"' + selected("friendly", a.tone) + ">" + esc(t("agentToneFriendly")) + '</option><option value="professional"' + selected("professional", a.tone) + ">" + esc(t("agentToneProfessional")) + '</option><option value="direct"' + selected("direct", a.tone) + ">" + esc(t("agentToneDirect")) + "</option></select></label>" +
        '<label class="field">' + esc(t("agentLang")) + '<select class="input" name="lang"><option value="es"' + selected("es", a.lang) + '>Español</option><option value="en"' + selected("en", a.lang) + ">English</option></select></label>" +
        '<label class="field">' + esc(t("agentWelcome")) + '<input class="input" name="welcome" value="' + esc(a.welcome || "") + '" maxlength="400"></label>' +
      "</div>" +
      '<label class="field">' + esc(t("agentInstructions")) + '<textarea class="input textarea" name="instructions" rows="2" maxlength="1500">' + esc(a.instructions || "") + "</textarea></label>" +
      '<div class="row-actions"><button class="btn" type="submit">' + esc(t("saveAgent")) + "</button></div>" +
    "</form>" + aiNote() + "</section>" + embed +
    '<div class="section-title"><h2>' + esc(t("conversationsTitle")) + "</h2></div>" +
    '<div class="stack">' + convs + "</div>"
  );
}

/* ---------- Sales CRM ---------- */
function viewCrm() {
  const ed = crmEditId ? ws.leads.find(function (l) { return l.id === crmEditId; }) : null;
  const productOpts = '<option value="">' + esc(t("crmNone")) + "</option>" + ws.products.map(function (p) {
    return '<option value="' + esc(p.id) + '"' + (ed && ed.productId === p.id ? " selected" : "") + ">" + esc(p.name) + "</option>";
  }).join("");
  const statusOpts = function (cur) {
    return STATUSES.map(function (s) { return '<option value="' + s.id + '"' + (s.id === cur ? " selected" : "") + ">" + esc(s.label) + "</option>"; }).join("");
  };
  const totals = ws.stats.totals;

  const follows = ws.stats.followUps.length
    ? '<section class="card"><h2>' + esc(t("crmFollowTitle")) + '</h2><ul class="follow-list">' + ws.stats.followUps.map(function (l) {
        return "<li><strong>" + esc(l.name || l.contact || "—") + "</strong><span>" + esc(l.nextFollowUp) + " · " + esc(statusLabel(l.status)) + " · " + money(l.value) + "</span></li>";
      }).join("") + "</ul></section>"
    : "";

  const form =
    '<section class="card"><h2>' + esc(ed ? t("crmEditTitle") : t("crmAdd")) + '</h2><form id="crmLeadForm" class="stack">' +
      '<div class="form-grid">' +
        '<label class="field">' + esc(t("crmName")) + '<input class="input" name="name" value="' + esc(ed ? ed.name : "") + '" maxlength="120"></label>' +
        '<label class="field">' + esc(t("crmContact")) + '<input class="input" name="contact" value="' + esc(ed ? ed.contact : "") + '" maxlength="160"></label>' +
        '<label class="field">' + esc(t("crmValue")) + '<input class="input" name="value" type="number" min="0" step="1" value="' + esc(ed ? ed.value : state.biz.price || "") + '"></label>' +
        '<label class="field">' + esc(t("channelLabel")) + '<input class="input" name="channel" value="' + esc(ed ? ed.channel : "") + '" placeholder="' + esc(t("leadWherePh")) + '" maxlength="60"></label>' +
        '<label class="field">' + esc(t("crmProduct")) + '<select class="input" name="productId">' + productOpts + "</select></label>" +
        '<label class="field">' + esc(t("statusLabel")) + '<select class="input" name="status">' + statusOpts(ed ? ed.status : "new") + "</select></label>" +
        '<label class="field">' + esc(t("crmFollowUp")) + '<input class="input" name="nextFollowUp" type="date" value="' + esc(ed ? ed.nextFollowUp || "" : "") + '"></label>' +
      "</div>" +
      '<label class="field">' + esc(t("crmNotes")) + '<textarea class="input textarea" name="notes" rows="2" maxlength="1000">' + esc(ed ? ed.notes : "") + "</textarea></label>" +
      '<div class="row-actions"><button class="btn" type="submit">' + esc(t("crmSaveLead")) + "</button>" +
      (ed ? '<button class="btn ghost" type="button" data-action="crm-cancel">' + esc(t("cancel")) + "</button>" : "") + "</div></form></section>";

  const cards = ws.leads.length
    ? ws.leads.map(function (l) {
        const prod = l.productId ? productById(l.productId) : null;
        return '<article class="lead-card"><div class="row-between"><div><strong>' + esc(l.name || l.contact || "—") + "</strong>" +
          '<p class="muted">' + (l.contact ? esc(l.contact) : "") + (prod ? " · " + esc(prod.name) : "") + " · <strong>" + money(l.value) + "</strong></p></div>" +
          '<select class="status-select st-' + esc(l.status) + '" data-action="crm-status" data-id="' + esc(l.id) + '" aria-label="' + esc(t("statusLabel")) + '">' + statusOpts(l.status) + "</select></div>" +
          '<p class="small-note">' + esc(t("crmSource")) + ": " + esc(sourceLabel(l.source)) + (l.channel && l.channel !== sourceLabel(l.source) ? " · " + esc(l.channel) : "") +
          (l.nextFollowUp ? " · " + esc(t("crmFollowUp")) + ": <strong>" + esc(l.nextFollowUp) + "</strong>" : "") + "</p>" +
          (l.notes ? '<p class="muted">' + esc(l.notes) + "</p>" : "") +
          '<div class="row-actions"><button class="btn ghost small" data-action="crm-edit" data-id="' + esc(l.id) + '">' + esc(t("edit")) + "</button>" +
          '<button class="btn ghost small" data-action="crm-delete" data-id="' + esc(l.id) + '">' + esc(t("crmDelete")) + "</button></div></article>";
      }).join("")
    : '<div class="empty">' + esc(t("crmNoLeads")) + "</div>";

  return (
    '<header class="page-head"><div><p class="eyebrow">' + esc(t("eyebrowCrm")) + '</p><h1>' + esc(t("crmTitle")) + '</h1><p class="muted">' + esc(t("crmLead")) + "</p></div>" +
    '<span class="badge">' + ws.leads.length + " / " + planLimits().leads + "</span></header>" +
    '<div class="stat-row four">' +
      '<div class="stat"><span>' + esc(t("insEnquiries")) + "</span><strong>" + totals.leads + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("statInTalks")) + "</span><strong>" + (ws.stats.byStatus.interested || 0) + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("insWon")) + "</span><strong>" + totals.won + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("dashRevenue")) + "</span><strong>" + verifiedMoney(totals.verifiedRevenueCents, totals.verifiedCurrency) + "</strong></div>" +
    "</div>" + follows + form +
    '<div class="section-title"><h2>' + esc(t("crmPipeline")) + "</h2></div>" +
    '<div class="stack">' + cards + "</div>"
  );
}

/* ---------- Sales Intelligence ---------- */
function adviceHTML() {
  const a = ws.advice;
  if (!a || !Array.isArray(a.recommendations) || !a.recommendations.length) {
    return '<p class="muted">' + esc(t("insAdviceEmpty")) + "</p>";
  }
  return (a.summary ? '<p class="muted">' + esc(a.summary) + "</p>" : "") +
    '<div class="advice-list">' + a.recommendations.map(function (r) {
      return '<div class="advice-item"><span class="badge ' + (r.priority === "high" ? "warn" : r.priority === "low" ? "" : "ok") + '">' + esc(r.priority) + "</span>" +
        "<strong>" + esc(r.title) + '</strong><p class="muted">' + esc(r.why) + "</p><p>" + esc(r.action) + "</p></div>";
    }).join("") + "</div>" +
    (Array.isArray(a.nextSteps) && a.nextSteps.length ? '<ul class="bullets">' + a.nextSteps.map(function (n) { return "<li>" + icon("check", 14) + "<span>" + esc(n) + "</span></li>"; }).join("") + "</ul>" : "");
}

function homeAdviceHTML() {
  const follow = ws.stats.followUps.length
    ? '<div class="card"><h3>' + esc(t("crmFollowTitle")) + '</h3><ul class="follow-list">' + ws.stats.followUps.slice(0, 5).map(function (l) {
        return "<li><strong>" + esc(l.name || l.contact || "—") + "</strong><span>" + esc(l.nextFollowUp) + " · " + esc(statusLabel(l.status)) + "</span></li>";
      }).join("") + "</ul></div>"
    : "";
  const adv = ws.advice && ws.advice.recommendations && ws.advice.recommendations.length
    ? '<div class="card advice-card"><p class="eyebrow">' + esc(t("insAdvice")) + '</p><p class="muted">' + esc(ws.advice.summary || "") + '</p><ul class="follow-list">' + ws.advice.recommendations.slice(0, 3).map(function (r) {
        return "<li><strong>" + esc(r.title) + "</strong><span>" + esc(r.action || r.why || "") + "</span></li>";
      }).join("") + '</ul><button class="btn ghost small" data-action="nav" data-tab="insights">' + esc(t("viewAllInsights")) + "</button></div>"
    : "";
  return follow || adv ? '<div class="grid-2 home-cards">' + follow + adv + "</div>" : "";
}

function viewInsights() {
  const s = ws.stats;
  const t2 = s.totals;
  const maxRev = Math.max.apply(null, s.months.map(function (m) { return m.verifiedRevenueCents; }).concat([1]));
  const bars = s.months.map(function (m) {
    const h = Math.max(4, Math.round((m.verifiedRevenueCents / maxRev) * 100));
    return '<div class="bar-col"><span class="bar-val">' + verifiedMoney(m.verifiedRevenueCents, t2.verifiedCurrency) + '</span><div class="bar-track"><i style="height:' + h + '%"></i></div><span class="bar-label">' + esc(String(m.month).slice(2)) + "</span></div>";
  }).join("");
  const prods = s.productStats.length
    ? '<table class="table"><thead><tr><th>' + esc(t("productCol")) + "</th><th>" + esc(t("insLeadsShort")) + "</th><th>" + esc(t("insWonShort")) + "</th><th>" + esc(t("insConvShort")) + "</th><th>" + esc(t("insMarkedWonValue")) + "</th></tr></thead><tbody>" +
      s.productStats.map(function (p) { return "<tr><td>" + esc(p.name) + "</td><td>" + p.leads + "</td><td>" + p.won + "</td><td>" + p.conversionRate + "%</td><td>" + money(p.markedWonValue) + "</td></tr>"; }).join("") + "</tbody></table>"
    : '<div class="empty">' + esc(t("insNoData")) + "</div>";
  const verifiedProds = s.verifiedByProduct.length
    ? '<table class="table"><thead><tr><th>' + esc(t("productCol")) + "</th><th>" + esc(t("insVerifiedOrdersShort")) + "</th><th>" + esc(t("insUnitsShort")) + "</th></tr></thead><tbody>" +
      s.verifiedByProduct.map(function (p) { return "<tr><td>" + esc(p.name) + "</td><td>" + p.orders + "</td><td>" + p.units + "</td></tr>"; }).join("") + "</tbody></table>"
    : '<div class="empty">' + esc(t("insNoVerified")) + "</div>";
  const camps = s.campaignStats.length
    ? '<section class="card"><h2>' + esc(t("insCampaigns")) + '</h2><table class="table"><thead><tr><th>' + esc(t("campList")) + "</th><th>" + esc(t("insLeadsShort")) + "</th><th>" + esc(t("insWonShort")) + "</th><th>" + esc(t("insConvShort")) + "</th><th>" + esc(t("insMarkedWonValue")) + "</th></tr></thead><tbody>" +
      s.campaignStats.map(function (c) { return "<tr><td>" + esc(c.name) + "</td><td>" + c.leads + "</td><td>" + c.won + "</td><td>" + c.conversionRate + "%</td><td>" + money(c.markedWonValue) + "</td></tr>"; }).join("") + "</tbody></table></section>"
    : "";
  const adviceAction = hasFeature("advice")
    ? aiConfigured
      ? '<button class="btn" data-action="advice">' + esc(t("dashAskAdvice")) + "</button>"
      : aiNote()
    : '<p class="small-note">' + esc(t("dashUpgradeAdvice")) + ' <button class="btn ghost small" data-action="nav" data-tab="billing">' + esc(t("seePlans")) + "</button></p>";

  return (
    '<header class="page-head"><div><p class="eyebrow">' + esc(t("eyebrowBI")) + '</p><h1>' + esc(t("insTitle")) + '</h1><p class="muted">' + esc(t("insLead")) + "</p></div></header>" +
    '<div class="stat-row four">' +
      '<div class="stat"><span>' + esc(t("insEnquiries")) + "</span><strong>" + t2.leads + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("insWon")) + "</span><strong>" + t2.won + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("insVerifiedOrders")) + "</span><strong>" + t2.verifiedOrders + "</strong></div>" +
      '<div class="stat"><span>' + esc(t("insRevenue")) + "</span><strong>" + verifiedMoney(t2.verifiedRevenueCents, t2.verifiedCurrency) + "</strong></div>" +
    "</div>" +
    '<p class="small-note">' + esc(t("insNumbersNote")) + " " + esc(t("insConversionNote", { rate: t2.conversionRate })) + "</p>" +
    '<div class="grid-2">' +
      '<section class="card"><h2>' + esc(t("insMonthly")) + '</h2><p class="small-note">' + esc(t("insMonthlyNote")) + '</p><div class="bars">' + bars + "</div></section>" +
      '<section class="card"><h2>' + esc(t("insPipeline")) + '</h2><p class="big-num">' + money(t2.pipelineValue) + '</p><p class="muted">' + esc(t("statOpen")) + ": " + t2.open + '</p>' +
        (t2.unverifiedOrders ? '<p class="small-note">' + esc(t("insUnverifiedNote", { count: t2.unverifiedOrders })) + "</p>" : "") +
        '<ul class="follow-list">' +
        Object.keys(s.byStatus).map(function (k) { return "<li><strong>" + esc(statusLabel(k)) + "</strong><span>" + s.byStatus[k] + "</span></li>"; }).join("") + "</ul></section>" +
    "</div>" +
    '<section class="card"><h2>' + esc(t("insVerifiedProducts")) + '</h2>' + verifiedProds + "</section>" +
    '<section class="card"><h2>' + esc(t("insBest")) + '</h2><p class="small-note">' + esc(t("insManualNote")) + "</p>" + prods + "</section>" +
    camps +
    '<section class="card"><div class="row-between"><h2>' + esc(t("insAdvice")) + "</h2></div>" + adviceAction + adviceHTML() + "</section>"
  );
}

/* ---------- Integrations ---------- */
const INT_PROVIDERS = [
  { id: "shopify", fields: ["shopDomain", "accessToken"], secrets: ["accessToken"] },
  { id: "woocommerce", fields: ["storeUrl", "consumerKey", "consumerSecret"], secrets: ["consumerKey", "consumerSecret"] },
  { id: "whatsapp", fields: ["phoneNumberId", "accessToken"], secrets: ["accessToken"] },
  { id: "instagram", fields: ["igUserId", "accessToken"], secrets: ["accessToken"] },
  { id: "facebook", fields: ["pageId", "accessToken"], secrets: ["accessToken"] }
];
const INT_NAMES = { shopify: "Shopify", woocommerce: "WooCommerce", whatsapp: "WhatsApp", instagram: "Instagram", facebook: "Facebook" };
const INT_AVAIL = { shopify: "Product and order sync available after a successful test. Sync reads every page, keeps old order history, and stops at a safety limit of 40 pages.", woocommerce: "Product and order sync available after a successful test. Sync reads every page, keeps old order history, and stops at a safety limit of 40 pages.", whatsapp: "Messages and follow-ups work after a successful test. The webhook needs WHATSAPP_APP_SECRET on the server.", instagram: "Connection check only. Reading or sending Instagram messages and publishing posts are not available.", facebook: "Connection check only. Reading or sending Facebook messages and publishing posts are not available." };

function viewIntegrations() {
  const canUse = hasFeature("integrations");
  const rows = INT_PROVIDERS.map(function (prov) {
    const cur = ws.integrations.find(function (x) { return x.provider === prov.id; });
    const status = cur ? (cur.status === "connected" ? t("intStatusConnected") : cur.status === "error" ? t("intStatusError") : t("intStatusSaved")) : "";
    const fields = prov.fields.map(function (f) {
      const isSecret = prov.secrets.indexOf(f) !== -1;
      const val = cur && cur.fields && cur.fields[f] ? cur.fields[f] : "";
      return '<label class="field">' + esc(t("intField_" + prov.id + "_" + f)) + '<input class="input" data-field="' + esc(f) + '" type="' + (isSecret ? "password" : "text") + '" value="' + (isSecret ? "" : esc(val)) + '" placeholder="' + esc(isSecret && cur ? t("secretSaved") : "") + '" autocomplete="off"></label>';
    }).join("");
    const caps = cur && cur.capabilities ? cur.capabilities : {};
    const canSync = !!(caps.syncProducts && caps.syncOrders);
    const syncNote = cur && cur.lastSync
      ? '<p class="small-note">' + esc(t("intLastSync")) + ": " + esc(String(cur.lastSync.at || "").slice(0, 16).replace("T", " ")) + " · " + esc(cur.lastSync.message || (cur.lastSync.ok ? t("intSyncDone") : t("intSyncFailed"))) + "</p>"
      : "";
    const waServerOff = prov.id === "whatsapp" && !(appConfig && appConfig.whatsappConfigured);
    return '<article class="card int-card" data-provider="' + esc(prov.id) + '">' +
      '<div class="row-between"><h3>' + esc(cur ? cur.name : INT_NAMES[prov.id] || prov.id) + "</h3>" +
      (cur ? '<span class="badge ' + (cur.status === "connected" ? "ok" : cur.status === "error" ? "bad" : "") + '">' + esc(status) + "</span>" : "") + "</div>" +
      (cur && cur.availability ? '<p class="small-note">' + esc(cur.availability) + "</p>" : (INT_AVAIL[prov.id] ? '<p class="small-note">' + esc(INT_AVAIL[prov.id]) + "</p>" : "")) +
      (waServerOff ? '<div class="notice warn">' + esc(t("intWhatsAppServerOff")) + "</div>" : "") +
      (cur && cur.lastTest ? '<p class="small-note">' + esc(cur.lastTest) + "</p>" : "") +
      '<details class="small-note"><summary>' + esc(t("intSetupTitle")) + '</summary><p>' + esc(t("intSetup_" + prov.id)) + "</p></details>" +
      syncNote +
      (!canUse ? '<p class="small-note">' + esc(t("intLocked")) + "</p>" : "") +
      '<div class="stack">' + fields + "</div>" +
      '<div class="row-actions">' +
        '<button class="btn small" data-action="int-test"' + (canUse ? "" : " disabled") + ">" + esc(t("intTest")) + "</button>" +
        '<button class="btn ghost small" data-action="int-save"' + (canUse ? "" : " disabled") + ">" + esc(t("intSave")) + "</button>" +
        (canSync && cur && cur.status === "connected" ? '<button class="btn soft small" data-action="int-sync">' + esc(t("intSync")) + "</button>" : "") +
        (cur ? '<button class="btn ghost small" data-action="int-delete">' + esc(t("intDelete")) + "</button>" : "") +
      "</div></article>";
  }).join("");

  const payments =
    '<article class="card"><div class="row-between"><h3>' + esc(t("stripeTitle")) + '</h3><span class="badge' + (paymentsConfigured ? " ok" : "") + '">' + esc(paymentsConfigured ? t("intStatusConnected") : t("draft")) + "</span></div>" +
    '<p class="muted">' + esc(paymentsConfigured ? t("stripeConnected") : t("stripeNotConnected")) + '</p><button class="btn ghost small" data-action="nav" data-tab="billing">' + esc(t("seePlans")) + "</button></article>" +
    '<article class="card"><div class="row-between"><h3>' + esc(t("paypalTitle")) + '</h3><span class="badge">' + esc(t("planNotAvailable")) + "</span></div></article>";

  return (
    '<header class="page-head"><div><p class="eyebrow">' + esc(t("eyebrowApps")) + '</p><h1>' + esc(t("intTitle")) + '</h1><p class="muted">' + esc(t("intLead")) + "</p></div>" +
    '<span class="badge">' + ws.integrations.length + " / " + planLimits().integrations + "</span></header>" +
    '<div class="notice">' + esc(t("intNeedCreds")) + "</div>" +
    '<div class="grid-2">' + rows + "</div>" +
    '<div class="section-title"><h2>' + esc(t("stripeTitle")) + "</h2></div>" +
    '<div class="grid-2">' + payments + "</div>"
  );
}

/* ---------- form and data handlers ---------- */
async function saveProductForm(form, generate) {
  const btn = generate ? document.querySelector('[data-action="product-save-ai"]') : form.querySelector('button[type="submit"]');
  await runAction(btn, async function () {
    const f = new FormData(form);
    const current = editingProductId ? productById(editingProductId) : null;
    const product = {
      id: editingProductId || undefined,
      name: String(f.get("name") || "").trim(),
      category: String(f.get("category") || "digital"),
      audience: String(f.get("audience") || "").trim(),
      price: Number(f.get("price")) || 0,
      features: String(f.get("features") || "").trim(),
      lang: state.lang,
      published: current ? !!current.published : false
    };
    if (pendingImage !== undefined) product.image = pendingImage || null;
    const saved = await api("/api/products/save", Object.assign(wsAuth(), { product: product }));
    editingProductId = saved.product.id;
    pendingImage = undefined;
    let genErr = null;
    if (generate) {
      try {
        if (!aiConfigured) throw new Error(t("aiNotConnected"));
        await api("/api/products/generate", Object.assign(wsAuth(), { id: editingProductId }));
      } catch (e) {
        genErr = e;
      }
    }
    await reload();
    if (genErr) throw genErr;
  });
}

async function generateCampaignForm(form) {
  const btn = form.querySelector('button[type="submit"]');
  await runAction(btn, async function () {
    const f = new FormData(form);
    const productId = String(f.get("productId") || "");
    if (!productId) throw new Error(t("noProducts"));
    await api("/api/campaigns/generate", Object.assign(wsAuth(), {
      productId: productId,
      targetRevenue: Number(f.get("targetRevenue")) || 500,
      days: Number(f.get("days")) || 14
    }));
    await reload();
  });
}

async function saveAgentForm(form) {
  const btn = form.querySelector('button[type="submit"]');
  await runAction(btn, async function () {
    const f = new FormData(form);
    await api("/api/agent/save", Object.assign(wsAuth(), {
      settings: {
        enabled: f.get("enabled") === "on",
        businessName: String(f.get("businessName") || "").trim(),
        tone: String(f.get("tone") || "friendly"),
        lang: String(f.get("lang") || state.lang),
        welcome: String(f.get("welcome") || "").trim(),
        instructions: String(f.get("instructions") || "").trim()
      }
    }));
    await reload();
  });
}

async function saveCrmLeadForm(form) {
  const btn = form.querySelector('button[type="submit"]');
  await runAction(btn, async function () {
    const f = new FormData(form);
    const lead = {
      id: crmEditId || undefined,
      name: String(f.get("name") || "").trim(),
      contact: String(f.get("contact") || "").trim(),
      channel: String(f.get("channel") || "").trim(),
      value: Number(f.get("value")) || 0,
      productId: String(f.get("productId") || ""),
      status: String(f.get("status") || "new"),
      notes: String(f.get("notes") || "").trim(),
      nextFollowUp: String(f.get("nextFollowUp") || "")
    };
    await api("/api/leads/save", Object.assign(wsAuth(), { lead: lead }));
    crmEditId = "";
    await reload();
    toast(t("leadSaved"));
  });
}

async function saveIntegration(card, btn, thenTest) {
  if (!card) return;
  const provider = card.dataset.provider;
  await runAction(btn, async function () {
    const fields = {};
    card.querySelectorAll("input[data-field]").forEach(function (inp) {
      fields[inp.dataset.field] = inp.value.trim();
    });
    await api("/api/integrations/save", Object.assign(wsAuth(), { provider: provider, fields: fields }));
    if (thenTest) {
      const res = await api("/api/integrations/test", Object.assign(wsAuth(), { provider: provider }));
      toast(res.ok ? t("intStatusConnected") : res.message || t("intStatusError"));
    } else {
      toast(t("intSaved"));
    }
    await reload();
  });
}

function readImageFile(file) {
  if (!file) return;
  if (!/^image\/(png|jpeg|jpg|webp)$/.test(file.type)) {
    toast(t("imageNote"));
    return;
  }
  const reader = new FileReader();
  reader.onload = function () {
    const img = new Image();
    img.onload = function () {
      const max = 1000;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.width * scale));
      c.height = Math.max(1, Math.round(img.height * scale));
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      pendingImage = c.toDataURL("image/jpeg", 0.82);
      render();
    };
    img.onerror = function () { toast(t("imageNote")); };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

/* ---------- checkout, pro verification, workspace ---------- */
async function startCheckout(btn, plan) {
  if (paymentsConfigured !== true) {
    toast(t("toastPaymentsNotSetUp"));
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const data = await api("/api/checkout", { installId: ensureInstallId(), token: state.proToken, plan: plan || "starter", lang: state.lang });
    if (data && data.url) {
      window.location.href = data.url;
      return;
    }
    throw new Error(t("errStartCheckout"));
  } catch (e) {
    if (btn) btn.disabled = false;
    toast(e.message || t("errStartCheckout"));
  }
}

async function startPortal(btn) {
  if (btn) btn.disabled = true;
  try {
    const data = await api("/api/portal", { installId: ensureInstallId(), token: state.proToken, lang: state.lang });
    if (data && data.url) {
      window.location.href = data.url;
      return;
    }
    throw new Error(t("errOpenPortal"));
  } catch (e) {
    if (btn) btn.disabled = false;
    toast(e.message || t("errOpenPortal"));
  }
}

async function handleCheckoutReturn() {
  const params = new URLSearchParams(window.location.search);
  const result = params.get("checkout");
  if (!result) {
    if (params.get("portal") === "return") {
      if (window.history && history.replaceState) history.replaceState(null, "", window.location.pathname);
      if (state.onboarded) state.tab = "billing";
    }
    return "";
  }
  if (window.history && history.replaceState) history.replaceState(null, "", window.location.pathname);

  if (result === "cancel") {
    if (state.onboarded) state.tab = "billing";
    return t("msgCancelled");
  }
  if (result !== "success") return "";

  if (state.onboarded) state.tab = "billing";
  const sessionId = params.get("session_id") || "";
  if (!sessionId) return t("msgMissingSession");
  try {
    const data = await api("/api/checkout/confirm", { sessionId: sessionId, installId: ensureInstallId(), token: state.proToken });
    if (data && data.pro) {
      if (data.emailTaken && data.email) return t("msgReceivedEmailTaken", { email: data.email });
      if (data.emailLinked && data.email) return t("msgReceivedLinked", { email: data.email });
      if (!data.email) return t("msgReceivedNoEmail");
      return t("msgReceived");
    }
    return t("msgNotConfirmed");
  } catch (e) {
    return e.message || t("msgCouldNotConfirm");
  }
}

async function loadWorkspace() {
  if (!state.proToken) return;
  wsLoading = true;
  try {
    const data = await api("/api/data", Object.assign(wsAuth(), {}));
    ws = data;
    wsError = "";
    state.pro = data.plan.id !== "free";
    state.plan = data.plan.id;
    save();
  } catch (e) {
    wsError = (e && e.message) || t("errGeneric");
  }
  wsLoading = false;
}

/* ---------- start ---------- */
window.addEventListener("pageshow", function (e) {
  /* The browser Back button can restore the page from cache with old state. */
  if (!e.persisted || !state.proToken) return;
  refreshWorkspaceAndRender();
});

async function refreshWorkspaceAndRender() {
  await loadWorkspace();
  render();
}

async function boot() {
  state.lang = pickLang();
  applyLang();
  ensureInstallId();
  state.pro = false;
  if (!state.accountLoaded) render();

  try {
    const res = await fetch("/api/config", { headers: { Accept: "application/json" } });
    const cfg = await res.json();
    appConfig = cfg || appConfig;
    paymentsConfigured = !!(cfg && cfg.paymentsConfigured);
    aiConfigured = !!(cfg && cfg.aiConfigured);
  } catch (e) {
    paymentsConfigured = false;
    aiConfigured = false;
  }

  try {
    /* The server issues and validates the session. A missing or expired token gets a new anonymous session. */
    const s = await api("/api/session", { token: state.proToken || "" });
    if (s && s.token) {
      state.installId = s.installId || state.installId;
      state.proToken = s.token;
      save();
    }
  } catch (e) {
    wsError = (e && e.message) || t("errGeneric");
  }

  const message = await handleCheckoutReturn();
  await loadWorkspace();
  render();
  if (message) toast(message);
}

boot();
