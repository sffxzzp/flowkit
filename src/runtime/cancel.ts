/**
 * Run cancellation with immediate AbortSignal propagation to running child
 * processes and cooperative checks between steps/retries.
 */
const cancelled = new Set<string>();
const controllers = new Map<string, AbortController>();

export class CancelledError extends Error {
  constructor(message = "run cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

export function registerRunController(runId: string): AbortSignal {
  const existing = controllers.get(runId);
  if (existing) return existing.signal;
  const controller = new AbortController();
  controllers.set(runId, controller);
  if (cancelled.has(runId)) controller.abort();
  return controller.signal;
}

export function requestCancel(runId: string): void {
  cancelled.add(runId);
  const controller = controllers.get(runId);
  if (controller && !controller.signal.aborted) {
    controller.abort();
  }
}

/**
 * Abort running child processes and HTTP requests without marking the run as
 * manually cancelled (used for workflow timeouts).
 */
export function abortRun(runId: string): void {
  const controller = controllers.get(runId);
  if (controller && !controller.signal.aborted) {
    controller.abort();
  }
}

export function isCancelled(runId: string): boolean {
  return cancelled.has(runId);
}

export function clearCancel(runId: string): void {
  cancelled.delete(runId);
  controllers.delete(runId);
}
