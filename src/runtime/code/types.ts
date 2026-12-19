import type { Dollar, Event, HttpResponse, KVStore } from "../../sdk/types.ts";

export interface CodeRunInput {
  language: string;
  code?: string;
  file?: string;
  packages?: string[];
  /** Explicit step environment variables. */
  env?: Record<string, string>;
  /** Sanitized secrets (DB + safe process env) injected into step env. */
  secrets: Record<string, string>;
  /** Pipedream-shaped steps object: { trigger: { event, context }, ...steps }. */
  steps: Record<string, unknown>;
  event: Event;
  runId: string;
  stepName: string;
  dollar: Dollar;
  kv: KVStore;
  secretLookup: (name: string) => string;
  emit: (name: string, payload?: unknown) => string[];
  responder: (res: HttpResponse) => void;
  log: (message: string, level?: "info" | "warn" | "error") => void;
  timeoutMs: number;
  cwd: string;
  signal?: AbortSignal;
}

export interface CodeRunResult {
  exports: Record<string, unknown>;
  exit?: string;
}
