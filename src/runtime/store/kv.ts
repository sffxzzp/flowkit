import type { StoreDb } from "./db.ts";
import { fromJson, nowIso, toJson, type DataStoreInfo, type KVEntry } from "./types.ts";

export class KvRepo {
  private store: StoreDb;

  constructor(store: StoreDb) {
    this.store = store;
  }

  private get db() {
    return this.store.db;
  }

  ensureDataStore(name: string): void {
    if (name === "_sources") return;
    this.db
      .query("INSERT INTO data_stores (name, created_at) VALUES (?, ?) ON CONFLICT(name) DO NOTHING")
      .run(name, nowIso());
  }

  createDataStore(name: string): void {
    this.ensureDataStore(name);
  }

  listDataStores(): DataStoreInfo[] {
    const grouped = this.db
      .query<{ namespace: string; count: number; updated_at: string }, []>(
        "SELECT namespace, COUNT(*) AS count, MAX(updated_at) AS updated_at FROM kv WHERE namespace != '_sources' GROUP BY namespace"
      )
      .all();
    const map = new Map<string, DataStoreInfo>();
    for (const row of grouped) {
      map.set(row.namespace, { name: row.namespace, count: row.count, updatedAt: row.updated_at });
    }
    const declared = this.db
      .query<{ name: string; created_at: string }, []>(
        "SELECT name, created_at FROM data_stores ORDER BY name"
      )
      .all();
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
        .query<KVEntry, [string]>("SELECT * FROM kv WHERE namespace = ? ORDER BY key")
        .all(namespace);
    }
    return this.db.query<KVEntry, []>("SELECT * FROM kv ORDER BY namespace, key").all();
  }

  searchKV(namespace: string, query: string, limit = 200, offset = 0): KVEntry[] {
    const like = `%${query}%`;
    return this.db
      .query<KVEntry, [string, string, string, number, number]>(
        "SELECT * FROM kv WHERE namespace = ? AND (key LIKE ? OR value LIKE ?) ORDER BY key LIMIT ? OFFSET ?"
      )
      .all(namespace, like, like, Math.min(1000, limit), Math.max(0, offset));
  }

  countKV(namespace: string, query = ""): number {
    const like = `%${query}%`;
    const row = this.db
      .query<{ count: number }, [string, string, string]>(
        "SELECT COUNT(*) AS count FROM kv WHERE namespace = ? AND (key LIKE ? OR value LIKE ?)"
      )
      .get(namespace, like, like);
    return row?.count ?? 0;
  }

  getKVEntry(namespace: string, key: string): KVEntry | undefined {
    const row = this.db
      .query<KVEntry, [string, string]>("SELECT * FROM kv WHERE namespace = ? AND key = ?")
      .get(namespace, key);
    return row ?? undefined;
  }

  getKV(namespace: string, key: string): unknown {
    const row = this.db
      .query<{ value: string }, [string, string]>(
        "SELECT value FROM kv WHERE namespace = ? AND key = ?"
      )
      .get(namespace, key);
    return row ? fromJson<unknown>(row.value) : undefined;
  }

  setKV(namespace: string, key: string, value: unknown): void {
    this.ensureDataStore(namespace);
    this.db
      .query(
        `INSERT INTO kv (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(namespace, key, toJson(value), nowIso());
  }

  deleteKV(namespace: string, key: string): void {
    this.db.query("DELETE FROM kv WHERE namespace = ? AND key = ?").run(namespace, key);
  }

  renameDataStore(from: string, to: string): void {
    this.store.transaction(() => {
      this.db.query("UPDATE kv SET namespace = ? WHERE namespace = ?").run(to, from);
      this.db.query("DELETE FROM data_stores WHERE name = ?").run(from);
      this.ensureDataStore(to);
    });
  }

  deleteDataStore(name: string): void {
    this.store.transaction(() => {
      this.db.query("DELETE FROM kv WHERE namespace = ?").run(name);
      this.db.query("DELETE FROM data_stores WHERE name = ?").run(name);
    });
  }
}
