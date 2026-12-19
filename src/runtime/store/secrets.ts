import type { StoreDb } from "./db.ts";
import { nowIso } from "./types.ts";

export class SecretRepo {
  private store: StoreDb;

  constructor(store: StoreDb) {
    this.store = store;
  }

  private get db() {
    return this.store.db;
  }

  listSecrets(): { name: string; isSecret: boolean; value?: string; updatedAt: string }[] {
    const rows = this.db
      .query<{ name: string; value: string; is_secret: number; updatedAt: string }, []>(
        "SELECT name, value, is_secret, updated_at AS updatedAt FROM secrets ORDER BY name"
      )
      .all();
    return rows.map((row) => {
      const isSecret = row.is_secret === null || row.is_secret === undefined ? true : Boolean(row.is_secret);
      return isSecret
        ? { name: row.name, isSecret: true, updatedAt: row.updatedAt }
        : { name: row.name, isSecret: false, value: row.value, updatedAt: row.updatedAt };
    });
  }

  getSecrets(): Record<string, string> {
    const rows = this.db
      .query<{ name: string; value: string }, []>("SELECT name, value FROM secrets")
      .all();
    const result: Record<string, string> = {};
    for (const row of rows) result[row.name] = row.value;
    return result;
  }

  setSecret(name: string, value: string, isSecret = true): void {
    this.db
      .query(
        `INSERT INTO secrets (name, value, is_secret, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           value = excluded.value,
           is_secret = excluded.is_secret,
           updated_at = excluded.updated_at`
      )
      .run(name, value, isSecret ? 1 : 0, nowIso());
  }

  deleteSecret(name: string): void {
    this.db.query("DELETE FROM secrets WHERE name = ?").run(name);
  }

  importSecrets(secrets: Record<string, string>, overwrite = false): number {
    const existing = this.getSecrets();
    let copied = 0;
    this.store.transaction(() => {
      for (const [name, value] of Object.entries(secrets)) {
        if (!overwrite && existing[name] !== undefined) continue;
        this.setSecret(name, value, true);
        copied += 1;
      }
    });
    return copied;
  }

  getSetting(key: string): string | undefined {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?")
      .get(key);
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  listSettings(): Record<string, string> {
    const rows = this.db
      .query<{ key: string; value: string }, []>("SELECT key, value FROM settings")
      .all();
    const result: Record<string, string> = {};
    for (const row of rows) result[row.key] = row.value;
    return result;
  }
}
