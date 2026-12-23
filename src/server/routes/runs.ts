import type { Event } from "../../sdk/types.ts";
import { runBus } from "../../runtime/bus.ts";
import { requestCancel } from "../../runtime/cancel.ts";
import { dispatch, newEventId } from "../../runtime/dispatch.ts";
import type { RouteRequest } from "../context.ts";
import { parseMaybe, sendJson, type Router } from "../router.ts";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "exited", "timed_out", "cancelled"]);

export function registerRunRoutes(router: Router<RouteRequest>): void {
  router.get("/api/runs", "/api/runs", ({ res, url, ctx }) => {
    const workflow = url.searchParams.get("workflow") ?? undefined;
    const status = url.searchParams.get("status") ?? undefined;
    const query = url.searchParams.get("q") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    sendJson(res, 200, {
      runs: ctx.runtime.store.searchRuns({
        workflow,
        status,
        query,
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
      total: ctx.runtime.store.countRuns({ workflow, status, query }),
    });
  });

  router.get("/api/runs/{id}/stream", /^\/api\/runs\/([^/]+)\/stream$/, ({ req, res, url, ctx }, [id]) => {
    const detail = ctx.runtime.store.getRun(id);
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
      for (const entry of ctx.runtime.store.logsAfter(id, lastLog)) {
        if (entry.id && entry.id > lastLog) {
          lastLog = entry.id;
          res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        }
      }
    };

    const unsubscribe = runBus.subscribe(id, (ev) => {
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
    const status = ctx.runtime.store.getRunStatus(id);
    if (status && TERMINAL_STATUSES.has(status)) {
      writeEnd(status);
    }
  });

  router.get("/api/runs/{id}", /^\/api\/runs\/([^/]+)$/, ({ res, ctx }, [id]) => {
    const { store } = ctx.runtime;
    const detail = store.getRun(id);
    if (!detail) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }
    const displayNameFor = (workflow: string): string | null =>
      store.getWorkflowMeta(workflow)?.displayName ?? null;
    const parentId = detail.run.parent_run_id ?? null;
    const parentDetail = parentId ? store.getRun(parentId) : undefined;
    const parentRun = parentDetail
      ? {
          id: parentDetail.run.id,
          workflow: parentDetail.run.workflow,
          displayName: displayNameFor(parentDetail.run.workflow),
          status: parentDetail.run.status,
          startedAt: parentDetail.run.started_at,
        }
      : null;
    const childRuns = store.listChildRuns(id).map((child) => ({
      id: child.id,
      workflow: child.workflow,
      displayName: displayNameFor(child.workflow),
      status: child.status,
      startedAt: child.started_at,
      durationMs: child.duration_ms,
    }));
    sendJson(res, 200, {
      run: detail.run,
      steps: detail.steps.map((step) => ({ ...step, data: parseMaybe(step.data) })),
      logs: detail.logs,
      parentRun,
      childRuns,
    });
  });

  router.post("/api/runs/{id}/cancel", /^\/api\/runs\/([^/]+)\/cancel$/, ({ res, ctx }, [id]) => {
    const status = ctx.runtime.store.getRunStatus(id);
    if (!status) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }
    if (status === "queued") {
      requestCancel(id);
      ctx.runtime.store.finishRun({
        id,
        status: "cancelled",
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: null,
      });
      runBus.emitStatus(id, "cancelled");
      sendJson(res, 200, { ok: true, status: "cancelled" });
      return;
    }
    if (status === "suspended") {
      ctx.runtime.store.deleteSuspension(id);
      ctx.runtime.store.finishRun({
        id,
        status: "cancelled",
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: null,
      });
      runBus.emitStatus(id, "cancelled");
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

  router.post("/api/runs/{id}/resume", /^\/api\/runs\/([^/]+)\/resume$/, ({ res, ctx }, [id]) => {
    const detail = ctx.runtime.store.getRun(id);
    if (!detail) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }
    if (detail.run.status !== "suspended") {
      sendJson(res, 409, { error: `run is not suspended (status: ${detail.run.status})` });
      return;
    }
    const suspension = ctx.runtime.store.getSuspension(id);
    if (!suspension) {
      sendJson(res, 409, { error: "suspended run has no delay checkpoint" });
      return;
    }
    const workflow = ctx.findWorkflow(suspension.workflow);
    if (!workflow) {
      sendJson(res, 404, { error: `workflow "${suspension.workflow}" no longer exists` });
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
    // Release the delay immediately. Marking the run running before dispatch
    // keeps the scheduler's 2s resume loop from picking the same run twice.
    ctx.runtime.store.setSuspension({ ...suspension, resumeAt: new Date().toISOString() });
    ctx.runtime.store.markRunRunning(id);
    const queued = dispatch(ctx.runtime.store, workflow, event, {
      runId: id,
      resume: true,
      emit: ctx.emitter,
    });
    if (!queued) {
      ctx.runtime.store.markRunSuspended(id);
      sendJson(res, 503, { error: "queue is full" });
      return;
    }
    queued.done.catch(() => undefined);
    sendJson(res, 202, { ok: true, runId: id, status: "running" });
  });

  router.post("/api/runs/{id}/replay", /^\/api\/runs\/([^/]+)\/replay$/, ({ res, ctx }, [id]) => {
    const detail = ctx.runtime.store.getRun(id);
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
    const workflow = ctx.findWorkflow(detail.run.workflow);
    if (!workflow) {
      sendJson(res, 404, { error: "workflow no longer exists" });
      return;
    }
    const replay: Event = { ...event, id: newEventId("evt_replay"), at: new Date().toISOString() };
    const queued = ctx.enqueueRun(res, workflow, replay);
    if (!queued) return;
    queued.done.catch(() => undefined);
    sendJson(res, 202, { runId: queued.runId });
  });
}
