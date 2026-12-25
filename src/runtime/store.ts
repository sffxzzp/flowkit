import type { Database } from "bun:sqlite";
import type { Event, Trigger } from "../sdk/types.ts";
import { StoreDb } from "./store/db.ts";
import { EventRepo } from "./store/events.ts";
import { KvRepo } from "./store/kv.ts";
import { RunRepo } from "./store/runs.ts";
import { SecretRepo } from "./store/secrets.ts";
import type {
  DailyRunSummary,
  DataStoreInfo,
  KVEntry,
  RunLog,
  RunRecord,
  StepRecord,
  StoredEvent,
  StoredStep,
  Suspension,
  WorkflowHealthSummary,
  WorkflowMeta,
  WorkflowStepRow,
  WorkflowVersion,
  WorkflowVersionSummary,
} from "./store/types.ts";
import { WorkflowRepo, type StepWriteInput } from "./store/workflows.ts";

export type {
  DailyRunSummary,
  DataStoreInfo,
  KVEntry,
  RunLog,
  RunRecord,
  StepRecord,
  StoredEvent,
  StoredStep,
  Suspension,
  WorkflowHealthSummary,
  WorkflowMeta,
  WorkflowStepRow,
  WorkflowVersion,
  WorkflowVersionSummary,
} from "./store/types.ts";
export type { StepWriteInput } from "./store/workflows.ts";

/**
 * Unified Store facade backed by bun:sqlite and domain repositories.
 */
export class Store {
  private readonly core: StoreDb;
  private readonly runs: RunRepo;
  private readonly workflows: WorkflowRepo;
  private readonly events: EventRepo;
  private readonly kv: KvRepo;
  private readonly secrets: SecretRepo;

  readonly db: Database;
  readonly file: string;

  constructor(file: string) {
    this.core = new StoreDb(file);
    this.db = this.core.db;
    this.file = this.core.file;
    this.runs = new RunRepo(this.core);
    this.workflows = new WorkflowRepo(this.core);
    this.events = new EventRepo(this.core);
    this.kv = new KvRepo(this.core);
    this.secrets = new SecretRepo(this.core);
  }

  close(): void {
    this.core.close();
  }

  dbSizeBytes(): number {
    return this.core.dbSizeBytes();
  }

  vacuum(): { beforeBytes: number; afterBytes: number; savedBytes: number } {
    return this.core.vacuum();
  }

  transaction<T>(fn: () => T): T {
    return this.core.transaction(fn);
  }

  /* ------------------------------------------------------------------ runs */

  createRun(input: {
    id: string;
    workflow: string;
    trigger: string;
    startedAt: string;
    event: Event;
    status?: "running" | "queued";
    parentRunId?: string | null;
  }): void {
    this.runs.createRun(input);
  }

  touchRun(id: string): number {
    return this.runs.touchRun(id);
  }

  finishRun(input: {
    id: string;
    status: string;
    finishedAt: string;
    durationMs: number;
    error: string | null;
  }): void {
    this.runs.finishRun(input);
  }

  markRunRunning(id: string): void {
    this.runs.markRunRunning(id);
  }

  markRunSuspended(id: string, durationMs?: number): void {
    this.runs.markRunSuspended(id, durationMs);
  }

  getRunStatus(id: string): string | undefined {
    return this.runs.getRunStatus(id);
  }

  log(runId: string, step: string | null, level: string, message: string): RunLog {
    return this.runs.log(runId, step, level, message);
  }

  logsAfter(runId: string, afterId: number): RunLog[] {
    return this.runs.logsAfter(runId, afterId);
  }

  saveStep(input: {
    runId: string;
    step: string;
    status: string;
    durationMs: number;
    data?: unknown;
    error?: string | null;
  }): void {
    this.runs.saveStep(input);
  }

  saveStepMeta(runId: string, step: string, language: string | undefined, source: string): void {
    this.runs.saveStepMeta(runId, step, language, source);
  }

  getRun(id: string): {
    run: RunRecord;
    steps: StepRecord[];
    logs: RunLog[];
    customExports?: Record<string, unknown>;
  } | undefined {
    return this.runs.getRun(id);
  }

  saveRunCustomExports(runId: string, exports: Record<string, unknown>): void {
    this.runs.saveRunCustomExports(runId, exports);
  }

  listRuns(workflow?: string, limit = 50): RunRecord[] {
    return this.runs.listRuns(workflow, limit);
  }

  searchRuns(input: {
    workflow?: string;
    status?: string;
    query?: string;
    limit?: number;
    offset?: number;
  }): RunRecord[] {
    return this.runs.searchRuns(input);
  }

  countRuns(input: { workflow?: string; status?: string; query?: string } = {}): number {
    return this.runs.countRuns(input);
  }

  listChildRuns(parentRunId: string): RunRecord[] {
    return this.runs.listChildRuns(parentRunId);
  }

  runDailySummary(days: number): DailyRunSummary[] {
    return this.runs.runDailySummary(days);
  }

  workflowHealthSummary(days: number): WorkflowHealthSummary[] {
    return this.runs.workflowHealthSummary(days);
  }

  workflowHealth(workflow: string, days = 7): WorkflowHealthSummary {
    return this.runs.workflowHealth(workflow, days);
  }

  recentFailures(days: number, limit = 5): RunRecord[] {
    return this.runs.recentFailures(days, limit);
  }

  dismissRun(id: string): boolean {
    return this.runs.dismissRun(id);
  }

  deleteRun(id: string): boolean {
    return this.runs.deleteRun(id);
  }

  listUnfinishedRuns(): RunRecord[] {
    return this.runs.listUnfinishedRuns();
  }

  listQueuedRuns(): RunRecord[] {
    return this.runs.listQueuedRuns();
  }

  completedSteps(runId: string): Map<string, unknown> {
    return this.runs.completedSteps(runId);
  }

  stats() {
    return this.runs.stats();
  }

  prune(options?: {
    retentionDays?: number;
    maxRunsPerWorkflow?: number;
    maxVersionsPerWorkflow?: number;
    now?: Date;
  }) {
    return this.runs.prune(options);
  }

  /* --------------------------------------------------------------- workflows */

  listWorkflows(): WorkflowMeta[] {
    return this.workflows.listWorkflows();
  }

  listWorkflowSteps(workflow: string): WorkflowStepRow[] {
    return this.workflows.listWorkflowSteps(workflow);
  }

  isWorkflowSeeded(workflow: string): boolean {
    return this.workflows.isWorkflowSeeded(workflow);
  }

  isWorkflowDismissed(workflow: string): boolean {
    return this.workflows.isWorkflowDismissed(workflow);
  }

  markWorkflowSeeded(workflow: string, dismissed = false): void {
    this.workflows.markWorkflowSeeded(workflow, dismissed);
  }

  seedWorkflowSteps(workflow: string, steps: StepWriteInput[]): void {
    this.workflows.seedWorkflowSteps(workflow, steps);
  }

  seedWorkflowDefinition(
    meta: Parameters<WorkflowRepo["upsertWorkflowMeta"]>[0],
    steps: StepWriteInput[]
  ): void {
    this.workflows.seedWorkflowDefinition(meta, steps);
  }

  addWorkflowStep(input: StepWriteInput & { workflow: string; position?: number }): void {
    this.workflows.addWorkflowStep(input);
  }

  updateWorkflowStep(input: Parameters<WorkflowRepo["updateWorkflowStep"]>[0]): void {
    this.workflows.updateWorkflowStep(input);
  }

  deleteWorkflowStep(workflow: string, name: string): void {
    this.workflows.deleteWorkflowStep(workflow, name);
  }

  moveWorkflowStep(workflow: string, name: string, toIndex: number): boolean {
    return this.workflows.moveWorkflowStep(workflow, name, toIndex);
  }

  replaceWorkflowSteps(workflow: string, steps: StepWriteInput[]): void {
    this.workflows.replaceWorkflowSteps(workflow, steps);
  }

  countWorkflowSteps(workflow: string): number {
    return this.workflows.countWorkflowSteps(workflow);
  }

  resetWorkflowSeeding(workflow: string): void {
    this.workflows.resetWorkflowSeeding(workflow);
  }

  deleteWorkflowData(workflow: string, options?: { keepDismissed?: boolean }): void {
    this.workflows.deleteWorkflowData(workflow, options);
  }

  renameWorkflow(oldName: string, newName: string, nextTriggers?: Trigger[]): void {
    this.workflows.renameWorkflow(oldName, newName, nextTriggers);
  }

  getWorkflowMeta(workflow: string): WorkflowMeta | undefined {
    return this.workflows.getWorkflowMeta(workflow);
  }

  upsertWorkflowMeta(input: {
    workflow: string;
    displayName?: string | null;
    category?: string | null;
    description?: string | null;
    triggers?: Trigger[];
    timeoutMs?: number | null;
    retries?: number | null;
    concurrency?: number | null;
    maxQueue?: number | null;
    syncResponse?: boolean | null;
    enabled?: boolean;
    activeVersion?: number | null;
    source?: string | null;
    muteAlerts?: boolean;
    errorWebhook?: string | null;
  }): void {
    this.workflows.upsertWorkflowMeta(input);
  }

  setWorkflowEnabled(workflow: string, enabled: boolean): void {
    this.workflows.setWorkflowEnabled(workflow, enabled);
  }

  setActiveVersion(workflow: string, version: number | null): void {
    this.workflows.setActiveVersion(workflow, version);
  }

  createVersion(
    workflow: string,
    steps: StoredStep[],
    meta: WorkflowMeta,
    createdAt?: string
  ): number {
    return this.workflows.createVersion(workflow, steps, meta, createdAt);
  }

  saveSnapshot(
    workflow: string,
    steps: StoredStep[],
    meta: Omit<WorkflowMeta, "updatedAt" | "activeVersion">,
    audit: {
      note: string | null;
      actor: string | null;
      createdAt?: string;
    }
  ): number {
    return this.workflows.saveSnapshot(workflow, steps, meta, audit);
  }

  activateVersion(workflow: string, version: number): boolean {
    return this.workflows.activateVersion(workflow, version);
  }

  listVersions(workflow: string): WorkflowVersionSummary[] {
    return this.workflows.listVersions(workflow);
  }

  getVersion(workflow: string, version: number): WorkflowVersion | undefined {
    return this.workflows.getVersion(workflow, version);
  }

  deleteVersion(
    workflow: string,
    version: number
  ): { deleted: boolean; active: boolean; activeVersion: number | null } {
    return this.workflows.deleteVersion(workflow, version);
  }

  /* ----------------------------------------------------------------- events */

  saveEvent(input: { event: Event; workflow: string; runId: string | null }): void {
    this.events.saveEvent(input);
  }

  listEvents(input?: {
    workflow?: string;
    trigger?: string;
    limit?: number;
    offset?: number;
  }): StoredEvent[] {
    return this.events.listEvents(input);
  }

  countEvents(input?: { workflow?: string; trigger?: string }): number {
    return this.events.countEvents(input);
  }

  getEvent(id: string): StoredEvent | undefined {
    return this.events.getEvent(id);
  }

  deleteEvent(id: string): boolean {
    return this.events.deleteEvent(id);
  }

  /* --------------------------------------------------------------------- kv */

  ensureDataStore(name: string): void {
    this.kv.ensureDataStore(name);
  }

  createDataStore(name: string): void {
    this.kv.createDataStore(name);
  }

  listDataStores(): DataStoreInfo[] {
    return this.kv.listDataStores();
  }

  listKVEntries(namespace?: string): KVEntry[] {
    return this.kv.listKVEntries(namespace);
  }

  searchKV(namespace: string, query: string, limit = 200, offset = 0): KVEntry[] {
    return this.kv.searchKV(namespace, query, limit, offset);
  }

  countKV(namespace: string, query = ""): number {
    return this.kv.countKV(namespace, query);
  }

  getKVEntry(namespace: string, key: string): KVEntry | undefined {
    return this.kv.getKVEntry(namespace, key);
  }

  getKV(namespace: string, key: string): unknown {
    return this.kv.getKV(namespace, key);
  }

  setKV(
    namespace: string,
    key: string,
    value: unknown,
    opts: { ttlMs?: number | null } = {}
  ): void {
    this.kv.setKV(namespace, key, value, opts);
  }

  keysKV(namespace: string, prefix = ""): string[] {
    return this.kv.keysKV(namespace, prefix);
  }

  incrKV(namespace: string, key: string, delta = 1, opts: { ttlMs?: number | null } = {}): number {
    return this.kv.incrKV(namespace, key, delta, opts);
  }

  setIfAbsentKV(
    namespace: string,
    key: string,
    value: unknown,
    opts: { ttlMs?: number | null } = {}
  ): boolean {
    return this.kv.setIfAbsentKV(namespace, key, value, opts);
  }

  mgetKV(namespace: string, keys: string[]): Record<string, unknown> {
    return this.kv.mgetKV(namespace, keys);
  }

  msetKV(
    namespace: string,
    entries: Record<string, unknown>,
    opts: { ttlMs?: number | null } = {}
  ): number {
    return this.kv.msetKV(namespace, entries, opts);
  }

  deleteKV(namespace: string, key: string): void {
    this.kv.deleteKV(namespace, key);
  }

  renameDataStore(from: string, to: string): void {
    this.kv.renameDataStore(from, to);
  }

  deleteDataStore(name: string): void {
    this.kv.deleteDataStore(name);
  }

  /* ---------------------------------------------------------------- secrets */

  listSecrets(): { name: string; isSecret: boolean; value?: string; updatedAt: string }[] {
    return this.secrets.listSecrets();
  }

  getSecrets(): Record<string, string> {
    return this.secrets.getSecrets();
  }

  setSecret(name: string, value: string, isSecret = true): void {
    this.secrets.setSecret(name, value, isSecret);
  }

  deleteSecret(name: string): void {
    this.secrets.deleteSecret(name);
  }

  importSecrets(secrets: Record<string, string>, overwrite = false): number {
    return this.secrets.importSecrets(secrets, overwrite);
  }

  /* ------------------------------------------------------------ idempotency */

  getIdempotentRun(workflow: string, key: string): string | undefined {
    return this.events.getIdempotentRun(workflow, key);
  }

  saveIdempotency(workflow: string, key: string, runId: string): void {
    this.events.saveIdempotency(workflow, key, runId);
  }

  /* --------------------------------------------------------------- settings */

  getSetting(key: string): string | undefined {
    return this.secrets.getSetting(key);
  }

  setSetting(key: string, value: string): void {
    this.secrets.setSetting(key, value);
  }

  listSettings(): Record<string, string> {
    return this.secrets.listSettings();
  }

  /* ------------------------------------------------------------ suspensions */

  setSuspension(input: { runId: string; workflow: string; step: string; resumeAt: string }): void {
    this.runs.setSuspension(input);
  }

  getSuspension(runId: string): Suspension | undefined {
    return this.runs.getSuspension(runId);
  }

  deleteSuspension(runId: string): void {
    this.runs.deleteSuspension(runId);
  }

  dueSuspensions(now?: string): Suspension[] {
    return this.runs.dueSuspensions(now);
  }
}
