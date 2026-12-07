import type { Dollar, Event, HttpResponse } from "../../sdk/types.ts";

export interface CodeRunInput {
  language: string;
  code?: string;
  file?: string;
  packages?: string[];
  env?: Record<string, string>;
  /** Pipedream-shaped steps object: { trigger: { event, context }, ...steps }. */
  steps: Record<string, unknown>;
  event: Event;
  runId: string;
  stepName: string;
  dollar: Dollar;
  responder: (res: HttpResponse) => void;
  log: (message: string, level?: "info" | "warn" | "error") => void;
  timeoutMs: number;
  cwd: string;
}

export interface CodeRunResult {
  exports: Record<string, unknown>;
  exit?: string;
}
