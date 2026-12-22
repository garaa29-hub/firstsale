/* FirstSale chat widget. Embed with: <script src="https://your-app/widget.js" data-key="ag_..." defer></script> */
(function () {
  var script = document.currentScript || document.querySelector('script[data-key]');
  if (!script) return;
  var key = script.getAttribute("data-key");
  if (!key) return;
  var base;
  try {
    base = new URL(script.src).origin;
  } catch (e) {
    return;
  }
  var lang = (document.documentElement.lang || navigator.language || "en").toLowerCase().indexOf("es") === 0 ? "es" : "en";
  var T = {
    en: { title: "Chat with us", open: "Open chat", send: "Send", placeholder: "Type your message…", hello: "Hi! Ask me about our products.", consent: "I agree that my messages and contact details are used to answer my request." },
    es: { title: "Habla con nosotros", open: "Abrir chat", send: "Enviar", placeholder: "Escribe tu mensaje…", hello: "¡Hola! Pregúntame por nuestros productos.", consent: "Acepto que mis mensajes y datos de contacto se usen para responder a mi solicitud." }
  };
  var tx = T[lang];

  var sessionId = "";
  try {
    sessionId = localStorage.getItem("fs_widget_session") || "";
    if (!sessionId) {
      sessionId = "w" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem("fs_widget_session", sessionId);
    }
  } catch (e) {
    sessionId = "w" + Math.random().toString(36).slice(2);
  }

  var css = document.createElement("style");
  css.textContent =
    "#fsWidgetBtn{position:fixed;right:18px;bottom:18px;z-index:2147483000;width:56px;height:56px;border:0;border-radius:50%;background:#0f7a4b;color:#fff;font-size:24px;cursor:pointer;box-shadow:0 10px 26px rgba(0,0,0,.22)}" +
    "#fsWidgetPanel{position:fixed;right:18px;bottom:84px;z-index:2147483000;display:none;flex-direction:column;width:min(360px,calc(100vw - 24px));height:min(480px,calc(100vh - 120px));background:#fff;border:1px solid #e3e0d6;border-radius:16px;box-shadow:0 18px 50px rgba(0,0,0,.22);overflow:hidden;font-family:Inter,'Segoe UI',system-ui,Arial,sans-serif}" +
    "#fsWidgetPanel.open{display:flex}" +
    "#fsWidgetHead{padding:12px 14px;background:#0f7a4b;color:#fff;font-weight:700;font-size:14px}" +
    "#fsWidgetMsgs{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#f7f6f1}" +
    ".fsMsg{max-width:85%;padding:8px 11px;border-radius:12px;font-size:13.5px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}" +
    ".fsMsg.user{align-self:flex-end;background:#0f7a4b;color:#fff;border-bottom-right-radius:4px}" +
    ".fsMsg.bot{align-self:flex-start;background:#fff;border:1px solid #e3e0d6;color:#15231c;border-bottom-left-radius:4px}" +
    "#fsWidgetForm{display:flex;gap:6px;padding:10px;border-top:1px solid #e3e0d6;background:#fff}" +
    "#fsWidgetInput{flex:1;min-width:0;padding:9px 11px;border:1px solid #e3e0d6;border-radius:10px;font:inherit;font-size:14px}" +
    "#fsWidgetSend{padding:9px 13px;border:0;border-radius:10px;background:#0f7a4b;color:#fff;font:inherit;font-weight:700;font-size:13px;cursor:pointer}" +
    "#fsWidgetSend:disabled{opacity:.5;cursor:not-allowed}" +
    "#fsWidgetConsentRow{display:flex;gap:6px;align-items:flex-start;padding:8px 12px 0;background:#fff;font-size:11px;line-height:1.35;color:#5f6f66}" +
    "#fsWidgetConsentRow input{margin-top:2px}";
  document.head.appendChild(css);

  var btn = document.createElement("button");
  btn.id = "fsWidgetBtn";
  btn.type = "button";
  btn.setAttribute("aria-label", tx.open);
  btn.textContent = "💬";
  var panel = document.createElement("div");
  panel.id = "fsWidgetPanel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", tx.title);
  var head = document.createElement("div");
  head.id = "fsWidgetHead";
  head.textContent = tx.title;
  var msgs = document.createElement("div");
  msgs.id = "fsWidgetMsgs";
  var form = document.createElement("form");
  form.id = "fsWidgetForm";
  var input = document.createElement("input");
  input.id = "fsWidgetInput";
  input.type = "text";
  input.maxLength = 1500;
  input.placeholder = tx.placeholder;
  input.autocomplete = "off";
  var send = document.createElement("button");
  send.id = "fsWidgetSend";
  send.type = "submit";
  send.textContent = tx.send;
  form.appendChild(input);
  form.appendChild(send);
  var consentRow = document.createElement("label");
  consentRow.id = "fsWidgetConsentRow";
  var consentBox = document.createElement("input");
  consentBox.type = "checkbox";
  var consentTxt = document.createElement("span");
  consentTxt.textContent = tx.consent;
  consentRow.appendChild(consentBox);
  consentRow.appendChild(consentTxt);
  send.disabled = true;
  consentBox.addEventListener("change", function () {
    send.disabled = !consentBox.checked;
  });
  panel.appendChild(head);
  panel.appendChild(msgs);
  panel.appendChild(consentRow);
  panel.appendChild(form);
  document.body.appendChild(btn);
  document.body.appendChild(panel);

  var started = false;
  function addMsg(text, who) {
    var el = document.createElement("div");
    el.className = "fsMsg " + who;
    el.textContent = text;
    msgs.appendChild(el);
    msgs.scrollTop = msgs.scrollHeight;
  }
  btn.addEventListener("click", function () {
    panel.classList.toggle("open");
    if (panel.classList.contains("open")) {
      if (!started) {
        started = true;
        addMsg(tx.hello, "bot");
      }
      input.focus();
    }
  });
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    if (!consentBox.checked) return;
    input.value = "";
    addMsg(text, "user");
    fetch(base + "/api/public/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: key, sessionId: sessionId, message: text, lang: lang, consent: consentBox.checked === true })
    })
      .then(function (r) {
        return r.json().then(function (d) {
          return { ok: r.ok, d: d };
        });
      })
      .then(function (x) {
        addMsg((x.d && x.d.reply) || (lang === "es" ? "El asistente no está disponible ahora." : "The assistant is not available right now."), "bot");
      })
      .catch(function () {
        addMsg(lang === "es" ? "No se pudo enviar el mensaje. Inténtalo de nuevo." : "Could not send the message. Try again.", "bot");
      });
  });
})();
