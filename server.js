// FirstSale — local Node server: static files + shared API from core/app.js. No dependencies.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const ROOT = path.join(__dirname, "public");
/* Mark this runtime for the rate limiter. Node trusts the socket address unless TRUST_PROXY is set.
   TRUST_PROXY=1 means a trusted reverse proxy (for example nginx or Cloudflare) sets the client IP. */
const APP_ENV = Object.assign({}, process.env, { FIRSTSALE_RUNTIME: "node" });
const corePromise = import("./core/app.js");

/* Production needs a real LICENSE_SECRET. Outside production, a fixed local dev
   secret lets you start the app without setup. Never use the dev secret in production. */
const IS_PROD = process.env.NODE_ENV === "production";
if (IS_PROD && (!process.env.LICENSE_SECRET || process.env.LICENSE_SECRET.trim().length < 32)) {
  console.error("FirstSale cannot start: set LICENSE_SECRET (at least 32 characters) in production.");
  process.exit(1);
}
if (!IS_PROD && !process.env.LICENSE_SECRET) process.env.FIRSTSALE_DEV_SECRET = "1";
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function dbPath() {
  return process.env.FIRSTSALE_DATA_FILE || path.join(__dirname, "data", "db.json");
}

function uploadsDir() {
  return process.env.FIRSTSALE_UPLOADS_DIR || path.join(path.dirname(dbPath()), "uploads");
}

let cache = { path: "", db: null };
function loadDb() {
  const p = dbPath();
  if (cache.db && cache.path === p) return cache.db;
  let db = {};
  try {
    db = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    db = {};
  }
  if (!db || typeof db !== "object" || Array.isArray(db)) db = {};
  cache = { path: p, db: db };
  return db;
}

function saveDb(db) {
  const p = dbPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, p);
}

function makeStore() {
  return {
    async get(tbl, id) {
      const db = loadDb();
      const row = db[tbl] && db[tbl][id];
      if (!row) return null;
      const doc = JSON.parse(JSON.stringify(row.doc));
      doc._id = id;
      doc._owner = row.owner || "";
      return doc;
    },
    async put(tbl, id, owner, doc) {
      const db = loadDb();
      if (!db[tbl]) db[tbl] = {};
      const clean = Object.assign({}, doc);
      delete clean._id;
      delete clean._owner;
      db[tbl][id] = { owner: owner || "", doc: clean };
      saveDb(db);
    },
    async list(tbl, owner) {
      const db = loadDb();
      const table = db[tbl] || {};
      const out = [];
      for (const id of Object.keys(table)) {
        const row = table[id];
        if (owner && row.owner !== owner) continue;
        const doc = JSON.parse(JSON.stringify(row.doc));
        doc._id = id;
        doc._owner = row.owner || "";
        out.push(doc);
      }
      return out;
    },
    async del(tbl, id) {
      const db = loadDb();
      if (db[tbl] && db[tbl][id]) {
        delete db[tbl][id];
        saveDb(db);
      }
    },
    /* Atomic rate-limit hit: the read, update and save run with no await in between,
       so parallel requests on this single Node process cannot lose counts. */
    async incr(tbl, id, windowMs, now) {
      const db = loadDb();
      if (!db[tbl]) db[tbl] = {};
      const at = Number(now) || Date.now();
      const row = db[tbl][id];
      let count = 1;
      let resetAt = at + Number(windowMs);
      if (row && row.doc && Number(row.doc.resetAt) > at) {
        count = Number(row.doc.count || 0) + 1;
        resetAt = Number(row.doc.resetAt);
      }
      db[tbl][id] = { owner: "", doc: { count: count, resetAt: resetAt } };
      saveDb(db);
      return { count: count, resetAt: resetAt };
    }
  };
}

function makeFiles() {
  return {
    async get(key) {
      if (!/^[A-Za-z0-9_.-]+$/.test(key)) return null;
      const dir = path.resolve(uploadsDir());
      const file = path.resolve(dir, key);
      if (!file.startsWith(dir + path.sep)) return null;
      try {
        const bytes = new Uint8Array(fs.readFileSync(file));
        const ext = key.split(".").pop().toLowerCase();
        const type = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "";
        return { bytes: bytes, type: type };
      } catch (e) {
        return null;
      }
    },
    async put(key, bytes, type) {
      fs.mkdirSync(uploadsDir(), { recursive: true });
      fs.writeFileSync(path.join(uploadsDir(), key), Buffer.from(bytes));
    },
    async del(key) {
      try {
        fs.unlinkSync(path.join(uploadsDir(), key));
      } catch (e) {
        /* ignore */
      }
    }
  };
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function serveStatic(req, res, urlPath) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
    return res.end("Method not allowed");
  }
  if (urlPath === "/") urlPath = "/index.html";
  if (urlPath === "/privacy") urlPath = "/privacy.html";

  const file = path.resolve(ROOT, "." + path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ""));
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  fs.readFile(file, function (err, data) {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin"
    });
    res.end(req.method === "HEAD" ? undefined : data);
  });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async function (req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  } catch (e) {
    return sendJson(res, 400, { error: "Bad request." });
  }

  try {
    const { handleRequest } = await corePromise;
    const headers = new Headers();
    Object.keys(req.headers).forEach(function (k) {
      const v = req.headers[k];
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    });
    /* Always overwrite this header with the real socket address so a client cannot spoof its IP. */
    headers.set("x-firstsale-remote-addr", (req.socket && req.socket.remoteAddress) || "");
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await readBody(req) : undefined;
    const request = new Request("http://" + (req.headers.host || "localhost:" + PORT) + req.url, {
      method: req.method,
      headers: headers,
      body: body
    });
    const out = await handleRequest({ env: APP_ENV, store: makeStore(), files: makeFiles(), request: request });
    if (!out) return serveStatic(req, res, urlPath);
    const outHeaders = {};
    out.headers.forEach(function (v, k) {
      outHeaders[k] = v;
    });
    res.writeHead(out.status, outHeaders);
    res.end(req.method === "HEAD" ? undefined : Buffer.from(await out.arrayBuffer()));
  } catch (err) {
    if (err && err.message === "body_too_large") {
      sendJson(res, 413, { error: "Request is too large." });
      return;
    }
    console.error("Server error:", err && (err.stack || err.message || err));
    sendJson(res, 500, { error: "Server error. Try again." });
  }
});

server.listen(PORT, "0.0.0.0", function () {
  console.log("FirstSale is running on http://localhost:" + PORT);
  console.log("AI: " + (process.env.AI_API_KEY ? "connected" : "not set (add AI_API_KEY)") + " · Stripe: " + (process.env.STRIPE_SECRET_KEY ? "keys found" : "not set"));
});
