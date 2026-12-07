import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Event, Trigger } from "../sdk/types.ts";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  workflow TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  event TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS runs_by_workflow ON runs (workflow, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_by_status ON runs (status, started_at DESC);

CREATE TABLE IF NOT EXISTS run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  step TEXT,
  level TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_logs_by_run ON run_logs (run_id, id);

CREATE TABLE IF NOT EXISTS step_exports (
  run_id TEXT NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  data TEXT,
  error TEXT,
  PRIMARY KEY (run_id, step)
);

CREATE TABLE IF NOT EXISTS step_meta (
  run_id TEXT NOT NULL,
  step TEXT NOT NULL,
  language TEXT,
  source TEXT,
  PRIMARY KEY (run_id, step)
);

CREATE TABLE IF NOT EXISTS workflow_steps (
  workflow TEXT NOT NULL,
  name TEXT NOT NULL,
  language TEXT NOT NULL,
  code TEXT NOT NULL,
  retries INTEGER,
  timeout_ms INTEGER,
  condition TEXT,
  continue_on_error INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workflow, name)
);

CREATE TABLE IF NOT EXISTS workflow_seeded (
  workflow TEXT PRIMARY KEY,
  seeded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_meta (
  workflow TEXT PRIMARY KEY,
  description TEXT,
  triggers TEXT,
  timeout_ms INTEGER,
  concurrency INTEGER,
  max_queue INTEGER,
  sync_response INTEGER,
  deployed_version INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_versions (
  workflow TEXT NOT NULL,
  version INTEGER NOT NULL,
  steps TEXT NOT NULL,
  meta TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workflow, version)
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  workflow TEXT NOT NULL,
  trigger TEXT NOT NULL,
  name TEXT,
  at TEXT NOT NULL,
  method TEXT,
  headers TEXT NOT NULL,
  query TEXT NOT NULL,
  payload TEXT NOT NULL,
  run_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_workflow ON events (workflow, at DESC);
CREATE INDEX IF NOT EXISTS events_by_created ON events (created_at DESC);

CREATE TABLE IF NOT EXISTS kv (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);

CREATE TABLE IF NOT EXISTS data_stores (
  name TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS secrets (
  env TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (env, name)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  env TEXT NOT NULL,
  workflow TEXT NOT NULL,
  key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (env, workflow, key)
);
CREATE INDEX IF NOT EXISTS idempotency_by_created ON idempotency_keys (created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS suspensions (
  run_id TEXT PRIMARY KEY,
  workflow TEXT NOT NULL,
  step TEXT NOT NULL,
  resume_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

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
  language: string;
  code: string;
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
  description: string | null;
  triggers: Trigger[];
  timeoutMs: number | null;
  concurrency: number | null;
  maxQueue: number | null;
  syncResponse: boolean | null;
  deployedVersion: number | null;
  updatedAt: string;
  /** Deploy audit fields, stored with each version snapshot. */
  note?: string | null;
  actor?: string | null;
  deployedAt?: string | null;
}

export interface StoredEvent {
  id: string;
  workflow: string;
  trigger: string;
  name: string | null;
  at: string;
  method: string | null;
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
  deployed: boolean;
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
  language: string;
  code: string;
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

interface SuspensionRow {
  run_id: string;
  workflow: string;
  step: string;
  resume_at: string;
}

function suspensionFromRow(row: SuspensionRow): Suspension {
  return { runId: row.run_id, workflow: row.workflow, step: row.step, resumeAt: row.resume_at };
}

function toJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return JSON.stringify({ unserializable: String(value) });
  }
}

function fromJson<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

export class Store {
  db: DatabaseSync;
  readonly file: string;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    this.migrate();
  }

  private migrate(): void {
    const runColumns = this.db.prepare("PRAGMA table_info(runs)").all() as unknown as { name: string }[];
    if (!runColumns.some((column) => column.name === "attempts")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    }

    const kvColumns = this.db.prepare("PRAGMA table_info(kv)").all() as unknown as { name: string }[];
    if (kvColumns.some((column) => column.name === "workflow")) {
      this.db.exec("ALTER TABLE kv RENAME COLUMN workflow TO namespace");
    }

    const stepColumns = this.db.prepare("PRAGMA table_info(workflow_steps)").all() as unknown as {
      name: string;
    }[];
    if (!stepColumns.some((column) => column.name === "condition")) {
      this.db.exec("ALTER TABLE workflow_steps ADD COLUMN condition TEXT");
    }
    if (!stepColumns.some((column) => column.name === "continue_on_error")) {
      this.db.exec(
        "ALTER TABLE workflow_steps ADD COLUMN continue_on_error INTEGER NOT NULL DEFAULT 0"
      );
    }

    const eventColumns = this.db.prepare("PRAGMA table_info(events)").all() as unknown as {
      name: string;
    }[];
    if (!eventColumns.some((column) => column.name === "name")) {
      this.db.exec("ALTER TABLE events ADD COLUMN name TEXT");
    }

    // Secrets used to be global. Copy the existing rows into both environments
    // so nothing breaks, then keep future edits isolated per environment.
    const secretColumns = this.db.prepare("PRAGMA table_info(secrets)").all() as unknown as {
      name: string;
    }[];
    if (secretColumns.length > 0 && !secretColumns.some((column) => column.name === "env")) {
      this.db.exec(`
        ALTER TABLE secrets RENAME TO secrets_legacy;
        CREATE TABLE secrets (
          env TEXT NOT NULL,
          name TEXT NOT NULL,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (env, name)
        );
        INSERT INTO secrets (env, name, value, updated_at)
          SELECT 'development', name, value, updated_at FROM secrets_legacy;
        INSERT INTO secrets (env, name, value, updated_at)
          SELECT 'production', name, value, updated_at FROM secrets_legacy;
        DROP TABLE secrets_legacy;
      `);
    }
  }

  close(): void {
    this.db.close();
  }

  /* ------------------------------------------------------------------ runs */

  /** `queued` runs wait for a queue slot and are requeued after a restart. */
  createRun(input: {
    id: string;
    workflow: string;
    trigger: string;
    startedAt: string;
    event: Event;
    status?: "running" | "queued";
  }): void {
    this.db
      .prepare("INSERT INTO runs (id, workflow, trigger, status, started_at, event) VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        input.id,
        input.workflow,
        input.trigger,
        input.status ?? "running",
        input.startedAt,
        toJson(input.event)
      );
  }

  touchRun(id: string): number {
    this.db.prepare("UPDATE runs SET attempts = attempts + 1 WHERE id = ?").run(id);
    const row = this.db.prepare("SELECT attempts FROM runs WHERE id = ?").get(id) as unknown as
      | { attempts: number }
      | undefined;
    return row?.attempts ?? 0;
  }

  finishRun(input: {
    id: string;
    status: string;
    finishedAt: string;
    durationMs: number;
    error: string | null;
  }): void {
    this.db
      .prepare("UPDATE runs SET status = ?, finished_at = ?, duration_ms = ?, error = ? WHERE id = ?")
      .run(input.status, input.finishedAt, input.durationMs, input.error, input.id);
  }

  markRunRunning(id: string): void {
    this.db.prepare("UPDATE runs SET status = 'running', finished_at = NULL WHERE id = ?").run(id);
  }

  markRunSuspended(id: string): void {
    this.db.prepare("UPDATE runs SET status = 'suspended', finished_at = NULL WHERE id = ?").run(id);
  }

  getRunStatus(id: string): string | undefined {
    const row = this.db.prepare("SELECT status FROM runs WHERE id = ?").get(id) as unknown as
      | { status: string }
      | undefined;
    return row?.status;
  }

  log(runId: string, step: string | null, level: string, message: string): void {
    this.db
      .prepare("INSERT INTO run_logs (run_id, ts, step, level, message) VALUES (?, ?, ?, ?, ?)")
      .run(runId, nowIso(), step, level, message);
  }

  logsAfter(runId: string, afterId: number): RunLog[] {
    return this.db
      .prepare(
        "SELECT id, ts, step, level, message FROM run_logs WHERE run_id = ? AND id > ? ORDER BY id"
      )
      .all(runId, afterId) as unknown as RunLog[];
  }

  saveStep(input: {
    runId: string;
    step: string;
    status: string;
    durationMs: number;
    data?: unknown;
    error?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO step_exports (run_id, step, status, duration_ms, data, error)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, step) DO UPDATE SET status = excluded.status,
           duration_ms = excluded.duration_ms, data = excluded.data, error = excluded.error`
      )
      .run(
        input.runId,
        input.step,
        input.status,
        input.durationMs,
        input.data === undefined ? null : toJson(input.data),
        input.error ?? null
      );
  }

  saveStepMeta(runId: string, step: string, language: string | undefined, source: string): void {
    this.db
      .prepare(
        `INSERT INTO step_meta (run_id, step, language, source) VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, step) DO UPDATE SET language = excluded.language, source = excluded.source`
      )
      .run(runId, step, language ?? null, source);
  }

  getRun(id: string): { run: RunRecord; steps: StepRecord[]; logs: RunLog[] } | undefined {
    const run = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as
      | RunRecord
      | undefined;
    if (!run) return undefined;
    const steps = this.db
      .prepare(
        `SELECT e.step, e.status, e.duration_ms, e.data, e.error, m.language, m.source
         FROM step_exports e LEFT JOIN step_meta m ON m.run_id = e.run_id AND m.step = e.step
         WHERE e.run_id = ? ORDER BY e.rowid`
      )
      .all(id) as unknown as StepRecord[];
    const logs = this.db
      .prepare("SELECT id, ts, step, level, message FROM run_logs WHERE run_id = ? ORDER BY id")
      .all(id) as unknown as RunLog[];
    return { run, steps, logs };
  }

  listRuns(workflow?: string, limit = 50): RunRecord[] {
    if (workflow) {
      return this.db
        .prepare("SELECT * FROM runs WHERE workflow = ? ORDER BY started_at DESC LIMIT ?")
        .all(workflow, limit) as unknown as RunRecord[];
    }
    return this.db
      .prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?")
      .all(limit) as unknown as RunRecord[];
  }

  searchRuns(input: {
    workflow?: string;
    status?: string;
    query?: string;
    limit?: number;
    offset?: number;
  }): RunRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (input.workflow) {
      where.push("workflow = ?");
      params.push(input.workflow);
    }
    if (input.status) {
      where.push("status = ?");
      params.push(input.status);
    }
    if (input.query) {
      where.push("(id LIKE ? OR workflow LIKE ? OR error LIKE ?)");
      const like = `%${input.query}%`;
      params.push(like, like, like);
    }
    const limit = Math.min(500, Math.max(1, input.limit ?? 50));
    const offset = Math.max(0, input.offset ?? 0);
    const sql = `SELECT * FROM runs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC LIMIT ? OFFSET ?`;
    return this.db.prepare(sql).all(...params, limit, offset) as unknown as RunRecord[];
  }

  countRuns(input: { workflow?: string; status?: string; query?: string } = {}): number {
    const where: string[] = [];
    const params: string[] = [];
    if (input.workflow) {
      where.push("workflow = ?");
      params.push(input.workflow);
    }
    if (input.status) {
      where.push("status = ?");
      params.push(input.status);
    }
    if (input.query) {
      where.push("(id LIKE ? OR workflow LIKE ? OR error LIKE ?)");
      const like = `%${input.query}%`;
      params.push(like, like, like);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM runs${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`)
      .get(...params) as unknown as { count: number };
    return row.count;
  }

  listUnfinishedRuns(): RunRecord[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY started_at")
      .all() as unknown as RunRecord[];
  }

  listQueuedRuns(): RunRecord[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY started_at")
      .all() as unknown as RunRecord[];
  }

  completedSteps(runId: string): Map<string, unknown> {
    const rows = this.db
      .prepare("SELECT step, data FROM step_exports WHERE run_id = ? AND status = 'succeeded'")
      .all(runId) as unknown as { step: string; data: string | null }[];
    const result = new Map<string, unknown>();
    for (const row of rows) {
      const value = fromJson<unknown>(row.data);
      result.set(row.step, value);
    }
    return result;
  }

  stats(): {
    runs: number;
    failed: number;
    running: number;
    suspended: number;
    queued: number;
    succeeded: number;
    cancelled: number;
    timed_out: number;
    events: number;
  } {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM runs GROUP BY status")
      .all() as unknown as { status: string; count: number }[];
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = row.count;
    const events = this.db.prepare("SELECT COUNT(*) AS count FROM events").get() as unknown as {
      count: number;
    };
    return {
      runs: rows.reduce((total, row) => total + row.count, 0),
      failed: counts.failed ?? 0,
      running: counts.running ?? 0,
      suspended: counts.suspended ?? 0,
      queued: counts.queued ?? 0,
      succeeded: counts.succeeded ?? 0,
      cancelled: counts.cancelled ?? 0,
      timed_out: counts.timed_out ?? 0,
      events: events.count,
    };
  }

  dbSizeBytes(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  /**
   * Delete finished runs beyond the retention window or per-workflow cap,
   * together with their logs, step records and old events/versions. Running,
   * suspended and queued runs are never pruned.
   */
  prune(options: {
    retentionDays?: number;
    maxRunsPerWorkflow?: number;
    maxVersionsPerWorkflow?: number;
    now?: Date;
  } = {}): { runs: number; events: number; versions: number; idempotency: number } {
    const now = options.now ?? new Date();
    const days = Math.max(0, options.retentionDays ?? 30);
    const maxRuns = Math.max(1, options.maxRunsPerWorkflow ?? 500);
    const maxVersions = Math.max(1, options.maxVersionsPerWorkflow ?? 50);
    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

    return this.transaction(() => {
      const runs = Number(
        this.db
          .prepare(
            `DELETE FROM runs WHERE id IN (
               SELECT id FROM (
                 SELECT id, started_at, ROW_NUMBER() OVER (PARTITION BY workflow ORDER BY started_at DESC) AS rn
                 FROM runs WHERE status NOT IN ('running', 'suspended', 'queued')
               ) WHERE rn > ? OR started_at < ?
             )`
          )
          .run(maxRuns, cutoff).changes
      );
      if (runs > 0) {
        this.db.exec(
          "DELETE FROM run_logs WHERE run_id NOT IN (SELECT id FROM runs);" +
            "DELETE FROM step_exports WHERE run_id NOT IN (SELECT id FROM runs);" +
            "DELETE FROM step_meta WHERE run_id NOT IN (SELECT id FROM runs);" +
            "DELETE FROM suspensions WHERE run_id NOT IN (SELECT id FROM runs);"
        );
      }

      const events = Number(
        this.db.prepare("DELETE FROM events WHERE created_at < ?").run(cutoff).changes
      );

      const versions = Number(
        this.db
          .prepare(
            `DELETE FROM workflow_versions
             WHERE rowid IN (
               SELECT v.rowid FROM workflow_versions v
               JOIN workflow_meta m ON m.workflow = v.workflow
               WHERE v.version != COALESCE(m.deployed_version, -1)
                 AND v.version NOT IN (
                   SELECT v2.version FROM workflow_versions v2
                   WHERE v2.workflow = v.workflow
                   ORDER BY v2.version DESC LIMIT ?
                 )
             )`
          )
          .run(maxVersions).changes
      );
      const idempotency = Number(
        this.db.prepare("DELETE FROM idempotency_keys WHERE created_at < ?").run(cutoff).changes
      );
      this.db.exec("PRAGMA incremental_vacuum;");
      return { runs, events, versions, idempotency };
    });
  }

  /* --------------------------------------------------------------- workflow steps */

  listWorkflowSteps(workflow: string): WorkflowStepRow[] {
    return this.db
      .prepare("SELECT * FROM workflow_steps WHERE workflow = ? ORDER BY position, name")
      .all(workflow) as unknown as WorkflowStepRow[];
  }

  isWorkflowSeeded(workflow: string): boolean {
    return Boolean(
      this.db.prepare("SELECT workflow FROM workflow_seeded WHERE workflow = ?").get(workflow)
    );
  }

  markWorkflowSeeded(workflow: string): void {
    this.db
      .prepare(
        "INSERT INTO workflow_seeded (workflow, seeded_at) VALUES (?, ?) ON CONFLICT(workflow) DO NOTHING"
      )
      .run(workflow, nowIso());
  }

  /** Insert declarations once, so later UI edits (including deletions) survive restarts. */
  seedWorkflowSteps(
    workflow: string,
    steps: Array<{
      name: string;
      language: string;
      code: string;
      retries?: number | null;
      timeoutMs?: number | null;
      condition?: string | null;
      continueOnError?: boolean;
    }>
  ): void {
    if (this.isWorkflowSeeded(workflow)) return;
    const now = nowIso();
    this.transaction(() => {
      let position = this.nextPosition(workflow);
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO workflow_steps
         (workflow, name, language, code, retries, timeout_ms, condition, continue_on_error, position, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const step of steps) {
        insert.run(
          workflow,
          step.name,
          step.language,
          step.code,
          step.retries ?? null,
          step.timeoutMs ?? null,
          step.condition ?? null,
          step.continueOnError ? 1 : 0,
          position,
          now
        );
        position += 1;
      }
      this.markWorkflowSeeded(workflow);
    });
  }

  addWorkflowStep(input: {
    workflow: string;
    name: string;
    language: string;
    code: string;
    position?: number;
    retries?: number | null;
    timeoutMs?: number | null;
    condition?: string | null;
    continueOnError?: boolean;
  }): void {
    this.transaction(() => {
      const count = this.countWorkflowSteps(input.workflow);
      const position = Math.max(0, Math.min(input.position ?? count, count));
      this.db
        .prepare("UPDATE workflow_steps SET position = position + 1 WHERE workflow = ? AND position >= ?")
        .run(input.workflow, position);
      this.db
        .prepare(
          `INSERT INTO workflow_steps
           (workflow, name, language, code, retries, timeout_ms, condition, continue_on_error, position, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.workflow,
          input.name,
          input.language,
          input.code,
          input.retries ?? null,
          input.timeoutMs ?? null,
          input.condition ?? null,
          input.continueOnError ? 1 : 0,
          position,
          nowIso()
        );
    });
  }

  updateWorkflowStep(input: {
    workflow: string;
    name: string;
    newName?: string;
    code?: string;
    language?: string;
    retries?: number | null;
    timeoutMs?: number | null;
    condition?: string | null;
    continueOnError?: boolean;
  }): void {
    const current = this.db
      .prepare("SELECT * FROM workflow_steps WHERE workflow = ? AND name = ?")
      .get(input.workflow, input.name) as unknown as WorkflowStepRow | undefined;
    if (!current) throw new Error(`unknown step "${input.name}" in workflow "${input.workflow}"`);
    const next = {
      name: input.newName ?? current.name,
      code: input.code ?? current.code,
      language: input.language ?? current.language,
      retries: input.retries === undefined ? current.retries : input.retries,
      timeoutMs: input.timeoutMs === undefined ? current.timeout_ms : input.timeoutMs,
      condition: input.condition === undefined ? current.condition : input.condition,
      continueOnError:
        input.continueOnError === undefined ? Boolean(current.continue_on_error) : input.continueOnError,
    };
    this.db
      .prepare(
        `UPDATE workflow_steps SET name = ?, code = ?, language = ?, retries = ?, timeout_ms = ?,
         condition = ?, continue_on_error = ?, updated_at = ? WHERE workflow = ? AND name = ?`
      )
      .run(
        next.name,
        next.code,
        next.language,
        next.retries,
        next.timeoutMs,
        next.condition,
        next.continueOnError ? 1 : 0,
        nowIso(),
        input.workflow,
        input.name
      );
  }

  deleteWorkflowStep(workflow: string, name: string): void {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM workflow_steps WHERE workflow = ? AND name = ?")
        .run(workflow, name);
      this.compactPositions(workflow);
    });
  }

  moveWorkflowStep(workflow: string, name: string, toIndex: number): boolean {
    const rows = this.listWorkflowSteps(workflow);
    const from = rows.findIndex((row) => row.name === name);
    if (from === -1) return false;
    const target = Math.max(0, Math.min(rows.length - 1, toIndex));
    if (from === target) return true;
    const [moved] = rows.splice(from, 1);
    rows.splice(target, 0, moved);
    this.transaction(() => {
      const update = this.db.prepare(
        "UPDATE workflow_steps SET position = ? WHERE workflow = ? AND name = ?"
      );
      rows.forEach((row, index) => update.run(index, workflow, row.name));
    });
    return true;
  }

  replaceWorkflowSteps(
    workflow: string,
    steps: Array<{
      name: string;
      language: string;
      code: string;
      retries?: number | null;
      timeoutMs?: number | null;
      condition?: string | null;
      continueOnError?: boolean;
    }>
  ): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM workflow_steps WHERE workflow = ?").run(workflow);
      const insert = this.db.prepare(
        `INSERT INTO workflow_steps
         (workflow, name, language, code, retries, timeout_ms, condition, continue_on_error, position, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const now = nowIso();
      steps.forEach((step, index) => {
        insert.run(
          workflow,
          step.name,
          step.language,
          step.code,
          step.retries ?? null,
          step.timeoutMs ?? null,
          step.condition ?? null,
          step.continueOnError ? 1 : 0,
          index,
          now
        );
      });
    });
  }

  countWorkflowSteps(workflow: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM workflow_steps WHERE workflow = ?")
      .get(workflow) as unknown as { count: number };
    return row.count;
  }

  resetWorkflowSeeding(workflow: string): void {
    this.db.prepare("DELETE FROM workflow_seeded WHERE workflow = ?").run(workflow);
  }

  deleteWorkflowData(workflow: string): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE runs SET status = 'cancelled', finished_at = ?, error = 'workflow deleted' WHERE workflow = ? AND status IN ('running', 'suspended')"
        )
        .run(nowIso(), workflow);
      this.db.prepare("DELETE FROM workflow_steps WHERE workflow = ?").run(workflow);
      this.db.prepare("DELETE FROM workflow_seeded WHERE workflow = ?").run(workflow);
      this.db.prepare("DELETE FROM workflow_meta WHERE workflow = ?").run(workflow);
      this.db.prepare("DELETE FROM workflow_versions WHERE workflow = ?").run(workflow);
      this.db.prepare("DELETE FROM suspensions WHERE workflow = ?").run(workflow);
    });
  }

  private nextPosition(workflow: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM workflow_steps WHERE workflow = ?")
      .get(workflow) as unknown as { next: number };
    return row.next;
  }

  private compactPositions(workflow: string): void {
    const rows = this.db
      .prepare("SELECT name FROM workflow_steps WHERE workflow = ? ORDER BY position, name")
      .all(workflow) as unknown as { name: string }[];
    const update = this.db.prepare(
      "UPDATE workflow_steps SET position = ? WHERE workflow = ? AND name = ?"
    );
    rows.forEach((row, index) => update.run(index, workflow, row.name));
  }

  /* --------------------------------------------------------------- workflow meta */

  getWorkflowMeta(workflow: string): WorkflowMeta | undefined {
    const row = this.db
      .prepare("SELECT * FROM workflow_meta WHERE workflow = ?")
      .get(workflow) as unknown as
      | {
          workflow: string;
          description: string | null;
          triggers: string | null;
          timeout_ms: number | null;
          concurrency: number | null;
          max_queue: number | null;
          sync_response: number | null;
          deployed_version: number | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      workflow: row.workflow,
      description: row.description,
      triggers: fromJson<Trigger[]>(row.triggers) ?? [],
      timeoutMs: row.timeout_ms,
      concurrency: row.concurrency,
      maxQueue: row.max_queue,
      syncResponse: row.sync_response === null ? null : Boolean(row.sync_response),
      deployedVersion: row.deployed_version,
      updatedAt: row.updated_at,
    };
  }

  upsertWorkflowMeta(input: {
    workflow: string;
    description?: string | null;
    triggers?: Trigger[];
    timeoutMs?: number | null;
    concurrency?: number | null;
    maxQueue?: number | null;
    syncResponse?: boolean | null;
    deployedVersion?: number | null;
  }): void {
    const current = this.getWorkflowMeta(input.workflow);
    const syncResponse =
      input.syncResponse === undefined ? current?.syncResponse ?? null : input.syncResponse;
    this.db
      .prepare(
        `INSERT INTO workflow_meta
         (workflow, description, triggers, timeout_ms, concurrency, max_queue, sync_response, deployed_version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow) DO UPDATE SET
           description = excluded.description,
           triggers = excluded.triggers,
           timeout_ms = excluded.timeout_ms,
           concurrency = excluded.concurrency,
           max_queue = excluded.max_queue,
           sync_response = excluded.sync_response,
           deployed_version = excluded.deployed_version,
           updated_at = excluded.updated_at`
      )
      .run(
        input.workflow,
        input.description === undefined ? current?.description ?? null : input.description,
        toJson(input.triggers === undefined ? current?.triggers ?? [] : input.triggers),
        input.timeoutMs === undefined ? current?.timeoutMs ?? null : input.timeoutMs,
        input.concurrency === undefined ? current?.concurrency ?? null : input.concurrency,
        input.maxQueue === undefined ? current?.maxQueue ?? null : input.maxQueue,
        syncResponse === null ? null : Number(syncResponse),
        input.deployedVersion === undefined
          ? current?.deployedVersion ?? null
          : input.deployedVersion,
        nowIso()
      );
  }

  setDeployedVersion(workflow: string, version: number | null): void {
    const existing = this.getWorkflowMeta(workflow);
    if (!existing) {
      this.upsertWorkflowMeta({ workflow, deployedVersion: version });
      return;
    }
    this.db
      .prepare("UPDATE workflow_meta SET deployed_version = ?, updated_at = ? WHERE workflow = ?")
      .run(version, nowIso(), workflow);
  }

  /* ---------------------------------------------------------------- versions */

  createVersion(workflow: string, steps: StoredStep[], meta: WorkflowMeta): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(version), 0) + 1 AS next FROM workflow_versions WHERE workflow = ?")
      .get(workflow) as unknown as { next: number };
    const version = row.next;
    this.db
      .prepare(
        "INSERT INTO workflow_versions (workflow, version, steps, meta, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(workflow, version, toJson(steps), toJson(meta), nowIso());
    return version;
  }

  listVersions(workflow: string): WorkflowVersionSummary[] {
    const deployed = this.getWorkflowMeta(workflow)?.deployedVersion ?? null;
    const rows = this.db
      .prepare("SELECT version, steps, meta, created_at FROM workflow_versions WHERE workflow = ? ORDER BY version DESC")
      .all(workflow) as unknown as {
      version: number;
      steps: string;
      meta: string;
      created_at: string;
    }[];
    return rows.map((row) => {
      const steps = fromJson<StoredStep[]>(row.steps) ?? [];
      const meta = fromJson<WorkflowMeta>(row.meta);
      return {
        version: row.version,
        createdAt: row.created_at,
        stepCount: steps.length,
        description: meta?.description ?? null,
        deployed: row.version === deployed,
        note: meta?.note ?? null,
        actor: meta?.actor ?? null,
      };
    });
  }

  getVersion(workflow: string, version: number): WorkflowVersion | undefined {
    const row = this.db
      .prepare("SELECT * FROM workflow_versions WHERE workflow = ? AND version = ?")
      .get(workflow, version) as unknown as
      | { workflow: string; version: number; steps: string; meta: string; created_at: string }
      | undefined;
    if (!row) return undefined;
    return {
      workflow: row.workflow,
      version: row.version,
      steps: fromJson<StoredStep[]>(row.steps) ?? [],
      meta: fromJson<WorkflowMeta>(row.meta) ?? {
        workflow: row.workflow,
        description: null,
        triggers: [],
        timeoutMs: null,
        concurrency: null,
        maxQueue: null,
        syncResponse: null,
        deployedVersion: null,
        updatedAt: row.created_at,
      },
      createdAt: row.created_at,
    };
  }

  /* ------------------------------------------------------------------ events */

  saveEvent(input: { event: Event; workflow: string; runId: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO events (id, workflow, trigger, name, at, method, headers, query, payload, run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id`
      )
      .run(
        input.event.id,
        input.workflow,
        input.event.type,
        input.event.name ?? null,
        input.event.at,
        input.event.method ?? null,
        toJson(input.event.headers),
        toJson(input.event.query),
        toJson(input.event.payload),
        input.runId,
        nowIso()
      );
  }

  listEvents(input: { workflow?: string; trigger?: string; limit?: number; offset?: number } = {}): StoredEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (input.workflow) {
      where.push("workflow = ?");
      params.push(input.workflow);
    }
    if (input.trigger) {
      where.push("trigger = ?");
      params.push(input.trigger);
    }
    const limit = Math.min(500, Math.max(1, input.limit ?? 50));
    const offset = Math.max(0, input.offset ?? 0);
    const rows = this.db
      .prepare(
        `SELECT * FROM events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as unknown as EventRow[];
    return rows.map(toStoredEvent);
  }

  countEvents(input: { workflow?: string; trigger?: string } = {}): number {
    const where: string[] = [];
    const params: string[] = [];
    if (input.workflow) {
      where.push("workflow = ?");
      params.push(input.workflow);
    }
    if (input.trigger) {
      where.push("trigger = ?");
      params.push(input.trigger);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM events${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`)
      .get(...params) as unknown as { count: number };
    return row.count;
  }

  getEvent(id: string): StoredEvent | undefined {
    const row = this.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as unknown as
      | EventRow
      | undefined;
    return row ? toStoredEvent(row) : undefined;
  }

  /* --------------------------------------------------------------------- kv */

  ensureDataStore(name: string): void {
    this.db
      .prepare("INSERT INTO data_stores (name, created_at) VALUES (?, ?) ON CONFLICT(name) DO NOTHING")
      .run(name, nowIso());
  }

  createDataStore(name: string): void {
    this.ensureDataStore(name);
  }

  listDataStores(): DataStoreInfo[] {
    const grouped = this.db
      .prepare(
        "SELECT namespace, COUNT(*) AS count, MAX(updated_at) AS updated_at FROM kv WHERE namespace != '_sources' GROUP BY namespace"
      )
      .all() as unknown as { namespace: string; count: number; updated_at: string }[];
    const map = new Map<string, DataStoreInfo>();
    for (const row of grouped) {
      map.set(row.namespace, { name: row.namespace, count: row.count, updatedAt: row.updated_at });
    }
    const declared = this.db
      .prepare("SELECT name, created_at FROM data_stores ORDER BY name")
      .all() as unknown as { name: string; created_at: string }[];
    for (const row of declared) {
      if (row.name === "_sources") continue;
      if (!map.has(row.name)) {
        map.set(row.name, { name: row.name, count: 0, updatedAt: row.created_at });
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  listKVEntries(namespace?: string): KVEntry[] {
    if (namespace) {
      return this.db
        .prepare("SELECT * FROM kv WHERE namespace = ? ORDER BY key")
        .all(namespace) as unknown as KVEntry[];
    }
    return this.db.prepare("SELECT * FROM kv ORDER BY namespace, key").all() as unknown as KVEntry[];
  }

  searchKV(namespace: string, query: string, limit = 200, offset = 0): KVEntry[] {
    const like = `%${query}%`;
    return this.db
      .prepare(
        "SELECT * FROM kv WHERE namespace = ? AND (key LIKE ? OR value LIKE ?) ORDER BY key LIMIT ? OFFSET ?"
      )
      .all(namespace, like, like, Math.min(1000, limit), Math.max(0, offset)) as unknown as KVEntry[];
  }

  countKV(namespace: string, query = ""): number {
    const like = `%${query}%`;
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM kv WHERE namespace = ? AND (key LIKE ? OR value LIKE ?)")
      .get(namespace, like, like) as unknown as { count: number };
    return row.count;
  }

  getKV(namespace: string, key: string): unknown {
    const row = this.db
      .prepare("SELECT value FROM kv WHERE namespace = ? AND key = ?")
      .get(namespace, key) as unknown as { value: string } | undefined;
    return row ? fromJson<unknown>(row.value) : undefined;
  }

  setKV(namespace: string, key: string, value: unknown): void {
    this.ensureDataStore(namespace);
    this.db
      .prepare(
        `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(namespace, key, toJson(value), nowIso());
  }

  deleteKV(namespace: string, key: string): void {
    this.db.prepare("DELETE FROM kv WHERE namespace = ? AND key = ?").run(namespace, key);
  }

  renameDataStore(from: string, to: string): void {
    this.transaction(() => {
      this.db.prepare("UPDATE kv SET namespace = ? WHERE namespace = ?").run(to, from);
      this.db.prepare("DELETE FROM data_stores WHERE name = ?").run(from);
      this.ensureDataStore(to);
    });
  }

  deleteDataStore(name: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM kv WHERE namespace = ?").run(name);
      this.db.prepare("DELETE FROM data_stores WHERE name = ?").run(name);
    });
  }

  /* ----------------------------------------------------------------- secrets */

  listSecrets(env: string): { name: string; updatedAt: string }[] {
    return this.db
      .prepare("SELECT name, updated_at AS updatedAt FROM secrets WHERE env = ? ORDER BY name")
      .all(env) as unknown as { name: string; updatedAt: string }[];
  }

  getSecrets(env: string): Record<string, string> {
    const rows = this.db
      .prepare("SELECT name, value FROM secrets WHERE env = ?")
      .all(env) as unknown as { name: string; value: string }[];
    const result: Record<string, string> = {};
    for (const row of rows) result[row.name] = row.value;
    return result;
  }

  setSecret(env: string, name: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO secrets (env, name, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(env, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(env, name, value, nowIso());
  }

  deleteSecret(env: string, name: string): void {
    this.db.prepare("DELETE FROM secrets WHERE env = ? AND name = ?").run(env, name);
  }

  /** Copy secrets into another environment; existing values are kept unless overwritten. */
  copySecrets(from: string, to: string, overwrite = false): number {
    const rows = this.db
      .prepare("SELECT name, value FROM secrets WHERE env = ?")
      .all(from) as unknown as { name: string; value: string }[];
    let copied = 0;
    for (const row of rows) {
      const exists = this.db
        .prepare("SELECT name FROM secrets WHERE env = ? AND name = ?")
        .get(to, row.name);
      if (exists && !overwrite) continue;
      this.setSecret(to, row.name, row.value);
      copied += 1;
    }
    return copied;
  }

  /* ------------------------------------------------------------- idempotency */

  getIdempotentRun(env: string, workflow: string, key: string): string | undefined {
    const row = this.db
      .prepare("SELECT run_id FROM idempotency_keys WHERE env = ? AND workflow = ? AND key = ?")
      .get(env, workflow, key) as unknown as { run_id: string } | undefined;
    return row?.run_id;
  }

  /** The first run for a key wins; a retry must never replace it. */
  saveIdempotency(env: string, workflow: string, key: string, runId: string): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO idempotency_keys (env, workflow, key, run_id, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(env, workflow, key, runId, nowIso());
  }

  /* ---------------------------------------------------------------- settings */

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as unknown as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  listSettings(): Record<string, string> {
    const rows = this.db.prepare("SELECT key, value FROM settings").all() as unknown as {
      key: string;
      value: string;
    }[];
    const result: Record<string, string> = {};
    for (const row of rows) result[row.key] = row.value;
    return result;
  }

  /* ------------------------------------------------------------ suspensions */

  setSuspension(input: { runId: string; workflow: string; step: string; resumeAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO suspensions (run_id, workflow, step, resume_at, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET step = excluded.step, resume_at = excluded.resume_at`
      )
      .run(input.runId, input.workflow, input.step, input.resumeAt, nowIso());
  }

  getSuspension(runId: string): Suspension | undefined {
    const row = this.db.prepare("SELECT * FROM suspensions WHERE run_id = ?").get(runId) as unknown as
      | { run_id: string; workflow: string; step: string; resume_at: string }
      | undefined;
    return row
      ? { runId: row.run_id, workflow: row.workflow, step: row.step, resumeAt: row.resume_at }
      : undefined;
  }

  deleteSuspension(runId: string): void {
    this.db.prepare("DELETE FROM suspensions WHERE run_id = ?").run(runId);
  }

  dueSuspensions(now = nowIso()): Suspension[] {
    return this.db
      .prepare("SELECT * FROM suspensions WHERE resume_at <= ? ORDER BY resume_at")
      .all(now)
      .map((row) => suspensionFromRow(row as unknown as SuspensionRow));
  }

  /* ---------------------------------------------------------------------- misc */

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

interface EventRow {
  id: string;
  workflow: string;
  trigger: string;
  name: string | null;
  at: string;
  method: string | null;
  headers: string;
  query: string;
  payload: string;
  run_id: string | null;
}

function toStoredEvent(row: EventRow): StoredEvent {
  return {
    id: row.id,
    workflow: row.workflow,
    trigger: row.trigger,
    name: row.name,
    at: row.at,
    method: row.method,
    headers: fromJson<Record<string, string>>(row.headers) ?? {},
    query: fromJson<Record<string, string>>(row.query) ?? {},
    payload: fromJson<unknown>(row.payload) ?? null,
    runId: row.run_id,
  };
}
