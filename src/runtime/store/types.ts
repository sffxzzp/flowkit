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
  parent_run_id?: string | null;
  dismissed_at?: string | null;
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
  expires_at?: string | null;
}

export interface DataStoreInfo {
  name: string;
  count: number;
  updatedAt: string;
}

export interface WorkflowMetaFields {
  displayName: string | null;
  category: string | null;
  description: string | null;
  triggers: Trigger[];
  timeoutMs: number | null;
  retries: number | null;
  concurrency: number | null;
  maxQueue: number | null;
  syncResponse: boolean | null;
  source: string | null;
  muteAlerts: boolean;
  errorWebhook: string | null;
}

export type WorkflowMetaSource = Partial<WorkflowMetaFields>;

/**
 * Single source of truth for workflow metadata copied between definitions,
 * snapshots and bundles. Fields left undefined are omitted so callers keep
 * their existing value.
 */
export function pickWorkflowMeta(source: WorkflowMetaSource): Partial<WorkflowMetaFields> {
  const out: Partial<WorkflowMetaFields> = {};
  if (source.displayName !== undefined) out.displayName = source.displayName ?? null;
  if (source.category !== undefined) out.category = source.category ?? null;
  if (source.description !== undefined) out.description = source.description ?? null;
  if (source.triggers !== undefined) out.triggers = source.triggers ?? [];
  if (source.timeoutMs !== undefined) out.timeoutMs = source.timeoutMs ?? null;
  if (source.retries !== undefined) out.retries = source.retries ?? null;
  if (source.concurrency !== undefined) out.concurrency = source.concurrency ?? null;
  if (source.maxQueue !== undefined) out.maxQueue = source.maxQueue ?? null;
  if (source.syncResponse !== undefined) out.syncResponse = source.syncResponse ?? null;
  if (source.source !== undefined) out.source = source.source ?? null;
  if (source.muteAlerts !== undefined) out.muteAlerts = Boolean(source.muteAlerts);
  if (source.errorWebhook !== undefined) out.errorWebhook = source.errorWebhook ?? null;
  return out;
}

export interface DailyRunSummary {
  date: string;
  succeeded: number;
  failed: number;
  exited: number;
  timedOut: number;
  cancelled: number;
}

export interface WorkflowHealthSummary {
  workflow: string;
  runs: number;
  failures: number;
  successRate: number;
  lastFailedAt: string | null;
  lastError: string | null;
}

export interface WorkflowMeta extends WorkflowMetaFields {
  workflow: string;
  /** Triggers are active only when enabled is true. */
  enabled: boolean;
  /** Active snapshot version (stored in the deployed_version column). */
  activeVersion: number | null;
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
