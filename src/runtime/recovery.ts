import type { Event, Workflow } from "../sdk/types.ts";
import { dispatch } from "./dispatch.ts";
import type { Store } from "./store.ts";

const MAX_RESUME_ATTEMPTS = 5;

export interface RecoveryResult {
  resumed: string[];
  failed: string[];
  pending: Promise<unknown>[];
}

/**
 * Called on boot: any run still marked "running" belongs to a process that
 * died, because this process has not started one yet. Those runs are replayed
 * from their last checkpointed step.
 */
export function recoverUnfinishedRuns(
  store: Store,
  workflows: Workflow[],
  log: (message: string) => void = console.log,
  options: {
    env?: string;
    emit?: (name: string, payload: unknown) => string[];
  } = {}
): RecoveryResult {
  const result: RecoveryResult = { resumed: [], failed: [], pending: [] };

  for (const run of store.listUnfinishedRuns()) {
    const workflow = workflows.find((candidate) => candidate.name === run.workflow);
    if (!workflow) {
      store.finishRun({
        id: run.id,
        status: "failed",
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: "workflow no longer exists, cannot resume",
      });
      result.failed.push(run.id);
      continue;
    }

    if ((run.attempts ?? 0) >= MAX_RESUME_ATTEMPTS) {
      store.finishRun({
        id: run.id,
        status: "failed",
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: `gave up after ${MAX_RESUME_ATTEMPTS} resume attempts`,
      });
      log(`[recovery] ${run.id}: giving up after ${MAX_RESUME_ATTEMPTS} attempts`);
      result.failed.push(run.id);
      continue;
    }

    let event: Event;
    try {
      event = JSON.parse(run.event ?? "null") as Event;
    } catch {
      event = null as unknown as Event;
    }
    if (!event) {
      store.finishRun({
        id: run.id,
        status: "failed",
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: "event payload missing, cannot resume",
      });
      result.failed.push(run.id);
      continue;
    }

    const queued = dispatch(store, workflow, event, {
      runId: run.id,
      resume: true,
      env: options.env,
      emit: options.emit,
    });
    if (!queued) {
      log(`[recovery] ${run.id}: queue full, leaving it for the next restart`);
      continue;
    }
    result.resumed.push(run.id);
    result.pending.push(queued.done);
    log(`[recovery] resuming ${run.id} (${run.workflow})`);
  }

  return result;
}
