import type { Trigger, WorkflowStepKind } from "../../sdk/types.ts";
import { renameWorkflowWebhookTriggers } from "../webhooks.ts";
import type { StoreDb } from "./db.ts";
import {
  fromJson,
  nowIso,
  pickWorkflowMeta,
  toJson,
  type StoredStep,
  type WorkflowMeta,
  type WorkflowStepRow,
  type WorkflowVersion,
  type WorkflowVersionSummary,
} from "./types.ts";

interface WorkflowRow {
  workflow: string;
  display_name: string | null;
  category: string | null;
  description: string | null;
  triggers: string;
  timeout_ms: number | null;
  retries: number | null;
  concurrency: number | null;
  max_queue: number | null;
  sync_response: number | null;
  enabled: number;
  deployed_version: number | null;
  source: string | null;
  mute_alerts: number | null;
  error_webhook: string | null;
  created_at: string;
  updated_at: string;
}

function metaFromRow(row: WorkflowRow): WorkflowMeta {
  const parsed = fromJson<Trigger[]>(row.triggers);
  return {
    workflow: row.workflow,
    displayName: row.display_name ?? null,
    category: row.category ?? null,
    description: row.description,
    // Empty triggers means "no override" for code-first workflows.
    triggers: parsed ?? [],
    timeoutMs: row.timeout_ms,
    retries: row.retries ?? null,
    concurrency: row.concurrency,
    maxQueue: row.max_queue,
    syncResponse: row.sync_response === null ? null : Boolean(row.sync_response),
    enabled: row.enabled === null || row.enabled === undefined ? true : Boolean(row.enabled),
    activeVersion: row.deployed_version,
    source: row.source,
    muteAlerts: Boolean(row.mute_alerts),
    errorWebhook: row.error_webhook ?? null,
    updatedAt: row.updated_at,
  };
}

function renameVersionMeta(raw: string, oldName: string, newName: string): string {
  const parsed = fromJson<unknown>(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
  const source = parsed as Record<string, unknown>;
  const meta: Record<string, unknown> = { ...source, workflow: newName };
  if (Array.isArray(source.triggers)) {
    meta.triggers = renameWorkflowWebhookTriggers(source.triggers as Trigger[], oldName, newName);
  }
  return toJson(meta);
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
    const current = this.getWorkflowMeta(input.workflow);
    const now = nowIso();
    const syncResponse =
      input.syncResponse === undefined ? current?.syncResponse ?? null : input.syncResponse;
    const triggers = input.triggers === undefined ? current?.triggers ?? [] : input.triggers;
    const enabled = input.enabled === undefined ? current?.enabled ?? true : input.enabled;
    const activeVersion =
      input.activeVersion === undefined ? current?.activeVersion ?? null : input.activeVersion;
    const muteAlerts =
      input.muteAlerts === undefined ? current?.muteAlerts ?? false : Boolean(input.muteAlerts);
    const errorWebhook =
      input.errorWebhook === undefined ? current?.errorWebhook ?? null : input.errorWebhook;

    this.db
      .query(
        `INSERT INTO workflows
         (workflow, display_name, category, description, triggers, timeout_ms, retries, concurrency, max_queue, sync_response, enabled, deployed_version, source, mute_alerts, error_webhook, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow) DO UPDATE SET
           display_name = excluded.display_name,
           category = excluded.category,
           description = excluded.description,
           triggers = excluded.triggers,
           timeout_ms = excluded.timeout_ms,
           retries = excluded.retries,
           concurrency = excluded.concurrency,
           max_queue = excluded.max_queue,
           sync_response = excluded.sync_response,
           enabled = excluded.enabled,
           deployed_version = excluded.deployed_version,
           source = excluded.source,
           mute_alerts = excluded.mute_alerts,
           error_webhook = excluded.error_webhook,
           updated_at = excluded.updated_at`
      )
      .run(
        input.workflow,
        input.displayName === undefined ? current?.displayName ?? null : input.displayName,
        input.category === undefined ? current?.category ?? null : input.category,
        input.description === undefined ? current?.description ?? null : input.description,
        toJson(triggers),
        input.timeoutMs === undefined ? current?.timeoutMs ?? null : input.timeoutMs,
        input.retries === undefined ? current?.retries ?? null : input.retries,
        input.concurrency === undefined ? current?.concurrency ?? null : input.concurrency,
        input.maxQueue === undefined ? current?.maxQueue ?? null : input.maxQueue,
        syncResponse === null ? null : Number(syncResponse),
        enabled ? 1 : 0,
        activeVersion,
        input.source === undefined ? current?.source ?? null : input.source,
        muteAlerts ? 1 : 0,
        errorWebhook,
        now,
        now
      );
  }

  setWorkflowEnabled(workflow: string, enabled: boolean): void {
    const existing = this.getWorkflowMeta(workflow);
    const now = nowIso();
    if (!existing) {
      this.db
        .query(
          `INSERT INTO workflows (workflow, description, triggers, enabled, deployed_version, source, created_at, updated_at)
           VALUES (?, NULL, '[]', ?, NULL, NULL, ?, ?)`
        )
        .run(workflow, enabled ? 1 : 0, now, now);
      return;
    }
    this.db
      .query("UPDATE workflows SET enabled = ?, updated_at = ? WHERE workflow = ?")
      .run(enabled ? 1 : 0, now, workflow);
  }

  setActiveVersion(workflow: string, version: number | null): void {
    const existing = this.getWorkflowMeta(workflow);
    if (!existing) {
      this.upsertWorkflowMeta({ workflow, activeVersion: version });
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
          step.language ?? (kind === "delay" || kind === "http" || kind === "filter" ? "" : "node"),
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
          input.language ?? (kind === "delay" || kind === "http" || kind === "filter" ? "" : "node"),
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
      language:
        input.language ??
        (nextKind === "delay" || nextKind === "http" || nextKind === "filter"
          ? ""
          : current.language || "node"),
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
          step.language ?? (kind === "delay" || kind === "http" || kind === "filter" ? "" : "node"),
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

  /**
   * Rename a workflow and migrate all rows keyed by its ID in one transaction.
   * Data Store rows use the workflow name as their namespace, so those move too.
   */
  renameWorkflow(oldName: string, newName: string, nextTriggers?: Trigger[]): void {
    this.store.transaction(() => {
      const existing = this.getWorkflowMeta(oldName);
      if (!existing) throw new Error(`unknown workflow "${oldName}"`);
      if (oldName === newName) throw new Error("new workflow name must differ from the current name");

      const workflowConflict =
        this.getWorkflowMeta(newName) ||
        this.db
          .query<{ workflow: string }, [string]>(
            "SELECT workflow FROM workflow_steps WHERE workflow = ? LIMIT 1"
          )
          .get(newName) ||
        this.db
          .query<{ workflow: string }, [string]>(
            "SELECT workflow FROM workflow_versions WHERE workflow = ? LIMIT 1"
          )
          .get(newName);
      if (workflowConflict) throw new Error(`workflow "${newName}" already exists`);

      const dataConflict =
        this.db
          .query<{ namespace: string }, [string]>(
            "SELECT namespace FROM kv WHERE namespace = ? LIMIT 1"
          )
          .get(newName) ||
        this.db
          .query<{ name: string }, [string]>("SELECT name FROM data_stores WHERE name = ?")
          .get(newName);
      if (dataConflict) throw new Error(`data store "${newName}" already exists`);

      const triggers =
        nextTriggers ??
        renameWorkflowWebhookTriggers(
          existing.triggers.length > 0 ? existing.triggers : [{ type: "manual" }],
          oldName,
          newName
        );
      const now = nowIso();

      this.db
        .query("UPDATE workflows SET workflow = ?, triggers = ?, updated_at = ? WHERE workflow = ?")
        .run(newName, toJson(triggers), now, oldName);
      this.db.query("UPDATE workflow_steps SET workflow = ? WHERE workflow = ?").run(newName, oldName);

      const seeded = this.db
        .query<{ seeded_at: string; dismissed: number }, [string]>(
          "SELECT seeded_at, dismissed FROM workflow_seeded WHERE workflow = ?"
        )
        .get(oldName);
      this.db.query("DELETE FROM workflow_seeded WHERE workflow = ?").run(oldName);
      this.db
        .query(
          `INSERT INTO workflow_seeded (workflow, seeded_at, dismissed) VALUES (?, ?, ?)
           ON CONFLICT(workflow) DO UPDATE SET seeded_at = excluded.seeded_at, dismissed = excluded.dismissed`
        )
        .run(newName, seeded?.seeded_at ?? now, seeded?.dismissed ?? 0);
      // Keep a dismissed marker for the old ID so a disk declarative file with
      // the old name is not re-seeded on reload (same behavior as deleting it).
      this.db
        .query(
          `INSERT INTO workflow_seeded (workflow, seeded_at, dismissed) VALUES (?, ?, 1)
           ON CONFLICT(workflow) DO UPDATE SET dismissed = 1`
        )
        .run(oldName, now);

      const versions = this.db
        .query<{ version: number; meta: string }, [string]>(
          "SELECT version, meta FROM workflow_versions WHERE workflow = ?"
        )
        .all(oldName);
      const updateVersion = this.db.query(
        "UPDATE workflow_versions SET workflow = ?, meta = ? WHERE workflow = ? AND version = ?"
      );
      for (const version of versions) {
        updateVersion.run(
          newName,
          renameVersionMeta(version.meta, oldName, newName),
          oldName,
          version.version
        );
      }

      this.db.query("UPDATE runs SET workflow = ? WHERE workflow = ?").run(newName, oldName);
      this.db.query("UPDATE events SET workflow = ? WHERE workflow = ?").run(newName, oldName);
      this.db
        .query("UPDATE idempotency_keys SET workflow = ? WHERE workflow = ?")
        .run(newName, oldName);
      this.db.query("UPDATE suspensions SET workflow = ? WHERE workflow = ?").run(newName, oldName);

      const movedKv = Number(
        this.db.query("UPDATE kv SET namespace = ? WHERE namespace = ?").run(newName, oldName)
          .changes
      );
      const dataStore = this.db
        .query<{ name: string }, [string]>("SELECT name FROM data_stores WHERE name = ?")
        .get(oldName);
      if (dataStore) {
        this.db.query("UPDATE data_stores SET name = ? WHERE name = ?").run(newName, oldName);
      } else if (movedKv > 0) {
        this.db
          .query("INSERT OR IGNORE INTO data_stores (name, created_at) VALUES (?, ?)")
          .run(newName, now);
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

  createVersion(
    workflow: string,
    steps: StoredStep[],
    meta: WorkflowMeta,
    createdAt: string = nowIso()
  ): number {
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
        .run(workflow, version, toJson(steps), toJson(meta), createdAt);
      return version;
    });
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
    const createdAt = audit.createdAt ?? nowIso();
    return this.store.transaction(() => {
      const version = this.createVersion(
        workflow,
        steps,
        {
          ...meta,
          note: audit.note,
          actor: audit.actor,
          createdAt,
          updatedAt: createdAt,
          activeVersion: null,
        },
        createdAt
      );
      this.upsertWorkflowMeta({ ...meta, activeVersion: version });
      return version;
    });
  }

  activateVersion(workflow: string, version: number): boolean {
    return this.store.transaction(() => {
      const snapshot = this.getVersion(workflow, version);
      if (!snapshot) return false;
      const current = this.getWorkflowMeta(workflow);
      // Rollback must not accidentally start a paused workflow, nor pause an active one.
      const enabled = current ? current.enabled : snapshot.meta.enabled;
      const meta = snapshot.meta;
      this.replaceWorkflowSteps(workflow, snapshot.steps);
      this.upsertWorkflowMeta({
        workflow,
        ...pickWorkflowMeta({
          displayName: meta.displayName ?? null,
          category: meta.category ?? null,
          description: meta.description ?? null,
          triggers: meta.triggers ?? [],
          timeoutMs: meta.timeoutMs ?? null,
          retries: meta.retries ?? null,
          concurrency: meta.concurrency ?? null,
          maxQueue: meta.maxQueue ?? null,
          syncResponse: meta.syncResponse ?? null,
          muteAlerts: meta.muteAlerts ?? false,
          errorWebhook: meta.errorWebhook ?? null,
          source: meta.source ?? null,
        }),
        enabled,
        activeVersion: version,
      });
      return true;
    });
  }

  listVersions(workflow: string): WorkflowVersionSummary[] {
    const active = this.getWorkflowMeta(workflow)?.activeVersion ?? null;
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
        active: row.version === active,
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
    const raw = fromJson<Partial<WorkflowMeta>>(row.meta);
    const meta: WorkflowMeta = {
      workflow: raw?.workflow ?? row.workflow,
      displayName: raw?.displayName ?? null,
      category: raw?.category ?? null,
      description: raw?.description ?? null,
      triggers: raw?.triggers ?? [],
      timeoutMs: raw?.timeoutMs ?? null,
      retries: raw?.retries ?? null,
      concurrency: raw?.concurrency ?? null,
      maxQueue: raw?.maxQueue ?? null,
      syncResponse: raw?.syncResponse ?? null,
      muteAlerts: raw?.muteAlerts ?? false,
      errorWebhook: raw?.errorWebhook ?? null,
      enabled: raw?.enabled ?? true,
      activeVersion: raw?.activeVersion ?? null,
      source: raw?.source ?? null,
      updatedAt: raw?.updatedAt ?? row.created_at,
      note: raw?.note ?? null,
      actor: raw?.actor ?? null,
      createdAt: raw?.createdAt ?? row.created_at,
    };
    return {
      workflow: row.workflow,
      version: row.version,
      steps: fromJson<StoredStep[]>(row.steps) ?? [],
      meta,
      createdAt: row.created_at,
    };
  }

  deleteVersion(
    workflow: string,
    version: number
  ): { deleted: boolean; active: boolean; activeVersion: number | null } {
    return this.store.transaction(() => {
      const currentActive = this.getWorkflowMeta(workflow)?.activeVersion ?? null;
      if (currentActive === version) {
        return { deleted: false, active: true, activeVersion: currentActive };
      }
      const result = this.db
        .query("DELETE FROM workflow_versions WHERE workflow = ? AND version = ?")
        .run(workflow, version);
      return {
        deleted: Number(result.changes) > 0,
        active: false,
        activeVersion: currentActive,
      };
    });
  }
}
