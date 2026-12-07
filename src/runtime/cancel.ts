/**
 * Cooperative cancellation. A run is checked between steps and before each
 * retry; long-running child processes are not killed (they finish or hit their
 * own timeout), which is documented in the UI.
 */
const cancelled = new Set<string>();

export class CancelledError extends Error {
  constructor(message = "run cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

export function requestCancel(runId: string): void {
  cancelled.add(runId);
}

export function isCancelled(runId: string): boolean {
  return cancelled.has(runId);
}

export function clearCancel(runId: string): void {
  cancelled.delete(runId);
}
