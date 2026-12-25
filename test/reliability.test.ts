import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, test } from "bun:test";
import { withLock } from "../src/runtime/code/util.ts";
import { newEventId } from "../src/runtime/dispatch.ts";
import { execute } from "../src/runtime/runner.ts";
import { loadRuntimeWorkflows, openRuntime, type Runtime } from "../src/runtime/runtime.ts";
import { startScheduler } from "../src/runtime/scheduler.ts";
import { Store } from "../src/runtime/store.ts";
import type { Event, Workflow } from "../src/sdk/types.ts";
import { startApp } from "../src/server/app.ts";
import { AuthRateLimiter, clientIp, isSameOrigin, trustProxyFromEnv } from "../src/server/auth.ts";

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

let root = "";
let runtime: Runtime;
let app: ReturnType<typeof startApp>;
let base = "";
let prevDataDir: string | undefined;
let prevWorkflowsDir: string | undefined;
let prevToken: string | undefined;

async function call(
  path: string,
  init: RequestInit = {}
): Promise<{ status: number; body: any; raw: string; headers: Headers }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...((init.headers as Record<string, string>) ?? {}),
  };
  const response = await fetch(base + path, { ...init, headers, redirect: "manual" });
  const raw = await response.text();
  let body: any = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = raw;
  }
  return { status: response.status, body, raw, headers: response.headers };
}

async function waitRun(id: string, timeoutMs = 10_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let detail: any;
  while (Date.now() < deadline) {
    detail = await call(`/api/runs/${encodeURIComponent(id)}`);
    const status = detail.body?.run?.status;
    if (status && status !== "running" && status !== "queued") return detail.body;
    await sleep(40);
  }
  return detail?.body;
}

function manualEvent(payload: unknown = {}): Event {
  return {
    id: newEventId(),
    type: "manual",
    at: new Date().toISOString(),
    payload,
    headers: {},
    query: {},
  };
}

beforeAll(async () => {
  prevDataDir = process.env.FLOWKIT_DATA_DIR;
  prevWorkflowsDir = process.env.FLOWKIT_WORKFLOWS;
  prevToken = process.env.FLOWKIT_TOKEN;
  root = mkdtempSync(join(tmpdir(), "flowkit-reliability-"));
  const dataDir = join(root, "data");
  const workflowsDir = join(root, "workflows");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  process.env.FLOWKIT_DATA_DIR = dataDir;
  process.env.FLOWKIT_WORKFLOWS = workflowsDir;
  process.env.FLOWKIT_LOG_FORMAT = "text";
  delete process.env.FLOWKIT_TOKEN;

  runtime = openRuntime();
  await loadRuntimeWorkflows(runtime);

  app = startApp({
    runtime,
    host: "127.0.0.1",
    port: 0,
    token: "",
    actor: "verifier",
    log: () => undefined,
    reload: async () => {
      await loadRuntimeWorkflows(runtime);
    },
  });
  for (let i = 0; i < 100 && app.port === 0; i += 1) await sleep(20);
  assert.ok(app.port > 0, "server failed to bind");
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await app?.close();
  await sleep(50);
  runtime?.store.close();
  if (prevDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
  else process.env.FLOWKIT_DATA_DIR = prevDataDir;
  if (prevWorkflowsDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
  else process.env.FLOWKIT_WORKFLOWS = prevWorkflowsDir;
  if (prevToken === undefined) delete process.env.FLOWKIT_TOKEN;
  else process.env.FLOWKIT_TOKEN = prevToken;
  if (root) rmSync(root, { recursive: true, force: true });
});

test("workflow timeout kills running child processes and aborts hanging HTTP requests", async () => {
  const marker = join(root, "should-not-exist.txt");
  const bashWorkflow: Workflow = {
    name: "timeout-bash",
    triggers: [{ type: "manual" }],
    timeoutMs: 300,
    run: async ({ step }) => {
      await step.code({
        name: "sleepy",
        language: "bash",
        code: `sleep 10; touch ${JSON.stringify(marker)}`,
      });
    },
  };
  const bashStart = Date.now();
  const bashResult = await execute(runtime.store, bashWorkflow, manualEvent(), {});
  const bashElapsed = Date.now() - bashStart;
  assert.equal(bashResult.status, "timed_out");
  assert.ok(bashElapsed < 3000, `expected quick timeout, saw ${bashElapsed}ms`);
  await sleep(300);
  assert.equal(existsSync(marker), false, "bash child process should be killed before finishing");

  let aborted = false;
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    req.on("close", () => {
      if (!res.writableEnded) aborted = true;
    });
    // Never respond: the run must abort this request on timeout.
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("server did not bind");
  try {
    const httpWorkflow: Workflow = {
      name: "timeout-http",
      triggers: [{ type: "manual" }],
      timeoutMs: 300,
      run: async ({ step }) => {
        await step.http(
          "hang",
          JSON.stringify({ method: "GET", url: `http://127.0.0.1:${address.port}/hang` })
        );
      },
    };
    const httpStart = Date.now();
    const httpResult = await execute(runtime.store, httpWorkflow, manualEvent(), {});
    const httpElapsed = Date.now() - httpStart;
    assert.equal(httpResult.status, "timed_out");
    assert.ok(httpElapsed < 3000, `expected quick HTTP timeout, saw ${httpElapsed}ms`);
    for (let i = 0; i < 40 && !aborted; i += 1) await sleep(25);
    assert.equal(aborted, true, "hanging HTTP connection should be aborted");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}, 15_000);

test("withLock serializes concurrent work per key and releases on errors", async () => {
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  const tasks = Array.from({ length: 5 }, (_, index) =>
    withLock("reliability-lock-test", async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(15);
      runs += 1;
      active -= 1;
      return index;
    })
  );
  const results = await Promise.all(tasks);
  assert.deepEqual(results, [0, 1, 2, 3, 4]);
  assert.equal(runs, 5);
  assert.equal(maxActive, 1);
  await assert.rejects(
    withLock("reliability-lock-test", async () => {
      throw new Error("boom");
    }),
    /boom/
  );
  assert.equal(await withLock("reliability-lock-test", async () => "ok"), "ok");
});

test("syncResponse webhook returns 200 with status exited when a filter is false", async () => {
  const name = "sync-filter-exit";
  const imported = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name,
      triggers: [
        { type: "manual" },
        { type: "webhook", path: `/hooks/${name}`, method: "POST" },
      ],
      syncResponse: true,
      steps: [
        { name: "always_pass", kind: "filter", condition: "true" },
        { name: "block", kind: "filter", condition: "false" },
        {
          name: "after",
          kind: "code",
          language: "node",
          code: "export default defineComponent({ async run() { return { ran: true }; } });",
        },
      ],
    }),
  });
  assert.equal(imported.status, 200, imported.raw);
  try {
    const res = await call(`/hooks/${name}`, {
      method: "POST",
      body: JSON.stringify({ hello: "world" }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "exited");
    assert.equal(res.body.error, null);
    assert.match(res.body.runId, /^run_/);
    const detail = await waitRun(res.body.runId);
    assert.equal(detail.run.status, "exited");
    assert.equal(
      (detail.steps || []).find((step: any) => step.step === "after"),
      undefined,
      "steps after a false filter must not run"
    );
  } finally {
    await call(`/api/workflows/${name}`, { method: "DELETE" });
  }
});

test("scheduler isolates invalid cron triggers and does not re-poll on reload", async () => {
  const good: Workflow = {
    name: "iso-good-cron",
    triggers: [{ type: "cron", schedule: "* * * * * *" }],
    run: async () => undefined,
  };
  const bad: Workflow = {
    name: "iso-bad-cron",
    triggers: [{ type: "cron", schedule: "not a cron" }],
    run: async () => undefined,
  };
  const scheduler = startScheduler({
    store: runtime.store,
    workflows: [bad, good],
    log: () => undefined,
  });
  try {
    await sleep(2300);
  } finally {
    scheduler.stop();
  }
  assert.ok(
    runtime.store.listRuns("iso-good-cron", 10).length >= 1,
    "valid cron must still fire when another workflow has a bad cron"
  );
  assert.equal(runtime.store.listRuns("iso-bad-cron", 10).length, 0);

  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("server did not bind");
  const pollWorkflow: Workflow = {
    name: "iso-poll",
    triggers: [
      { type: "poll", url: `http://127.0.0.1:${address.port}/items`, interval: 10 },
    ],
    run: async () => undefined,
  };
  const pollScheduler = startScheduler({
    store: runtime.store,
    workflows: [pollWorkflow],
    log: () => undefined,
  });
  try {
    for (let i = 0; i < 60 && hits === 0; i += 1) await sleep(25);
    assert.equal(hits, 1, "first start polls immediately");
    pollScheduler.reload([pollWorkflow]);
    pollScheduler.reload([pollWorkflow]);
    await sleep(250);
    assert.equal(hits, 1, "reload must not trigger an extra poll");
    pollScheduler.reload([]);
  } finally {
    pollScheduler.stop();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}, 15_000);

test("client IP trust boundary rejects forged proxy headers by default and honors FLOWKIT_TRUST_PROXY=1", () => {
  const fakeReq = (headers: Record<string, string>, remote: string): IncomingMessage =>
    ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;
  const emptyEnv = {} as NodeJS.ProcessEnv;
  assert.equal(trustProxyFromEnv(emptyEnv), false);
  assert.equal(trustProxyFromEnv({ FLOWKIT_TRUST_PROXY: "1" } as NodeJS.ProcessEnv), true);
  assert.equal(trustProxyFromEnv({ FLOWKIT_TRUST_PROXY: "yes" } as NodeJS.ProcessEnv), true);
  assert.equal(trustProxyFromEnv({ FLY_APP_NAME: "flowkit" } as NodeJS.ProcessEnv), true);
  assert.equal(
    trustProxyFromEnv({ FLY_APP_NAME: "flowkit", FLOWKIT_TRUST_PROXY: "0" } as NodeJS.ProcessEnv),
    false
  );

  // Default mode: forged Fly-Client-IP / X-Forwarded-For cannot bypass the limiter.
  const limiter = new AuthRateLimiter();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ip = clientIp(
      fakeReq(
        { "fly-client-ip": `10.0.0.${attempt}`, "x-forwarded-for": `10.1.0.${attempt}` },
        "203.0.113.7"
      ),
      false
    );
    assert.equal(ip, "203.0.113.7");
    const failure = limiter.recordFailure(ip);
    assert.equal(failure.blocked, attempt === 2);
  }
  assert.equal(limiter.check("203.0.113.7").allowed, false);

  // Trust-proxy mode distinguishes clients by proxy headers in priority order.
  assert.equal(
    clientIp(
      fakeReq({ "fly-client-ip": "198.51.100.1", "x-forwarded-for": "198.51.100.2" }, "10.0.0.1"),
      true
    ),
    "198.51.100.1"
  );
  assert.equal(
    clientIp(fakeReq({ "cf-connecting-ip": "198.51.100.3" }, "10.0.0.1"), true),
    "198.51.100.3"
  );
  assert.equal(
    clientIp(fakeReq({ "x-real-ip": "198.51.100.4" }, "10.0.0.1"), true),
    "198.51.100.4"
  );
  assert.equal(
    clientIp(fakeReq({ "x-forwarded-for": "198.51.100.5, 10.0.0.1" }, "10.0.0.1"), true),
    "198.51.100.5"
  );
  const proxyLimiter = new AuthRateLimiter();
  const first = clientIp(fakeReq({ "x-forwarded-for": "198.51.100.10" }, "10.0.0.1"), true);
  const second = clientIp(fakeReq({ "x-forwarded-for": "198.51.100.11" }, "10.0.0.1"), true);
  proxyLimiter.recordFailure(first);
  proxyLimiter.recordFailure(first);
  proxyLimiter.recordFailure(first);
  assert.equal(proxyLimiter.check(first).allowed, false);
  assert.equal(proxyLimiter.check(second).allowed, true);

  // Environment default: direct deployments ignore proxy headers, env opt-in honors them.
  const prevTrust = process.env.FLOWKIT_TRUST_PROXY;
  const prevFly = process.env.FLY_APP_NAME;
  delete process.env.FLOWKIT_TRUST_PROXY;
  delete process.env.FLY_APP_NAME;
  try {
    assert.equal(
      clientIp(fakeReq({ "fly-client-ip": "10.0.0.9" }, "203.0.113.7")),
      "203.0.113.7"
    );
    process.env.FLOWKIT_TRUST_PROXY = "1";
    assert.equal(
      clientIp(fakeReq({ "fly-client-ip": "10.0.0.9" }, "203.0.113.7")),
      "10.0.0.9"
    );
  } finally {
    if (prevTrust === undefined) delete process.env.FLOWKIT_TRUST_PROXY;
    else process.env.FLOWKIT_TRUST_PROXY = prevTrust;
    if (prevFly === undefined) delete process.env.FLY_APP_NAME;
    else process.env.FLY_APP_NAME = prevFly;
  }
});

test("resumed runs that end without success clean up their suspension rows", async () => {
  const event = manualEvent();
  const runId = "run_reliability_suspension";
  const suspendWorkflow: Workflow = {
    name: "orphan-suspend",
    triggers: [{ type: "manual" }],
    timeoutMs: 30_000,
    run: async ({ step }) => {
      await step.delay("wait", 10_000);
    },
  };
  const first = await execute(runtime.store, suspendWorkflow, event, { runId });
  assert.equal(first.status, "suspended");
  assert.ok(runtime.store.getSuspension(runId), "suspension row should exist");

  const exitWorkflow: Workflow = {
    name: "orphan-suspend-resume",
    triggers: [{ type: "manual" }],
    timeoutMs: 30_000,
    run: async ({ $ }) => {
      $.flow.exit("workflow changed");
    },
  };
  const resumed = await execute(runtime.store, exitWorkflow, event, { runId, resume: true });
  assert.equal(resumed.status, "exited");
  assert.equal(runtime.store.getSuspension(runId), undefined, "suspension row must be removed");
  const row = runtime.store.db
    .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM suspensions WHERE run_id = ?")
    .get(runId);
  assert.equal(row?.count ?? 0, 0);
});

test("POST /api/settings/test-webhook sends a marked alert and returns target status", async () => {
  const received: Array<{ path: string; body: any }> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body: any = raw;
      try {
        body = JSON.parse(raw);
      } catch {
        // keep raw body
      }
      received.push({ path: req.url ?? "", body });
      if (req.url === "/fail") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("upstream exploded");
        return;
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("server did not bind");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const saved = await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ error_webhook: `${baseUrl}/saved` }),
    });
    assert.equal(saved.status, 200);
    const ok = await call("/api/settings/test-webhook", { method: "POST", body: "{}" });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true, status: 204 });
    assert.equal(received.length, 1);
    assert.equal(received[0].path, "/saved");
    assert.equal(received[0].body.test, true);
    assert.match(received[0].body.text, /\[flowkit\] test alert/);
    assert.ok(received[0].body.at);

    const explicit = await call("/api/settings/test-webhook", {
      method: "POST",
      body: JSON.stringify({ url: `${baseUrl}/explicit` }),
    });
    assert.deepEqual(explicit.body, { ok: true, status: 204 });
    assert.equal(received[1].path, "/explicit");

    const failed = await call("/api/settings/test-webhook", {
      method: "POST",
      body: JSON.stringify({ url: `${baseUrl}/fail` }),
    });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.ok, false);
    assert.equal(failed.body.status, 500);
    assert.match(failed.body.error, /upstream exploded/);

    const invalid = await call("/api/settings/test-webhook", {
      method: "POST",
      body: JSON.stringify({ url: "ftp://example.com/hook" }),
    });
    assert.equal(invalid.status, 200);
    assert.equal(invalid.body.ok, false);
    assert.ok(invalid.body.error);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await call("/api/settings", { method: "PUT", body: JSON.stringify({ error_webhook: "" }) });
  }
});

test("emitted child runs link both ways through parentRun and childRuns", async () => {
  const listener = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "chain-child",
      displayName: "Chain Child",
      triggers: [{ type: "event", name: "reliability_chain" }],
      steps: [
        {
          name: "capture",
          language: "node",
          code: "export default defineComponent({ async run({ steps }) { return { got: steps.trigger.event }; } });",
        },
      ],
    }),
  });
  assert.equal(listener.status, 200, listener.raw);
  const emitter = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "chain-parent",
      displayName: "Chain Parent",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "emit",
          language: "node",
          code: 'export default defineComponent({ async run({ $ }) { const ids = $.emit("reliability_chain", { value: 42 }); return { ids }; } });',
        },
      ],
    }),
  });
  assert.equal(emitter.status, 200, emitter.raw);
  try {
    const queued = await call("/api/workflows/chain-parent/run", {
      method: "POST",
      body: "{}",
    });
    assert.equal(queued.status, 202, queued.raw);
    const parentDetail = await waitRun(queued.body.runId);
    assert.equal(parentDetail.run.status, "succeeded");
    assert.equal(parentDetail.childRuns.length, 1);
    const child = parentDetail.childRuns[0];
    assert.equal(child.workflow, "chain-child");
    assert.equal(child.displayName, "Chain Child");
    assert.ok(child.id);

    const childDetail = await waitRun(child.id);
    assert.equal(childDetail.run.status, "succeeded");
    assert.equal(childDetail.parentRun.id, parentDetail.run.id);
    assert.equal(childDetail.parentRun.workflow, "chain-parent");
    assert.equal(childDetail.parentRun.displayName, "Chain Parent");
    assert.equal(childDetail.parentRun.status, "succeeded");
    assert.ok(childDetail.parentRun.startedAt);

    const parentAgain = await call(`/api/runs/${encodeURIComponent(queued.body.runId)}`);
    assert.equal(parentAgain.body.childRuns[0].status, "succeeded");
    assert.equal(typeof parentAgain.body.childRuns[0].durationMs, "number");
    assert.ok(parentAgain.body.childRuns[0].startedAt);
  } finally {
    await call("/api/workflows/chain-parent", { method: "DELETE" });
    await call("/api/workflows/chain-child", { method: "DELETE" });
  }
});

test("migrates pre-existing SQLite database lacking parent_run_id and newer columns", () => {
  const legacyDir = mkdtempSync(join(tmpdir(), "flowkit-legacy-db-"));
  const dbFile = join(legacyDir, "flowkit.db");
  try {
    const raw = new Database(dbFile);
    raw.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        workflow TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        event TEXT,
        error TEXT
      );
      CREATE TABLE workflows (
        workflow TEXT PRIMARY KEY,
        description TEXT,
        triggers TEXT NOT NULL DEFAULT '[{"type":"manual"}]',
        timeout_ms INTEGER,
        concurrency INTEGER,
        max_queue INTEGER,
        sync_response INTEGER,
        deployed_version INTEGER,
        source TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE kv (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (namespace, key)
      );
    `);
    raw.close();

    const migrated = new Store(dbFile);
    try {
      const runCols = migrated.db
        .query<{ name: string }, []>("PRAGMA table_info(runs)")
        .all()
        .map((c) => c.name);
      assert.ok(runCols.includes("parent_run_id"));
      assert.ok(runCols.includes("attempts"));

      const indexes = migrated.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((i) => i.name);
      assert.ok(indexes.includes("runs_by_parent"));

      const wfCols = migrated.db
        .query<{ name: string }, []>("PRAGMA table_info(workflows)")
        .all()
        .map((c) => c.name);
      assert.ok(wfCols.includes("mute_alerts"));
      assert.ok(wfCols.includes("error_webhook"));
      assert.ok(wfCols.includes("retries"));
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(legacyDir, { recursive: true, force: true });
  }
});

test("uses same-origin Referrer-Policy and normalizes Host/X-Forwarded-Host in isSameOrigin", async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.headers.get("referrer-policy"), "same-origin");

  const makeReq = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
  assert.equal(isSameOrigin(makeReq({ origin: "https://Flowkit.Example.com", host: "flowkit.example.com:443" })), true);
  assert.equal(isSameOrigin(makeReq({ origin: "https://evil.example.com", host: "flowkit.example.com" })), false);
  assert.equal(isSameOrigin(makeReq({ origin: "null", host: "flowkit.example.com" })), false);

  const prevTrust = process.env.FLOWKIT_TRUST_PROXY;
  try {
    process.env.FLOWKIT_TRUST_PROXY = "0";
    assert.equal(
      isSameOrigin(makeReq({ origin: "https://flowkit.example.com", host: "flowkit:3000", "x-forwarded-host": "flowkit.example.com" })),
      false
    );
    process.env.FLOWKIT_TRUST_PROXY = "1";
    assert.equal(
      isSameOrigin(makeReq({ origin: "https://flowkit.example.com", host: "flowkit:3000", "x-forwarded-host": "flowkit.example.com" })),
      true
    );
  } finally {
    if (prevTrust === undefined) delete process.env.FLOWKIT_TRUST_PROXY;
    else process.env.FLOWKIT_TRUST_PROXY = prevTrust;
  }
});

test("supports deleting individual runs and events and vacuuming the database", async () => {
  const created = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "del-test",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "ok",
          language: "node",
          code: 'export default defineComponent({ async run() { return { ok: true }; } });',
        },
      ],
    }),
  });
  assert.equal(created.status, 200, created.raw);
  try {
    const queued = await call("/api/workflows/del-test/run", { method: "POST", body: "{}" });
    assert.equal(queued.status, 202, queued.raw);
    const runId = queued.body.runId as string;
    const finished = await waitRun(runId);
    assert.equal(finished.run.status, "succeeded");

    const eventsBefore = await call("/api/events?workflow=del-test");
    assert.equal(eventsBefore.status, 200);
    assert.ok(eventsBefore.body.events.length >= 1);
    const eventId = eventsBefore.body.events[0].id as string;

    const delRun = await call(`/api/runs/${encodeURIComponent(runId)}`, { method: "DELETE" });
    assert.equal(delRun.status, 200, delRun.raw);
    assert.equal((await call(`/api/runs/${encodeURIComponent(runId)}`)).status, 404);

    // Deleting a run leaves its event row intact (with runId cleared) until deleted separately.
    const eventAfterRunDel = await call(`/api/events/${encodeURIComponent(eventId)}`);
    assert.equal(eventAfterRunDel.status, 200);
    assert.equal(eventAfterRunDel.body.runId, null);

    const delEvent = await call(`/api/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
    assert.equal(delEvent.status, 200, delEvent.raw);
    assert.equal((await call(`/api/events/${encodeURIComponent(eventId)}`)).status, 404);

    const vac = await call("/api/maintenance/vacuum", { method: "POST", body: "{}" });
    assert.equal(vac.status, 200, vac.raw);
    assert.equal(typeof vac.body.beforeBytes, "number");
    assert.equal(typeof vac.body.afterBytes, "number");
    assert.ok(vac.body.afterBytes > 0);
  } finally {
    await call("/api/workflows/del-test", { method: "DELETE" });
  }
});



