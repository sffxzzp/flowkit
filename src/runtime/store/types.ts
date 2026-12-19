import type { Trigger, WorkflowStepKind } from "../../sdk/types.ts";

export interface RunRecord {
  id: string;
  workflow: string;
  trigger: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  event: string | null;
  error: string | null;
  attempts: number;
}

export interface RunLog {
  id?: number;
  ts: string;
  step: string | null;
  level: string;
  message: string;
}

export interface StepRecord {
  step: string;
  status: string;
  duration_ms: number | null;
  data: string | null;
  error: string | null;
  language: string | null;
  source: string | null;
}

export interface WorkflowStepRow {
  workflow: string;
  name: string;
  kind: string;
  language: string;
  code: string;
  delay_ms: number | null;
  packages: string | null;
  env: string | null;
  retries: number | null;
  timeout_ms: number | null;
  condition: string | null;
  continue_on_error: number;
  position: number;
  updated_at: string;
}

export interface KVEntry {
  namespace: string;
  key: string;
  value: string;
  updated_at: string;
}

export interface DataStoreInfo {
  name: string;
  count: number;
  updatedAt: string;
}

export interface WorkflowMeta {
  workflow: string;
  displayName?: string | null;
  category?: string | null;
  description: string | null;
  triggers: Trigger[];
  timeoutMs: number | null;
  retries?: number | null;
  concurrency: number | null;
  maxQueue: number | null;
  syncResponse: boolean | null;
  /** Triggers are active only when enabled is true. */
  enabled: boolean;
  /** Active snapshot version (stored in the deployed_version column). */
  activeVersion: number | null;
  source?: string | null;
  updatedAt: string;
  /** Snapshot audit fields, stored with each version snapshot. */
  note?: string | null;
  actor?: string | null;
  createdAt?: string | null;
}

export interface StoredEvent {
  id: string;
  workflow: string;
  trigger: string;
  name: string | null;
  at: string;
  method: string | null;
  path: string | null;
  url: string | null;
  headers: Record<string, string>;
  query: Record<string, string>;
  payload: unknown;
  runId: string | null;
}

export interface WorkflowVersionSummary {
  version: number;
  createdAt: string;
  stepCount: number;
  description: string | null;
  active: boolean;
  note: string | null;
  actor: string | null;
}

export interface WorkflowVersion {
  workflow: string;
  version: number;
  steps: StoredStep[];
  meta: WorkflowMeta;
  createdAt: string;
}

export interface StoredStep {
  name: string;
  kind?: WorkflowStepKind;
  language: string;
  code: string;
  delayMs?: number | null;
  packages?: string[] | null;
  env?: Record<string, string> | null;
  retries: number | null;
  timeoutMs: number | null;
  condition: string | null;
  continueOnError: boolean;
}

export interface Suspension {
  runId: string;
  workflow: string;
  step: string;
  resumeAt: string;
}

export function toJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return JSON.stringify({ unserializable: String(value) });
  }
}

export function fromJson<T>(raw: string | null | undefined): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
