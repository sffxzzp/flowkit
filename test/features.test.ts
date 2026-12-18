import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drainDispatchedRuns } from "../src/runtime/dispatch.ts";
import { loadEnvironmentWorkflows, openEnvironment, type RuntimeEnv } from "../src/runtime/environments.ts";
import { recoverUnfinishedRuns } from "../src/runtime/recovery.ts";
import { startApp } from "../src/server/app.ts";
import { startScheduler } from "../src/runtime/scheduler.ts";
import { Store } from "../src/runtime/store.ts";

const sdk = resolve(process.cwd(), "src/sdk/index.ts");
const TOKEN = "test-token-12345";
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

let root = "";
let dataDir = "";
let workflowsDir = "";
let prevDataDir: string | undefined;
let prevWorkflowsDir: string | undefined;
let entities: Record<"development" | "production", RuntimeEnv>;
let app: ReturnType<typeof startApp>;
let base = "";

function workflowFile(name: string, config: string): void {
  writeFileSync(
    join(workflowsDir, `${name}.ts`),
    `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\nexport default defineWorkflow(${config});\n`,
    "utf8"
  );
}

const echoCode = `export default defineComponent({
  async run({ steps, $ }) {
    $.log("echo " + JSON.stringify(steps.trigger.event));
    return { ok: true, payload: steps.trigger.event };
  },
});`;

const secretStepCode = `export default defineComponent({
  async run({ $ }) {
    const token = $.secret("SCOPED_TOKEN");
    $.log("token is " + token);
    return { token };
  },
});`;

interface CallOptions extends RequestInit {
  auth?: boolean;
  token?: string;
}

async function call(path: string, init: CallOptions = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (init.auth !== false && !init.token) headers.authorization = `Bearer ${TOKEN}`;
  const response = await fetch(base + path, { ...init, headers, redirect: init.redirect ?? "manual" });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

async function waitRun(id: string, env = "development"): Promise<any> {
  let detail: any;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    detail = await call(`/api/runs/${encodeURIComponent(id)}?env=${env}`);
    if (detail.body?.run && detail.body.run.status !== "running" && detail.body.run.status !== "queued") {
      return detail.body;
    }
    await sleep(50);
  }
  return detail.body;
}

beforeAll(async () => {
  prevDataDir = process.env.FLOWKIT_DATA_DIR;
  prevWorkflowsDir = process.env.FLOWKIT_WORKFLOWS;
  root = mkdtempSync(join(tmpdir(), "flowkit-features-"));
  dataDir = join(root, "data");
  workflowsDir = join(root, "workflows");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  process.env.FLOWKIT_DATA_DIR = dataDir;
  process.env.FLOWKIT_WORKFLOWS = workflowsDir;
  process.env.FLOWKIT_LOG_FORMAT = "text";

  entities = {
    development: openEnvironment("development"),
    production: openEnvironment("production"),
  };

  workflowFile("echo", `{
    name: "echo",
    description: "echo",
    triggers: [
      { type: "manual" },
      { type: "webhook", path: "/hooks/echo", method: "POST", secret: "HOOK_SECRET" },
    ],
    steps: [{ name: "echo", language: "node", code: ${JSON.stringify(echoCode)} }],
  }`);
  workflowFile("scoped", `{
    name: "scoped",
    description: "secret scope probe",
    triggers: [{ type: "manual" }],
    steps: [{ name: "read", language: "node", code: ${JSON.stringify(secretStepCode)} }],
  }`);
  workflowFile("slow", `{
    name: "slow",
    description: "queue probe",
    triggers: [{ type: "manual" }],
    concurrency: 1,
    maxQueue: 1,
    steps: [{ name: "wait", language: "bash", code: "sleep 1" }],
  }`);
  workflowFile("cronny", `{
    name: "cronny",
    description: "cron probe",
    triggers: [{ type: "cron", schedule: "* * * * * *", catchUp: true }],
    steps: [{ name: "tick", language: "node", code: ${JSON.stringify(echoCode)} }],
  }`);

  await loadEnvironmentWorkflows(entities.development);
  await loadEnvironmentWorkflows(entities.production);

  app = startApp({
    envs: entities,
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    actor: "tester",
    reload: async (name) => {
      await loadEnvironmentWorkflows(entities[name]);
    },
  });
  for (let attempt = 0; attempt < 100 && app.port === 0; attempt += 1) await sleep(20);
  assert.ok(app.port > 0, "server did not bind");
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await app?.close();
  await drainDispatchedRuns();
  entities?.development.store.close();
  entities?.production.store.close();
  if (prevDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
  else process.env.FLOWKIT_DATA_DIR = prevDataDir;
  if (prevWorkflowsDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
  else process.env.FLOWKIT_WORKFLOWS = prevWorkflowsDir;
  if (root) rmSync(root, { recursive: true, force: true });
});

test("unauthenticated API calls are rejected but health stays public", async () => {
  const denied = await call("/api/workflows", { auth: false });
  assert.equal(denied.status, 401);
  const health = await call("/api/health", { auth: false });
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
});

test("the builder token can be exchanged for an HttpOnly session", async () => {
  const wrong = await call("/auth/login", {
    method: "POST",
    auth: false,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "token=nope",
  });
  assert.equal(wrong.status, 401);
  assert.match(String(wrong.body), /not valid/);

  const login = await call("/auth/login", {
    method: "POST",
    auth: false,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `token=${encodeURIComponent(TOKEN)}`,
  });
  assert.equal(login.status, 303);
  const cookie = String(login.headers.get("set-cookie") ?? "");
  assert.match(cookie, /flowkit_token=/);
  assert.match(cookie, /HttpOnly/);

  const session = await call("/api/workflows", {
    auth: false,
    headers: { cookie: cookie.split(";")[0] },
  });
  assert.equal(session.status, 200);
  assert.ok(Array.isArray(session.body));
});

test("cookie-authenticated mutations are protected from cross-origin requests", async () => {
  const login = await call("/auth/login", {
    method: "POST",
    auth: false,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `token=${encodeURIComponent(TOKEN)}`,
  });
  const cookie = String(login.headers.get("set-cookie") ?? "").split(";")[0];

  const denied = await call("/api/maintenance/prune", {
    method: "POST",
    auth: false,
    headers: { cookie, origin: "https://evil.example" },
    body: "{}",
  });
  assert.equal(denied.status, 403);

  const allowed = await call("/api/maintenance/prune", {
    method: "POST",
    auth: false,
    headers: { cookie, origin: base },
    body: "{}",
  });
  assert.equal(allowed.status, 200);
});

test("webhook triggers verify an HMAC signature when a secret is configured", async () => {
  await call("/api/secrets?env=development", {
    method: "PUT",
    body: JSON.stringify({ name: "HOOK_SECRET", value: "hook-value-123" }),
  });

  const unsigned = await call("/hooks/development/echo", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ hello: "unsigned" }),
  });
  assert.equal(unsigned.status, 401);

  const raw = JSON.stringify({ hello: "signed" });
  const signature = createHmac("sha256", "hook-value-123").update(raw).digest("hex");
  const signed = await call("/hooks/development/echo", {
    method: "POST",
    auth: false,
    headers: { "x-flowkit-signature": `sha256=${signature}` },
    body: raw,
  });
  assert.equal(signed.status, 202);
  assert.ok(signed.body.runId);

  const bad = await call("/hooks/development/echo", {
    method: "POST",
    auth: false,
    headers: { "x-flowkit-signature": "sha256=" + "0".repeat(64) },
    body: raw,
  });
  assert.equal(bad.status, 401);
});

test("webhook events expose Pipedream's body shape and keep the legacy shape", async () => {
  const raw = JSON.stringify({ name: "pipedream" });
  const signature = createHmac("sha256", "hook-value-123").update(raw).digest("hex");
  const signed = await call("/hooks/development/echo?source=test", {
    method: "POST",
    auth: false,
    headers: {
      "x-flowkit-signature": `sha256=${signature}`,
      "x-probe": "yes",
    },
    body: raw,
  });
  assert.equal(signed.status, 202);

  const detail = await waitRun(signed.body.runId);
  assert.equal(detail.run.status, "succeeded");
  const event = detail.steps[0].data.$return_value.payload;

  // Legacy shape: the parsed body is the event itself.
  assert.equal(event.name, "pipedream");
  // Pipedream shape: the body and request metadata are explicit fields.
  assert.equal(event.body.name, "pipedream");
  assert.equal(event.method, "POST");
  assert.equal(event.path, "/hooks/development/echo");
  assert.equal(event.query.source, "test");
  assert.equal(event.headers["x-probe"], "yes");
  assert.match(String(event.url), /^http:\/\/[^/]+\/hooks\/development\/echo\?source=test$/);
});

test("registered secrets stay scoped to their environment", async () => {
  await call("/api/secrets?env=development", {
    method: "PUT",
    body: JSON.stringify({ name: "SCOPED_TOKEN", value: "development-only-value" }),
  });
  assert.equal(entities.production.store.getSecrets().SCOPED_TOKEN, undefined);

  const deployed = await call("/api/workflows/scoped/deploy?env=development", {
    method: "POST",
    body: JSON.stringify({ note: "scope probe" }),
  });
  assert.equal(deployed.status, 200);

  const queued = await call("/api/workflows/scoped/trigger?env=production", {
    method: "POST",
    body: "{}",
  });
  assert.equal(queued.status, 202);
  const detail = await waitRun(queued.body.runId, "production");
  assert.equal(detail.run.status, "failed");
  assert.match(detail.run.error, /missing secret SCOPED_TOKEN/);
});

test("secret values are redacted from logs and step errors", async () => {
  const started = await call("/api/workflows/scoped/run?env=development", {
    method: "POST",
    body: "{}",
  });
  assert.equal(started.status, 202);
  const detail = await waitRun(started.body.runId);
  assert.equal(detail.run.status, "succeeded");
  for (const entry of detail.logs) {
    assert.ok(!entry.message.includes("development-only-value"), entry.message);
  }
  assert.ok(detail.logs.some((entry: any) => entry.message.includes("***")));
});

test("queue limits reject with 429 and expose live counters", async () => {
  const first = await call("/api/workflows/slow/run?env=development", { method: "POST", body: "{}" });
  const second = await call("/api/workflows/slow/run?env=development", { method: "POST", body: "{}" });
  const third = await call("/api/workflows/slow/run?env=development", { method: "POST", body: "{}" });
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(third.status, 429);
  assert.equal(third.body.error, "queue_full");
  assert.equal(third.headers.get("retry-after"), "5");

  const queues = await call("/api/queues");
  const slow = queues.body.queues.find(
    (entry: any) => entry.workflow === "slow" && entry.env === "development"
  );
  assert.equal(slow.active, 1);
  assert.equal(slow.pending, 1);
  assert.ok(slow.rejected >= 1);

  const cancelled = await call(`/api/runs/${second.body.runId}/cancel?env=development`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(cancelled.status, 200);
  const cancelledDetail = await call(`/api/runs/${second.body.runId}?env=development`);
  assert.equal(cancelledDetail.body.run.status, "cancelled");

  const firstDetail = await waitRun(first.body.runId);
  assert.equal(firstDetail.run.status, "succeeded");
});

test("idempotency keys reuse the first run", async () => {
  const first = await call("/api/workflows/echo/run?env=development", {
    method: "POST",
    headers: { "idempotency-key": "order-42" },
    body: JSON.stringify({ payload: { n: 1 } }),
  });
  const second = await call("/api/workflows/echo/run?env=development", {
    method: "POST",
    headers: { "idempotency-key": "order-42" },
    body: JSON.stringify({ payload: { n: 1 } }),
  });
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(second.body.runId, first.body.runId);
  assert.equal(second.body.deduplicated, true);

  const events = await call("/api/events?env=development&workflow=echo");
  const runId = first.body.runId;
  const matching = events.body.events.filter((event: any) => event.runId === runId);
  assert.equal(matching.length, 1);
});

test("cron preview validates schedules and timezones", async () => {
  const bad = await call("/api/triggers/preview", {
    method: "POST",
    body: JSON.stringify({ schedule: "not a cron" }),
  });
  assert.equal(bad.status, 400);

  const badZone = await call("/api/triggers/preview", {
    method: "POST",
    body: JSON.stringify({ schedule: "0 8 * * *", timezone: "Mars/Olympus" }),
  });
  assert.equal(badZone.status, 400);

  const good = await call("/api/triggers/preview", {
    method: "POST",
    body: JSON.stringify({ schedule: "0 8 * * *", timezone: "Asia/Shanghai", count: 5 }),
  });
  assert.equal(good.status, 200);
  assert.equal(good.body.next.length, 5);
  assert.ok(good.body.next[0] < good.body.next[1]);
});

test("the scheduler fires cron triggers and catches up after downtime", async () => {
  const scheduler = startScheduler({
    env: "development",
    store: entities.development.store,
    workflows: entities.development.workflows,
    log: () => undefined,
  });
  try {
    await sleep(2300);
  } finally {
    scheduler.stop();
  }
  const runs = await call("/api/runs?env=development&workflow=cronny");
  assert.ok(runs.body.runs.length >= 1, "expected at least one cron run");

  const settings = entities.development.store.listSettings();
  const stateKey = Object.keys(settings).find((key) => key.startsWith("_cron:development:cronny:"));
  assert.ok(stateKey, "cron state should be recorded");

  await sleep(2300);
  const restarted = startScheduler({
    env: "development",
    store: entities.development.store,
    workflows: entities.development.workflows,
    log: () => undefined,
  });
  try {
    await sleep(400);
  } finally {
    restarted.stop();
  }

  const events = entities.development.store.listEvents({ workflow: "cronny", limit: 50 });
  const caughtUp = events.some(
    (event) => typeof event.payload === "object" && event.payload !== null && (event.payload as any).catchUp === true
  );
  assert.ok(caughtUp, "expected one catch-up run after downtime");
}, 20_000);

test("deploys record an actor and note, and diff shows pending edits", async () => {
  const deployed = await call("/api/workflows/echo/deploy?env=development", {
    method: "POST",
    body: JSON.stringify({ note: "release one" }),
  });
  assert.equal(deployed.status, 200);
  const versions = await call("/api/workflows/echo/versions?env=development");
  const active = versions.body.versions.find((version: any) => version.deployed);
  assert.equal(active.note, "release one");
  assert.equal(active.actor, "tester");

  const clean = await call("/api/workflows/echo/diff?env=development");
  assert.equal(clean.status, 200);
  assert.equal(clean.body.changed, false);

  const edited = await call("/api/workflows/echo/steps/echo?env=development", {
    method: "PUT",
    body: JSON.stringify({ code: `${echoCode}\n// changed` }),
  });
  assert.equal(edited.status, 200);
  const dirty = await call("/api/workflows/echo/diff?env=development");
  assert.equal(dirty.body.changed, true);
  assert.ok(dirty.body.steps.some((step: any) => step.status === "changed"));
});

test("retention prunes old finished runs but keeps running ones and the deployed version", async () => {
  await call("/api/settings?env=development", {
    method: "PUT",
    body: JSON.stringify({
      retention_days: 1,
      max_runs_per_workflow: 1000,
      max_versions_per_workflow: 2,
    }),
  });
  await call("/api/settings?env=production", {
    method: "PUT",
    body: JSON.stringify({ max_versions_per_workflow: 2 }),
  });
  for (const note of ["second", "third"]) {
    const deployed = await call("/api/workflows/echo/deploy?env=development", {
      method: "POST",
      body: JSON.stringify({ note }),
    });
    assert.equal(deployed.status, 200);
  }

  const store = entities.development.store;
  const old = "run_old_retention_probe";
  const running = "run_running_retention_probe";
  const oldStart = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  store.db
    .prepare(
      "INSERT INTO runs (id, workflow, trigger, status, started_at, event) VALUES (?, 'echo', 'manual', 'succeeded', ?, '{}')"
    )
    .run(old, oldStart);
  store.log(old, null, "info", "old log");
  store.db
    .prepare(
      "INSERT INTO runs (id, workflow, trigger, status, started_at, event) VALUES (?, 'echo', 'manual', 'running', ?, '{}')"
    )
    .run(running, oldStart);

  const pruned = await call("/api/maintenance/prune", { method: "POST", body: "{}" });
  assert.equal(pruned.status, 200);
  assert.equal(store.getRunStatus(old), undefined);
  assert.equal(store.getRunStatus(running), "running");

  store.finishRun({
    id: running,
    status: "cancelled",
    finishedAt: new Date().toISOString(),
    durationMs: 0,
    error: null,
  });
  const versions = entities.production.store.listVersions("echo");
  assert.ok(versions.length <= 2, `expected at most 2 versions, saw ${versions.length}`);
  assert.ok(versions.some((version) => version.deployed), "the active version must be kept");
});

test("legacy global secrets survive the single-file schema", () => {
  const file = join(root, "legacy.db");
  const legacy = new Database(file);
  legacy.exec(
    "CREATE TABLE secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);"
  );
  legacy.prepare("INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?)").run(
    "LEGACY_TOKEN",
    "legacy-value",
    new Date().toISOString()
  );
  legacy.close();

  const store = new Store(file);
  try {
    assert.deepEqual(store.getSecrets(), { LEGACY_TOKEN: "legacy-value" });
  } finally {
    store.close();
  }
});

test("scoped secret rows collapse to one value per name", () => {
  const file = join(root, "scoped-secrets.db");
  const scoped = new Database(file);
  scoped.exec(`
    CREATE TABLE secrets (
      env TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (env, name)
    );
    INSERT INTO secrets VALUES ('development', 'TOKEN', 'dev-value', '2026-01-01T00:00:00.000Z');
    INSERT INTO secrets VALUES ('production', 'TOKEN', 'prod-value', '2026-01-02T00:00:00.000Z');
  `);
  scoped.close();

  const store = new Store(file);
  try {
    assert.deepEqual(store.getSecrets(), { TOKEN: "dev-value" });
  } finally {
    store.close();
  }
});

test("copying secrets writes into the target store", () => {
  const source = new Store(join(root, "copy-source.db"));
  const target = new Store(join(root, "copy-target.db"));
  try {
    source.setSecret("API_TOKEN", "source-value");
    source.setSecret("SHARED", "from-source");
    target.setSecret("SHARED", "from-target");

    assert.equal(target.importSecrets(source.getSecrets()), 1);
    assert.deepEqual(target.getSecrets(), { API_TOKEN: "source-value", SHARED: "from-target" });
    assert.deepEqual(source.getSecrets(), { API_TOKEN: "source-value", SHARED: "from-source" });

    assert.equal(target.importSecrets(source.getSecrets(), true), 2);
    assert.deepEqual(target.getSecrets(), { API_TOKEN: "source-value", SHARED: "from-source" });
  } finally {
    source.close();
    target.close();
  }
});

test("queued runs are requeued after a restart", async () => {
  const id = "run_requeue_probe";
  const event = {
    id: "evt_requeue",
    type: "manual" as const,
    at: new Date().toISOString(),
    payload: { requeued: true },
    headers: {},
    query: {},
  };
  entities.development.store.createRun({
    id,
    workflow: "echo",
    trigger: "manual",
    startedAt: new Date().toISOString(),
    event,
    status: "queued",
  });

  const recovery = recoverUnfinishedRuns(
    entities.development.store,
    entities.development.workflows,
    () => undefined,
    { env: "development" }
  );
  assert.ok(recovery.requeued.includes(id), `expected ${id} in ${recovery.requeued.join(",")}`);
  await Promise.allSettled(recovery.pending);
  assert.equal(entities.development.store.getRunStatus(id), "succeeded");
});

test("metrics expose queue gauges, run counts and database size", async () => {
  const metrics = await call("/metrics", { headers: { accept: "text/plain" } });
  assert.equal(metrics.status, 200);
  const text = String(metrics.body);
  assert.match(text, /flowkit_queue_active\{/);
  assert.match(text, /flowkit_runs\{env="development"\}/);
  assert.match(text, /flowkit_db_bytes\{env="production"\}/);
  assert.match(text, /flowkit_sse_connections/);
});
