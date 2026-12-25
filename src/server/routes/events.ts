import type { Event } from "../../sdk/types.ts";
import { newEventId } from "../../runtime/dispatch.ts";
import type { RouteRequest } from "../context.ts";
import { sendJson, type Router } from "../router.ts";

export function registerEventRoutes(router: Router<RouteRequest>): void {
  router.get("/api/events", "/api/events", ({ res, url, ctx }) => {
    const workflow = url.searchParams.get("workflow") ?? undefined;
    const trigger = url.searchParams.get("trigger") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    sendJson(res, 200, {
      events: ctx.runtime.store.listEvents({
        workflow,
        trigger,
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
      total: ctx.runtime.store.countEvents({ workflow, trigger }),
    });
  });

  router.get("/api/events/{id}", /^\/api\/events\/([^/]+)$/, ({ res, ctx }, [id]) => {
    const event = ctx.runtime.store.getEvent(id);
    if (!event) {
      sendJson(res, 404, { error: "event not found" });
      return;
    }
    sendJson(res, 200, event);
  });

  router.delete("/api/events/{id}", /^\/api\/events\/([^/]+)$/, ({ res, ctx }, [id]) => {
    if (!ctx.runtime.store.deleteEvent(id)) {
      sendJson(res, 404, { error: "event not found" });
      return;
    }
    sendJson(res, 200, { ok: true, id });
  });

  router.post("/api/events/{id}/replay", /^\/api\/events\/([^/]+)\/replay$/, ({ res, ctx }, [id]) => {
    const stored = ctx.runtime.store.getEvent(id);
    if (!stored) {
      sendJson(res, 404, { error: "event not found" });
      return;
    }
    const workflow = ctx.findWorkflow(stored.workflow);
    if (!workflow) {
      sendJson(res, 404, { error: "workflow no longer exists" });
      return;
    }
    const event: Event = {
      id: newEventId("evt_replay"),
      type: stored.trigger as Event["type"],
      at: new Date().toISOString(),
      payload: stored.payload,
      headers: stored.headers,
      query: stored.query,
      method: stored.method ?? undefined,
      path: stored.path ?? undefined,
      url: stored.url ?? undefined,
      name: stored.name ?? undefined,
    };
    const queued = ctx.enqueueRun(res, workflow, event);
    if (!queued) return;
    queued.done.catch(() => undefined);
    sendJson(res, 202, { runId: queued.runId });
  });
}
