import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { drainDispatchedRuns } from "../src/runtime/dispatch.ts";
import { loadRuntimeWorkflows, openRuntime, type Runtime } from "../src/runtime/runtime.ts";
import { startApp } from "../src/server/app.ts";

const TOKEN = "enhancements-admin-token-777";
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const hasPython =
  spawnSync(process.env.FLOWKIT_PYTHON ?? "python3", ["--version"], { encoding: "utf8" }).status === 0;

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
  init: RequestInit = {}
): Promise<{ status: number; body: any; raw: string }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${TOKEN}`,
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
  return { status: response.status, body, raw };
}

async function waitRun(id: string, timeoutMs = 15_000): Promise<any> {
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

async function runWorkflow(name: string, payload: Record<string, unknown> = {}): Promise<any> {
  const started = await call(`/api/workflows/${name}/run`, {
    method: "POST",
    body: JSON.stringify({ payload }),
  });
  assert.equal(started.status, 202, `failed to start ${name}: ${started.raw}`);
  return waitRun(started.body.runId);
}

beforeAll(async () => {
  prevDataDir = process.env.FLOWKIT_DATA_DIR;
  prevWorkflowsDir = process.env.FLOWKIT_WORKFLOWS;
  prevToken = process.env.FLOWKIT_TOKEN;

  root = mkdtempSync(join(tmpdir(), "flowkit-enhancements-"));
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

test("filter step passes when true and exits cleanly when false without running later steps", async () => {
  const imported = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "filter-check",
      triggers: [{ type: "manual" }],
      steps: [
        { name: "gate", kind: "filter", condition: "steps.trigger.event.allow === true" },
        {
          name: "after",
          language: "node",
          code: "export default defineComponent({ async run() { return { reached: true }; } });",
        },
      ],
    }),
  });
  assert.equal(imported.status, 200, imported.raw);

  const passed = await runWorkflow("filter-check", { allow: true });
  assert.equal(passed.run.status, "succeeded");
  assert.deepEqual(
    passed.steps.map((step: any) => step.step),
    ["gate", "after"]
  );
  assert.deepEqual(passed.steps[0].data, { passed: true });
  assert.equal(passed.steps[1].data.$return_value.reached, true);

  const stopped = await runWorkflow("filter-check", { allow: false });
  assert.equal(stopped.run.status, "exited");
  assert.equal(stopped.run.error ?? null, null);
  assert.deepEqual(
    stopped.steps.map((step: any) => step.step),
    ["gate"]
  );
  assert.equal(stopped.steps[0].status, "succeeded");
  assert.deepEqual(stopped.steps[0].data, { passed: false });

  const stepTest = await call("/api/workflows/filter-check/steps/gate/test", {
    method: "POST",
    body: JSON.stringify({ event: { allow: false } }),
  });
  assert.equal(stepTest.status, 200, stepTest.raw);
  assert.equal(stepTest.body.status, "exited");
  assert.equal(stepTest.body.error, null);
});

test("HTTP step supports query params, safe JSON interpolation and failOnError", async () => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/fail") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("boom");
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          method: req.method,
          query: Object.fromEntries(url.searchParams),
          body,
        })
      );
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("echo server did not bind");
  const httpBase = `http://127.0.0.1:${address.port}`;

  try {
    const imported = await call("/api/workflows/import", {
      method: "POST",
      body: JSON.stringify({
        name: "http-options",
        triggers: [{ type: "manual" }],
        steps: [
          {
            name: "call",
            kind: "http",
            code: JSON.stringify({
              method: "POST",
              url: `${httpBase}/echo`,
              query: {
                q: "{{steps.trigger.event.payload.name}}",
                space: "a b",
                proto: "{{steps.toString}}",
              },
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                text: "{{steps.trigger.event.payload.text}}",
                wrapped: "prefix {{steps.trigger.event.payload.text}} suffix",
                quoted: 'say: {{steps.trigger.event.payload.quote}}!',
              }),
            }),
          },
          {
            name: "soft",
            kind: "http",
            code: JSON.stringify({
              method: "GET",
              url: `${httpBase}/fail`,
              failOnError: false,
            }),
          },
        ],
      }),
    });
    assert.equal(imported.status, 200, imported.raw);

    const text = 'he said "hi"\nnext line';
    const detail = await runWorkflow("http-options", {
      name: "flow kit",
      text,
      quote: 'he said "hi"',
    });
    assert.equal(detail.run.status, "succeeded");
    const callStep = detail.steps.find((step: any) => step.step === "call");
    assert.equal(callStep.data.ok, true);
    assert.equal(callStep.data.status, 200);
    const echo = callStep.data.data;
    assert.equal(echo.method, "POST");
    assert.equal(echo.query.q, "flow kit");
    assert.equal(echo.query.space, "a b");
    assert.equal(echo.query.proto, "");
    const parsedBody = JSON.parse(echo.body);
    assert.equal(parsedBody.text, text);
    assert.equal(parsedBody.wrapped, `prefix ${text} suffix`);
    assert.equal(parsedBody.quoted, 'say: he said "hi"!');

    const softStep = detail.steps.find((step: any) => step.step === "soft");
    assert.equal(softStep.status, "succeeded");
    assert.equal(softStep.data.ok, false);
    assert.equal(softStep.data.status, 500);
    assert.equal(softStep.data.data, "boom");

    const hardImport = await call("/api/workflows/import", {
      method: "POST",
      body: JSON.stringify({
        name: "http-default-fail",
        triggers: [{ type: "manual" }],
        steps: [
          {
            name: "call",
            kind: "http",
            code: JSON.stringify({ method: "GET", url: `${httpBase}/fail` }),
          },
        ],
      }),
    });
    assert.equal(hardImport.status, 200, hardImport.raw);
    const hard = await runWorkflow("http-default-fail");
    assert.equal(hard.run.status, "failed");
    assert.equal(hard.steps[0].status, "failed");
    assert.match(hard.run.error ?? "", /HTTP 500/);
  } finally {
    server.close();
  }
});

test("KV API exposes TTL, hides expired entries and prunes them", async () => {
  const putTtl = await call("/api/kv", {
    method: "PUT",
    body: JSON.stringify({
      namespace: "kv-api-ttl",
      key: "temp",
      value: { n: 1 },
      ttlMs: 80,
    }),
  });
  assert.equal(putTtl.status, 200, putTtl.raw);
  const tempEntry = await call("/api/kv/entry?namespace=kv-api-ttl&key=temp");
  assert.equal(tempEntry.status, 200);
  assert.deepEqual(tempEntry.body.value, { n: 1 });
  assert.equal(typeof tempEntry.body.expiresAt, "string");
  assert.ok(Date.parse(tempEntry.body.expiresAt) > Date.now());

  const putKeep = await call("/api/kv", {
    method: "PUT",
    body: JSON.stringify({ namespace: "kv-api-ttl", key: "keep", value: "stay" }),
  });
  assert.equal(putKeep.status, 200);
  const keepEntry = await call("/api/kv/entry?namespace=kv-api-ttl&key=keep");
  assert.equal(keepEntry.body.expiresAt, null);

  const badTtl = await call("/api/kv", {
    method: "PUT",
    body: JSON.stringify({ namespace: "kv-api-ttl", key: "bad", value: 1, ttlMs: -1 }),
  });
  assert.equal(badTtl.status, 400);

  await sleep(140);
  const expired = await call("/api/kv/entry?namespace=kv-api-ttl&key=temp");
  assert.equal(expired.status, 404);
  const listed = await call("/api/kv?namespace=kv-api-ttl");
  assert.deepEqual(
    listed.body.entries.map((entry: any) => entry.key),
    ["keep"]
  );
  assert.equal(listed.body.total, 1);
  const searched = await call("/api/kv?namespace=kv-api-ttl&q=temp");
  assert.equal(searched.body.total, 0);

  const pruned = await call("/api/maintenance/prune", { method: "POST", body: "{}" });
  assert.equal(pruned.status, 200);
  assert.ok(pruned.body.pruned.kv >= 1, "prune must remove expired kv rows");
});

test("KV store atomic operations, TTL preservation and key prefixes work", async () => {
  const store = runtime.store;
  const ns = "kv-atomic";
  store.setKV(ns, "temp", "gone", { ttlMs: 70 });
  store.setKV(ns, "zero", "stay", { ttlMs: 0 });
  assert.equal(store.getKV(ns, "temp"), "gone");
  assert.equal(store.getKVEntry(ns, "zero")?.expires_at ?? null, null);
  await sleep(120);
  assert.equal(store.getKV(ns, "temp"), undefined);
  assert.equal(store.getKVEntry(ns, "temp"), undefined);
  assert.deepEqual(store.keysKV(ns), ["zero"]);
  assert.equal(store.listDataStores().find((item) => item.name === ns)?.count, 1);

  assert.equal(store.incrKV(ns, "counter"), 1);
  assert.equal(store.incrKV(ns, "counter", 4), 5);
  assert.equal(store.setIfAbsentKV(ns, "counter", 99), false);
  assert.equal(store.getKV(ns, "counter"), 5);
  assert.equal(store.setIfAbsentKV(ns, "fresh", { ok: true }), true);
  assert.deepEqual(store.getKV(ns, "fresh"), { ok: true });

  // An expired key is treated as absent and can be created again.
  store.setKV(ns, "expiring", "old", { ttlMs: 40 });
  await sleep(80);
  assert.equal(store.setIfAbsentKV(ns, "expiring", "new"), true);
  assert.equal(store.getKV(ns, "expiring"), "new");

  assert.equal(store.msetKV(ns, { "pre:a": 1, "pre:b": null }), 2);
  assert.deepEqual(store.mgetKV(ns, ["pre:a", "pre:b", "pre:missing"]), {
    "pre:a": 1,
    "pre:b": null,
  });
  assert.deepEqual(store.keysKV(ns, "pre:"), ["pre:a", "pre:b"]);

  // incr keeps the existing expiry unless a new TTL is given; null/0 clears it.
  store.setKV(ns, "counted", 1, { ttlMs: 80 });
  const expiryBefore = store.getKVEntry(ns, "counted")?.expires_at;
  assert.ok(expiryBefore);
  assert.equal(store.incrKV(ns, "counted", 2), 3);
  assert.equal(store.getKVEntry(ns, "counted")?.expires_at, expiryBefore);
  store.incrKV(ns, "counted", 1, { ttlMs: 0 });
  assert.equal(store.getKVEntry(ns, "counted")?.expires_at ?? null, null);

  store.msetKV(ns, { "t:a": 1, "t:b": 2 }, { ttlMs: 60 });
  assert.ok(store.getKVEntry(ns, "t:a")?.expires_at);
  await sleep(100);
  assert.deepEqual(store.keysKV(ns, "t:"), []);
  const pruned = store.prune({ retentionDays: 30 });
  assert.ok(pruned.kv >= 3, `expected expired kv rows to be pruned, got ${pruned.kv}`);
  const leftover = store.db
    .query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM kv WHERE namespace = ? AND key IN ('t:a', 't:b', 'temp')"
    )
    .get(ns);
  assert.equal(leftover?.count, 0);
});

test("bundle export/import covers metadata, stores, conflict policies and route conflicts", async () => {
  const source = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "bundle-src-a",
      displayName: "Bundle A",
      category: "ops",
      description: "exported workflow",
      triggers: [{ type: "manual" }],
      timeoutMs: 9000,
      retries: 3,
      concurrency: 2,
      maxQueue: 7,
      syncResponse: true,
      steps: [
        { name: "gate", kind: "filter", condition: "true" },
        {
          name: "call",
          kind: "http",
          code: JSON.stringify({
            method: "GET",
            url: "https://example.com",
            query: { q: "x" },
            failOnError: false,
          }),
        },
      ],
    }),
  });
  assert.equal(source.status, 200, source.raw);

  const other = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "bundle-src-b",
      triggers: [{ type: "manual" }],
      steps: [{ name: "ok", language: "bash", code: "echo b" }],
    }),
  });
  assert.equal(other.status, 200, other.raw);
  const otherRun = await runWorkflow("bundle-src-b");
  assert.equal(otherRun.run.status, "succeeded");
  const otherRunId = otherRun.run.id;

  const secret = await call("/api/secrets", {
    method: "PUT",
    body: JSON.stringify({ name: "BUNDLE_SECRET", value: "bundle-secret-value" }),
  });
  assert.equal(secret.status, 200);
  for (const [key, value] of [
    ["alpha", { n: 1 }],
    ["beta", "two"],
  ] as const) {
    const put = await call("/api/kv", {
      method: "PUT",
      body: JSON.stringify({ namespace: "bundle-store", key, value }),
    });
    assert.equal(put.status, 200);
  }

  const exported = await call("/api/workflows/bundle?names=bundle-src-a&includeStores=1");
  assert.equal(exported.status, 200, exported.raw);
  const bundle = exported.body;
  assert.equal(bundle.format, "flowkit-bundle");
  assert.equal(bundle.version, 1);
  assert.equal(typeof bundle.exportedAt, "string");
  assert.equal(bundle.workflows.length, 1);
  const exportedWorkflow = bundle.workflows[0];
  assert.equal(exportedWorkflow.name, "bundle-src-a");
  assert.equal(exportedWorkflow.displayName, "Bundle A");
  assert.equal(exportedWorkflow.category, "ops");
  assert.equal(exportedWorkflow.timeoutMs, 9000);
  assert.equal(exportedWorkflow.retries, 3);
  assert.equal(exportedWorkflow.concurrency, 2);
  assert.equal(exportedWorkflow.maxQueue, 7);
  assert.equal(exportedWorkflow.syncResponse, true);
  assert.deepEqual(
    exportedWorkflow.steps.map((step: any) => step.kind ?? "code"),
    ["filter", "http"]
  );
  assert.deepEqual(bundle.stores["bundle-store"], { alpha: { n: 1 }, beta: "two" });
  assert.ok(!("secrets" in bundle), "bundle must not contain secrets");
  const rawBundle = JSON.stringify(bundle);
  assert.ok(!rawBundle.includes("bundle-secret-value"), "bundle leaked a secret value");
  assert.ok(!rawBundle.includes(otherRunId), "bundle leaked run history");
  assert.ok(!rawBundle.includes("bundle-src-b"), "names filter was ignored");

  const copy = {
    ...bundle,
    workflows: [
      {
        ...exportedWorkflow,
        name: "bundle-copy",
        displayName: "Copied A",
        triggers: [{ type: "manual" }],
      },
    ],
    stores: {
      "bundle-copy-store": { k1: { v: 1 }, k2: [1, 2] },
    },
  };
  const imported = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify(copy),
  });
  assert.equal(imported.status, 200, imported.raw);
  assert.equal(imported.body.ok, true);
  assert.equal(imported.body.imported, 1);
  assert.equal(imported.body.skipped, 0);
  assert.equal(imported.body.overwritten, 0);
  assert.equal(imported.body.stores, 2);
  const copyMeta = runtime.store.getWorkflowMeta("bundle-copy");
  assert.equal(copyMeta?.displayName, "Copied A");
  assert.equal(copyMeta?.retries, 3);
  assert.equal(copyMeta?.syncResponse, true);
  assert.deepEqual(
    runtime.store.listWorkflowSteps("bundle-copy").map((step) => step.kind),
    ["filter", "http"]
  );
  assert.ok(runtime.workflows.some((workflow) => workflow.name === "bundle-copy"));
  const copiedStore = await call("/api/kv?namespace=bundle-copy-store");
  assert.equal(copiedStore.body.total, 2);
  assert.deepEqual(
    (await call("/api/kv/entry?namespace=bundle-copy-store&key=k1")).body.value,
    { v: 1 }
  );

  const skipped = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify(copy),
  });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.imported, 0);
  assert.equal(skipped.body.skipped, 1);

  const conflict = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify({ bundle: copy, onConflict: "error" }),
  });
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /already exists/i);

  const mixed = {
    ...copy,
    workflows: [
      ...copy.workflows,
      {
        name: "bundle-never-created",
        triggers: [{ type: "manual" }],
        steps: [{ name: "only", language: "bash", code: "echo no" }],
      },
    ],
  };
  const mixedConflict = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify({ bundle: mixed, onConflict: "error" }),
  });
  assert.equal(mixedConflict.status, 409);
  assert.equal(runtime.store.getWorkflowMeta("bundle-never-created"), undefined);

  const overwritten = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify({
      bundle: {
        ...copy,
        workflows: [
          {
            ...copy.workflows[0],
            displayName: "Overwritten A",
            retries: 8,
            steps: [{ name: "only", language: "bash", code: "echo overwritten" }],
          },
        ],
        stores: undefined,
      },
      onConflict: "overwrite",
    }),
  });
  assert.equal(overwritten.status, 200, overwritten.raw);
  assert.equal(overwritten.body.overwritten, 1);
  assert.equal(overwritten.body.imported, 0);
  const overwrittenMeta = runtime.store.getWorkflowMeta("bundle-copy");
  assert.equal(overwrittenMeta?.displayName, "Overwritten A");
  assert.equal(overwrittenMeta?.retries, 8);
  assert.deepEqual(
    runtime.store.listWorkflowSteps("bundle-copy").map((step) => step.name),
    ["only"]
  );

  const badPolicy = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify({ bundle: copy, onConflict: "replace" }),
  });
  assert.equal(badPolicy.status, 400);

  const notBundle = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify({ format: "wrong", version: 1, workflows: [] }),
  });
  assert.equal(notBundle.status, 400);

  const routeConflict = await call("/api/workflows/bundle/import", {
    method: "POST",
    body: JSON.stringify({
      format: "flowkit-bundle",
      version: 1,
      exportedAt: new Date().toISOString(),
      workflows: [
        {
          name: "bundle-hook-1",
          triggers: [{ type: "webhook", path: "/hooks/bundle-dup", method: "POST" }],
          steps: [{ name: "s1", language: "bash", code: "echo 1" }],
        },
        {
          name: "bundle-hook-2",
          triggers: [{ type: "webhook", path: "/hooks/bundle-dup", method: "POST" }],
          steps: [{ name: "s1", language: "bash", code: "echo 2" }],
        },
      ],
    }),
  });
  assert.equal(routeConflict.status, 400);
  assert.match(routeConflict.body.error, /webhook path/i);
  assert.equal(runtime.store.getWorkflowMeta("bundle-hook-1"), undefined);
  assert.equal(runtime.store.getWorkflowMeta("bundle-hook-2"), undefined);
});

test("rollback restores full metadata while keeping the enabled state", async () => {
  const name = "meta-rollback";
  const imported = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name,
      displayName: "Stable Name",
      category: "ops",
      description: "original description",
      triggers: [{ type: "manual" }],
      timeoutMs: 1234,
      retries: 2,
      concurrency: 4,
      maxQueue: 9,
      syncResponse: true,
      steps: [{ name: "s1", language: "bash", code: "echo v1" }],
    }),
  });
  assert.equal(imported.status, 200, imported.raw);
  const snapshot = await call(`/api/workflows/${name}/versions`, {
    method: "POST",
    body: JSON.stringify({ note: "v1" }),
  });
  assert.equal(snapshot.status, 200, snapshot.raw);

  const edited = await call(`/api/workflows/${name}`, {
    method: "PATCH",
    body: JSON.stringify({
      displayName: "Changed Name",
      category: "dev",
      description: "changed description",
      timeoutMs: 9999,
      retries: 0,
      concurrency: 1,
      maxQueue: 2,
      syncResponse: false,
      enabled: false,
    }),
  });
  assert.equal(edited.status, 200, edited.raw);

  const rolled = await call(`/api/workflows/${name}/rollback`, {
    method: "POST",
    body: JSON.stringify({ version: snapshot.body.version }),
  });
  assert.equal(rolled.status, 200, rolled.raw);
  assert.equal(rolled.body.version, 1);
  assert.equal(rolled.body.backupVersion, 2);
  assert.equal(rolled.body.view.activeVersion, 1);
  assert.equal(rolled.body.view.enabled, false);

  const meta = runtime.store.getWorkflowMeta(name)!;
  assert.equal(meta.displayName, "Stable Name");
  assert.equal(meta.category, "ops");
  assert.equal(meta.description, "original description");
  assert.equal(meta.timeoutMs, 1234);
  assert.equal(meta.retries, 2);
  assert.equal(meta.concurrency, 4);
  assert.equal(meta.maxQueue, 9);
  assert.equal(meta.syncResponse, true);
  assert.equal(meta.enabled, false);
  assert.equal(runtime.store.listWorkflowSteps(name)[0].code, "echo v1");

  const versions = await call(`/api/workflows/${name}/versions`);
  assert.equal(
    versions.body.versions.find((version: any) => version.version === 2)?.note,
    "Auto-backup before rollback to v1"
  );
});

test("Node $.store RPC supports TTL, atomic operations, prefixes and batching", async () => {
  const imported = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      name: "rpc-node-store",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "node_ops",
          language: "node",
          code: `export default defineComponent({
  async run({ $ }) {
    const s = $.store;
    s.set("n::a", 1, { ttlMs: 60000 });
    s.set("n::zero", "stay", { ttlMs: 0 });
    const inc1 = s.incr("n::count");
    const inc2 = s.incr("n::count", 4);
    const existing = s.setIfAbsent("n::a", 99);
    const fresh = s.setIfAbsent("n::fresh", "new");
    const wrote = s.mset({ "n::m1": "x", "n::m2": 2 });
    const got = s.mget(["n::a", "n::m1", "n::missing"]);
    const keys = s.keys("n::");
    s.set("n::short", "bye", { ttlMs: 40 });
    return { inc1, inc2, existing, fresh, wrote, got, keys, fetched: s.get("n::fresh") };
  },
});`,
        },
        {
          name: "check_expiry",
          language: "node",
          code: `export default defineComponent({
  async run({ $ }) {
    await new Promise((resolve) => setTimeout(resolve, 90));
    const s = $.store;
    return {
      shortGone: s.get("n::short") === undefined,
      keys: s.keys("n::"),
      count: s.get("n::count"),
      zero: s.get("n::zero"),
    };
  },
});`,
        },
      ],
    }),
  });
  assert.equal(imported.status, 200, imported.raw);

  const detail = await runWorkflow("rpc-node-store");
  assert.equal(detail.run.status, "succeeded");
  const ops = detail.steps[0].data.$return_value;
  assert.equal(ops.inc1, 1);
  assert.equal(ops.inc2, 5);
  assert.equal(ops.existing, false);
  assert.equal(ops.fresh, true);
  assert.equal(ops.wrote, 2);
  assert.deepEqual(ops.got, { "n::a": 1, "n::m1": "x" });
  assert.deepEqual(ops.keys, ["n::a", "n::count", "n::fresh", "n::m1", "n::m2", "n::zero"]);
  assert.equal(ops.fetched, "new");

  const check = detail.steps[1].data.$return_value;
  assert.equal(check.shortGone, true);
  assert.deepEqual(check.keys, ["n::a", "n::count", "n::fresh", "n::m1", "n::m2", "n::zero"]);
  assert.equal(check.count, 5);
  assert.equal(check.zero, "stay");

  assert.equal(typeof runtime.store.getKVEntry("rpc-node-store", "n::a")?.expires_at, "string");
  assert.equal(runtime.store.getKVEntry("rpc-node-store", "n::zero")?.expires_at, null);
});

test.skipIf(!hasPython)(
  "Python pd.store RPC supports TTL, atomic operations, null values and __getitem__",
  async () => {
    const imported = await call("/api/workflows/import", {
      method: "POST",
      body: JSON.stringify({
        name: "rpc-py-store",
        triggers: [{ type: "manual" }],
        steps: [
          {
            name: "py_ops",
            language: "python",
            code: `def handler(pd):
    s = pd.store
    s.set("py::a", 1, ttl_ms=60000)
    s.set("py::zero", "stay", ttl_ms=0)
    s.set("py::null", None)
    inc1 = s.incr("py::count")
    inc2 = s.incr("py::count", 4)
    existing = s.set_if_absent("py::a", 99)
    fresh = s.set_if_absent("py::fresh", {"ok": True})
    wrote = s.mset({"py::m1": 1, "py::m2": "two"})
    got = s.mget(["py::a", "py::m1", "py::missing"])
    keys = s.keys("py::")
    s.set("py::short", "bye", ttl_ms=40)
    null_item = s["py::null"]
    pd.export("inc1", inc1)
    pd.export("inc2", inc2)
    pd.export("existing", existing)
    pd.export("fresh", fresh)
    pd.export("wrote", wrote)
    pd.export("got", got)
    pd.export("keys", keys)
    pd.export("null_item", null_item)
    pd.export("fetched", s.get("py::fresh"))
`,
          },
          {
            name: "check_expiry",
            language: "python",
            code: `import time

def handler(pd):
    time.sleep(0.1)
    s = pd.store
    short_gone = s.get("py::short") is None
    try:
        _ = s["py::short"]
        missing_raises = False
    except KeyError:
        missing_raises = True
    pd.export("short_gone", short_gone)
    pd.export("missing_raises", missing_raises)
    pd.export("keys", s.keys("py::"))
    pd.export("has_null", s.has("py::null"))
    pd.export("count", s.get("py::count"))
    pd.export("zero", s.get("py::zero"))
`,
          },
        ],
      }),
    });
    assert.equal(imported.status, 200, imported.raw);

    const detail = await runWorkflow("rpc-py-store");
    assert.equal(detail.run.status, "succeeded");
    const ops = detail.steps[0].data;
    assert.equal(ops.inc1, 1);
    assert.equal(ops.inc2, 5);
    assert.equal(ops.existing, false);
    assert.equal(ops.fresh, true);
    assert.equal(ops.wrote, 2);
    assert.deepEqual(ops.got, { "py::a": 1, "py::m1": 1 });
    assert.deepEqual(ops.keys, [
      "py::a",
      "py::count",
      "py::fresh",
      "py::m1",
      "py::m2",
      "py::null",
      "py::zero",
    ]);
    assert.equal(ops.null_item, null);
    assert.deepEqual(ops.fetched, { ok: true });

    const check = detail.steps[1].data;
    assert.equal(check.short_gone, true);
    assert.equal(check.missing_raises, true);
    assert.deepEqual(check.keys, [
      "py::a",
      "py::count",
      "py::fresh",
      "py::m1",
      "py::m2",
      "py::null",
      "py::zero",
    ]);
    assert.equal(check.has_null, true);
    assert.equal(check.count, 5);
    assert.equal(check.zero, "stay");

    assert.equal(typeof runtime.store.getKVEntry("rpc-py-store", "py::a")?.expires_at, "string");
    assert.equal(runtime.store.getKVEntry("rpc-py-store", "py::zero")?.expires_at, null);
    assert.equal(runtime.store.getKV("rpc-py-store", "py::null"), null);
  }
);
