import type { Event } from "../../sdk/types.ts";
import type { StoreDb } from "./db.ts";
import {
  fromJson,
  nowIso,
  toJson,
  type DailyRunSummary,
  type RunLog,
  type RunRecord,
  type StepRecord,
  type Suspension,
  type WorkflowHealthSummary,
} from "./types.ts";

interface SuspensionRow {
  run_id: string;
  workflow: string;
  step: string;
  resume_at: string;
}

function suspensionFromRow(row: SuspensionRow): Suspension {
  return { runId: row.run_id, workflow: row.workflow, step: row.step, resumeAt: row.resume_at };
}

export class RunRepo {
  private store: StoreDb;

  constructor(store: StoreDb) {
    this.store = store;
  }

  private get db() {
    return this.store.db;
  }

  createRun(input: {
    id: string;
    workflow: string;
    trigger: string;
    startedAt: string;
    event: Event;
    status?: "running" | "queued";
    parentRunId?: string | null;
  }): void {
    this.db
      .query(
        "INSERT INTO runs (id, workflow, trigger, status, started_at, event, parent_run_id) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        input.id,
        input.workflow,
        input.trigger,
        input.status ?? "running",
        input.startedAt,
        toJson(input.event),
        input.parentRunId ?? null
      );
  }

  touchRun(id: string): number {
    this.db.query("UPDATE runs SET attempts = attempts + 1 WHERE id = ?").run(id);
    const row = this.db
      .query<{ attempts: number }, [string]>("SELECT attempts FROM runs WHERE id = ?")
      .get(id);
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
      .query("UPDATE runs SET status = ?, finished_at = ?, duration_ms = ?, error = ? WHERE id = ?")
      .run(input.status, input.finishedAt, input.durationMs, input.error, input.id);
  }

  markRunRunning(id: string): void {
    this.db
      .query("UPDATE runs SET status = 'running', finished_at = NULL WHERE id = ?")
      .run(id);
  }

  markRunSuspended(id: string, durationMs?: number): void {
    if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
      this.db
        .query("UPDATE runs SET status = 'suspended', finished_at = NULL, duration_ms = ? WHERE id = ?")
        .run(durationMs, id);
      return;
    }
    this.db
      .query("UPDATE runs SET status = 'suspended', finished_at = NULL WHERE id = ?")
      .run(id);
  }

  getRunStatus(id: string): string | undefined {
    const row = this.db
      .query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?")
      .get(id);
    return row?.status;
  }

  log(runId: string, step: string | null, level: string, message: string): RunLog {
    const ts = nowIso();
    const res = this.db
      .query("INSERT INTO run_logs (run_id, ts, step, level, message) VALUES (?, ?, ?, ?, ?)")
      .run(runId, ts, step, level, message);
    return {
      id: Number(res.lastInsertRowid),
      ts,
      step,
      level,
      message,
    };
  }

  logsAfter(runId: string, afterId: number): RunLog[] {
    return this.db
      .query<RunLog, [string, number]>(
        "SELECT id, ts, step, level, message FROM run_logs WHERE run_id = ? AND id > ? ORDER BY id"
      )
      .all(runId, afterId);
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
      .query(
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
      .query(
        `INSERT INTO step_meta (run_id, step, language, source) VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, step) DO UPDATE SET language = excluded.language, source = excluded.source`
      )
      .run(runId, step, language ?? null, source);
  }

  getRun(id: string): {
    run: RunRecord;
    steps: StepRecord[];
    logs: RunLog[];
    /** Workflow-level exports that are not step outputs (e.g. code-first $.export). */
    customExports?: Record<string, unknown>;
  } | undefined {
    const run = this.db.query<RunRecord, [string]>("SELECT * FROM runs WHERE id = ?").get(id);
    if (!run) return undefined;
    const steps = this.db
      .query<StepRecord, [string]>(
        `SELECT e.step, e.status, e.duration_ms, e.data, e.error, m.language, m.source
         FROM step_exports e LEFT JOIN step_meta m ON m.run_id = e.run_id AND m.step = e.step
         WHERE e.run_id = ? ORDER BY e.rowid`
      )
      .all(id);
    const logs = this.db
      .query<RunLog, [string]>(
        "SELECT id, ts, step, level, message FROM run_logs WHERE run_id = ? ORDER BY id"
      )
      .all(id);
    const exportRow = this.db
      .query<{ data: string }, [string]>("SELECT data FROM run_custom_exports WHERE run_id = ?")
      .get(id);
    const parsed = exportRow ? fromJson<Record<string, unknown>>(exportRow.data) : undefined;
    const customExports =
      parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
    return { run, steps, logs, ...(customExports ? { customExports } : {}) };
  }

  /** Persist only exports that differ from step outputs; step values live in step_exports. */
  saveRunCustomExports(runId: string, exports: Record<string, unknown>): void {
    this.db
      .query(
        `INSERT INTO run_custom_exports (run_id, data) VALUES (?, ?)
         ON CONFLICT(run_id) DO UPDATE SET data = excluded.data`
      )
      .run(runId, toJson(exports));
  }

  listRuns(workflow?: string, limit = 50): RunRecord[] {
    if (workflow) {
      return this.db
        .query<RunRecord, [string, number]>(
          "SELECT * FROM runs WHERE workflow = ? ORDER BY started_at DESC LIMIT ?"
        )
        .all(workflow, limit);
    }
    return this.db
      .query<RunRecord, [number]>("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?")
      .all(limit);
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
    return this.db.query<RunRecord, (string | number)[]>(sql).all(...params, limit, offset);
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
      .query<{ count: number }, string[]>(
        `SELECT COUNT(*) AS count FROM runs${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`
      )
      .get(...params);
    return row?.count ?? 0;
  }

  listChildRuns(parentRunId: string): RunRecord[] {
    return this.db
      .query<RunRecord, [string]>(
        "SELECT * FROM runs WHERE parent_run_id = ? ORDER BY started_at ASC LIMIT 100"
      )
      .all(parentRunId);
  }

  private windowStartIso(days: number): string {
    const count = Math.max(1, Math.min(365, Math.trunc(Number.isFinite(days) ? days : 7)));
    const now = new Date();
    const start = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (count - 1))
    );
    return start.toISOString();
  }

  /** Per-day run status counts for the last `days` UTC calendar days (including today). */
  runDailySummary(days: number): DailyRunSummary[] {
    const count = Math.max(1, Math.min(365, Math.trunc(Number.isFinite(days) ? days : 7)));
    const now = new Date();
    const dates: string[] = [];
    for (let i = count - 1; i >= 0; i -= 1) {
      const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
      dates.push(day.toISOString().slice(0, 10));
    }
    const map = new Map<string, DailyRunSummary>();
    for (const date of dates) {
      map.set(date, { date, succeeded: 0, failed: 0, exited: 0, timedOut: 0, cancelled: 0 });
    }
    const rows = this.db
      .query<{ date: string; status: string; count: number }, [string]>(
        `SELECT substr(started_at, 1, 10) AS date, status, COUNT(*) AS count
         FROM runs WHERE substr(started_at, 1, 10) >= ? GROUP BY date, status`
      )
      .all(dates[0]);
    for (const row of rows) {
      const bucket = map.get(row.date);
      if (!bucket) continue;
      if (row.status === "succeeded") bucket.succeeded += row.count;
      else if (row.status === "failed") bucket.failed += row.count;
      else if (row.status === "exited") bucket.exited += row.count;
      else if (row.status === "timed_out") bucket.timedOut += row.count;
      else if (row.status === "cancelled") bucket.cancelled += row.count;
    }
    return dates.map((date) => map.get(date)!);
  }

  private healthForWorkflow(workflow: string, sinceIso: string): WorkflowHealthSummary {
    const rows = this.db
      .query<{ status: string; count: number }, [string, string]>(
        "SELECT status, COUNT(*) AS count FROM runs WHERE workflow = ? AND started_at >= ? GROUP BY status"
      )
      .all(workflow, sinceIso);
    let runs = 0;
    let succeeded = 0;
    let totalFailed = 0;
    for (const row of rows) {
      runs += row.count;
      if (row.status === "succeeded") succeeded += row.count;
      else if (row.status === "failed" || row.status === "timed_out") totalFailed += row.count;
    }
    const unresolved = this.db
      .query<{ count: number }, [string, string]>(
        `SELECT COUNT(*) AS count FROM runs r
         WHERE r.workflow = ?
           AND r.status IN ('failed', 'timed_out')
           AND r.started_at >= ?
           AND r.dismissed_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM runs ok
             WHERE ok.workflow = r.workflow
               AND ok.status IN ('succeeded', 'exited')
               AND (ok.started_at > r.started_at OR (ok.started_at = r.started_at AND ok.rowid > r.rowid))
           )`
      )
      .get(workflow, sinceIso);
    const failures = unresolved?.count ?? 0;
    const denominator = succeeded + totalFailed;
    const last =
      failures > 0
        ? this.db
            .query<{ started_at: string; error: string | null }, [string, string]>(
              `SELECT r.started_at, r.error FROM runs r
               WHERE r.workflow = ?
                 AND r.status IN ('failed', 'timed_out')
                 AND r.started_at >= ?
                 AND r.dismissed_at IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM runs ok
                   WHERE ok.workflow = r.workflow
                     AND ok.status IN ('succeeded', 'exited')
                     AND (ok.started_at > r.started_at OR (ok.started_at = r.started_at AND ok.rowid > r.rowid))
                 )
               ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`
            )
            .get(workflow, sinceIso)
        : null;
    return {
      workflow,
      runs,
      failures,
      successRate: denominator > 0 ? Math.round((succeeded / denominator) * 1000) / 10 : 100,
      lastFailedAt: last?.started_at ?? null,
      lastError: last?.error ?? null,
    };
  }

  /** Run count, unresolved failures, success rate and last error per workflow in the window. */
  workflowHealthSummary(days: number): WorkflowHealthSummary[] {
    const since = this.windowStartIso(days);
    const workflows = this.db
      .query<{ workflow: string }, [string]>(
        "SELECT DISTINCT workflow FROM runs WHERE started_at >= ? ORDER BY workflow"
      )
      .all(since);
    return workflows.map((row) => this.healthForWorkflow(row.workflow, since));
  }

  workflowHealth(workflow: string, days = 7): WorkflowHealthSummary {
    return this.healthForWorkflow(workflow, this.windowStartIso(days));
  }

  recentFailures(days: number, limit = 5): RunRecord[] {
    const since = this.windowStartIso(days);
    const capped = Math.max(1, Math.min(50, Math.trunc(limit)));
    return this.db
      .query<RunRecord, [string, number]>(
        `SELECT r.* FROM runs r
         WHERE r.status IN ('failed', 'timed_out')
           AND r.started_at >= ?
           AND r.dismissed_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM runs ok
             WHERE ok.workflow = r.workflow
               AND ok.status IN ('succeeded', 'exited')
               AND (ok.started_at > r.started_at OR (ok.started_at = r.started_at AND ok.rowid > r.rowid))
           )
         ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?`
      )
      .all(since, capped);
  }

  dismissRun(id: string): boolean {
    const result = this.db
      .query("UPDATE runs SET dismissed_at = ? WHERE id = ? AND status IN ('failed', 'timed_out')")
      .run(nowIso(), id);
    return Number(result.changes) > 0;
  }

  deleteRun(id: string): boolean {
    return this.store.transaction(() => {
      this.db.query("UPDATE events SET run_id = NULL WHERE run_id = ?").run(id);
      const result = this.db.query("DELETE FROM runs WHERE id = ?").run(id);
      return Number(result.changes) > 0;
    });
  }

  listUnfinishedRuns(): RunRecord[] {
    return this.db
      .query<RunRecord, []>("SELECT * FROM runs WHERE status = 'running' ORDER BY started_at")
      .all();
  }

  listQueuedRuns(): RunRecord[] {
    return this.db
      .query<RunRecord, []>("SELECT * FROM runs WHERE status = 'queued' ORDER BY started_at")
      .all();
  }

  completedSteps(runId: string): Map<string, unknown> {
    const rows = this.db
      .query<{ step: string; data: string | null }, [string]>(
        "SELECT step, data FROM step_exports WHERE run_id = ? AND status = 'succeeded'"
      )
      .all(runId);
    const result = new Map<string, unknown>();
    for (const row of rows) {
      result.set(row.step, fromJson<unknown>(row.data));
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
      .query<{ status: string; count: number }, []>(
        "SELECT status, COUNT(*) AS count FROM runs GROUP BY status"
      )
      .all();
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = row.count;
    const events = this.db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM events")
      .get();
    return {
      runs: rows.reduce((total, row) => total + row.count, 0),
      failed: counts.failed ?? 0,
      running: counts.running ?? 0,
      suspended: counts.suspended ?? 0,
      queued: counts.queued ?? 0,
      succeeded: counts.succeeded ?? 0,
      cancelled: counts.cancelled ?? 0,
      timed_out: counts.timed_out ?? 0,
      events: events?.count ?? 0,
    };
  }

  prune(options: {
    retentionDays?: number;
    maxRunsPerWorkflow?: number;
    maxVersionsPerWorkflow?: number;
    now?: Date;
  } = {}): { runs: number; events: number; versions: number; idempotency: number; kv: number } {
    const now = options.now ?? new Date();
    const days = Math.max(0, options.retentionDays ?? 30);
    const maxRuns = Math.max(1, options.maxRunsPerWorkflow ?? 500);
    const maxVersions = Math.max(1, options.maxVersionsPerWorkflow ?? 50);
    const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

    return this.store.transaction(() => {
      const runs = Number(
        this.db
          .query(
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
            "DELETE FROM run_custom_exports WHERE run_id NOT IN (SELECT id FROM runs);" +
            "DELETE FROM suspensions WHERE run_id NOT IN (SELECT id FROM runs);"
        );
      }

      const events = Number(
        this.db.query("DELETE FROM events WHERE created_at < ?").run(cutoff).changes
      );

      const versions = Number(
        this.db
          .query(
            `DELETE FROM workflow_versions
             WHERE rowid IN (
               SELECT v.rowid FROM workflow_versions v
               JOIN workflows w ON w.workflow = v.workflow
               WHERE v.version != COALESCE(w.deployed_version, -1)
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
        this.db.query("DELETE FROM idempotency_keys WHERE created_at < ?").run(cutoff).changes
      );
      const kv = Number(
        this.db
          .query("DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at <= ?")
          .run(now.toISOString()).changes
      );
      return { runs, events, versions, idempotency, kv };
    });
  }

  /* ------------------------------------------------------------ suspensions */

  setSuspension(input: { runId: string; workflow: string; step: string; resumeAt: string }): void {
    this.db
      .query(
        `INSERT INTO suspensions (run_id, workflow, step, resume_at, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET step = excluded.step, resume_at = excluded.resume_at`
      )
      .run(input.runId, input.workflow, input.step, input.resumeAt, nowIso());
  }

  getSuspension(runId: string): Suspension | undefined {
    const row = this.db
      .query<SuspensionRow, [string]>("SELECT * FROM suspensions WHERE run_id = ?")
      .get(runId);
    return row ? suspensionFromRow(row) : undefined;
  }

  deleteSuspension(runId: string): void {
    this.db.query("DELETE FROM suspensions WHERE run_id = ?").run(runId);
  }

  dueSuspensions(now = nowIso()): Suspension[] {
    return this.db
      .query<SuspensionRow, [string]>(
        "SELECT * FROM suspensions WHERE resume_at <= ? ORDER BY resume_at"
      )
      .all(now)
      .map(suspensionFromRow);
  }
}
