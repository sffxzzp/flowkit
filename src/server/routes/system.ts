import { createReadStream, existsSync, readFileSync, unlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import type { Event } from "../../sdk/types.ts";
import { globalQueueStats, newEventId, queueSnapshot } from "../../runtime/dispatch.ts";
import { DEFAULT_ENV, ENVIRONMENTS } from "../../runtime/environments.ts";
import { pruneEnvironment, retentionFor } from "../../runtime/maintenance.ts";
import { dataDir } from "../../runtime/paths.ts";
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

let pkgVersion = "0.2.0";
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
    sendJson(res, 200, {
      ok: true,
      workflows: ctx.envs.production.workflows.length,
      environments: ENVIRONMENTS.map((name) => ({
        name,
        workflows: ctx.envs[name].workflows.length,
        runs: ctx.envs[name].store.stats().runs,
        dbSizeBytes: ctx.envs[name].store.dbSizeBytes(),
      })),
      queues: globalQueueStats(),
      sseConnections: ctx.activeStreams.size,
    });
  });

  router.get("/metrics", "/metrics", ({ res, ctx }) => {
    const lines: string[] = [];
    for (const envName of ENVIRONMENTS) {
      const stats = ctx.envs[envName].store.stats();
      for (const [key, value] of Object.entries(stats)) {
        lines.push(`flowkit_${key}{env="${envName}"} ${value}`);
      }
      lines.push(`flowkit_db_bytes{env="${envName}"} ${ctx.envs[envName].store.dbSizeBytes()}`);
      for (const workflow of ctx.envs[envName].workflows) {
        const queue = queueSnapshot(envName, workflow);
        const labels = `env="${envName}",workflow="${workflow.name}"`;
        lines.push(`flowkit_queue_active{${labels}} ${queue.active}`);
        lines.push(`flowkit_queue_pending{${labels}} ${queue.pending}`);
        lines.push(`flowkit_queue_rejected{${labels}} ${queue.rejected}`);
        lines.push(`flowkit_queue_oldest_wait_ms{${labels}} ${queue.oldestWaitMs}`);
      }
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
          "Self-hosted automation runtime. Pass ?env=development|production on every API call.",
      },
      paths: Object.fromEntries(
        Object.entries(paths).map(([path, methods]) => [
          path,
          Object.fromEntries(methods.map((method) => [method, { responses: { "200": { description: "ok" } } }])),
        ])
      ),
    });
  });

  router.get("/api/environments", "/api/environments", ({ res, ctx }) => {
    sendJson(res, 200, {
      default: DEFAULT_ENV,
      environments: ENVIRONMENTS.map((name) => {
        const env = ctx.envs[name];
        const stats = env.store.stats();
        return {
          name,
          workflows: env.workflows.length,
          runs: stats.runs,
          running: stats.running,
          stores: env.store.listDataStores().length,
        };
      }),
    });
  });

  router.get("/api/queues", "/api/queues", ({ res, ctx }) => {
    sendJson(res, 200, {
      global: globalQueueStats(),
      queues: ENVIRONMENTS.flatMap((envName) =>
        ctx.envs[envName].workflows.map((workflow) => ({
          env: envName,
          workflow: workflow.name,
          ...queueSnapshot(envName, workflow),
        }))
      ),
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

  router.get("/api/settings", "/api/settings", ({ res, env }) => {
    const settings = env.store.listSettings();
    const retention = retentionFor(env);
    sendJson(res, 200, {
      error_webhook: settings.error_webhook ?? "",
      error_event: settings.error_event ?? "",
      alert_after_failures: settings.alert_after_failures ?? "1",
      retention_days: String(retention.retentionDays),
      max_runs_per_workflow: String(retention.maxRunsPerWorkflow),
      max_versions_per_workflow: String(retention.maxVersionsPerWorkflow),
      retention,
      dbSizeBytes: env.store.dbSizeBytes(),
    });
  });

  router.put("/api/settings", "/api/settings", async ({ req, res, env }) => {
    const body = await readJson(req);
    if (!body || typeof body !== "object") {
      sendJson(res, 400, { error: "body is required" });
      return;
    }
    try {
      for (const key of ["error_webhook", "error_event"]) {
        if (typeof body[key] === "string") env.store.setSetting(key, body[key] as string);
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
        env.store.setSetting(key, String(value));
      }
    } catch (err) {
      sendJson(res, 400, { error: errorMessage(err) });
      return;
    }
    sendJson(res, 200, { ok: true });
  });

  router.post("/api/maintenance/prune", "/api/maintenance/prune", ({ res, ctx }) => {
    const summaries = ENVIRONMENTS.map((envName) => pruneEnvironment(ctx.envs[envName]));
    sendJson(res, 200, { pruned: summaries });
  });

  router.get("/api/backup", "/api/backup", ({ res, env }) => {
    const temp = join(dataDir(), `backup-${env.name}-${Date.now()}.db`);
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
      env.store.db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
    } catch (err) {
      cleanup();
      throw err;
    }

    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="flowkit-${env.name}.db"`,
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
  const routeEnv = ctx.envs[route.env];
  if (route.method && route.method.toUpperCase() !== method) {
    sendJson(res, 405, { error: "method not allowed", expected: route.method });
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
    const secret =
      routeEnv.store.getSecrets()[route.trigger.secret] ?? process.env[route.trigger.secret];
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
    const existing = routeEnv.store.getIdempotentRun(route.workflow.name, key);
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

  const queued = ctx.enqueueRun(res, routeEnv, route.workflow, event);
  if (!queued) return;
  if (key) routeEnv.store.saveIdempotency(route.workflow.name, key, queued.runId);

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
    const isPlainBody =
      typeof response.body === "string" || Buffer.isBuffer(response.body);
    const wantsNonJson =
      (contentType && !contentType.includes("json")) || (isPlainBody && !contentType);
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

  sendJson(res, result.status === "succeeded" ? 200 : 500, {
    runId: result.id,
    status: result.status,
    error: result.error ?? null,
  });
}
