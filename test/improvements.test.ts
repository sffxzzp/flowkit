import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { drainDispatchedRuns } from "../src/runtime/dispatch.ts";
import { loadEnvironmentWorkflows, openEnvironment, type RuntimeEnv } from "../src/runtime/environments.ts";
import { startScheduler } from "../src/runtime/scheduler.ts";
import { startApp } from "../src/server/app.ts";

const TOKEN = "improvements-admin-token-999";
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

let root = "";
let dataDir = "";
let workflowsDir = "";
let prevDataDir: string | undefined;
let prevWorkflowsDir: string | undefined;
let prevToken: string | undefined;
let envs: Record<"development" | "production", RuntimeEnv>;
let app: ReturnType<typeof startApp>;
let base = "";

async function call(
  path: string,
  init: RequestInit & { auth?: boolean } = {}
): Promise<{ status: number; body: any; raw: string; headers: Headers }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (init.auth !== false) headers.authorization = `Bearer ${TOKEN}`;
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

async function waitRun(
  id: string,
  env = "development",
  timeoutMs = 15_000,
  waitTerminal = false
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let detail: any;
  while (Date.now() < deadline) {
    detail = await call(`/api/runs/${encodeURIComponent(id)}?env=${env}`);
    const status = detail.body?.run?.status;
    if (
      status &&
      status !== "running" &&
      status !== "queued" &&
      (!waitTerminal || status !== "suspended")
    ) {
      return detail.body;
    }
    await sleep(40);
  }
  return detail?.body;
}

beforeAll(async () => {
  prevDataDir = process.env.FLOWKIT_DATA_DIR;
  prevWorkflowsDir = process.env.FLOWKIT_WORKFLOWS;
  prevToken = process.env.FLOWKIT_TOKEN;

  root = mkdtempSync(join(tmpdir(), "flowkit-improvements-"));
  dataDir = join(root, "data");
  workflowsDir = join(root, "workflows");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  process.env.FLOWKIT_DATA_DIR = dataDir;
  process.env.FLOWKIT_WORKFLOWS = workflowsDir;
  process.env.FLOWKIT_TOKEN = TOKEN;

  envs = {
    development: openEnvironment("development"),
    production: openEnvironment("production"),
  };
  await loadEnvironmentWorkflows(envs.development);
  await loadEnvironmentWorkflows(envs.production);

  app = startApp({
    envs,
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    actor: "verifier",
    reload: async (name) => {
      await loadEnvironmentWorkflows(envs[name]);
    },
  });
  for (let i = 0; i < 100 && app.port === 0; i += 1) await sleep(20);
  assert.ok(app.port > 0, "server failed to bind");
  base = `http://127.0.0.1:${app.port}`;
});

afterAll(async () => {
  await app?.close();
  await drainDispatchedRuns();
  envs?.development.store.close();
  envs?.production.store.close();
  if (prevDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
  else process.env.FLOWKIT_DATA_DIR = prevDataDir;
  if (prevWorkflowsDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
  else process.env.FLOWKIT_WORKFLOWS = prevWorkflowsDir;
  if (prevToken === undefined) delete process.env.FLOWKIT_TOKEN;
  else process.env.FLOWKIT_TOKEN = prevToken;
  if (root) rmSync(root, { recursive: true, force: true });
});

test("openapi includes /api/workflows/{name}/trigger", async () => {
  const doc = await call("/api/openapi.json");
  assert.equal(doc.status, 200);
  assert.ok(doc.body.paths["/api/workflows/{name}/run"]?.post);
  assert.ok(doc.body.paths["/api/workflows/{name}/trigger"]?.post);
});

test("auth hardening: webhook path isolation, HMAC session cookie, malformed cookie, POST-only logout", async () => {
  const imp = await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "sec-probe",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "ok",
          language: "node",
          code: "export default defineComponent({ async run() { return { ok: true }; } });",
        },
      ],
    }),
  });
  assert.equal(imp.status, 200);

  for (const badPath of ["/api/backup", "/api/secrets", "/ui/main.js", "/auth/login", "/metrics", "/hooks/../api/secrets", "/hooks//double"]) {
    const res = await call("/api/workflows/sec-probe?env=development", {
      method: "PATCH",
      body: JSON.stringify({ triggers: [{ type: "webhook", path: badPath }] }),
    });
    assert.equal(res.status, 400, `expected 400 for ${badPath}, got ${res.status}`);
  }

  // Malformed percent encoding in Cookie must return 401 cleanly, not 500.
  const malformed = await call("/api/workflows?env=development", {
    auth: false,
    headers: { cookie: "flowkit_token=%E0%A4%A" },
  });
  assert.equal(malformed.status, 401);

  // Login cookie must be HMAC-derived (never the raw admin token).
  const login = await call("/auth/login", {
    method: "POST",
    auth: false,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `token=${encodeURIComponent(TOKEN)}`,
  });
  assert.equal(login.status, 303);
  const setCookie = login.headers.get("set-cookie") ?? "";
  assert.ok(!setCookie.includes(TOKEN), "cookie must not contain raw admin token");
  const sessionCookie = setCookie.split(";")[0];

  const authed = await call("/api/workflows?env=development", {
    auth: false,
    headers: { cookie: sessionCookie },
  });
  assert.equal(authed.status, 200);

  // GET /auth/logout must be rejected with 405; POST clears cookie.
  const getLogout = await call("/auth/logout", {
    method: "GET",
    auth: false,
    headers: { cookie: sessionCookie },
  });
  assert.equal(getLogout.status, 405);

  const postLogout = await call("/auth/logout", {
    method: "POST",
    auth: false,
    headers: { cookie: sessionCookie, origin: base },
  });
  assert.equal(postLogout.status, 303);
  assert.match(postLogout.headers.get("set-cookie") ?? "", /Max-Age=0/);
});

test("Node subprocess isolation: process.env secrets parity, FLOWKIT_* stripped, step-attributed logs, active cancel", async () => {
  await call("/api/secrets?env=development", {
    method: "PUT",
    body: JSON.stringify({ name: "NODE_SECRET", value: "node-secret-abc123" }),
  });

  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "node-iso",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "inspect",
          language: "node",
          code: `export default defineComponent({
  async run({ $ }) {
    $.log("hello from node step");
    const viaHelper = $.secret("NODE_SECRET");
    const viaEnv = process.env.NODE_SECRET;
    let blockedFlowkit = false;
    try { $.secret("FLOWKIT_TOKEN"); } catch { blockedFlowkit = true; }
    return {
      viaHelper,
      viaEnv,
      hasFlowkitToken: Boolean(process.env.FLOWKIT_TOKEN),
      hasFlowkitDb: Boolean(process.env.FLOWKIT_DB),
      blockedFlowkit,
    };
  },
});`,
        },
      ],
    }),
  });

  const started = await call("/api/workflows/node-iso/run?env=development", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  const detail = await waitRun(started.body.runId);
  assert.equal(detail.run.status, "succeeded");
  const ret = detail.steps[0].data.$return_value;
  assert.equal(ret.viaHelper, "node-secret-abc123");
  assert.equal(ret.viaEnv, "node-secret-abc123");
  assert.equal(ret.hasFlowkitToken, false);
  assert.equal(ret.hasFlowkitDb, false);
  assert.equal(ret.blockedFlowkit, true);
  assert.ok(detail.logs.some((l: any) => l.step === "inspect" && l.message === "hello from node step"));

  // Active cancellation terminates a sleeping child process immediately.
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "node-sleep",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "nap",
          language: "node",
          code: `export default defineComponent({
  async run() {
    await new Promise((r) => setTimeout(r, 10_000));
    return { woke: true };
  },
});`,
        },
      ],
    }),
  });

  const t0 = Date.now();
  const sleeping = await call("/api/workflows/node-sleep/run?env=development", { method: "POST", body: "{}" });
  assert.equal(sleeping.status, 202);
  await sleep(180);
  const cancelled = await call(`/api/runs/${sleeping.body.runId}/cancel?env=development`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(cancelled.status, 200);
  const done = await waitRun(sleeping.body.runId, "development", 5_000);
  assert.equal(done.run.status, "cancelled");
  assert.ok(Date.now() - t0 < 4_000, `expected fast abort, took ${Date.now() - t0}ms`);
});

test("Python pd.respond() and fd RPC store/secret work without FLOWKIT_DB", async () => {
  await call("/api/secrets?env=development", {
    method: "PUT",
    body: JSON.stringify({ name: "PY_SECRET", value: "py-secret-xyz" }),
  });

  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "py-hook",
      triggers: [{ type: "webhook", path: "/hooks/py-hook", method: "POST" }],
      syncResponse: true,
      steps: [
        {
          name: "py",
          language: "python",
          code: `import os

def handler(pd):
    pd.store.set("seen", True)
    val = pd.store.get("seen")
    sec = pd.secret("PY_SECRET")
    pd.respond({
        "status": 201,
        "headers": {"x-py": "yes"},
        "body": {
            "ok": val,
            "secret": sec,
            "keys": pd.store.keys(),
            "hasDb": "FLOWKIT_DB" in os.environ,
            "hasToken": "FLOWKIT_TOKEN" in os.environ,
        }
    })
`,
        },
      ],
    }),
  });

  const res = await call("/hooks/development/py-hook", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ ping: 1 }),
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-py"), "yes");
  assert.deepEqual(res.body, {
    ok: true,
    secret: "py-secret-xyz",
    keys: ["seen"],
    hasDb: false,
    hasToken: false,
  });
});

test("Go plain steps succeed and pdshim steps cache compiled binaries", async () => {
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "go-plain",
      triggers: [{ type: "manual" }],
      timeoutMs: 45_000,
      steps: [
        {
          name: "plain",
          language: "go",
          code: `package main

import "fmt"

func main() {
	fmt.Println("plain go ok")
}
`,
        },
      ],
    }),
  });

  const plainRun = await call("/api/workflows/go-plain/run?env=development", { method: "POST", body: "{}" });
  assert.equal(plainRun.status, 202);
  const plainDetail = await waitRun(plainRun.body.runId, "development", 46_000);
  assert.equal(plainDetail.run.status, "succeeded");
  assert.ok(plainDetail.logs.some((l: any) => l.message.includes("plain go ok")));

  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "go-cached",
      triggers: [{ type: "manual" }],
      timeoutMs: 45_000,
      steps: [
        {
          name: "cached",
          language: "go",
          code: `package main

import "github.com/PipedreamHQ/pipedream-go"

func main() {
	pd.Export("cached", true)
}
`,
        },
      ],
    }),
  });

  const first = await call("/api/workflows/go-cached/run?env=development", { method: "POST", body: "{}" });
  const d1 = await waitRun(first.body.runId, "development", 30_000);
  assert.equal(d1.run.status, "succeeded");
  assert.equal(d1.steps[0].data.cached, true);

  const binDir = join(dataDir, "go-bin");
  assert.ok(existsSync(binDir));
  const binsAfterFirst = readdirSync(binDir);
  assert.ok(binsAfterFirst.length >= 2);

  const second = await call("/api/workflows/go-cached/run?env=development", { method: "POST", body: "{}" });
  const d2 = await waitRun(second.body.runId, "development", 10_000);
  assert.equal(d2.run.status, "succeeded");
  assert.equal(d2.steps[0].data.cached, true);
  assert.equal(readdirSync(binDir).length, binsAfterFirst.length);
}, 60_000);

test("declarative delay steps suspend and resume even after scheduler.reload()", async () => {
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "decl-delay",
      triggers: [{ type: "manual" }],
      steps: [
        { name: "pause", kind: "delay", delayMs: 5200 },
        {
          name: "after",
          language: "node",
          code: `export default defineComponent({ async run({ steps }) { return { resumed: steps.pause.resumed === true }; } });`,
        },
      ],
    }),
  });

  const scheduler = startScheduler({
    env: "development",
    store: envs.development.store,
    workflows: envs.development.workflows,
    dispatchTriggers: false,
    log: () => undefined,
  });
  try {
    const started = await call("/api/workflows/decl-delay/run?env=development", { method: "POST", body: "{}" });
    assert.equal(started.status, 202);
    await sleep(600);
    const mid = await call(`/api/runs/${started.body.runId}?env=development`);
    assert.equal(mid.body.run.status, "suspended");

    // Reloading the scheduler must NOT kill resumeTimer.
    scheduler.reload(envs.development.workflows);

    const finished = await waitRun(started.body.runId, "development", 15_000, true);
    assert.equal(finished.run.status, "succeeded");
    assert.equal(finished.steps[1].data.$return_value.resumed, true);
  } finally {
    scheduler.stop();
  }
}, 20_000);

test("queue maxQueue:0, webhook body idempotencyKey, text $.respond(), step reorder diff, condition steps.trigger", async () => {
  // 1. maxQueue: 0 accepts while idle, rejects when busy, accepts again when idle.
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "zero-queue",
      triggers: [{ type: "manual" }],
      concurrency: 1,
      maxQueue: 0,
      steps: [{ name: "wait", language: "bash", code: "sleep 0.5" }],
    }),
  });
  const r1 = await call("/api/workflows/zero-queue/run?env=development", { method: "POST", body: "{}" });
  assert.equal(r1.status, 202);
  const r2 = await call("/api/workflows/zero-queue/run?env=development", { method: "POST", body: "{}" });
  assert.equal(r2.status, 429);
  await waitRun(r1.body.runId);
  const r3 = await call("/api/workflows/zero-queue/run?env=development", { method: "POST", body: "{}" });
  assert.equal(r3.status, 202);
  await waitRun(r3.body.runId);

  // 2. Webhook body idempotencyKey + plain text $.respond + condition steps.trigger.
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "hook-text",
      triggers: [{ type: "webhook", path: "/hooks/hook-text", method: "POST" }],
      syncResponse: true,
      steps: [
        {
          name: "gated",
          language: "node",
          condition: "steps.trigger.event.allow === true",
          code: `export default defineComponent({ async run() { return { ran: true }; } });`,
        },
        {
          name: "reply",
          language: "node",
          code: `export default defineComponent({
  async run({ steps, $ }) {
    const ran = Boolean(steps.gated?.$return_value?.ran);
    $.respond({ status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, body: ran ? "pong:ran" : "pong:skip" });
  },
});`,
        },
      ],
    }),
  });

  const skipRes = await call("/hooks/development/hook-text", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ allow: false }),
  });
  assert.equal(skipRes.status, 200);
  assert.equal(skipRes.raw, "pong:skip");

  const allowRes = await call("/hooks/development/hook-text", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ allow: true }),
  });
  assert.equal(allowRes.status, 200);
  assert.equal(allowRes.raw, "pong:ran");

  // Body idempotencyKey on async webhook.
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "hook-idem",
      triggers: [{ type: "webhook", path: "/hooks/hook-idem", method: "POST" }],
      steps: [{ name: "noop", language: "bash", code: "echo ok" }],
    }),
  });
  const first = await call("/hooks/development/hook-idem", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ idempotencyKey: "body-key-1", x: 1 }),
  });
  const second = await call("/hooks/development/hook-idem", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ idempotencyKey: "body-key-1", x: 2 }),
  });
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(second.body.deduplicated, true);
  assert.equal(second.body.runId, first.body.runId);
  await waitRun(first.body.runId);

  // 3. Step reorder diff detection.
  await call("/api/workflows/hook-text/deploy?env=development", { method: "POST", body: "{}" });
  const moved = await call("/api/workflows/hook-text/steps/reply/move?env=development", {
    method: "POST",
    body: JSON.stringify({ toIndex: 0 }),
  });
  assert.equal(moved.status, 200);
  const diff = await call("/api/workflows/hook-text/diff?env=development");
  assert.equal(diff.status, 200);
  assert.equal(diff.body.changed, true);
  assert.equal(diff.body.reordered, true);
});

test("KV exact entry, streaming backup, error_event recursion guard, queued SSE stream, and CLI --env rejection", async () => {
  // Exact KV entry lookup.
  await call("/api/kv?env=development", {
    method: "PUT",
    body: JSON.stringify({ namespace: "ns", key: "exact", value: { a: 1 } }),
  });
  await call("/api/kv?env=development", {
    method: "PUT",
    body: JSON.stringify({ namespace: "ns", key: "exact_other", value: { a: 2 } }),
  });
  const kvEntry = await call("/api/kv/entry?env=development&namespace=ns&key=exact");
  assert.equal(kvEntry.status, 200);
  assert.deepEqual(kvEntry.body.value, { a: 1 });

  // Streaming SQLite backup starts with SQLite magic header.
  const backupRes = await fetch(`${base}/api/backup?env=development`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(backupRes.status, 200);
  const buf = Buffer.from(await backupRes.arrayBuffer());
  assert.equal(buf.subarray(0, 15).toString("utf8"), "SQLite format 3");

  // error_event recursion guard.
  await call("/api/settings?env=development", {
    method: "PUT",
    body: JSON.stringify({ error_event: "boom_err" }),
  });
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "err-loop",
      triggers: [{ type: "manual" }, { type: "event", name: "boom_err" }],
      steps: [{ name: "fail", language: "bash", code: "exit 1" }],
    }),
  });
  const boom = await call("/api/workflows/err-loop/run?env=development", { method: "POST", body: "{}" });
  await waitRun(boom.body.runId);
  await sleep(300);
  const errRuns = await call("/api/runs?env=development&workflow=err-loop");
  // Initial manual run + 1 error_event run = 2 total (never infinite loop).
  assert.equal(errRuns.body.total, 2);

  // Queued SSE stream stays open through queued -> running -> succeeded.
  await call("/api/workflows/import?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "sse-queue",
      triggers: [{ type: "manual" }],
      concurrency: 1,
      steps: [{ name: "say", language: "bash", code: "sleep 0.2; echo stream-ok" }],
    }),
  });
  const q1 = await call("/api/workflows/sse-queue/run?env=development", { method: "POST", body: "{}" });
  const q2 = await call("/api/workflows/sse-queue/run?env=development", { method: "POST", body: "{}" });
  assert.equal(q1.status, 202);
  assert.equal(q2.status, 202);
  const streamText = await fetch(`${base}/api/runs/${q2.body.runId}/stream?env=development&after=0`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  }).then((r) => r.text());
  assert.match(streamText, /event: log/);
  assert.match(streamText, /stream-ok/);
  assert.match(streamText, /event: end/);

  // CLI rejects invalid --env flag cleanly.
  const badCli = spawnSync(process.execPath, ["src/cli.ts", "logs", "--env", "bogus"], {
    cwd: process.cwd(),
    env: { ...process.env, FLOWKIT_DATA_DIR: dataDir, FLOWKIT_WORKFLOWS: workflowsDir },
    encoding: "utf8",
  });
  assert.equal(badCli.status, 1);
  assert.match(badCli.stderr, /invalid --env/i);
});
