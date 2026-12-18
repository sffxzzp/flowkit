import type { Event } from "../../sdk/types.ts";
import { newEventId } from "../../runtime/dispatch.ts";
import type { RouteRequest } from "../context.ts";
import { sendJson, type Router } from "../router.ts";

export function registerEventRoutes(router: Router<RouteRequest>): void {
  router.get("/api/events", "/api/events", ({ res, url, env }) => {
    const workflow = url.searchParams.get("workflow") ?? undefined;
    const trigger = url.searchParams.get("trigger") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    sendJson(res, 200, {
      events: env.store.listEvents({
        workflow,
        trigger,
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      }),
      total: env.store.countEvents({ workflow, trigger }),
    });
  });

  router.get("/api/events/{id}", /^\/api\/events\/([^/]+)$/, ({ res, env }, [id]) => {
    const event = env.store.getEvent(id);
    if (!event) {
      sendJson(res, 404, { error: "event not found" });
      return;
    }
    sendJson(res, 200, event);
  });

  router.post("/api/events/{id}/replay", /^\/api\/events\/([^/]+)\/replay$/, ({ res, env, ctx }, [id]) => {
    const stored = env.store.getEvent(id);
    if (!stored) {
      sendJson(res, 404, { error: "event not found" });
      return;
    }
    const workflow = ctx.findWorkflow(env, stored.workflow);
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
    const queued = ctx.enqueueRun(res, env, workflow, event);
    if (!queued) return;
    queued.done.catch(() => undefined);
    sendJson(res, 202, { runId: queued.runId });
  });
}
