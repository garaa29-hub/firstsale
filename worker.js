// FirstSale — Cloudflare Worker entry: shared API + static assets + D1 and R2 adapters.
import { handleRequest } from "./core/app.js";

function makeStore(env) {
  let ready = null;
  function ensure() {
    if (!ready) {
      ready = env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (tbl TEXT NOT NULL, id TEXT NOT NULL, owner TEXT, data TEXT NOT NULL, PRIMARY KEY (tbl, id))"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS kv_tbl_owner ON kv (tbl, owner)"),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS kv_owner ON kv (owner)")
      ]).catch(function (e) {
        ready = null;
        throw e;
      });
    }
    return ready;
  }
  return {
    async get(tbl, id) {
      await ensure();
      const row = await env.DB.prepare("SELECT owner, data FROM kv WHERE tbl = ? AND id = ?").bind(tbl, id).first();
      if (!row) return null;
      const doc = JSON.parse(row.data);
      doc._id = id;
      doc._owner = row.owner || "";
      return doc;
    },
    async put(tbl, id, owner, doc) {
      await ensure();
      const clean = Object.assign({}, doc);
      delete clean._id;
      delete clean._owner;
      await env.DB.prepare(
        "INSERT INTO kv (tbl, id, owner, data) VALUES (?, ?, ?, ?) ON CONFLICT(tbl, id) DO UPDATE SET owner = excluded.owner, data = excluded.data"
      ).bind(tbl, id, owner || "", JSON.stringify(clean)).run();
    },
    async list(tbl, owner) {
      await ensure();
      const res = owner
        ? await env.DB.prepare("SELECT id, owner, data FROM kv WHERE tbl = ? AND owner = ?").bind(tbl, owner).all()
        : await env.DB.prepare("SELECT id, owner, data FROM kv WHERE tbl = ?").bind(tbl).all();
      return ((res && res.results) || []).map(function (row) {
        const doc = JSON.parse(row.data);
        doc._id = row.id;
        doc._owner = row.owner || "";
        return doc;
      });
    },
    async del(tbl, id) {
      await ensure();
      await env.DB.prepare("DELETE FROM kv WHERE tbl = ? AND id = ?").bind(tbl, id).run();
    }
  };
}

function makeFiles(env) {
  return {
    async get(key) {
      if (!env.FILES) return null;
      const obj = await env.FILES.get(key);
      if (!obj) return null;
      return {
        bytes: new Uint8Array(await obj.arrayBuffer()),
        type: (obj.httpMetadata && obj.httpMetadata.contentType) || ""
      };
    },
    async put(key, bytes, type) {
      if (!env.FILES) throw new Error("File storage is not set up.");
      await env.FILES.put(key, bytes, { httpMetadata: { contentType: type } });
    },
    async del(key) {
      if (env.FILES) await env.FILES.delete(key);
    }
  };
}

export default {
  async fetch(request, env) {
    const result = await handleRequest({ env: env, store: makeStore(env), files: makeFiles(env), request: request });
    if (result) return result;
    return env.ASSETS.fetch(request);
  }
};
