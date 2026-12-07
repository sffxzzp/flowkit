import type { Event, Workflow } from "../sdk/types.ts";
import { dispatch } from "./dispatch.ts";
import type { Store } from "./store.ts";

const MAX_RESUME_ATTEMPTS = 5;

export interface RecoveryResult {
  resumed: string[];
  requeued: string[];
  failed: string[];
  pending: Promise<unknown>[];
}

function parseEvent(raw: string | null): Event | null {
  try {
    return JSON.parse(raw ?? "null") as Event | null;
  } catch {
    return null;
  }
}

function fail(store: Store, runId: string, error: string): void {
  store.finishRun({
    id: runId,
    status: "failed",
    finishedAt: new Date().toISOString(),
    durationMs: 0,
    error,
  });
}

/**
 * Called on boot: any run still marked "running" belongs to a process that
 * died, because this process has not started one yet. Those runs are replayed
 * from their last checkpointed step. Runs left "queued" are dispatched again.
 */
export function recoverUnfinishedRuns(
  store: Store,
  workflows: Workflow[],
  log: (message: string) => void = console.log,
  options: { env: string; emit?: (name: string, payload: unknown) => string[] }
): RecoveryResult {
  const result: RecoveryResult = { resumed: [], requeued: [], failed: [], pending: [] };

  for (const run of store.listQueuedRuns()) {
    const workflow = workflows.find((candidate) => candidate.name === run.workflow);
    if (!workflow) {
      fail(store, run.id, "workflow no longer exists, cannot requeue");
      result.failed.push(run.id);
      continue;
    }
    const event = parseEvent(run.event);
    if (!event) {
      fail(store, run.id, "event payload missing, cannot requeue");
      result.failed.push(run.id);
      continue;
    }
    const queued = dispatch(store, workflow, event, {
      env: options.env,
      emit: options.emit,
      runId: run.id,
      existingRun: true,
    });
    if (!queued) {
      log(`[recovery] ${run.id}: queue full, leaving it queued for the next restart`);
      continue;
    }
    result.requeued.push(run.id);
    result.pending.push(queued.done);
    log(`[recovery] requeued ${run.id} (${run.workflow})`);
  }

  for (const run of store.listUnfinishedRuns()) {
    const workflow = workflows.find((candidate) => candidate.name === run.workflow);
    if (!workflow) {
      fail(store, run.id, "workflow no longer exists, cannot resume");
      result.failed.push(run.id);
      continue;
    }
    if ((run.attempts ?? 0) >= MAX_RESUME_ATTEMPTS) {
      fail(store, run.id, `gave up after ${MAX_RESUME_ATTEMPTS} resume attempts`);
      log(`[recovery] ${run.id}: giving up after ${MAX_RESUME_ATTEMPTS} attempts`);
      result.failed.push(run.id);
      continue;
    }
    const event = parseEvent(run.event);
    if (!event) {
      fail(store, run.id, "event payload missing, cannot resume");
      result.failed.push(run.id);
      continue;
    }
    const resumed = dispatch(store, workflow, event, {
      env: options.env,
      emit: options.emit,
      runId: run.id,
      resume: true,
    });
    if (!resumed) {
      log(`[recovery] ${run.id}: queue full, leaving it for the next restart`);
      continue;
    }
    result.resumed.push(run.id);
    result.pending.push(resumed.done);
    log(`[recovery] resuming ${run.id} (${run.workflow})`);
  }

  return result;
}
