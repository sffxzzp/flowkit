import type { Event } from "../../sdk/types.ts";
import { runBus } from "../../runtime/bus.ts";
import { requestCancel } from "../../runtime/cancel.ts";
import { newEventId } from "../../runtime/dispatch.ts";
import type { RouteRequest } from "../context.ts";
import { parseMaybe, sendJson, type Router } from "../router.ts";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "exited", "timed_out", "cancelled"]);

export function registerRunRoutes(router: Router<RouteRequest>): void {
  router.get("/api/runs", "/api/runs", ({ res, url, env }) => {
    const workflow = url.searchParams.get("workflow") ?? undefined;
    const status = url.searchParams.get("status") ?? undefined;
    const query = url.searchParams.get("q") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    sendJson(res, 200, {
      runs: env.store.searchRuns({
        workflow,
        status,
        query,
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
      total: env.store.countRuns({ workflow, status, query }),
    });
  });

  router.get("/api/runs/{id}/stream", /^\/api\/runs\/([^/]+)\/stream$/, ({ req, res, url, env, ctx }, [id]) => {
    const detail = env.store.getRun(id);
    if (!detail) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });

    ctx.activeStreams.add(res);
    const after = Number(url.searchParams.get("after") ?? 0);
    let lastLog = Number.isFinite(after) && after > 0 ? after : 0;
    let closed = false;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      ctx.activeStreams.delete(res);
      clearInterval(heartbeat);
      unsubscribe();
    };

    const writeEnd = (status: string): void => {
      if (closed) return;
      res.write(`event: end\ndata: ${JSON.stringify({ status })}\n\n`);
      cleanup();
      res.end();
    };

    const flushBacklog = (): void => {
      for (const entry of env.store.logsAfter(id, lastLog)) {
        if (entry.id && entry.id > lastLog) {
          lastLog = entry.id;
          res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        }
      }
    };

    const unsubscribe = runBus.subscribe(env.name, id, (ev) => {
      if (closed) return;
      if (ev.type === "log") {
        if (ev.log.id && ev.log.id <= lastLog) return;
        if (ev.log.id) lastLog = ev.log.id;
        res.write(`event: log\ndata: ${JSON.stringify(ev.log)}\n\n`);
      } else if (ev.type === "status" && TERMINAL_STATUSES.has(ev.status)) {
        flushBacklog();
        writeEnd(ev.status);
      }
    });

    const heartbeat = setInterval(() => {
      if (!closed) res.write(": ping\n\n");
    }, 15_000);
    heartbeat.unref?.();

    req.on("close", cleanup);
    res.on("close", cleanup);

    flushBacklog();
    const status = env.store.getRunStatus(id);
    if (status && TERMINAL_STATUSES.has(status)) {
      writeEnd(status);
    }
  });

  router.get("/api/runs/{id}", /^\/api\/runs\/([^/]+)$/, ({ res, env }, [id]) => {
    const detail = env.store.getRun(id);
    if (!detail) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }
    sendJson(res, 200, {
      run: detail.run,
      steps: detail.steps.map((step) => ({ ...step, data: parseMaybe(step.data) })),
      logs: detail.logs,
    });
  });

  router.post("/api/runs/{id}/cancel", /^\/api\/runs\/([^/]+)\/cancel$/, ({ res, env }, [id]) => {
    const status = env.store.getRunStatus(id);
    if (!status) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }
    if (status === "queued") {
      requestCancel(id);
      env.store.finishRun({
        id,
        status: "cancelled",
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: null,
      });
      runBus.emitStatus(env.name, id, "cancelled");
      sendJson(res, 200, { ok: true, status: "cancelled" });
      return;
    }
    if (status === "suspended") {
      env.store.deleteSuspension(id);
      env.store.finishRun({
        id,
        status: "cancelled",
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: null,
      });
      runBus.emitStatus(env.name, id, "cancelled");
      sendJson(res, 200, { ok: true, status: "cancelled" });
      return;
    }
    if (status !== "running") {
      sendJson(res, 409, { error: `run is already ${status}` });
      return;
    }
    requestCancel(id);
    sendJson(res, 200, { ok: true, status: "cancelling" });
  });

  router.post("/api/runs/{id}/replay", /^\/api\/runs\/([^/]+)\/replay$/, ({ res, env, ctx }, [id]) => {
    const detail = env.store.getRun(id);
    if (!detail) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }
    let event: Event;
    try {
      event = JSON.parse(detail.run.event ?? "null") as Event;
    } catch {
      sendJson(res, 400, { error: "stored event is not valid JSON" });
      return;
    }
    if (!event) {
      sendJson(res, 400, { error: "run has no event" });
      return;
    }
    const workflow = ctx.findWorkflow(env, detail.run.workflow);
    if (!workflow) {
      sendJson(res, 404, { error: "workflow no longer exists" });
      return;
    }
    const replay: Event = { ...event, id: newEventId("evt_replay"), at: new Date().toISOString() };
    const queued = ctx.enqueueRun(res, env, workflow, replay);
    if (!queued) return;
    queued.done.catch(() => undefined);
    sendJson(res, 202, { runId: queued.runId });
  });
}
