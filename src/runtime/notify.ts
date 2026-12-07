import type { Event, Workflow } from "../sdk/types.ts";
import type { RunResult } from "./runner.ts";
import type { Store } from "./store.ts";

function streakKey(workflow: string): string {
  return `_fail:${workflow}`;
}

function failureStreak(store: Store, workflow: string): number {
  const raw = store.getSetting(streakKey(workflow));
  const value = Number(raw ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function resetFailureStreak(store: Store, workflow: string): void {
  if (store.getSetting(streakKey(workflow)) !== undefined) {
    store.setSetting(streakKey(workflow), "0");
  }
}

function alertThreshold(store: Store): number {
  const value = Number(store.getSetting("alert_after_failures") ?? 1);
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

/**
 * Best-effort failure notification. The URL is stored per environment under
 * Settings; failures to notify must never affect the run itself. Alerts are
 * suppressed until `alert_after_failures` consecutive failures (default 1).
 */
export async function notifyFailure(
  store: Store,
  workflow: Workflow,
  event: Event,
  result: RunResult
): Promise<void> {
  const streak = failureStreak(store, workflow.name) + 1;
  store.setSetting(streakKey(workflow.name), String(streak));
  if (streak < alertThreshold(store)) return;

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
        streak,
        event,
        at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.error(`[notify] ${workflow.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
