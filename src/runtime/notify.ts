import type { Event, Workflow } from "../sdk/types.ts";
import type { RunResult } from "./runner.ts";
import type { Store } from "./store.ts";

/**
 * Best-effort failure notification. The URL is stored per environment under
 * Settings; failures to notify must never affect the run itself.
 */
export async function notifyFailure(
  store: Store,
  workflow: Workflow,
  event: Event,
  result: RunResult
): Promise<void> {
  const url = store.getSetting("error_webhook");
  if (!url) return;
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: result.id,
        workflow: workflow.name,
        status: result.status,
        error: result.error ?? null,
        event,
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.error(`[notify] ${workflow.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
