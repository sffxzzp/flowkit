import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { drainDispatchedRuns } from "../src/runtime/dispatch.ts";
import { loadRuntimeWorkflows, openRuntime, type Runtime } from "../src/runtime/runtime.ts";
import { startScheduler } from "../src/runtime/scheduler.ts";
import { startApp } from "../src/server/app.ts";

const TOKEN = "improvements-admin-token-999";
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
// Go steps need a toolchain; skip only when neither PATH nor FLOWKIT_GO provides one.
const hasGo = spawnSync(process.env.FLOWKIT_GO ?? "go", ["version"], { encoding: "utf8" }).status === 0;

let root = "";
let dataDir = "";
let workflowsDir = "";
let prevDataDir: string | undefined;
let prevWorkflowsDir: string | undefined;
let prevToken: string | undefined;
let runtime: Runtime;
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
  _ignoredEnv = "development",
  timeoutMs = 15_000,
  waitTerminal = false
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let detail: any;
  while (Date.now() < deadline) {
    detail = await call(`/api/runs/${encodeURIComponent(id)}`);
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

  runtime = openRuntime();
  await loadRuntimeWorkflows(runtime);

  app = startApp({
    runtime,
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    actor: "verifier",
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
  await drainDispatchedRuns();
  runtime?.store.close();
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
  const imp = await call("/api/workflows/import", {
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
    const res = await call("/api/workflows/sec-probe", {
      method: "PATCH",
      body: JSON.stringify({ triggers: [{ type: "webhook", path: badPath }] }),
    });
    assert.equal(res.status, 400, `expected 400 for ${badPath}, got ${res.status}`);
  }

  // Malformed percent encoding in Cookie must return 401 cleanly, not 500.
  const malformed = await call("/api/workflows", {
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

  const authed = await call("/api/workflows", {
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
  await call("/api/secrets", {
    method: "PUT",
    body: JSON.stringify({ name: "NODE_SECRET", value: "node-secret-abc123" }),
  });

  await call("/api/workflows/import", {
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

  const started = await call("/api/workflows/node-iso/run", { method: "POST", body: "{}" });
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
  await call("/api/workflows/import", {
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
  const sleeping = await call("/api/workflows/node-sleep/run", { method: "POST", body: "{}" });
  assert.equal(sleeping.status, 202);
  await sleep(180);
  const cancelled = await call(`/api/runs/${sleeping.body.runId}/cancel`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(cancelled.status, 200);
  const done = await waitRun(sleeping.body.runId, "development", 5_000);
  assert.equal(done.run.status, "cancelled");
  assert.ok(Date.now() - t0 < 4_000, `expected fast abort, took ${Date.now() - t0}ms`);
});

test("Python pd.respond() and fd RPC store/secret work without FLOWKIT_DB", async () => {
  await call("/api/secrets", {
    method: "PUT",
    body: JSON.stringify({ name: "PY_SECRET", value: "py-secret-xyz" }),
  });

  await call("/api/workflows/import", {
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
    ds = pd.inputs["data_store"]
    ds["via_inputs"] = "ok"
    val = pd.store.get("seen")
    sec = pd.secret("PY_SECRET")
    pd.respond({
        "status": 201,
        "headers": {"x-py": "yes"},
        "body": {
            "ok": val,
            "viaInputs": ds["via_inputs"],
            "hasKey": ds.has("via_inputs") and ("via_inputs" in ds),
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

  const res = await call("/hooks/py-hook", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ ping: 1 }),
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-py"), "yes");
  assert.deepEqual(res.body, {
    ok: true,
    viaInputs: "ok",
    hasKey: true,
    secret: "py-secret-xyz",
    keys: ["seen", "via_inputs"],
    hasDb: false,
    hasToken: false,
  });
});

test.skipIf(!hasGo)("Go plain steps succeed and pdshim steps cache compiled binaries", async () => {
  await call("/api/workflows/import", {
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

  const plainRun = await call("/api/workflows/go-plain/run", { method: "POST", body: "{}" });
  assert.equal(plainRun.status, 202);
  const plainDetail = await waitRun(plainRun.body.runId, "development", 46_000);
  assert.equal(plainDetail.run.status, "succeeded");
  assert.ok(plainDetail.logs.some((l: any) => l.message.includes("plain go ok")));

  await call("/api/workflows/import", {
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

  const first = await call("/api/workflows/go-cached/run", { method: "POST", body: "{}" });
  const d1 = await waitRun(first.body.runId, "development", 30_000);
  assert.equal(d1.run.status, "succeeded");
  assert.equal(d1.steps[0].data.cached, true);

  const binDir = join(dataDir, "go-bin");
  assert.ok(existsSync(binDir));
  const binsAfterFirst = readdirSync(binDir);
  assert.ok(binsAfterFirst.length >= 2);

  const second = await call("/api/workflows/go-cached/run", { method: "POST", body: "{}" });
  const d2 = await waitRun(second.body.runId, "development", 10_000);
  assert.equal(d2.run.status, "succeeded");
  assert.equal(d2.steps[0].data.cached, true);
  assert.equal(readdirSync(binDir).length, binsAfterFirst.length);
}, 60_000);

test("declarative delay steps suspend and resume even after scheduler.reload()", async () => {
  await call("/api/workflows/import", {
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
    store: runtime.store,
    workflows: runtime.workflows,
    log: () => undefined,
  });
  try {
    const started = await call("/api/workflows/decl-delay/run", { method: "POST", body: "{}" });
    assert.equal(started.status, 202);
    await sleep(600);
    const mid = await call(`/api/runs/${started.body.runId}`);
    assert.equal(mid.body.run.status, "suspended");

    // Reloading the scheduler must NOT kill resumeTimer.
    scheduler.reload(runtime.workflows);

    const finished = await waitRun(started.body.runId, "development", 15_000, true);
    assert.equal(finished.run.status, "succeeded");
    assert.equal(finished.steps[1].data.$return_value.resumed, true);
  } finally {
    scheduler.stop();
  }
}, 20_000);

test("dry-run step tests do not persist delay suspensions", async () => {
  const imported = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "dry-delay",
      triggers: [{ type: "manual" }],
      steps: [{ name: "pause", kind: "delay", delayMs: 60_000 }],
    }),
  });
  assert.equal(imported.status, 200);
  try {
    const started = Date.now();
    const tested = await call("/api/workflows/dry-delay/steps/pause/test", {
      method: "POST",
      body: JSON.stringify({ kind: "delay", delayMs: 60_000 }),
    });
    assert.equal(tested.status, 200);
    assert.equal(tested.body.status, "succeeded");
    assert.ok(Date.now() - started < 2000, "dry-run delay should not wait for the full duration");
    assert.equal(runtime.store.getSuspension(tested.body.runId), undefined);
    const suspensions = runtime.store.db
      .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM suspensions WHERE workflow = ?")
      .get("dry-delay");
    assert.equal(suspensions?.count, 0);
  } finally {
    await call("/api/workflows/dry-delay", { method: "DELETE" });
  }
});

test("removed code-first workflows stay hidden despite leftover metadata rows", async () => {
  const localRoot = mkdtempSync(join(tmpdir(), "flowkit-orphan-codefirst-"));
  const localData = join(localRoot, "data");
  const localWorkflows = join(localRoot, "workflows");
  mkdirSync(localData, { recursive: true });
  mkdirSync(localWorkflows, { recursive: true });
  const prevData = process.env.FLOWKIT_DATA_DIR;
  const prevWorkflows = process.env.FLOWKIT_WORKFLOWS;
  process.env.FLOWKIT_DATA_DIR = localData;
  process.env.FLOWKIT_WORKFLOWS = localWorkflows;
  const localRuntime = openRuntime();
  try {
    const sdk = resolve(process.cwd(), "src/sdk/index.ts");
    const file = join(localWorkflows, "codeonly.ts");
    writeFileSync(
      file,
      `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\n` +
        `export default defineWorkflow({\n` +
        `  name: "codeonly",\n` +
        `  triggers: [{ type: "manual" }],\n` +
        `  async run({ step }) { await step.run("one", () => ({ ok: true })); },\n` +
        `});\n`,
      "utf8"
    );
    await loadRuntimeWorkflows(localRuntime);
    assert.ok(localRuntime.workflows.some((wf) => wf.name === "codeonly" && !wf.declarative));

    // Toggling a code-first workflow creates a metadata row without workflow steps.
    localRuntime.store.setWorkflowEnabled("codeonly", false);
    assert.equal(localRuntime.store.getWorkflowMeta("codeonly")?.enabled, false);

    unlinkSync(file);
    await loadRuntimeWorkflows(localRuntime);
    assert.equal(localRuntime.workflows.some((wf) => wf.name === "codeonly"), false);
  } finally {
    localRuntime.store.close();
    if (prevData === undefined) delete process.env.FLOWKIT_DATA_DIR;
    else process.env.FLOWKIT_DATA_DIR = prevData;
    if (prevWorkflows === undefined) delete process.env.FLOWKIT_WORKFLOWS;
    else process.env.FLOWKIT_WORKFLOWS = prevWorkflows;
    rmSync(localRoot, { recursive: true, force: true });
  }
});

test("queue maxQueue:0, webhook body idempotencyKey, text $.respond(), step reorder diff, condition steps.trigger", async () => {
  // 1. maxQueue: 0 accepts while idle, rejects when busy, accepts again when idle.
  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "zero-queue",
      triggers: [{ type: "manual" }],
      concurrency: 1,
      maxQueue: 0,
      steps: [{ name: "wait", language: "bash", code: "sleep 0.5" }],
    }),
  });
  const r1 = await call("/api/workflows/zero-queue/run", { method: "POST", body: "{}" });
  assert.equal(r1.status, 202);
  const r2 = await call("/api/workflows/zero-queue/run", { method: "POST", body: "{}" });
  assert.equal(r2.status, 429);
  await waitRun(r1.body.runId);
  const r3 = await call("/api/workflows/zero-queue/run", { method: "POST", body: "{}" });
  assert.equal(r3.status, 202);
  await waitRun(r3.body.runId);

  // 2. Webhook body idempotencyKey + plain text $.respond + condition steps.trigger.
  await call("/api/workflows/import", {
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

  const skipRes = await call("/hooks/hook-text", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ allow: false }),
  });
  assert.equal(skipRes.status, 200);
  assert.equal(skipRes.raw, "pong:skip");

  const allowRes = await call("/hooks/hook-text", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ allow: true }),
  });
  assert.equal(allowRes.status, 200);
  assert.equal(allowRes.raw, "pong:ran");

  // Body idempotencyKey on async webhook.
  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "hook-idem",
      triggers: [{ type: "webhook", path: "/hooks/hook-idem", method: "POST" }],
      steps: [{ name: "noop", language: "bash", code: "echo ok" }],
    }),
  });
  const first = await call("/hooks/hook-idem", {
    method: "POST",
    auth: false,
    body: JSON.stringify({ idempotencyKey: "body-key-1", x: 1 }),
  });
  const second = await call("/hooks/hook-idem", {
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
  await call("/api/workflows/hook-text/versions", { method: "POST", body: "{}" });
  const moved = await call("/api/workflows/hook-text/steps/reply/move", {
    method: "POST",
    body: JSON.stringify({ toIndex: 0 }),
  });
  assert.equal(moved.status, 200);
  const diff = await call("/api/workflows/hook-text/diff");
  assert.equal(diff.status, 200);
  assert.equal(diff.body.changed, true);
  assert.equal(diff.body.reordered, true);
});

test("KV exact entry, streaming backup, error_event recursion guard, queued SSE stream, and CLI --env rejection", async () => {
  // Exact KV entry lookup.
  await call("/api/kv", {
    method: "PUT",
    body: JSON.stringify({ namespace: "ns", key: "exact", value: { a: 1 } }),
  });
  await call("/api/kv", {
    method: "PUT",
    body: JSON.stringify({ namespace: "ns", key: "exact_other", value: { a: 2 } }),
  });
  const kvEntry = await call("/api/kv/entry?namespace=ns&key=exact");
  assert.equal(kvEntry.status, 200);
  assert.deepEqual(kvEntry.body.value, { a: 1 });

  // Streaming SQLite backup starts with SQLite magic header.
  const backupRes = await fetch(`${base}/api/backup`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(backupRes.status, 200);
  const buf = Buffer.from(await backupRes.arrayBuffer());
  assert.equal(buf.subarray(0, 15).toString("utf8"), "SQLite format 3");

  // error_event recursion guard.
  await call("/api/settings", {
    method: "PUT",
    body: JSON.stringify({ error_event: "boom_err" }),
  });
  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "err-loop",
      triggers: [{ type: "manual" }, { type: "event", name: "boom_err" }],
      steps: [{ name: "fail", language: "bash", code: "exit 1" }],
    }),
  });
  const boom = await call("/api/workflows/err-loop/run", { method: "POST", body: "{}" });
  await waitRun(boom.body.runId);
  await sleep(300);
  const errRuns = await call("/api/runs?workflow=err-loop");
  // Initial manual run + 1 error_event run = 2 total (never infinite loop).
  assert.equal(errRuns.body.total, 2);

  // Queued SSE stream stays open through queued -> running -> succeeded.
  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "sse-queue",
      triggers: [{ type: "manual" }],
      concurrency: 1,
      steps: [{ name: "say", language: "bash", code: "sleep 0.2; echo stream-ok" }],
    }),
  });
  const q1 = await call("/api/workflows/sse-queue/run", { method: "POST", body: "{}" });
  const q2 = await call("/api/workflows/sse-queue/run", { method: "POST", body: "{}" });
  assert.equal(q1.status, 202);
  assert.equal(q2.status, 202);
  const streamText = await fetch(`${base}/api/runs/${q2.body.runId}/stream?after=0`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  }).then((r) => r.text());
  assert.match(streamText, /event: log/);
  assert.match(streamText, /stream-ok/);
  assert.match(streamText, /event: end/);

  // CLI rejects the removed --env flag cleanly.
  const badCli = spawnSync(process.execPath, ["src/cli.ts", "logs", "--env", "bogus"], {
    cwd: process.cwd(),
    env: { ...process.env, FLOWKIT_DATA_DIR: dataDir, FLOWKIT_WORKFLOWS: workflowsDir },
    encoding: "utf8",
  });
  assert.equal(badCli.status, 1);
  assert.match(badCli.stderr, /--env flag was removed/i);
});

test("Python plain script works without def handler(pd)", async () => {
  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "py-plain-script",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "prepare",
          language: "python",
          code: `msg = "hello from top-level"\npd.export("msg", msg)\n`,
        },
        {
          name: "consume",
          language: "python",
          code: `prev = pd.steps["prepare"]["msg"]\npd.export("echo", prev.upper())\n`,
        },
        {
          name: "main_guard",
          language: "python",
          code: `if __name__ == "__main__":\n    pd.export("ran_main", True)\n`,
        },
        {
          name: "exit_zero",
          language: "python",
          code: `pd.export("before_exit", "ok")\nexit(0)\n`,
        },
      ],
    }),
  });

  const run = await call("/api/workflows/py-plain-script/run", { method: "POST", body: "{}" });
  assert.equal(run.status, 202);
  const detail = await waitRun(run.body.runId, "development", 10_000);
  assert.equal(detail.run.status, "succeeded");
  assert.equal(detail.steps[0].data.msg, "hello from top-level");
  assert.equal(detail.steps[1].data.echo, "HELLO FROM TOP-LEVEL");
  assert.equal(detail.steps[2].data.ran_main, true);
  assert.equal(detail.steps[3].data.before_exit, "ok");
});

test("workflow-level retries default applies when step retries are unset", async () => {
  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "wf-default-retries",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "flaky",
          language: "python",
          code: `n = (pd.store.get("tries") or 0) + 1
pd.store.set("tries", n)
if n < 3:
    raise RuntimeError(f"boom #{n}")
pd.export("tries", n)
`,
        },
      ],
    }),
  });

  const patched = await call("/api/workflows/wf-default-retries", {
    method: "PATCH",
    body: JSON.stringify({ retries: 2 }),
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.retries, 2);

  const run = await call("/api/workflows/wf-default-retries/run", { method: "POST", body: "{}" });
  assert.equal(run.status, 202);
  const detail = await waitRun(run.body.runId, "development", 15_000);
  assert.equal(detail.run.status, "succeeded");
  assert.equal(detail.steps[0].data.tries, 3);
});

test("built-in http step executes request with steps and secrets interpolation", async () => {
  await call("/api/secrets", {
    method: "PUT",
    body: JSON.stringify({ name: "HTTP_TEST_TOKEN", value: "tok-999" }),
  });

  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "http-echo-target",
      triggers: [{ type: "webhook", path: "/hooks/http-echo-target", method: "POST" }],
      syncResponse: true,
      steps: [
        {
          name: "reply",
          language: "node",
          code: `export default defineComponent({
  async run({ steps, $ }) {
    $.respond({
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        auth: steps.trigger.event.headers["x-custom-auth"],
        msg: steps.trigger.event.body?.msg,
      },
    });
  },
});`,
        },
      ],
    }),
  });

  await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "http-step-caller",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "prep",
          language: "node",
          code: `export default defineComponent({ async run({ $ }) { $.export("msg", "hi-http"); } });`,
        },
        {
          name: "call_api",
          kind: "http",
          code: JSON.stringify({
            method: "POST",
            url: `${base}/hooks/http-echo-target`,
            headers: { "x-custom-auth": "Bearer {{secrets.HTTP_TEST_TOKEN}}" },
            body: JSON.stringify({ msg: "{{steps.prep.msg}}" }),
          }),
        },
      ],
    }),
  });

  const run = await call("/api/workflows/http-step-caller/run", { method: "POST", body: "{}" });
  assert.equal(run.status, 202);
  const detail = await waitRun(run.body.runId, "development", 10_000);
  assert.equal(detail.run.status, "succeeded");
  const httpStep = detail.steps.find((s: any) => s.step === "call_api");
  assert.equal(httpStep.data.status, 200);
  assert.equal(httpStep.data.ok, true);
  assert.deepEqual(httpStep.data.data, {
    auth: "Bearer tok-999",
    msg: "hi-http",
  });
});

test("auth rate limiter blocks repeated failed logins per IP with 429 and Retry-After", async () => {
  // Proxy headers are honored only when FLOWKIT_TRUST_PROXY is enabled.
  const prevTrust = process.env.FLOWKIT_TRUST_PROXY;
  process.env.FLOWKIT_TRUST_PROXY = "1";
  try {
    const badIp = "203.0.113.42";
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-forwarded-for": badIp,
        },
        body: "token=wrong-token",
      });
      assert.equal(res.status, 401);
    }
    const blocked = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": badIp,
      },
      body: "token=wrong-token",
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 295);

    // Even a valid token from the blocked IP stays blocked until Retry-After elapses.
    const stillBlocked = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": badIp,
      },
      body: `token=${encodeURIComponent(TOKEN)}`,
      redirect: "manual",
    });
    assert.equal(stillBlocked.status, 429);

    // Another IP is unaffected.
    const otherIp = await fetch(`${base}/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": "198.51.100.7",
      },
      body: `token=${encodeURIComponent(TOKEN)}`,
      redirect: "manual",
    });
    assert.equal(otherIp.status, 303);
  } finally {
    if (prevTrust === undefined) delete process.env.FLOWKIT_TRUST_PROXY;
    else process.env.FLOWKIT_TRUST_PROXY = prevTrust;
  }
});

test("renameWorkflow migrates data, runs, events, hooks, snapshots, and rejects conflicts", async () => {
  const codeFile = join(workflowsDir, "rename-code.ts");
  try {
    const imported = await call("/api/workflows/import", {
      method: "POST",
      body: JSON.stringify({
        name: "rename-src",
        triggers: [
          { type: "manual" },
          { type: "webhook", path: "/hooks/rename-src", method: "POST" },
          { type: "webhook", path: "/hooks/rename-src/sub", method: "POST" },
          { type: "webhook", path: "/hooks/rename-self", method: "POST" },
          { type: "webhook", path: "/custom/rename-keep", method: "POST" },
        ],
        steps: [
          { name: "first", language: "bash", code: "echo rename-first" },
          {
            name: "second",
            language: "node",
            code: "export default defineComponent({ async run() { return { ok: true }; } });",
          },
        ],
      }),
    });
    assert.equal(imported.status, 200);

    const snapshot = await call("/api/workflows/rename-src/versions", {
      method: "POST",
      body: JSON.stringify({ note: "pre-rename" }),
    });
    assert.equal(snapshot.status, 200);

    const kvSet = await call("/api/kv", {
      method: "PUT",
      body: JSON.stringify({ namespace: "rename-src", key: "counter", value: { count: 7 } }),
    });
    assert.equal(kvSet.status, 200);

    const started = await call("/api/workflows/rename-src/run", {
      method: "POST",
      headers: { "idempotency-key": "rename-idem-1" },
      body: JSON.stringify({ payload: { rename: true } }),
    });
    assert.equal(started.status, 202);
    const runId = started.body.runId as string;
    const finished = await waitRun(runId);
    assert.equal(finished.run.status, "succeeded");
    runtime.store.setSuspension({
      runId,
      workflow: "rename-src",
      step: "first",
      resumeAt: new Date().toISOString(),
    });

    for (const [name, triggers] of [
      ["rename-existing", [{ type: "manual" }]],
      ["hook-owner", [{ type: "webhook", path: "/hooks/rename-conflict", method: "POST" }]],
    ] as const) {
      const res = await call("/api/workflows/import", {
        method: "POST",
        body: JSON.stringify({
          name,
          triggers,
          steps: [{ name: "one", language: "bash", code: "echo one" }],
        }),
      });
      assert.equal(res.status, 200);
    }
    await call("/api/kv", {
      method: "PUT",
      body: JSON.stringify({ namespace: "rename-store-conflict", key: "k", value: 1 }),
    });

    const conflictCases: Array<[string, number, string]> = [
      ["bad name!", 400, "invalid new name"],
      ["rename-src", 400, "same name"],
      ["rename-existing", 409, "existing workflow"],
      ["rename-conflict", 409, "webhook route conflict"],
      ["rename-self", 409, "self webhook path conflict"],
      ["rename-store-conflict", 409, "data store conflict"],
    ];
    for (const [newName, expectedStatus, label] of conflictCases) {
      const res = await call("/api/workflows/rename-src/rename", {
        method: "POST",
        body: JSON.stringify({ newName }),
      });
      assert.equal(res.status, expectedStatus, label);
    }
    assert.equal((await call("/api/workflows/rename-src")).status, 200);

    const renamed = await call("/api/workflows/rename-src/rename", {
      method: "POST",
      body: JSON.stringify({ newName: "rename-final" }),
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, "rename-final");

    assert.equal((await call("/api/workflows/rename-src")).status, 404);
    const view = await call("/api/workflows/rename-final");
    assert.equal(view.status, 200);
    assert.deepEqual(
      view.body.steps.map((step: { name: string }) => step.name),
      ["first", "second"]
    );
    assert.match(view.body.steps[0].code, /rename-first/);
    const triggers = view.body.triggers as Array<{ type: string; path?: string; method?: string }>;
    assert.ok(triggers.some((trigger) => trigger.type === "webhook" && trigger.path === "/hooks/rename-final"));
    assert.ok(triggers.some((trigger) => trigger.type === "webhook" && trigger.path === "/hooks/rename-final/sub"));
    assert.ok(triggers.some((trigger) => trigger.type === "webhook" && trigger.path === "/hooks/rename-self"));
    assert.ok(triggers.some((trigger) => trigger.type === "webhook" && trigger.path === "/custom/rename-keep"));
    assert.ok(!JSON.stringify(triggers).includes("/hooks/rename-src"));
    const seededNew = runtime.store.db
      .query<{ dismissed: number }, [string]>(
        "SELECT dismissed FROM workflow_seeded WHERE workflow = ?"
      )
      .get("rename-final");
    assert.equal(seededNew?.dismissed, 0);
    const seededOld = runtime.store.db
      .query<{ dismissed: number }, [string]>(
        "SELECT dismissed FROM workflow_seeded WHERE workflow = ?"
      )
      .get("rename-src");
    assert.equal(seededOld?.dismissed, 1);

    const versions = await call("/api/workflows/rename-final/versions");
    assert.equal(versions.status, 200);
    assert.equal(versions.body.versions.length, 1);
    assert.equal(versions.body.activeVersion, 1);
    const diff = await call("/api/workflows/rename-final/diff");
    assert.equal(diff.status, 200);
    assert.equal(diff.body.changed, false);

    const runsNew = await call("/api/runs?workflow=rename-final");
    assert.equal(runsNew.status, 200);
    assert.ok(runsNew.body.runs.some((run: { id: string }) => run.id === runId));
    assert.ok(runsNew.body.runs.every((run: { workflow: string }) => run.workflow === "rename-final"));
    assert.equal((await call("/api/runs?workflow=rename-src")).body.total, 0);
    const runDetail = await call(`/api/runs/${runId}`);
    assert.equal(runDetail.body.run.workflow, "rename-final");

    const eventsNew = await call("/api/events?workflow=rename-final");
    assert.equal(eventsNew.status, 200);
    assert.ok(eventsNew.body.events.length > 0);
    assert.ok(eventsNew.body.events.every((event: { workflow: string }) => event.workflow === "rename-final"));
    assert.equal((await call("/api/events?workflow=rename-src")).body.total, 0);
    assert.equal(runtime.store.getSuspension(runId)?.workflow, "rename-final");
    runtime.store.deleteSuspension(runId);

    const kvNew = await call("/api/kv?namespace=rename-final");
    assert.equal(kvNew.status, 200);
    assert.equal(kvNew.body.total, 1);
    assert.equal(kvNew.body.entries[0].key, "counter");
    assert.deepEqual(kvNew.body.entries[0].value, { count: 7 });
    assert.equal((await call("/api/kv?namespace=rename-src")).body.total, 0);
    const stores = await call("/api/data-stores");
    assert.ok(stores.body.some((store: { name: string; count: number }) => store.name === "rename-final" && store.count === 1));
    assert.ok(!stores.body.some((store: { name: string }) => store.name === "rename-src"));

    const dedup = await call("/api/workflows/rename-final/run", {
      method: "POST",
      headers: { "idempotency-key": "rename-idem-1" },
      body: "{}",
    });
    assert.equal(dedup.status, 202);
    assert.equal(dedup.body.deduplicated, true);
    assert.equal(dedup.body.runId, runId);

    const oldHook = await call("/hooks/rename-src", {
      method: "POST",
      body: JSON.stringify({ stale: true }),
    });
    assert.equal(oldHook.status, 404);
    const newHook = await call("/hooks/rename-final", {
      method: "POST",
      auth: false,
      body: JSON.stringify({ fresh: true }),
    });
    assert.equal(newHook.status, 202);
    const subHook = await call("/hooks/rename-final/sub", {
      method: "POST",
      auth: false,
      body: JSON.stringify({ sub: true }),
    });
    assert.equal(subHook.status, 202);
    await waitRun(newHook.body.runId);
    await waitRun(subHook.body.runId);

    const sdk = resolve(process.cwd(), "src/sdk/index.ts");
    writeFileSync(
      codeFile,
      `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\n` +
        `export default defineWorkflow({\n` +
        `  name: "rename-code",\n` +
        `  triggers: [{ type: "manual" }],\n` +
        `  async run({ step }) { await step.run("one", () => ({ ok: true })); },\n` +
        `});\n`,
      "utf8"
    );
    await loadRuntimeWorkflows(runtime);
    const codeRename = await call("/api/workflows/rename-code/rename", {
      method: "POST",
      body: JSON.stringify({ newName: "rename-code-next" }),
    });
    assert.equal(codeRename.status, 409);
  } finally {
    if (existsSync(codeFile)) unlinkSync(codeFile);
    await loadRuntimeWorkflows(runtime);
    for (const name of ["rename-final", "rename-existing", "hook-owner", "rename-code"]) {
      await call(`/api/workflows/${name}`, { method: "DELETE" });
    }
    await call("/api/data-stores/rename-final", { method: "DELETE" });
    await call("/api/data-stores/rename-store-conflict", { method: "DELETE" });
  }
});

test("renameWorkflow does not resurrect disk-seeded declarative workflows", async () => {
  const sdk = resolve(process.cwd(), "src/sdk/index.ts");
  const file = join(workflowsDir, "rename-disk.ts");
  writeFileSync(
    file,
    `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\n` +
      `export default defineWorkflow({\n` +
      `  name: "rename-disk",\n` +
      `  triggers: [\n` +
      `    { type: "manual" },\n` +
      `    { type: "webhook", path: "/hooks/rename-disk", method: "POST" },\n` +
      `  ],\n` +
      `  steps: [{ name: "echo", language: "bash", code: "echo disk" }],\n` +
      `});\n`,
    "utf8"
  );
  try {
    await loadRuntimeWorkflows(runtime);
    assert.ok(runtime.workflows.some((wf) => wf.name === "rename-disk" && wf.declarative));

    const renamed = await call("/api/workflows/rename-disk/rename", {
      method: "POST",
      body: JSON.stringify({ newName: "rename-disk-next" }),
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, "rename-disk-next");

    await loadRuntimeWorkflows(runtime);
    assert.ok(!runtime.workflows.some((wf) => wf.name === "rename-disk"));
    assert.ok(runtime.workflows.some((wf) => wf.name === "rename-disk-next"));
    assert.equal((await call("/api/workflows/rename-disk")).status, 404);
    const view = await call("/api/workflows/rename-disk-next");
    assert.equal(view.status, 200);
    assert.ok(
      view.body.triggers.some(
        (trigger: { type: string; path?: string }) =>
          trigger.type === "webhook" && trigger.path === "/hooks/rename-disk-next"
      )
    );
    const nextSeed = runtime.store.db
      .query<{ dismissed: number }, [string]>(
        "SELECT dismissed FROM workflow_seeded WHERE workflow = ?"
      )
      .get("rename-disk-next");
    assert.equal(nextSeed?.dismissed, 0);
    const oldSeed = runtime.store.db
      .query<{ dismissed: number }, [string]>(
        "SELECT dismissed FROM workflow_seeded WHERE workflow = ?"
      )
      .get("rename-disk");
    assert.equal(oldSeed?.dismissed, 1);

    const hook = await call("/hooks/rename-disk-next", {
      method: "POST",
      auth: false,
      body: JSON.stringify({ disk: true }),
    });
    assert.equal(hook.status, 202);
    await waitRun(hook.body.runId);
  } finally {
    if (existsSync(file)) unlinkSync(file);
    await loadRuntimeWorkflows(runtime);
    for (const name of ["rename-disk", "rename-disk-next"]) {
      await call(`/api/workflows/${name}`, { method: "DELETE" });
    }
    await loadRuntimeWorkflows(runtime);
  }
});

test("snapshot diff treats retries null and 0 as equal and preserves retries in versions", async () => {
  const name = "snap-retries-diff";
  try {
    const imp = await call("/api/workflows/import", {
      method: "POST",
      body: JSON.stringify({
        name,
        triggers: [{ type: "manual" }],
        steps: [{ name: "step_1", language: "bash", code: "echo ok" }],
      }),
    });
    assert.equal(imp.status, 200);

    // Explicitly set retries: 2, snapshot it, and verify diff is clean immediately.
    const setTwo = await call(`/api/workflows/${name}`, {
      method: "PATCH",
      body: JSON.stringify({ retries: 2, displayName: "快照测试", category: "ops" }),
    });
    assert.equal(setTwo.status, 200);
    const snap1 = await call(`/api/workflows/${name}/versions`, {
      method: "POST",
      body: JSON.stringify({ note: "v1" }),
    });
    assert.equal(snap1.status, 200);
    const diff1 = await call(`/api/workflows/${name}/diff`);
    assert.equal(diff1.status, 200);
    assert.equal(diff1.body.changed, false);
    assert.deepEqual(diff1.body.meta, []);

    const v1 = runtime.store.getVersion(name, snap1.body.version);
    assert.equal(v1?.meta.retries, 2);
    assert.equal(v1?.meta.displayName, "快照测试");
    assert.equal(v1?.meta.category, "ops");

    // Simulate a legacy snapshot with retries: null compared against live retries: 0.
    await call(`/api/workflows/${name}`, {
      method: "PATCH",
      body: JSON.stringify({ retries: 0 }),
    });
    const rawMeta = JSON.parse(
      runtime.store.db
        .query<{ meta: string }, [string, number]>(
          "SELECT meta FROM workflow_versions WHERE workflow = ? AND version = ?"
        )
        .get(name, snap1.body.version)!.meta
    );
    rawMeta.retries = null;
    runtime.store.db
      .query("UPDATE workflow_versions SET meta = ? WHERE workflow = ? AND version = ?")
      .run(JSON.stringify(rawMeta), name, snap1.body.version);

    const diff2 = await call(`/api/workflows/${name}/diff`);
    assert.equal(diff2.status, 200);
    assert.equal(diff2.body.changed, false);
    assert.deepEqual(diff2.body.meta, []);
  } finally {
    await call(`/api/workflows/${name}`, { method: "DELETE" });
  }
});

test("delete snapshot removes versions and resets activeVersion safely", async () => {
  const name = "snap-delete-test";
  try {
    const imp = await call("/api/workflows/import", {
      method: "POST",
      body: JSON.stringify({
        name,
        triggers: [{ type: "manual" }],
        steps: [{ name: "step_1", language: "bash", code: "echo v1" }],
      }),
    });
    assert.equal(imp.status, 200);

    const v1 = await call(`/api/workflows/${name}/versions`, {
      method: "POST",
      body: JSON.stringify({ note: "v1" }),
    });
    assert.equal(v1.status, 200);
    const v2 = await call(`/api/workflows/${name}/versions`, {
      method: "POST",
      body: JSON.stringify({ note: "v2" }),
    });
    assert.equal(v2.status, 200);
    const v3 = await call(`/api/workflows/${name}/versions`, {
      method: "POST",
      body: JSON.stringify({ note: "v3" }),
    });
    assert.equal(v3.status, 200);

    // Invalid and missing version errors.
    const bad = await call(`/api/workflows/${name}/versions/abc`, { method: "DELETE" });
    assert.equal(bad.status, 400);
    const zero = await call(`/api/workflows/${name}/versions/0`, { method: "DELETE" });
    assert.equal(zero.status, 400);
    const missing = await call(`/api/workflows/${name}/versions/99`, { method: "DELETE" });
    assert.equal(missing.status, 404);

    // Deleting a non-active snapshot keeps activeVersion unchanged.
    const delV1 = await call(`/api/workflows/${name}/versions/1`, { method: "DELETE" });
    assert.equal(delV1.status, 200);
    assert.equal(delV1.body.activeVersion, 3);
    assert.equal(delV1.body.view.versionCount, 2);

    // Deleting the active snapshot is rejected with 409 Conflict.
    const delV3 = await call(`/api/workflows/${name}/versions/3`, { method: "DELETE" });
    assert.equal(delV3.status, 409);
    assert.match(delV3.body.error, /cannot delete active snapshot/i);

    // Deleting another non-active snapshot (v2) succeeds and keeps v3 active.
    const delV2 = await call(`/api/workflows/${name}/versions/2`, { method: "DELETE" });
    assert.equal(delV2.status, 200);
    assert.equal(delV2.body.activeVersion, 3);
    assert.equal(delV2.body.view.activeVersion, 3);
    assert.equal(delV2.body.view.versionCount, 1);
  } finally {
    await call(`/api/workflows/${name}`, { method: "DELETE" });
  }
});





