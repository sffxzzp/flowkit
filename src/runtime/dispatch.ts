import { randomUUID } from "node:crypto";
import type { Event, Workflow } from "../sdk/types.ts";
import { WorkflowQueue } from "./queue.ts";
import { execute, type RunOptions, type RunResult } from "./runner.ts";
import type { Store } from "./store.ts";

const queues = new Map<string, WorkflowQueue>();
let globalLimit = 0;
let globalRejected = 0;

export function newRunId(): string {
  return `run_${randomUUID().replace(/-/g, "")}`;
}

export function newEventId(prefix = "evt"): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function forgetQueue(env: string, workflow: string): void {
  queues.delete(`${env}:${workflow}`);
}

/** 0 (default) means no global cap; positive values reject new runs at admission. */
export function setGlobalRunLimit(limit: number): void {
  globalLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
}

export function globalQueueStats(): { limit: number; active: number; rejected: number } {
  let active = 0;
  for (const queue of queues.values()) active += queue.active;
  return { limit: globalLimit, active, rejected: globalRejected };
}

export function queueFor(env: string, workflow: Workflow): WorkflowQueue {
  const key = `${env}:${workflow.name}`;
  let queue = queues.get(key);
  if (!queue) {
    queue = new WorkflowQueue(workflow.concurrency ?? 1, workflow.maxQueue ?? 100);
    queues.set(key, queue);
  }
  queue.concurrency = Math.max(1, workflow.concurrency ?? 1);
  queue.maxQueue = Math.max(0, workflow.maxQueue ?? 100);
  return queue;
}

export function queueSnapshot(
  env: string,
  workflow: Workflow
): ReturnType<WorkflowQueue["snapshot"]> {
  return queueFor(env, workflow).snapshot();
}

export interface DispatchOptions extends RunOptions {
  /** The queued run row already exists (requeue after a restart). */
  existingRun?: boolean;
}

export interface DispatchResult {
  runId: string;
  done: Promise<RunResult>;
}

/**
 * Enqueue a run. The run row is written as `queued` immediately so a restart
 * can requeue it; `execute` flips it to running when a slot is free. Returns
 * null when the workflow queue or the global cap rejects the event.
 */
export function dispatch(
  store: Store,
  workflow: Workflow,
  event: Event,
  options: DispatchOptions
): DispatchResult | null {
  const env = options.env;
  const runId = options.runId ?? newRunId();
  const queue = queueFor(env, workflow);

  if (globalLimit > 0 && globalQueueStats().active >= globalLimit) {
    globalRejected += 1;
    store.saveEvent({ event, workflow: workflow.name, runId: null });
    return null;
  }
  if (!options.resume && !queue.canAccept()) {
    queue.reject();
    store.saveEvent({ event, workflow: workflow.name, runId: null });
    return null;
  }

  if (!options.resume && !options.existingRun) {
    store.createRun({
      id: runId,
      workflow: workflow.name,
      trigger: event.type,
      startedAt: new Date().toISOString(),
      event,
      status: "queued",
    });
  }

  const done = queue.enqueue(() =>
    execute(store, workflow, event, { ...options, env, runId, queued: !options.resume })
  );
  store.saveEvent({ event, workflow: workflow.name, runId });
  return { runId, done };
}
