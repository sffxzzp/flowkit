import type { Event } from "../sdk/types.ts";
import { dispatch, newEventId } from "./dispatch.ts";
import type { RuntimeEnv } from "./environments.ts";

/**
 * One emitter per environment. Workflows listening on an event trigger are
 * queued in the same environment; the emitter is passed to the runner so code
 * steps can call `$.emit()`.
 */
export function createEmitter(
  env: RuntimeEnv,
  log: (message: string) => void = console.log
): (name: string, payload: unknown) => string[] {
  const emit = (name: string, payload: unknown): string[] => {
    const ids: string[] = [];
    const at = new Date().toISOString();
    for (const workflow of env.workflows) {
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
      const queued = dispatch(env.store, workflow, event, { env: env.name, emit });
      if (queued) {
        queued.done.catch(() => undefined);
        ids.push(queued.runId);
      } else log(`[emit] ${workflow.name}: queue full for event "${name}"`);
    }
    return ids;
  };
  return emit;
}
