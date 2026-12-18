import type { Trigger, WorkflowStepKind } from "../../sdk/types.ts";
import type { StoreDb } from "./db.ts";
import {
  fromJson,
  nowIso,
  toJson,
  type StoredStep,
  type WorkflowMeta,
  type WorkflowStepRow,
  type WorkflowVersion,
  type WorkflowVersionSummary,
} from "./types.ts";

interface WorkflowRow {
  workflow: string;
  description: string | null;
  triggers: string;
  timeout_ms: number | null;
  concurrency: number | null;
  max_queue: number | null;
  sync_response: number | null;
  deployed_version: number | null;
  source: string | null;
  created_at: string;
  updated_at: string;
}

function metaFromRow(row: WorkflowRow): WorkflowMeta {
  const parsed = fromJson<Trigger[]>(row.triggers);
  return {
    workflow: row.workflow,
    description: row.description,
    triggers: parsed && parsed.length > 0 ? parsed : [{ type: "manual" }],
    timeoutMs: row.timeout_ms,
    concurrency: row.concurrency,
    maxQueue: row.max_queue,
    syncResponse: row.sync_response === null ? null : Boolean(row.sync_response),
    deployedVersion: row.deployed_version,
    source: row.source,
    updatedAt: row.updated_at,
  };
}

export interface StepWriteInput {
  name: string;
  kind?: WorkflowStepKind;
  language?: string;
  code?: string;
  delayMs?: number | null;
  packages?: string[] | null;
  env?: Record<string, string> | null;
  retries?: number | null;
  timeoutMs?: number | null;
  condition?: string | null;
  continueOnError?: boolean;
}

export class WorkflowRepo {
  private store: StoreDb;

  constructor(store: StoreDb) {
    this.store = store;
  }

  private get db() {
    return this.store.db;
  }

  listWorkflows(): WorkflowMeta[] {
    const rows = this.db
      .query<WorkflowRow, []>("SELECT * FROM workflows ORDER BY workflow")
      .all();
    return rows.map(metaFromRow);
  }

  getWorkflowMeta(workflow: string): WorkflowMeta | undefined {
    const row = this.db
      .query<WorkflowRow, [string]>("SELECT * FROM workflows WHERE workflow = ?")
      .get(workflow);
    return row ? metaFromRow(row) : undefined;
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
    source?: string | null;
  }): void {
    const current = this.getWorkflowMeta(input.workflow);
    const now = nowIso();
    const syncResponse =
      input.syncResponse === undefined ? current?.syncResponse ?? null : input.syncResponse;
    const triggers =
      input.triggers === undefined
        ? current?.triggers && current.triggers.length > 0
          ? current.triggers
          : [{ type: "manual" } satisfies Trigger]
        : input.triggers.length > 0
          ? input.triggers
          : [{ type: "manual" } satisfies Trigger];

    this.db
      .query(
        `INSERT INTO workflows
         (workflow, description, triggers, timeout_ms, concurrency, max_queue, sync_response, deployed_version, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow) DO UPDATE SET
           description = excluded.description,
           triggers = excluded.triggers,
           timeout_ms = excluded.timeout_ms,
           concurrency = excluded.concurrency,
           max_queue = excluded.max_queue,
           sync_response = excluded.sync_response,
           deployed_version = excluded.deployed_version,
           source = excluded.source,
           updated_at = excluded.updated_at`
      )
      .run(
        input.workflow,
        input.description === undefined ? current?.description ?? null : input.description,
        toJson(triggers),
        input.timeoutMs === undefined ? current?.timeoutMs ?? null : input.timeoutMs,
        input.concurrency === undefined ? current?.concurrency ?? null : input.concurrency,
        input.maxQueue === undefined ? current?.maxQueue ?? null : input.maxQueue,
        syncResponse === null ? null : Number(syncResponse),
        input.deployedVersion === undefined
          ? current?.deployedVersion ?? null
          : input.deployedVersion,
        input.source === undefined ? current?.source ?? null : input.source,
        now,
        now
      );
  }

  setDeployedVersion(workflow: string, version: number | null): void {
    const existing = this.getWorkflowMeta(workflow);
    if (!existing) {
      this.upsertWorkflowMeta({ workflow, deployedVersion: version });
      return;
    }
    this.db
      .query("UPDATE workflows SET deployed_version = ?, updated_at = ? WHERE workflow = ?")
      .run(version, nowIso(), workflow);
  }

  /* --------------------------------------------------------- workflow steps */

  listWorkflowSteps(workflow: string): WorkflowStepRow[] {
    return this.db
      .query<WorkflowStepRow, [string]>(
        "SELECT * FROM workflow_steps WHERE workflow = ? ORDER BY position, name"
      )
      .all(workflow);
  }

  isWorkflowSeeded(workflow: string): boolean {
    const row = this.db
      .query<{ workflow: string }, [string]>(
        "SELECT workflow FROM workflow_seeded WHERE workflow = ?"
      )
      .get(workflow);
    return Boolean(row);
  }

  isWorkflowDismissed(workflow: string): boolean {
    const row = this.db
      .query<{ dismissed: number }, [string]>(
        "SELECT dismissed FROM workflow_seeded WHERE workflow = ?"
      )
      .get(workflow);
    return Boolean(row?.dismissed);
  }

  markWorkflowSeeded(workflow: string, dismissed = false): void {
    this.db
      .query(
        `INSERT INTO workflow_seeded (workflow, seeded_at, dismissed) VALUES (?, ?, ?)
         ON CONFLICT(workflow) DO UPDATE SET dismissed = excluded.dismissed`
      )
      .run(workflow, nowIso(), dismissed ? 1 : 0);
  }

  seedWorkflowSteps(workflow: string, steps: StepWriteInput[]): void {
    if (this.isWorkflowSeeded(workflow)) return;
    const now = nowIso();
    this.store.transaction(() => {
      let position = this.nextPosition(workflow);
      const insert = this.db.query(
        `INSERT OR IGNORE INTO workflow_steps
         (workflow, name, kind, language, code, delay_ms, packages, env, retries, timeout_ms, condition, continue_on_error, position, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const step of steps) {
        const kind = step.kind ?? "code";
        insert.run(
          workflow,
          step.name,
          kind,
          step.language ?? (kind === "delay" ? "" : "node"),
          step.code ?? "",
          step.delayMs ?? null,
          step.packages ? toJson(step.packages) : null,
          step.env ? toJson(step.env) : null,
          step.retries ?? null,
          step.timeoutMs ?? null,
          step.condition ?? null,
          step.continueOnError ? 1 : 0,
          position,
          now
        );
        position += 1;
      }
      this.markWorkflowSeeded(workflow, false);
    });
  }

  seedWorkflowDefinition(
    meta: Parameters<WorkflowRepo["upsertWorkflowMeta"]>[0],
    steps: StepWriteInput[]
  ): void {
    if (this.isWorkflowSeeded(meta.workflow)) return;
    this.store.transaction(() => {
      if (!this.getWorkflowMeta(meta.workflow)) {
        this.upsertWorkflowMeta(meta);
      }
      this.seedWorkflowSteps(meta.workflow, steps);
    });
  }

  addWorkflowStep(input: StepWriteInput & { workflow: string; position?: number }): void {
    this.store.transaction(() => {
      const count = this.countWorkflowSteps(input.workflow);
      const position = Math.max(0, Math.min(input.position ?? count, count));
      const kind = input.kind ?? "code";
      this.db
        .query("UPDATE workflow_steps SET position = position + 1 WHERE workflow = ? AND position >= ?")
        .run(input.workflow, position);
      this.db
        .query(
          `INSERT INTO workflow_steps
           (workflow, name, kind, language, code, delay_ms, packages, env, retries, timeout_ms, condition, continue_on_error, position, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.workflow,
          input.name,
          kind,
          input.language ?? (kind === "delay" ? "" : "node"),
          input.code ?? "",
          input.delayMs ?? null,
          input.packages ? toJson(input.packages) : null,
          input.env ? toJson(input.env) : null,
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
    kind?: WorkflowStepKind;
    code?: string;
    language?: string;
    delayMs?: number | null;
    packages?: string[] | null;
    env?: Record<string, string> | null;
    retries?: number | null;
    timeoutMs?: number | null;
    condition?: string | null;
    continueOnError?: boolean;
  }): void {
    const current = this.db
      .query<WorkflowStepRow, [string, string]>(
        "SELECT * FROM workflow_steps WHERE workflow = ? AND name = ?"
      )
      .get(input.workflow, input.name);
    if (!current) throw new Error(`unknown step "${input.name}" in workflow "${input.workflow}"`);
    const nextKind = (input.kind ?? current.kind ?? "code") as WorkflowStepKind;
    const next = {
      name: input.newName ?? current.name,
      kind: nextKind,
      code: input.code ?? current.code,
      language: input.language ?? (nextKind === "delay" ? "" : current.language || "node"),
      delayMs: input.delayMs === undefined ? current.delay_ms : input.delayMs,
      packages: input.packages === undefined ? current.packages : input.packages ? toJson(input.packages) : null,
      env: input.env === undefined ? current.env : input.env ? toJson(input.env) : null,
      retries: input.retries === undefined ? current.retries : input.retries,
      timeoutMs: input.timeoutMs === undefined ? current.timeout_ms : input.timeoutMs,
      condition: input.condition === undefined ? current.condition : input.condition,
      continueOnError:
        input.continueOnError === undefined ? Boolean(current.continue_on_error) : input.continueOnError,
    };
    this.db
      .query(
        `UPDATE workflow_steps SET name = ?, kind = ?, code = ?, language = ?, delay_ms = ?, packages = ?, env = ?,
         retries = ?, timeout_ms = ?, condition = ?, continue_on_error = ?, updated_at = ?
         WHERE workflow = ? AND name = ?`
      )
      .run(
        next.name,
        next.kind,
        next.code,
        next.language,
        next.delayMs,
        next.packages,
        next.env,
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
    this.store.transaction(() => {
      this.db
        .query("DELETE FROM workflow_steps WHERE workflow = ? AND name = ?")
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
    this.store.transaction(() => {
      const update = this.db.query(
        "UPDATE workflow_steps SET position = ? WHERE workflow = ? AND name = ?"
      );
      rows.forEach((row, index) => update.run(index, workflow, row.name));
    });
    return true;
  }

  replaceWorkflowSteps(workflow: string, steps: StepWriteInput[]): void {
    this.store.transaction(() => {
      this.db.query("DELETE FROM workflow_steps WHERE workflow = ?").run(workflow);
      const insert = this.db.query(
        `INSERT INTO workflow_steps
         (workflow, name, kind, language, code, delay_ms, packages, env, retries, timeout_ms, condition, continue_on_error, position, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const now = nowIso();
      steps.forEach((step, index) => {
        const kind = step.kind ?? "code";
        insert.run(
          workflow,
          step.name,
          kind,
          step.language ?? (kind === "delay" ? "" : "node"),
          step.code ?? "",
          step.delayMs ?? null,
          step.packages ? toJson(step.packages) : null,
          step.env ? toJson(step.env) : null,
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
      .query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM workflow_steps WHERE workflow = ?"
      )
      .get(workflow);
    return row?.count ?? 0;
  }

  resetWorkflowSeeding(workflow: string): void {
    this.db.query("DELETE FROM workflow_seeded WHERE workflow = ?").run(workflow);
  }

  deleteWorkflowData(workflow: string, options: { keepDismissed?: boolean } = {}): void {
    this.store.transaction(() => {
      this.db
        .query(
          "UPDATE runs SET status = 'cancelled', finished_at = ?, error = 'workflow deleted' WHERE workflow = ? AND status IN ('running', 'suspended', 'queued')"
        )
        .run(nowIso(), workflow);
      this.db.query("DELETE FROM workflow_steps WHERE workflow = ?").run(workflow);
      this.db.query("DELETE FROM workflows WHERE workflow = ?").run(workflow);
      this.db.query("DELETE FROM workflow_versions WHERE workflow = ?").run(workflow);
      this.db.query("DELETE FROM suspensions WHERE workflow = ?").run(workflow);
      if (options.keepDismissed !== false) {
        this.markWorkflowSeeded(workflow, true);
      } else {
        this.db.query("DELETE FROM workflow_seeded WHERE workflow = ?").run(workflow);
      }
    });
  }

  private nextPosition(workflow: string): number {
    const row = this.db
      .query<{ next: number }, [string]>(
        "SELECT COALESCE(MAX(position), -1) + 1 AS next FROM workflow_steps WHERE workflow = ?"
      )
      .get(workflow);
    return row?.next ?? 0;
  }

  private compactPositions(workflow: string): void {
    const rows = this.db
      .query<{ name: string }, [string]>(
        "SELECT name FROM workflow_steps WHERE workflow = ? ORDER BY position, name"
      )
      .all(workflow);
    const update = this.db.query(
      "UPDATE workflow_steps SET position = ? WHERE workflow = ? AND name = ?"
    );
    rows.forEach((row, index) => update.run(index, workflow, row.name));
  }

  /* --------------------------------------------------------------- versions */

  createVersion(workflow: string, steps: StoredStep[], meta: WorkflowMeta): number {
    return this.store.transaction(() => {
      const row = this.db
        .query<{ next: number }, [string]>(
          "SELECT COALESCE(MAX(version), 0) + 1 AS next FROM workflow_versions WHERE workflow = ?"
        )
        .get(workflow);
      const version = row?.next ?? 1;
      this.db
        .query(
          "INSERT INTO workflow_versions (workflow, version, steps, meta, created_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(workflow, version, toJson(steps), toJson(meta), nowIso());
      return version;
    });
  }

  publishSnapshot(
    workflow: string,
    steps: StoredStep[],
    meta: Omit<WorkflowMeta, "updatedAt" | "deployedVersion">,
    audit: { note: string | null; actor: string | null; deployedAt: string }
  ): number {
    return this.store.transaction(() => {
      const version = this.createVersion(workflow, steps, {
        ...meta,
        ...audit,
        updatedAt: audit.deployedAt,
        deployedVersion: null,
      });
      this.replaceWorkflowSteps(workflow, steps);
      this.upsertWorkflowMeta({ ...meta, deployedVersion: version });
      return version;
    });
  }

  activateVersion(workflow: string, version: number): boolean {
    return this.store.transaction(() => {
      const snapshot = this.getVersion(workflow, version);
      if (!snapshot) return false;
      const { updatedAt: _updatedAt, ...meta } = snapshot.meta;
      this.replaceWorkflowSteps(workflow, snapshot.steps);
      this.upsertWorkflowMeta({ ...meta, deployedVersion: version });
      return true;
    });
  }

  listVersions(workflow: string): WorkflowVersionSummary[] {
    const deployed = this.getWorkflowMeta(workflow)?.deployedVersion ?? null;
    const rows = this.db
      .query<{ version: number; steps: string; meta: string; created_at: string }, [string]>(
        "SELECT version, steps, meta, created_at FROM workflow_versions WHERE workflow = ? ORDER BY version DESC"
      )
      .all(workflow);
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
      .query<{ workflow: string; version: number; steps: string; meta: string; created_at: string }, [string, number]>(
        "SELECT * FROM workflow_versions WHERE workflow = ? AND version = ?"
      )
      .get(workflow, version);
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
}
