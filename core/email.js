// FirstSale — email delivery for login codes (Resend REST API). Plain fetch, works on Workers and Node.

export function isEmailConfigured(env) {
  return !!(env && typeof env.RESEND_API_KEY === "string" && env.RESEND_API_KEY.trim());
}

export async function sendLoginCode(env, opts) {
  const key = isEmailConfigured(env) ? env.RESEND_API_KEY.trim() : "";
  if (!key) return { ok: false, error: "not_configured" };
  const lang = opts && opts.lang === "es" ? "es" : "en";
  const code = String((opts && opts.code) || "");
  const from = String((env.EMAIL_FROM || "FirstSale <onboarding@resend.dev>")).trim();
  const subject = lang === "es" ? code + " es tu código de acceso a FirstSale" : code + " is your FirstSale login code";
  const note = lang === "es"
    ? "Caduca en 15 minutos. Si no lo pediste, ignora este email."
    : "It expires in 15 minutes. If you did not ask for it, ignore this email.";
  const intro = lang === "es" ? "Tu código para entrar en FirstSale:" : "Your FirstSale login code:";
  const text = lang === "es"
    ? "Tu código para entrar en FirstSale es " + code + ". " + note
    : "Your FirstSale login code is " + code + ". " + note;
  const html = '<div style="font-family:Arial,sans-serif;font-size:16px;color:#15231c">' +
    "<p>" + intro + "</p>" +
    '<p style="font-size:32px;font-weight:700;letter-spacing:6px">' + code + "</p>" +
    '<p style="color:#5f6f66;font-size:14px">' + note + "</p></div>";
  const url = String((env.EMAIL_API_URL || "https://api.resend.com/emails")).trim();
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ from: from, to: [opts.to], subject: subject, text: text, html: html })
    });
  } catch (e) {
    console.warn("Email send error:", e && e.message ? e.message : e);
    return { ok: false, error: "send_failed" };
  }
  if (!res.ok) {
    let detail = "";
    try { detail = await res.text(); } catch (e) { detail = ""; }
    console.warn("Email provider error:", res.status, String(detail).slice(0, 200));
    return { ok: false, error: "send_failed", status: res.status };
  }
  return { ok: true };
}
