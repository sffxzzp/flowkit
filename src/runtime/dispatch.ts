import { randomUUID } from "node:crypto";
import type { Event, Workflow } from "../sdk/types.ts";
import { WorkflowQueue } from "./queue.ts";
import { execute, type RunOptions, type RunResult } from "./runner.ts";
import type { Store } from "./store.ts";

const queues = new Map<string, WorkflowQueue>();

export function newRunId(): string {
  return `run_${randomUUID().replace(/-/g, "")}`;
}

export function newEventId(prefix = "evt"): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function forgetQueue(env: string, workflow: string): void {
  queues.delete(`${env}:${workflow}`);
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

export interface DispatchOptions extends RunOptions {
  /** Environment name; used to key queues. */
  env?: string;
}

export interface DispatchResult {
  runId: string;
  done: Promise<RunResult>;
}

/** Enqueue a run. Returns null when the workflow's queue is full. */
export function dispatch(
  store: Store,
  workflow: Workflow,
  event: Event,
  options: DispatchOptions = {}
): DispatchResult | null {
  const env = options.env ?? "development";
  const runId = options.runId ?? newRunId();
  const done = queueFor(env, workflow).enqueue(() =>
    execute(store, workflow, event, { ...options, runId })
  );
  if (!done) {
    // Keep the event for inspection even though it was dropped.
    store.saveEvent({ event, workflow: workflow.name, runId: null });
    return null;
  }
  store.saveEvent({ event, workflow: workflow.name, runId });
  return { runId, done };
}
