import type { StoreDb } from "./db.ts";
import { fromJson, nowIso, toJson, type DataStoreInfo, type KVEntry } from "./types.ts";

export interface KVSetOptions {
  /** Expire the entry after this many milliseconds. null/0/undefined clears expiry. */
  ttlMs?: number | null;
}

/** Resolve a TTL option to an absolute expiry timestamp. */
function expiryFor(ttlMs: number | null | undefined): string | null | undefined {
  if (ttlMs === undefined) return undefined;
  if (ttlMs === null) return null;
  const value = Number(ttlMs);
  if (!Number.isFinite(value) || value <= 0) return null;
  return new Date(Date.now() + value).toISOString();
}

const LIVE = "(expires_at IS NULL OR expires_at > ?)";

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
    const now = nowIso();
    const grouped = this.db
      .query<{ namespace: string; count: number; updated_at: string }, [string]>(
        `SELECT namespace, COUNT(*) AS count, MAX(updated_at) AS updated_at FROM kv
         WHERE namespace != '_sources' AND ${LIVE} GROUP BY namespace`
      )
      .all(now);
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
    const now = nowIso();
    if (namespace) {
      return this.db
        .query<KVEntry, [string, string]>(
          `SELECT * FROM kv WHERE namespace = ? AND ${LIVE} ORDER BY key`
        )
        .all(namespace, now);
    }
    return this.db
      .query<KVEntry, [string]>(
        `SELECT * FROM kv WHERE ${LIVE} ORDER BY namespace, key`
      )
      .all(now);
  }

  searchKV(namespace: string, query: string, limit = 200, offset = 0): KVEntry[] {
    const like = `%${query}%`;
    return this.db
      .query<KVEntry, [string, string, string, string, number, number]>(
        `SELECT * FROM kv WHERE namespace = ? AND (key LIKE ? OR value LIKE ?) AND ${LIVE}
         ORDER BY key LIMIT ? OFFSET ?`
      )
      .all(namespace, like, like, nowIso(), Math.min(1000, limit), Math.max(0, offset));
  }

  countKV(namespace: string, query = ""): number {
    const like = `%${query}%`;
    const row = this.db
      .query<{ count: number }, [string, string, string, string]>(
        `SELECT COUNT(*) AS count FROM kv WHERE namespace = ? AND (key LIKE ? OR value LIKE ?) AND ${LIVE}`
      )
      .get(namespace, like, like, nowIso());
    return row?.count ?? 0;
  }

  getKVEntry(namespace: string, key: string): KVEntry | undefined {
    const row = this.db
      .query<KVEntry, [string, string, string]>(
        `SELECT * FROM kv WHERE namespace = ? AND key = ? AND ${LIVE}`
      )
      .get(namespace, key, nowIso());
    return row ?? undefined;
  }

  getKV(namespace: string, key: string): unknown {
    const row = this.db
      .query<{ value: string }, [string, string, string]>(
        `SELECT value FROM kv WHERE namespace = ? AND key = ? AND ${LIVE}`
      )
      .get(namespace, key, nowIso());
    return row ? fromJson<unknown>(row.value) : undefined;
  }

  setKV(namespace: string, key: string, value: unknown, opts: KVSetOptions = {}): void {
    this.ensureDataStore(namespace);
    const expiresAt = expiryFor(opts.ttlMs) ?? null;
    this.db
      .query(
        `INSERT INTO kv (namespace, key, value, updated_at, expires_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value,
           updated_at = excluded.updated_at, expires_at = excluded.expires_at`
      )
      .run(namespace, key, toJson(value), nowIso(), expiresAt);
  }

  deleteKV(namespace: string, key: string): void {
    this.db.query("DELETE FROM kv WHERE namespace = ? AND key = ?").run(namespace, key);
  }

  keysKV(namespace: string, prefix = ""): string[] {
    const rows = this.db
      .query<{ key: string }, [string, string]>(
        `SELECT key FROM kv WHERE namespace = ? AND ${LIVE} ORDER BY key`
      )
      .all(namespace, nowIso());
    return prefix ? rows.map((row) => row.key).filter((key) => key.startsWith(prefix)) : rows.map((row) => row.key);
  }

  incrKV(namespace: string, key: string, delta = 1, opts: KVSetOptions = {}): number {
    return this.store.transaction(() => {
      this.ensureDataStore(namespace);
      const now = nowIso();
      const row = this.db
        .query<{ value: string; expires_at: string | null }, [string, string, string]>(
          `SELECT value, expires_at FROM kv WHERE namespace = ? AND key = ? AND ${LIVE}`
        )
        .get(namespace, key, now);
      const current = row ? fromJson<unknown>(row.value) : undefined;
      const base = typeof current === "number" && Number.isFinite(current) ? current : 0;
      const step = Number.isFinite(delta) ? delta : 1;
      const next = base + step;
      const resolved = expiryFor(opts.ttlMs);
      const expiresAt = resolved === undefined ? row?.expires_at ?? null : resolved;
      this.db
        .query(
          `INSERT INTO kv (namespace, key, value, updated_at, expires_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value,
             updated_at = excluded.updated_at, expires_at = excluded.expires_at`
        )
        .run(namespace, key, toJson(next), nowIso(), expiresAt);
      return next;
    });
  }

  setIfAbsentKV(
    namespace: string,
    key: string,
    value: unknown,
    opts: KVSetOptions = {}
  ): boolean {
    return this.store.transaction(() => {
      this.ensureDataStore(namespace);
      const exists = this.db
        .query<{ key: string }, [string, string, string]>(
          `SELECT key FROM kv WHERE namespace = ? AND key = ? AND ${LIVE}`
        )
        .get(namespace, key, nowIso());
      if (exists) return false;
      this.setKV(namespace, key, value, opts);
      return true;
    });
  }

  mgetKV(namespace: string, keys: string[]): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const now = nowIso();
    const query = this.db.query<{ value: string }, [string, string, string]>(
      `SELECT value FROM kv WHERE namespace = ? AND key = ? AND ${LIVE}`
    );
    for (const key of keys) {
      const row = query.get(namespace, key, now);
      if (row) result[key] = fromJson<unknown>(row.value);
    }
    return result;
  }

  msetKV(namespace: string, entries: Record<string, unknown>, opts: KVSetOptions = {}): number {
    return this.store.transaction(() => {
      const keys = Object.keys(entries);
      for (const key of keys) this.setKV(namespace, key, entries[key], opts);
      return keys.length;
    });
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
