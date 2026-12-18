import type { RunLog } from "./store/types.ts";

export type RunBusEvent =
  | { type: "log"; log: RunLog }
  | { type: "status"; status: string };

type Listener = (event: RunBusEvent) => void;

const listeners = new Map<string, Set<Listener>>();

function emitLog(runId: string, log: RunLog): void {
  const set = listeners.get(runId);
  if (!set) return;
  for (const fn of set) fn({ type: "log", log });
}

function emitStatus(runId: string, status: string): void {
  const set = listeners.get(runId);
  if (!set) return;
  for (const fn of set) fn({ type: "status", status });
}

function subscribe(runId: string, fn: Listener): () => void {
  let set = listeners.get(runId);
  if (!set) {
    set = new Set();
    listeners.set(runId, set);
  }
  set.add(fn);
  return () => {
    const current = listeners.get(runId);
    if (!current) return;
    current.delete(fn);
    if (current.size === 0) listeners.delete(runId);
  };
}

export const runBus = { emitLog, emitStatus, subscribe };
