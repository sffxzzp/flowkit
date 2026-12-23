import type { Event } from "../sdk/types.ts";
import { dispatch, newEventId } from "./dispatch.ts";
import type { Runtime } from "./runtime.ts";

/**
 * One emitter for the runtime. Enabled workflows listening on an event trigger
 * are queued; paused workflows are skipped. The emitter is passed to the
 * runner so code steps can call `$.emit()`.
 */
export function createEmitter(
  runtime: Runtime,
  log: (message: string) => void = console.log
): (name: string, payload: unknown, meta?: { parentRunId?: string }) => string[] {
  const emit = (name: string, payload: unknown, meta?: { parentRunId?: string }): string[] => {
    const ids: string[] = [];
    const at = new Date().toISOString();
    for (const workflow of runtime.workflows) {
      if (workflow.enabled === false) continue;
      const listening = workflow.triggers.some(
        (trigger) => trigger.type === "event" && trigger.name === name
      );
      if (!listening) continue;
      const event: Event = {
        id: newEventId(),
        type: "event",
        at,
        payload,
        headers: {},
        query: {},
        name,
      };
      const queued = dispatch(runtime.store, workflow, event, {
        emit,
        parentRunId: meta?.parentRunId ?? null,
      });
      if (queued) {
        queued.done.catch(() => undefined);
        ids.push(queued.runId);
      } else log(`[emit] ${workflow.name}: queue full for event "${name}"`);
    }
    return ids;
  };
  return emit;
}
