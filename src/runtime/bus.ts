import type { RunLog } from "./store/types.ts";

export type RunBusEvent =
  | { type: "log"; log: RunLog }
  | { type: "status"; status: string };

type Listener = (event: RunBusEvent) => void;

const listeners = new Map<string, Set<Listener>>();

function key(env: string, runId: string): string {
  return `${env}:${runId}`;
}

export const runBus = {
  emitLog(env: string, runId: string, log: RunLog): void {
    const set = listeners.get(key(env, runId));
    if (!set) return;
    for (const fn of set) fn({ type: "log", log });
  },

  emitStatus(env: string, runId: string, status: string): void {
    const set = listeners.get(key(env, runId));
    if (!set) return;
    for (const fn of set) fn({ type: "status", status });
  },

  subscribe(env: string, runId: string, fn: Listener): () => void {
    const k = key(env, runId);
    let set = listeners.get(k);
    if (!set) {
      set = new Set();
      listeners.set(k, set);
    }
    set.add(fn);
    return () => {
      const current = listeners.get(k);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) listeners.delete(k);
    };
  },
};
