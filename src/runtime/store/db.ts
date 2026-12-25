import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";

const SCHEMA = `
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
  attempts INTEGER NOT NULL DEFAULT 0,
  parent_run_id TEXT,
  dismissed_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_by_workflow ON runs (workflow, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_by_status ON runs (status, started_at DESC);

CREATE TABLE IF NOT EXISTS run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  step TEXT,
  level TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_logs_by_run ON run_logs (run_id, id);

CREATE TABLE IF NOT EXISTS step_exports (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER,
  data TEXT,
  error TEXT,
  PRIMARY KEY (run_id, step)
);

CREATE TABLE IF NOT EXISTS step_meta (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  language TEXT,
  source TEXT,
  PRIMARY KEY (run_id, step)
);

CREATE TABLE IF NOT EXISTS run_custom_exports (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflows (
  workflow TEXT PRIMARY KEY,
  display_name TEXT,
  category TEXT,
  description TEXT,
  triggers TEXT NOT NULL DEFAULT '[{"type":"manual"}]',
  timeout_ms INTEGER,
  retries INTEGER,
  concurrency INTEGER,
  max_queue INTEGER,
  sync_response INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  deployed_version INTEGER,
  source TEXT,
  mute_alerts INTEGER NOT NULL DEFAULT 0,
  error_webhook TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_steps (
  workflow TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'code',
  language TEXT NOT NULL DEFAULT 'node',
  code TEXT NOT NULL DEFAULT '',
  delay_ms INTEGER,
  packages TEXT,
  env TEXT,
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
  seeded_at TEXT NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0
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
  path TEXT,
  url TEXT,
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
  expires_at TEXT,
  PRIMARY KEY (namespace, key)
);

CREATE TABLE IF NOT EXISTS data_stores (
  name TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  workflow TEXT NOT NULL,
  key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workflow, key)
);
CREATE INDEX IF NOT EXISTS idempotency_by_created ON idempotency_keys (created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS suspensions (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  workflow TEXT NOT NULL,
  step TEXT NOT NULL,
  resume_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

interface ColumnInfo {
  name: string;
}

export class StoreDb {
  readonly db: Database;
  readonly file: string;
  private txDepth = 0;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.file = file;
    this.db = new Database(file);
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    try {
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    } catch {
      this.db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;");
    }
    this.db.exec(SCHEMA);
    this.migrate();
  }

  private columns(table: string): Set<string> {
    const rows = this.db.query<ColumnInfo>(`PRAGMA table_info(${table})`).all();
    return new Set(rows.map((row) => row.name));
  }

  private hasTable(table: string): boolean {
    const row = this.db
      .query<{ name: string }, [string]>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
      )
      .get(table);
    return Boolean(row);
  }

  private migrate(): void {
    const runCols = this.columns("runs");
    if (!runCols.has("attempts")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    }
    if (!runCols.has("parent_run_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN parent_run_id TEXT");
    }
    if (!runCols.has("dismissed_at")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN dismissed_at TEXT");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS runs_by_parent ON runs (parent_run_id)");

    const kvCols = this.columns("kv");
    if (kvCols.has("workflow")) {
      this.db.exec("ALTER TABLE kv RENAME COLUMN workflow TO namespace");
    }
    if (!this.columns("kv").has("expires_at")) {
      this.db.exec("ALTER TABLE kv ADD COLUMN expires_at TEXT");
    }

    const stepCols = this.columns("workflow_steps");
    if (!stepCols.has("condition")) {
      this.db.exec("ALTER TABLE workflow_steps ADD COLUMN condition TEXT");
    }
    if (!stepCols.has("continue_on_error")) {
      this.db.exec(
        "ALTER TABLE workflow_steps ADD COLUMN continue_on_error INTEGER NOT NULL DEFAULT 0"
      );
    }
    if (!stepCols.has("kind")) {
      this.db.exec("ALTER TABLE workflow_steps ADD COLUMN kind TEXT NOT NULL DEFAULT 'code'");
    }
    if (!stepCols.has("delay_ms")) {
      this.db.exec("ALTER TABLE workflow_steps ADD COLUMN delay_ms INTEGER");
    }
    if (!stepCols.has("packages")) {
      this.db.exec("ALTER TABLE workflow_steps ADD COLUMN packages TEXT");
    }
    if (!stepCols.has("env")) {
      this.db.exec("ALTER TABLE workflow_steps ADD COLUMN env TEXT");
    }

    const workflowCols = this.columns("workflows");
    if (!workflowCols.has("enabled")) {
      this.db.exec("ALTER TABLE workflows ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
    }
    if (!workflowCols.has("display_name")) {
      this.db.exec("ALTER TABLE workflows ADD COLUMN display_name TEXT");
    }
    if (!workflowCols.has("category")) {
      this.db.exec("ALTER TABLE workflows ADD COLUMN category TEXT");
    }
    if (!workflowCols.has("retries")) {
      this.db.exec("ALTER TABLE workflows ADD COLUMN retries INTEGER");
    }
    if (!workflowCols.has("mute_alerts")) {
      this.db.exec("ALTER TABLE workflows ADD COLUMN mute_alerts INTEGER NOT NULL DEFAULT 0");
    }
    if (!workflowCols.has("error_webhook")) {
      this.db.exec("ALTER TABLE workflows ADD COLUMN error_webhook TEXT");
    }
    const secretColsPre = this.columns("secrets");
    if (!secretColsPre.has("is_secret")) {
      this.db.exec("ALTER TABLE secrets ADD COLUMN is_secret INTEGER NOT NULL DEFAULT 1");
    }

    const seededCols = this.columns("workflow_seeded");
    if (!seededCols.has("dismissed")) {
      this.db.exec("ALTER TABLE workflow_seeded ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0");
    }

    const eventCols = this.columns("events");
    if (!eventCols.has("name")) this.db.exec("ALTER TABLE events ADD COLUMN name TEXT");
    if (!eventCols.has("path")) this.db.exec("ALTER TABLE events ADD COLUMN path TEXT");
    if (!eventCols.has("url")) this.db.exec("ALTER TABLE events ADD COLUMN url TEXT");

    // Migrate legacy workflow_meta rows into unified workflows table.
    if (this.hasTable("workflow_meta")) {
      this.db.exec(`
        INSERT OR IGNORE INTO workflows (
          workflow, description, triggers, timeout_ms, concurrency, max_queue,
          sync_response, deployed_version, source, created_at, updated_at
        )
        SELECT
          workflow,
          description,
          CASE WHEN triggers IS NULL OR triggers = '' OR triggers = '[]'
            THEN '[{"type":"manual"}]' ELSE triggers END,
          timeout_ms,
          concurrency,
          max_queue,
          sync_response,
          deployed_version,
          NULL,
          updated_at,
          updated_at
        FROM workflow_meta;
        DROP TABLE workflow_meta;
      `);
    }

    // Secrets are scoped by database file. Collapse legacy env-scoped rows.
    const secretCols = this.columns("secrets");
    if (secretCols.has("env")) {
      this.db.exec(`
        ALTER TABLE secrets RENAME TO secrets_scoped;
        CREATE TABLE secrets (
          name TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT OR IGNORE INTO secrets (name, value, updated_at)
          SELECT name, value, updated_at FROM secrets_scoped ORDER BY env;
        DROP TABLE secrets_scoped;
      `);
    }

    // Collapse legacy env column from idempotency_keys.
    const idemCols = this.columns("idempotency_keys");
    if (idemCols.has("env")) {
      this.db.exec(`
        CREATE TABLE idempotency_keys_v2 (
          workflow TEXT NOT NULL,
          key TEXT NOT NULL,
          run_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (workflow, key)
        );
        INSERT OR IGNORE INTO idempotency_keys_v2 (workflow, key, run_id, created_at)
          SELECT workflow, key, run_id, created_at FROM idempotency_keys ORDER BY created_at ASC;
        DROP TABLE idempotency_keys;
        ALTER TABLE idempotency_keys_v2 RENAME TO idempotency_keys;
        CREATE INDEX IF NOT EXISTS idempotency_by_created ON idempotency_keys (created_at DESC);
      `);
    }

    this.db.exec("PRAGMA user_version = 7;");
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth += 1;
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error when SQLite already rolled back
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }

  dbSizeBytes(): number {
    try {
      return statSync(this.file).size;
    } catch {
      return 0;
    }
  }

  vacuum(): { beforeBytes: number; afterBytes: number; savedBytes: number } {
    const beforeBytes = this.dbSizeBytes();
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore if not in WAL mode
    }
    this.db.exec("VACUUM;");
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore if not in WAL mode
    }
    const afterBytes = this.dbSizeBytes();
    return {
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
    };
  }

  close(): void {
    this.db.close();
  }
}
