import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { Database } from "bun:sqlite";
import type { Workflow } from "../sdk/types.ts";
import { dataDir, workflowsDir } from "./paths.ts";
import { loadWorkflows } from "./registry.ts";
import { applyMeta, toSeedStepInputs, workflowFromStore } from "./steps.ts";
import { Store } from "./store.ts";
import { pickWorkflowMeta } from "./store/types.ts";

export interface Runtime {
  store: Store;
  workflows: Workflow[];
}

/** Path of the single SQLite database. */
export function storePath(): string {
  return join(dataDir(), "flowkit.db");
}

function legacyRowValue(row: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(row, key) ? row[key] : undefined;
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function boolOrNull(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  return Boolean(value);
}

function textOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function tableNames(db: Database): Set<string> {
  const rows = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  return new Set(rows.map((row) => row.name));
}

function tableColumns(db: Database, table: string): Set<string> {
  const rows = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((row) => row.name));
}

/** Flush the WAL so copying only the main database file loses no rows. */
function checkpointDatabase(file: string): void {
  if (!existsSync(file)) return;
  const db = new Database(file);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }
}

function backupLegacyDatabase(file: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const from = `${file}${suffix}`;
    if (!existsSync(from)) continue;
    const to = `${file}${suffix}.legacy.bak`;
    if (existsSync(to)) rmSync(to, { force: true });
    renameSync(from, to);
  }
}

function removeDatabaseFiles(file: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${file}${suffix}`, { force: true });
    } catch {
      // best effort cleanup after a failed migration
    }
  }
}

interface MergeSummary {
  workflows: string[];
  steps: number;
  secrets: number;
  dataStores: number;
  kv: number;
  settings: number;
}

/**
 * Merge development-only rows into the production baseline database.
 * Existing production rows always win (`INSERT OR IGNORE`); workflows that
 * only exist in development are imported paused (enabled = 0) so a draft cron
 * cannot fire immediately after the upgrade.
 */
function mergeDevelopmentData(store: Store, devPath: string): MergeSummary {
  const summary: MergeSummary = {
    workflows: [],
    steps: 0,
    secrets: 0,
    dataStores: 0,
    kv: 0,
    settings: 0,
  };
  const devDb = new Database(devPath, { readonly: true });
  try {
    const tables = tableNames(devDb);
    const now = new Date().toISOString();

    store.transaction(() => {
      if (tables.has("workflows")) {
        const stepCols = tables.has("workflow_steps")
          ? tableColumns(devDb, "workflow_steps")
          : new Set<string>();
        const seededCols = tables.has("workflow_seeded")
          ? tableColumns(devDb, "workflow_seeded")
          : new Set<string>();
        const workflowRows = devDb
          .query<Record<string, unknown>, []>("SELECT * FROM workflows ORDER BY workflow")
          .all();
        const insertWorkflow = store.db.query(
          `INSERT INTO workflows
           (workflow, description, triggers, timeout_ms, concurrency, max_queue, sync_response,
            enabled, deployed_version, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`
        );
        const insertStep = store.db.query(
          `INSERT OR REPLACE INTO workflow_steps
           (workflow, name, kind, language, code, delay_ms, packages, env, retries, timeout_ms,
            condition, continue_on_error, position, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const insertSeeded = store.db.query(
          "INSERT OR IGNORE INTO workflow_seeded (workflow, seeded_at, dismissed) VALUES (?, ?, ?)"
        );

        for (const row of workflowRows) {
          const name = legacyRowValue(row, "workflow");
          if (typeof name !== "string" || !name) continue;
          if (store.getWorkflowMeta(name)) continue;

          const rawTriggers = legacyRowValue(row, "triggers");
          const triggers =
            typeof rawTriggers === "string" && rawTriggers.trim() ? rawTriggers : "[]";
          const createdAt =
            typeof legacyRowValue(row, "created_at") === "string"
              ? (legacyRowValue(row, "created_at") as string)
              : now;
          const updatedAt =
            typeof legacyRowValue(row, "updated_at") === "string"
              ? (legacyRowValue(row, "updated_at") as string)
              : createdAt;

          insertWorkflow.run(
            name,
            textOrNull(legacyRowValue(row, "description")),
            triggers,
            numOrNull(legacyRowValue(row, "timeout_ms")),
            numOrNull(legacyRowValue(row, "concurrency")),
            numOrNull(legacyRowValue(row, "max_queue")),
            (() => {
              const value = boolOrNull(legacyRowValue(row, "sync_response"));
              return value === null ? null : Number(value);
            })(),
            textOrNull(legacyRowValue(row, "source")),
            createdAt,
            updatedAt
          );

          if (tables.has("workflow_steps") && stepCols.has("workflow")) {
            const order = stepCols.has("position") ? "position, name" : "rowid";
            const stepRows = devDb
              .query<Record<string, unknown>, [string]>(
                `SELECT * FROM workflow_steps WHERE workflow = ? ORDER BY ${order}`
              )
              .all(name);
            stepRows.forEach((stepRow, index) => {
              const stepName = legacyRowValue(stepRow, "name");
              if (typeof stepName !== "string" || !stepName) return;
              const kind = legacyRowValue(stepRow, "kind") === "delay" ? "delay" : "code";
              const language =
                textOrNull(legacyRowValue(stepRow, "language")) ?? (kind === "delay" ? "" : "node");
              const code = textOrNull(legacyRowValue(stepRow, "code")) ?? "";
              const updated =
                textOrNull(legacyRowValue(stepRow, "updated_at")) ?? updatedAt;
              insertStep.run(
                name,
                stepName,
                kind,
                language,
                code,
                numOrNull(legacyRowValue(stepRow, "delay_ms")),
                textOrNull(legacyRowValue(stepRow, "packages")),
                textOrNull(legacyRowValue(stepRow, "env")),
                numOrNull(legacyRowValue(stepRow, "retries")),
                numOrNull(legacyRowValue(stepRow, "timeout_ms")),
                textOrNull(legacyRowValue(stepRow, "condition")),
                legacyRowValue(stepRow, "continue_on_error") ? 1 : 0,
                index,
                updated
              );
              summary.steps += 1;
            });
          }

          if (tables.has("workflow_seeded") && seededCols.has("workflow")) {
            const seeded = devDb
              .query<Record<string, unknown>, [string]>(
                "SELECT * FROM workflow_seeded WHERE workflow = ?"
              )
              .get(name);
            if (seeded) {
              insertSeeded.run(
                name,
                textOrNull(legacyRowValue(seeded, "seeded_at")) ?? now,
                legacyRowValue(seeded, "dismissed") ? 1 : 0
              );
            }
          }

          summary.workflows.push(name);
        }
      }

      if (tables.has("secrets")) {
        const secretCols = tableColumns(devDb, "secrets");
        if (secretCols.has("name")) {
          const order = secretCols.has("env") ? " ORDER BY env, updated_at" : "";
          const rows = devDb.query<Record<string, unknown>, []>(`SELECT * FROM secrets${order}`).all();
          const insert = store.db.query(
            "INSERT OR IGNORE INTO secrets (name, value, updated_at) VALUES (?, ?, ?)"
          );
          for (const row of rows) {
            const name = legacyRowValue(row, "name");
            if (typeof name !== "string" || !name) continue;
            const value = textOrNull(legacyRowValue(row, "value")) ?? "";
            const updated = textOrNull(legacyRowValue(row, "updated_at")) ?? now;
            const result = insert.run(name, value, updated);
            if (Number(result.changes) > 0) summary.secrets += 1;
          }
        }
      }

      if (tables.has("data_stores")) {
        const rows = devDb
          .query<Record<string, unknown>, []>("SELECT * FROM data_stores ORDER BY name")
          .all();
        const insert = store.db.query(
          "INSERT OR IGNORE INTO data_stores (name, created_at) VALUES (?, ?)"
        );
        for (const row of rows) {
          const name = legacyRowValue(row, "name");
          if (typeof name !== "string" || !name) continue;
          const createdAt = textOrNull(legacyRowValue(row, "created_at")) ?? now;
          const result = insert.run(name, createdAt);
          if (Number(result.changes) > 0) summary.dataStores += 1;
        }
      }

      if (tables.has("kv")) {
        const kvCols = tableColumns(devDb, "kv");
        const namespaceColumn = kvCols.has("namespace")
          ? "namespace"
          : kvCols.has("workflow")
            ? "workflow"
            : null;
        if (namespaceColumn) {
          const rows = devDb.query<Record<string, unknown>, []>("SELECT * FROM kv").all();
          const insert = store.db.query(
            "INSERT OR IGNORE INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)"
          );
          for (const row of rows) {
            const namespace = legacyRowValue(row, namespaceColumn);
            const key = legacyRowValue(row, "key");
            if (typeof namespace !== "string" || typeof key !== "string") continue;
            const value =
              row.value === null || row.value === undefined ? "null" : String(row.value);
            const updated = textOrNull(legacyRowValue(row, "updated_at")) ?? now;
            const result = insert.run(namespace, key, value, updated);
            if (Number(result.changes) > 0) summary.kv += 1;
          }
        }
      }

      if (tables.has("settings")) {
        const rows = devDb.query<Record<string, unknown>, []>("SELECT * FROM settings").all();
        const insert = store.db.query(
          "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)"
        );
        for (const row of rows) {
          const key = legacyRowValue(row, "key");
          if (typeof key !== "string" || !key) continue;
          const value = String(legacyRowValue(row, "value") ?? "");
          const result = insert.run(key, value);
          if (Number(result.changes) > 0) summary.settings += 1;
        }
      }
    });
  } finally {
    devDb.close();
  }
  return summary;
}

/**
 * Non-destructive migration from the v0.2 two-environment databases into the
 * single `.data/flowkit.db`. Does nothing when flowkit.db already exists or
 * when neither legacy file is present.
 */
export function migrateLegacyDatabases(log: (msg: string) => void = console.log): void {
  const target = storePath();
  if (existsSync(target)) return;

  const dir = dataDir();
  const prodPath = join(dir, "production.db");
  const devPath = join(dir, "development.db");
  const hasProd = existsSync(prodPath);
  const hasDev = existsSync(devPath);
  if (!hasProd && !hasDev) return;

  mkdirSync(dir, { recursive: true });
  if (hasProd) checkpointDatabase(prodPath);
  if (hasDev) checkpointDatabase(devPath);

  if (hasProd && hasDev) {
    let targetStore: Store | undefined;
    let summary: MergeSummary;
    try {
      copyFileSync(prodPath, target);
      targetStore = new Store(target);
      summary = mergeDevelopmentData(targetStore, devPath);
      targetStore.close();
      targetStore = undefined;
    } catch (err) {
      try {
        targetStore?.close();
      } catch {
        // ignore close failure while cleaning up
      }
      removeDatabaseFiles(target);
      throw err;
    }
    backupLegacyDatabase(prodPath);
    backupLegacyDatabase(devPath);
    const imported = summary.workflows.length > 0 ? summary.workflows.join(", ") : "none";
    const pausedNote =
      summary.workflows.length > 0
        ? `; development-only workflow(s) imported paused (enabled=0): ${imported}`
        : "";
    log(
      `[migrate] merged production.db + development.db -> flowkit.db: ` +
        `${summary.workflows.length} workflow(s), ${summary.steps} step(s), ` +
        `${summary.secrets} secret(s), ${summary.dataStores} data store(s), ` +
        `${summary.kv} KV row(s), ${summary.settings} setting(s)${pausedNote}. ` +
        `Legacy databases backed up as *.legacy.bak`
    );
    return;
  }

  const source = hasProd ? prodPath : devPath;
  let targetStore: Store | undefined;
  try {
    copyFileSync(source, target);
    targetStore = new Store(target);
    targetStore.close();
    targetStore = undefined;
  } catch (err) {
    try {
      targetStore?.close();
    } catch {
      // ignore close failure while cleaning up
    }
    removeDatabaseFiles(target);
    throw err;
  }
  backupLegacyDatabase(source);
  log(
    `[migrate] copied ${basename(source)} -> flowkit.db; legacy database backed up as ` +
      `${basename(source)}.legacy.bak`
  );
}

export function openRuntime(): Runtime {
  migrateLegacyDatabases();
  return { store: new Store(storePath()), workflows: [] };
}

/**
 * SQLite-first single-runtime loader. Declarative workflows are seeded from
 * `workflows/` on first discovery, then all declarative rows load from SQLite.
 * Active disk code-first modules load too, with metadata overrides (enabled,
 * description, trigger overrides) applied from SQLite.
 */
export async function loadRuntimeWorkflows(runtime: Runtime): Promise<Workflow[]> {
  const disk = await loadWorkflows(workflowsDir());
  const codeFirst: Workflow[] = [];
  const codeFirstNames = new Set<string>();

  for (const workflow of disk) {
    if (!workflow.declarative) {
      codeFirstNames.add(workflow.name);
      if (!runtime.store.isWorkflowDismissed(workflow.name)) {
        codeFirst.push(workflow);
      }
      continue;
    }

    if (
      !runtime.store.isWorkflowSeeded(workflow.name) &&
      !runtime.store.getWorkflowMeta(workflow.name)
    ) {
      runtime.store.seedWorkflowDefinition(
        {
          workflow: workflow.name,
          ...pickWorkflowMeta({
            displayName: workflow.displayName ?? null,
            category: workflow.category ?? null,
            description: workflow.description ?? null,
            triggers: workflow.triggers,
            timeoutMs: workflow.timeoutMs ?? null,
            retries: workflow.retries ?? null,
            concurrency: workflow.concurrency ?? null,
            maxQueue: workflow.maxQueue ?? null,
            syncResponse: workflow.syncResponse ?? null,
            muteAlerts: workflow.muteAlerts === true,
            errorWebhook:
              typeof workflow.errorWebhook === "string" && workflow.errorWebhook.trim()
                ? workflow.errorWebhook.trim()
                : null,
            source: workflow.source ?? null,
          }),
          enabled: workflow.enabled !== false,
        },
        toSeedStepInputs(workflow.steps ?? [])
      );
    }
  }

  const workflows: Workflow[] = [];
  const seen = new Set<string>();

  for (const meta of runtime.store.listWorkflows()) {
    // Code-first workflows can have a metadata row (enabled, description,
    // triggers) in SQLite, but their body always comes from the disk module.
    // Drop leftovers from code-first modules that no longer exist.
    if (codeFirstNames.has(meta.workflow)) continue;
    if (
      runtime.store.listWorkflowSteps(meta.workflow).length === 0 &&
      (!runtime.store.isWorkflowSeeded(meta.workflow) || runtime.store.isWorkflowDismissed(meta.workflow))
    ) {
      continue;
    }
    if (seen.has(meta.workflow)) {
      throw new Error(`duplicate workflow name "${meta.workflow}" in SQLite`);
    }
    seen.add(meta.workflow);
    workflows.push(workflowFromStore(runtime.store, meta));
  }

  for (const workflow of codeFirst) {
    if (seen.has(workflow.name)) {
      throw new Error(`duplicate workflow name "${workflow.name}" (${workflow.source})`);
    }
    seen.add(workflow.name);
    applyMeta(workflow, runtime.store.getWorkflowMeta(workflow.name));
    if (workflow.enabled === undefined) workflow.enabled = true;
    workflows.push(workflow);
  }

  runtime.workflows = workflows;
  return workflows;
}
