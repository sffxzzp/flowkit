import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync, unlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import type { Event } from "../../sdk/types.ts";
import { createLocalMcpBackend } from "../../mcp/local.ts";
import { handleMcpMessage, type JsonRpcResponse } from "../../mcp/server.ts";
import { globalQueueStats, newEventId, queueSnapshot } from "../../runtime/dispatch.ts";
import { buildDashboard, isDashboardDays } from "../../runtime/insights.ts";
import { pruneRuntime, retentionFor } from "../../runtime/maintenance.ts";
import { sendTestWebhook } from "../../runtime/notify.ts";
import { dataDir } from "../../runtime/paths.ts";
import { detectRuntimes } from "../../runtime/runtimes.ts";
import { cronNextRuns } from "../../runtime/scheduler.ts";
import { verifyWebhookSignature } from "../auth.ts";
import type { RouteRequest, ServerContext, WebhookRoute } from "../context.ts";
import {
  errorMessage,
  flattenHeaders,
  idempotencyKey,
  parseBody,
  readBody,
  readJson,
  sendJson,
  type Router,
} from "../router.ts";

let pkgVersion = "0.3.0";
try {
  const pkg = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "..", "..", "..", "package.json"), "utf8")
  ) as { version?: string };
  if (pkg.version) pkgVersion = pkg.version;
} catch {
  // fallback
}

export function registerSystemRoutes(router: Router<RouteRequest>): void {
  router.get("/api/health", "/api/health", ({ res, ctx }) => {
    const { store, workflows } = ctx.runtime;
    const stats = store.stats();
    sendJson(res, 200, {
      ok: true,
      workflows: workflows.length,
      activeWorkflows: workflows.filter((workflow) => workflow.enabled !== false).length,
      runs: stats.runs,
      running: stats.running,
      dbSizeBytes: store.dbSizeBytes(),
      queues: globalQueueStats(),
      sseConnections: ctx.activeStreams.size,
      runtimes: detectRuntimes(),
    });
  });

  router.post("/api/mcp", "/api/mcp", async ({ req, res, ctx }) => {
    let body: unknown;
    try {
      const raw = await readBody(req);
      body = raw.trim() ? (JSON.parse(raw) as unknown) : null;
    } catch {
      // JSON.parse failures and oversized/invalid bodies share the same shape.
      sendJson(res, 400, { error: "invalid JSON body" });
      return;
    }
    const backend = createLocalMcpBackend(ctx.runtime, {
      reload: ctx.reload,
      emit: ctx.emitter,
      actor: ctx.actor,
    });
    const emptyAccepted = (): void => {
      res.writeHead(202, { "cache-control": "no-store" });
      res.end();
    };
    if (Array.isArray(body)) {
      if (body.length === 0) {
        sendJson(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        return;
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of body) {
        const response = await handleMcpMessage(backend, item);
        if (response) responses.push(response);
      }
      if (responses.length === 0) emptyAccepted();
      else sendJson(res, 200, responses);
      return;
    }
    const response = await handleMcpMessage(backend, body);
    if (!response) emptyAccepted();
    else sendJson(res, 200, response);
  });

  router.get("/api/dashboard", "/api/dashboard", ({ res, url, ctx }) => {
    const raw = url.searchParams.get("days");
    let days = 7;
    if (raw !== null && raw !== "") {
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || !isDashboardDays(parsed)) {
        sendJson(res, 400, { error: "days must be 1, 7, 14 or 30" });
        return;
      }
      days = parsed;
    }
    sendJson(res, 200, buildDashboard(ctx.runtime, days));
  });

  router.get("/api/session", "/api/session", ({ res, ctx }) => {
    sendJson(res, 200, {
      authEnabled: Boolean(ctx.authEnabled),
      actor: ctx.actor,
    });
  });

  router.get("/metrics", "/metrics", ({ res, ctx }) => {
    const { store, workflows } = ctx.runtime;
    const lines: string[] = [];
    const stats = store.stats();
    for (const [key, value] of Object.entries(stats)) {
      lines.push(`flowkit_${key} ${value}`);
    }
    lines.push(`flowkit_db_bytes ${store.dbSizeBytes()}`);
    for (const workflow of workflows) {
      const queue = queueSnapshot(workflow);
      const label = `workflow="${workflow.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      lines.push(`flowkit_queue_active{${label}} ${queue.active}`);
      lines.push(`flowkit_queue_pending{${label}} ${queue.pending}`);
      lines.push(`flowkit_queue_rejected{${label}} ${queue.rejected}`);
      lines.push(`flowkit_queue_oldest_wait_ms{${label}} ${queue.oldestWaitMs}`);
    }
    const global = globalQueueStats();
    lines.push(`flowkit_global_active ${global.active}`);
    lines.push(`flowkit_global_pending ${global.pending}`);
    lines.push(`flowkit_global_rejected ${global.rejected}`);
    lines.push(`flowkit_global_limit ${global.limit}`);
    lines.push(`flowkit_sse_connections ${ctx.activeStreams.size}`);
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
    res.end(`${lines.join("\n")}\n`);
  });

  router.get("/api/openapi.json", "/api/openapi.json", ({ res }) => {
    const paths = router.openApiPaths();
    sendJson(res, 200, {
      openapi: "3.1.0",
      info: {
        title: "flowkit",
        version: pkgVersion,
        description:
          "Self-hosted automation runtime. Edits apply immediately; use snapshots and rollback for history.",
      },
      paths: Object.fromEntries(
        Object.entries(paths).map(([path, methods]) => [
          path,
          Object.fromEntries(methods.map((method) => [method, { responses: { "200": { description: "ok" } } }])),
        ])
      ),
    });
  });

  router.get("/api/queues", "/api/queues", ({ res, ctx }) => {
    sendJson(res, 200, {
      global: globalQueueStats(),
      queues: ctx.runtime.workflows.map((workflow) => ({
        workflow: workflow.name,
        ...queueSnapshot(workflow),
      })),
    });
  });

  router.post("/api/triggers/preview", "/api/triggers/preview", async ({ req, res }) => {
    const body = await readJson(req);
    const schedule = typeof body?.schedule === "string" ? body.schedule.trim() : "";
    const timezone =
      typeof body?.timezone === "string" && body.timezone.trim() ? body.timezone.trim() : undefined;
    const count = Number(body?.count ?? 5);
    if (!schedule) {
      sendJson(res, 400, { error: "schedule is required" });
      return;
    }
    try {
      const next = cronNextRuns(schedule, timezone, Number.isFinite(count) ? count : 5).map((date) =>
        date.toISOString()
      );
      sendJson(res, 200, { next });
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
    }
  });

  router.get("/api/settings", "/api/settings", ({ res, ctx }) => {
    const { store } = ctx.runtime;
    const settings = store.listSettings();
    const retention = retentionFor(ctx.runtime);
    sendJson(res, 200, {
      error_webhook: settings.error_webhook ?? "",
      error_event: settings.error_event ?? "",
      alert_after_failures: settings.alert_after_failures ?? "1",
      retention_days: String(retention.retentionDays),
      max_runs_per_workflow: String(retention.maxRunsPerWorkflow),
      max_versions_per_workflow: String(retention.maxVersionsPerWorkflow),
      retention,
      dbSizeBytes: store.dbSizeBytes(),
    });
  });

  router.put("/api/settings", "/api/settings", async ({ req, res, ctx }) => {
    const body = await readJson(req);
    if (!body || typeof body !== "object") {
      sendJson(res, 400, { error: "body is required" });
      return;
    }
    const { store } = ctx.runtime;
    try {
      for (const key of ["error_webhook", "error_event"]) {
        if (typeof body[key] === "string") store.setSetting(key, body[key] as string);
      }
      for (const [key, min] of [
        ["alert_after_failures", 1],
        ["retention_days", 0],
        ["max_runs_per_workflow", 1],
        ["max_versions_per_workflow", 1],
      ] as const) {
        if (body[key] === undefined) continue;
        const value = Number(body[key]);
        if (!Number.isInteger(value) || value < min) {
          throw new Error(`${key} must be an integer >= ${min}`);
        }
        store.setSetting(key, String(value));
      }
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    sendJson(res, 200, { ok: true });
  });

  router.post("/api/settings/test-webhook", "/api/settings/test-webhook", async ({ req, res, ctx }) => {
    const body = await readJson(req).catch(() => null);
    const provided = body && typeof body.url === "string" ? body.url.trim() : "";
    const url = provided || (ctx.runtime.store.getSetting("error_webhook") ?? "").trim();
    if (!url) {
      sendJson(res, 200, { ok: false, status: 0, error: "webhook URL is empty" });
      return;
    }
    const result = await sendTestWebhook(url);
    if (result.ok) {
      sendJson(res, 200, { ok: true, status: result.status });
    } else {
      sendJson(res, 200, {
        ok: false,
        status: result.status,
        error: result.body || `HTTP ${result.status}`,
      });
    }
  });

  router.post("/api/maintenance/prune", "/api/maintenance/prune", ({ res, ctx }) => {
    sendJson(res, 200, { pruned: pruneRuntime(ctx.runtime) });
  });

  router.post("/api/maintenance/vacuum", "/api/maintenance/vacuum", ({ res, ctx }) => {
    sendJson(res, 200, ctx.runtime.store.vacuum());
  });

  router.get("/api/backup", "/api/backup", ({ res, ctx }) => {
    const temp = join(dataDir(), `backup-${Date.now()}-${randomUUID().slice(0, 8)}.db`);
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (existsSync(temp)) {
        try {
          unlinkSync(temp);
        } catch {
          // ignore
        }
      }
    };

    try {
      ctx.runtime.store.db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
    } catch (err) {
      cleanup();
      throw err;
    }

    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="flowkit.db"',
      "cache-control": "no-store",
    });

    const stream = createReadStream(temp);
    stream.on("error", () => {
      cleanup();
      if (!res.writableEnded) res.end();
    });
    res.on("close", cleanup);
    res.on("finish", cleanup);
    stream.pipe(res);
  });
}

export async function handleWebhookRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  route: WebhookRoute,
  ctx: ServerContext
): Promise<void> {
  const { store } = ctx.runtime;
  if (route.method && route.method.toUpperCase() !== method) {
    sendJson(res, 405, { error: "method not allowed", expected: route.method });
    return;
  }
  if (route.workflow.enabled === false) {
    sendJson(res, 503, { error: "workflow is paused" });
    return;
  }

  let raw: string;
  try {
    raw = await readBody(req);
  } catch (err) {
    sendJson(res, 413, { error: errorMessage(err) });
    return;
  }

  if (route.trigger.type === "webhook" && route.trigger.secret) {
    const secret = store.getSecrets()[route.trigger.secret] ?? process.env[route.trigger.secret];
    const signatureHeader = req.headers["x-flowkit-signature"] ?? req.headers["x-hub-signature-256"];
    const signature = typeof signatureHeader === "string" ? signatureHeader : undefined;
    if (!secret || !verifyWebhookSignature(secret, raw, signature)) {
      sendJson(res, 401, { error: "invalid webhook signature" });
      return;
    }
  }

  const parsedPayload = parseBody(raw, req.headers["content-type"]);
  const bodyObj =
    parsedPayload !== null && typeof parsedPayload === "object" && !Array.isArray(parsedPayload)
      ? (parsedPayload as Record<string, unknown>)
      : null;

  const key = idempotencyKey(req.headers, bodyObj);
  if (key) {
    const existing = store.getIdempotentRun(route.workflow.name, key);
    if (existing) {
      sendJson(res, 202, { accepted: true, runId: existing, deduplicated: true });
      return;
    }
  }

  const forwardedProto = req.headers["x-forwarded-proto"];
  const protocol =
    (typeof forwardedProto === "string" ? forwardedProto.split(",")[0].trim() : "") === "https" ||
    ("encrypted" in req.socket && Boolean(req.socket.encrypted))
      ? "https"
      : "http";
  const forwardedHost = req.headers["x-forwarded-host"];
  const host =
    (typeof forwardedHost === "string" ? forwardedHost.split(",")[0].trim() : "") ||
    req.headers.host ||
    "localhost";

  const event: Event = {
    id: newEventId(),
    type: "webhook",
    at: new Date().toISOString(),
    payload: parsedPayload,
    headers: flattenHeaders(req),
    query: Object.fromEntries(url.searchParams),
    method,
    path: url.pathname,
    url: `${protocol}://${host}${url.pathname}${url.search}`,
  };

  const queued = ctx.enqueueRun(res, route.workflow, event);
  if (!queued) return;
  if (key) store.saveIdempotency(route.workflow.name, key, queued.runId);

  if (!route.workflow.syncResponse) {
    queued.done.catch(() => undefined);
    sendJson(res, 202, { accepted: true, runId: queued.runId });
    return;
  }

  const result = await queued.done;
  if (result.status === "suspended") {
    sendJson(res, 202, { runId: result.id, status: "suspended" });
    return;
  }

  const response = result.response;
  if (response) {
    const headers: Record<string, string> = {};
    let contentType = "";
    if (response.headers) {
      for (const [k, v] of Object.entries(response.headers)) {
        headers[k] = v;
        if (k.toLowerCase() === "content-type") contentType = v.toLowerCase();
      }
    }
    const isPlainBody = typeof response.body === "string" || Buffer.isBuffer(response.body);
    const wantsNonJson = (contentType && !contentType.includes("json")) || (isPlainBody && !contentType);
    if (wantsNonJson && isPlainBody) {
      res.writeHead(response.status ?? 200, {
        "content-type": headers["content-type"] ?? headers["Content-Type"] ?? "text/plain; charset=utf-8",
        "cache-control": "no-store",
        ...headers,
      });
      res.end(response.body as string | Buffer);
      return;
    }
    sendJson(res, response.status ?? 200, response.body ?? null, headers);
    return;
  }

  const ok = result.status === "succeeded" || result.status === "exited";
  sendJson(res, ok ? 200 : 500, {
    runId: result.id,
    status: result.status,
    error: result.error ?? null,
  });
}
