import type { Event } from "../../sdk/types.ts";
import type { StoreDb } from "./db.ts";
import { fromJson, nowIso, toJson, type StoredEvent } from "./types.ts";

interface EventRow {
  id: string;
  workflow: string;
  trigger: string;
  name: string | null;
  at: string;
  method: string | null;
  path: string | null;
  url: string | null;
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
    path: row.path ?? null,
    url: row.url ?? null,
    headers: fromJson<Record<string, string>>(row.headers) ?? {},
    query: fromJson<Record<string, string>>(row.query) ?? {},
    payload: fromJson<unknown>(row.payload) ?? null,
    runId: row.run_id,
  };
}

export class EventRepo {
  private store: StoreDb;

  constructor(store: StoreDb) {
    this.store = store;
  }

  private get db() {
    return this.store.db;
  }

  saveEvent(input: { event: Event; workflow: string; runId: string | null }): void {
    this.db
      .query(
        `INSERT INTO events (id, workflow, trigger, name, at, method, path, url, headers, query, payload, run_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET run_id = excluded.run_id`
      )
      .run(
        input.event.id,
        input.workflow,
        input.event.type,
        input.event.name ?? null,
        input.event.at,
        input.event.method ?? null,
        input.event.path ?? null,
        input.event.url ?? null,
        toJson(input.event.headers),
        toJson(input.event.query),
        toJson(input.event.payload),
        input.runId,
        nowIso()
      );
  }

  listEvents(
    input: { workflow?: string; trigger?: string; limit?: number; offset?: number } = {}
  ): StoredEvent[] {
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
      .query<EventRow, (string | number)[]>(
        `SELECT * FROM events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);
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
      .query<{ count: number }, string[]>(
        `SELECT COUNT(*) AS count FROM events${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`
      )
      .get(...params);
    return row?.count ?? 0;
  }

  getEvent(id: string): StoredEvent | undefined {
    const row = this.db
      .query<EventRow, [string]>("SELECT * FROM events WHERE id = ?")
      .get(id);
    return row ? toStoredEvent(row) : undefined;
  }

  deleteEvent(id: string): boolean {
    const result = this.db.query("DELETE FROM events WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  getIdempotentRun(workflow: string, key: string): string | undefined {
    const row = this.db
      .query<{ run_id: string }, [string, string]>(
        "SELECT run_id FROM idempotency_keys WHERE workflow = ? AND key = ?"
      )
      .get(workflow, key);
    return row?.run_id;
  }

  saveIdempotency(workflow: string, key: string, runId: string): void {
    this.db
      .query(
        "INSERT OR IGNORE INTO idempotency_keys (workflow, key, run_id, created_at) VALUES (?, ?, ?, ?)"
      )
      .run(workflow, key, runId, nowIso());
  }
}
