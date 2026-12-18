import type { RouteRequest } from "../context.ts";
import { parseMaybe, readJson, sendJson, type Router } from "../router.ts";

export function registerDataRoutes(router: Router<RouteRequest>): void {
  router.get("/api/data-stores", "/api/data-stores", ({ res, env }) => {
    sendJson(res, 200, env.store.listDataStores());
  });

  router.post("/api/data-stores", "/api/data-stores", async ({ req, res, env }) => {
    const body = await readJson(req);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) {
      sendJson(res, 400, { error: "store name must be letters, digits, . _ or -" });
      return;
    }
    env.store.createDataStore(name);
    sendJson(res, 200, env.store.listDataStores());
  });

  router.delete("/api/data-stores/{name}", /^\/api\/data-stores\/([^/]+)$/, ({ res, env }, [name]) => {
    env.store.deleteDataStore(name);
    sendJson(res, 200, { ok: true });
  });

  router.post("/api/data-stores/{name}/rename", /^\/api\/data-stores\/([^/]+)\/rename$/, async ({ req, res, env }, [from]) => {
    const body = await readJson(req);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) {
      sendJson(res, 400, { error: "invalid store name" });
      return;
    }
    env.store.renameDataStore(from, name);
    sendJson(res, 200, env.store.listDataStores());
  });

  router.get("/api/kv/entry", "/api/kv/entry", ({ res, url, env }) => {
    const namespace = url.searchParams.get("namespace") ?? "";
    const key = url.searchParams.get("key") ?? "";
    if (!namespace || !key) {
      sendJson(res, 400, { error: "namespace and key are required" });
      return;
    }
    const entry = env.store.getKVEntry(namespace, key);
    if (!entry) {
      sendJson(res, 404, { error: "entry not found" });
      return;
    }
    sendJson(res, 200, {
      namespace: entry.namespace,
      key: entry.key,
      value: parseMaybe(entry.value),
      updatedAt: entry.updated_at,
    });
  });

  router.get("/api/kv", "/api/kv", ({ res, url, env }) => {
    const namespace = url.searchParams.get("namespace") ?? "";
    if (!namespace) {
      sendJson(res, 400, { error: "namespace is required" });
      return;
    }
    const query = url.searchParams.get("q") ?? "";
    const limit = Number(url.searchParams.get("limit") ?? 200);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const entries = env.store.searchKV(
      namespace,
      query,
      Number.isFinite(limit) ? limit : 200,
      Number.isFinite(offset) ? offset : 0
    );
    sendJson(res, 200, {
      entries: entries.map((entry) => ({
        namespace: entry.namespace,
        key: entry.key,
        value: parseMaybe(entry.value),
        updatedAt: entry.updated_at,
      })),
      total: env.store.countKV(namespace, query),
    });
  });

  router.put("/api/kv", "/api/kv", async ({ req, res, env }) => {
    const body = await readJson(req);
    if (!body || typeof body.namespace !== "string" || typeof body.key !== "string") {
      sendJson(res, 400, { error: "namespace and key are required" });
      return;
    }
    env.store.setKV(body.namespace, body.key, body.value);
    sendJson(res, 200, { ok: true });
  });

  router.delete("/api/kv", "/api/kv", ({ res, url, env }) => {
    const namespace = url.searchParams.get("namespace");
    const key = url.searchParams.get("key");
    if (!namespace || !key) {
      sendJson(res, 400, { error: "namespace and key are required" });
      return;
    }
    env.store.deleteKV(namespace, key);
    sendJson(res, 200, { ok: true });
  });

  router.post("/api/kv/import", "/api/kv/import", async ({ req, res, env }) => {
    const body = await readJson(req);
    if (!body || typeof body.namespace !== "string" || !body.entries) {
      sendJson(res, 400, { error: "namespace and entries are required" });
      return;
    }
    const entries = body.entries as Record<string, unknown>;
    let count = 0;
    env.store.transaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        env.store.setKV(body.namespace as string, key, value);
        count += 1;
      }
    });
    sendJson(res, 200, { ok: true, count });
  });

  router.get("/api/secrets", "/api/secrets", ({ res, env }) => {
    sendJson(res, 200, env.store.listSecrets());
  });

  router.put("/api/secrets", "/api/secrets", async ({ req, res, env }) => {
    const body = await readJson(req);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      sendJson(res, 400, { error: "secret name must be letters, digits and underscores" });
      return;
    }
    if (name.startsWith("FLOWKIT_")) {
      sendJson(res, 400, { error: "secret names starting with FLOWKIT_ are reserved" });
      return;
    }
    if (typeof body?.value !== "string" || !body.value) {
      sendJson(res, 400, { error: "value is required" });
      return;
    }
    env.store.setSecret(name, body.value);
    sendJson(res, 200, { ok: true, name, env: env.name });
  });

  router.delete("/api/secrets/{name}", /^\/api\/secrets\/([^/]+)$/, ({ res, env }, [name]) => {
    env.store.deleteSecret(name);
    sendJson(res, 200, { ok: true });
  });
}
