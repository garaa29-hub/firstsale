// Public HTML pages for products and campaigns (server-rendered, bilingual).

function esc(v) {
  return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

function money(n) {
  const v = Number(n) || 0;
  const whole = Math.abs(v - Math.round(v)) < 0.005;
  return "€" + v.toLocaleString("es-ES", whole ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const T = {
  en: {
    contactTitle: "Leave your details",
    name: "Your name",
    contact: "Email or phone",
    message: "What do you need? (optional)",
    consent: "I agree that my details are used to answer my request.",
    send: "Send",
    sent: "Thank you. Your message was sent.",
    leadLimit: "This form is full right now. Please contact the business directly.",
    error: "Could not send your message. Try again.",
    offer: "See price",
    powered: "Page created with FirstSale"
  },
  es: {
    contactTitle: "Déjanos tus datos",
    name: "Tu nombre",
    contact: "Email o teléfono",
    message: "¿Qué necesitas? (opcional)",
    consent: "Acepto que mis datos se usen para responder a mi solicitud.",
    send: "Enviar",
    sent: "Gracias. Tu mensaje se envió.",
    leadLimit: "Este formulario está lleno ahora mismo. Contacta directamente con el negocio.",
    error: "No se pudo enviar tu mensaje. Inténtalo de nuevo.",
    offer: "Ver precio",
    powered: "Página creada con FirstSale"
  }
};

function layout(opts) {
  const t = T[opts.lang] || T.en;
  return (
    "<!doctype html><html lang=\"" + esc(opts.lang || "en") + "\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    "<title>" + esc(opts.title) + "</title>" +
    "<meta name=\"description\" content=\"" + esc(opts.description || "") + "\">" +
    "<style>" +
    "*{box-sizing:border-box}body{margin:0;font-family:Inter,'Segoe UI',system-ui,-apple-system,Roboto,Arial,sans-serif;color:#15231c;background:#f4f2ec;line-height:1.55}" +
    ".wrap{max-width:820px;margin:0 auto;padding:28px 18px 64px}" +
    ".card{background:#fff;border:1px solid #e3e0d6;border-radius:20px;padding:26px;box-shadow:0 10px 30px rgba(20,35,28,.06);margin-bottom:18px}" +
    ".tag{display:inline-block;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#0f7a4b;margin-bottom:10px}" +
    "h1{font-size:clamp(28px,5vw,44px);line-height:1.08;letter-spacing:-.03em;margin:0 0 12px}" +
    "h2{font-size:20px;margin:0 0 10px;letter-spacing:-.02em}h3{font-size:15px;margin:0 0 6px}" +
    "p{margin:0 0 12px;color:#2a3a32}.lead{font-size:17px;color:#5f6f66}.muted{color:#5f6f66;font-size:14px}" +
    ".img{width:100%;max-height:420px;object-fit:cover;border-radius:14px;margin-bottom:18px;background:#eef1ee}" +
    ".price{font-size:34px;font-weight:800;letter-spacing:-.03em;margin:6px 0 14px}.price small{font-size:14px;font-weight:600;color:#5f6f66}" +
    "ul{padding-left:18px;margin:0 0 16px}li{margin-bottom:7px}" +
    ".cta{display:inline-block;background:#0f7a4b;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:12px;border:0;font-size:15px;cursor:pointer}" +
    "form{display:flex;flex-direction:column;gap:10px}label{font-size:13px;font-weight:700;color:#2a3a32;display:flex;flex-direction:column;gap:5px}" +
    "input,textarea{font:inherit;font-size:15px;padding:11px 12px;border:1px solid #e3e0d6;border-radius:11px;background:#fff;color:#15231c;width:100%}" +
    "textarea{min-height:84px;resize:vertical}.check{flex-direction:row;align-items:flex-start;gap:8px;font-weight:500}.check input{width:auto;margin-top:3px}" +
    ".pill{display:inline-block;background:#e1f2e8;color:#0b5a37;font-size:12px;font-weight:700;padding:3px 9px;border-radius:99px;margin-right:6px}" +
    ".foot{text-align:center;color:#5f6f66;font-size:12px;margin-top:22px}.msg{margin-top:10px;font-weight:600;font-size:14px}" +
    "</style></head><body><div class=\"wrap\">" + opts.body +
    "<div class=\"foot\">" + esc(t.powered) + "</div></div>" + (opts.script || "") + "</body></html>"
  );
}

function leadForm(slug, type, lang) {
  const t = T[lang] || T.en;
  return (
    "<section class=\"card\" id=\"contact\"><h2>" + esc(t.contactTitle) + "</h2>" +
    "<form id=\"leadForm\"><label>" + esc(t.name) + "<input name=\"name\" required maxlength=\"120\"></label>" +
    "<label>" + esc(t.contact) + "<input name=\"contact\" required maxlength=\"160\" placeholder=\"email / phone\"></label>" +
    "<label>" + esc(t.message) + "<textarea name=\"message\" maxlength=\"1000\"></textarea></label>" +
    "<label class=\"check\"><input type=\"checkbox\" name=\"consent\" required> <span>" + esc(t.consent) + "</span></label>" +
    "<button class=\"cta\" type=\"submit\">" + esc(t.send) + "</button>" +
    "<p class=\"msg\" id=\"leadMsg\" role=\"status\"></p></form></section>" +
    "<script>(function(){var f=document.getElementById('leadForm');var m=document.getElementById('leadMsg');" +
    "f.addEventListener('submit',function(e){e.preventDefault();m.textContent='...';" +
    "var fd=new FormData(f);var body={slug:" + JSON.stringify(slug) + ",type:" + JSON.stringify(type) +
    ",name:String(fd.get('name')||''),contact:String(fd.get('contact')||''),message:String(fd.get('message')||''),consent:!!fd.get('consent'),lang:" + JSON.stringify(lang || "en") + "};" +
    "fetch('/api/public/lead',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d};});})" +
    ".then(function(x){if(x.ok){f.reset();m.textContent=" + JSON.stringify(t.sent) + ";}else{m.textContent=x.d&&x.d.error==='lead_limit'?" + JSON.stringify(t.leadLimit) + ":" + JSON.stringify(t.error) + ";}})" +
    ".catch(function(){m.textContent=" + JSON.stringify(t.error) + ";});});})();</script>"
  );
}

function widgetScript(agent, base) {
  if (!agent || !agent.enabled || !agent.key) return "";
  return "<script src=\"" + esc(base) + "/widget.js\" data-key=\"" + esc(agent.key) + "\" defer></script>";
}

export function productPage(product, agent, base, language) {
  const lang = product.lang === "es" ? "es" : "en";
  void language;
  const page = product.page || {};
  const t = T[lang] || T.en;
  const headline = page.headline || product.name || "";
  const sub = page.subheadline || product.description || "";
  const bullets = Array.isArray(product.bullets) ? product.bullets : [];
  const benefits = Array.isArray(page.benefits) && page.benefits.length ? page.benefits : bullets;
  const img = product.imageKey ? "<img class=\"img\" src=\"" + esc(base + "/files/" + product.imageKey) + "\" alt=\"" + esc(product.name || "") + "\">" : "";
  const price = product.price ? "<div class=\"price\">" + esc(money(product.price)) + "</div>" : "";
  const body =
    "<section class=\"card\">" + img +
    "<span class=\"tag\">" + esc(product.category || "FirstSale") + "</span>" +
    "<h1>" + esc(headline) + "</h1>" +
    (sub ? "<p class=\"lead\">" + esc(sub) + "</p>" : "") + price +
    (benefits.length ? "<ul>" + benefits.map(function (b) { return "<li>" + esc(b) + "</li>"; }).join("") + "</ul>" : "") +
    (product.description && page.headline ? "<p>" + esc(product.description) + "</p>" : "") +
    (page.cta ? "<a class=\"cta\" href=\"#contact\">" + esc(page.cta) + "</a>" : "") +
    "</section>" +
    (page.about ? "<section class=\"card\"><h2>" + esc(page.headline || product.name || "") + "</h2><p>" + esc(page.about) + "</p></section>" : "") +
    leadForm(product.slug, "product", lang);
  return layout({ title: headline || product.name, description: sub, lang: lang, body: body, script: widgetScript(agent, base) });
}

export function campaignPage(campaign, product, agent, base) {
  const lang = campaign.lang === "es" ? "es" : "en";
  const landing = campaign.landing || {};
  const t = T[lang] || T.en;
  const bullets = Array.isArray(landing.benefits) ? landing.benefits : [];
  const img = product && product.imageKey ? "<img class=\"img\" src=\"" + esc(base + "/files/" + product.imageKey) + "\" alt=\"" + esc(product.name || "") + "\">" : "";
  const body =
    "<section class=\"card\">" + img +
    "<span class=\"tag\">" + esc(campaign.name || "Campaign") + "</span>" +
    "<h1>" + esc(landing.headline || campaign.name || "") + "</h1>" +
    (landing.subheadline ? "<p class=\"lead\">" + esc(landing.subheadline) + "</p>" : "") +
    (product && product.price ? "<div class=\"price\">" + esc(money(product.price)) + "</div>" : "") +
    (bullets.length ? "<ul>" + bullets.map(function (b) { return "<li>" + esc(b) + "</li>"; }).join("") + "</ul>" : "") +
    (landing.cta ? "<a class=\"cta\" href=\"#contact\">" + esc(landing.cta) + "</a>" : "") +
    "</section>" +
    (product && product.description ? "<section class=\"card\"><h2>" + esc(product.name || "") + "</h2><p>" + esc(product.description) + "</p>" + (product.price ? "<p class=\"muted\">" + esc(t.offer) + ": " + esc(money(product.price)) + "</p>" : "") + "</section>" : "") +
    leadForm(campaign.slug, "campaign", lang);
  return layout({ title: landing.headline || campaign.name, description: landing.subheadline || "", lang: lang, body: body, script: widgetScript(agent, base) });
}

export function messagePage(title, text, lang) {
  return layout({
    title: title,
    description: "",
    lang: lang === "es" ? "es" : "en",
    body: "<section class=\"card\"><h1>" + esc(title) + "</h1><p class=\"lead\">" + esc(text) + "</p></section>"
  });
}
