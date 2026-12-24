import { collectSecretUsage } from "../../runtime/secret-usage.ts";
import type { RouteRequest } from "../context.ts";
import { parseMaybe, readJson, sendJson, type Router } from "../router.ts";

export function registerDataRoutes(router: Router<RouteRequest>): void {
  router.get("/api/data-stores", "/api/data-stores", ({ res, ctx }) => {
    sendJson(res, 200, ctx.runtime.store.listDataStores());
  });

  router.post("/api/data-stores", "/api/data-stores", async ({ req, res, ctx }) => {
    const body = await readJson(req);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) {
      sendJson(res, 400, { error: "store name must be letters, digits, . _ or -" });
      return;
    }
    ctx.runtime.store.createDataStore(name);
    sendJson(res, 200, ctx.runtime.store.listDataStores());
  });

  router.delete("/api/data-stores/{name}", /^\/api\/data-stores\/([^/]+)$/, ({ res, ctx }, [name]) => {
    ctx.runtime.store.deleteDataStore(name);
    sendJson(res, 200, { ok: true });
  });

  router.post("/api/data-stores/{name}/rename", /^\/api\/data-stores\/([^/]+)\/rename$/, async ({ req, res, ctx }, [from]) => {
    const body = await readJson(req);
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) {
      sendJson(res, 400, { error: "invalid store name" });
      return;
    }
    ctx.runtime.store.renameDataStore(from, name);
    sendJson(res, 200, ctx.runtime.store.listDataStores());
  });

  router.get("/api/kv/entry", "/api/kv/entry", ({ res, url, ctx }) => {
    const namespace = url.searchParams.get("namespace") ?? "";
    const key = url.searchParams.get("key") ?? "";
    if (!namespace || !key) {
      sendJson(res, 400, { error: "namespace and key are required" });
      return;
    }
    const entry = ctx.runtime.store.getKVEntry(namespace, key);
    if (!entry) {
      sendJson(res, 404, { error: "entry not found" });
      return;
    }
    sendJson(res, 200, {
      namespace: entry.namespace,
      key: entry.key,
      value: parseMaybe(entry.value),
      updatedAt: entry.updated_at,
      expiresAt: entry.expires_at ?? null,
    });
  });

  router.get("/api/kv", "/api/kv", ({ res, url, ctx }) => {
    const namespace = url.searchParams.get("namespace") ?? "";
    if (!namespace) {
      sendJson(res, 400, { error: "namespace is required" });
      return;
    }
    const query = url.searchParams.get("q") ?? "";
    const limit = Number(url.searchParams.get("limit") ?? 200);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const entries = ctx.runtime.store.searchKV(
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
        expiresAt: entry.expires_at ?? null,
      })),
      total: ctx.runtime.store.countKV(namespace, query),
    });
  });

  router.put("/api/kv", "/api/kv", async ({ req, res, ctx }) => {
    const body = await readJson(req);
    if (!body || typeof body.namespace !== "string" || typeof body.key !== "string") {
      sendJson(res, 400, { error: "namespace and key are required" });
      return;
    }
    let ttlMs: number | null | undefined;
    if (body.ttlMs === undefined) ttlMs = undefined;
    else if (body.ttlMs === null || body.ttlMs === "") ttlMs = null;
    else {
      ttlMs = Number(body.ttlMs);
      if (!Number.isFinite(ttlMs) || ttlMs < 0) {
        sendJson(res, 400, { error: "ttlMs must be a non-negative number" });
        return;
      }
    }
    ctx.runtime.store.setKV(body.namespace, body.key, body.value, { ttlMs });
    sendJson(res, 200, { ok: true });
  });

  router.delete("/api/kv", "/api/kv", ({ res, url, ctx }) => {
    const namespace = url.searchParams.get("namespace");
    const key = url.searchParams.get("key");
    if (!namespace || !key) {
      sendJson(res, 400, { error: "namespace and key are required" });
      return;
    }
    ctx.runtime.store.deleteKV(namespace, key);
    sendJson(res, 200, { ok: true });
  });

  router.post("/api/kv/import", "/api/kv/import", async ({ req, res, ctx }) => {
    const body = await readJson(req);
    if (!body || typeof body.namespace !== "string" || !body.entries) {
      sendJson(res, 400, { error: "namespace and entries are required" });
      return;
    }
    const entries = body.entries as Record<string, unknown>;
    let count = 0;
    ctx.runtime.store.transaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        ctx.runtime.store.setKV(body.namespace as string, key, value);
        count += 1;
      }
    });
    sendJson(res, 200, { ok: true, count });
  });

  router.get("/api/secrets", "/api/secrets", ({ res, ctx }) => {
    sendJson(res, 200, ctx.runtime.store.listSecrets());
  });

  router.get("/api/secrets/usage", "/api/secrets/usage", ({ res, ctx }) => {
    sendJson(res, 200, collectSecretUsage(ctx.runtime));
  });

  router.put("/api/secrets", "/api/secrets", async ({ req, res, ctx }) => {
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
    const isSecret = body?.isSecret === undefined ? true : Boolean(body.isSecret);
    ctx.runtime.store.setSecret(name, body.value, isSecret);
    sendJson(res, 200, { ok: true, name, isSecret });
  });

  router.delete("/api/secrets/{name}", /^\/api\/secrets\/([^/]+)$/, ({ res, ctx }, [name]) => {
    ctx.runtime.store.deleteSecret(name);
    sendJson(res, 200, { ok: true });
  });
}
