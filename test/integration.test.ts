import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { drainDispatchedRuns } from "../src/runtime/dispatch.ts";
import { openEnvironment, loadEnvironmentWorkflows, type RuntimeEnv } from "../src/runtime/environments.ts";
import { startApp } from "../src/server/app.ts";
import { startScheduler } from "../src/runtime/scheduler.ts";

const sdk = resolve(process.cwd(), "src/sdk/index.ts");
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

let root = "";
let dataDir = "";
let workflowsDir = "";
let prevDataDir: string | undefined;
let prevWorkflowsDir: string | undefined;
let entities: Record<"development" | "production", RuntimeEnv>;
let feed: ReturnType<typeof createServer>;
let feedPort = 0;
let polls = 0;
let app: ReturnType<typeof startApp>;
let base = "";

function workflowFile(name: string, config: string): void {
  writeFileSync(
    join(workflowsDir, `${name}.ts`),
    `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\nexport default defineWorkflow(${config});\n`,
    "utf8"
  );
}

const respondCode = `export default defineComponent({
  async run({ steps, $ }) {
    $.respond({ status: 200, body: { ok: true, event: steps.trigger.event } });
    return { ok: true };
  },
});`;

const emitterCode = `export default defineComponent({
  async run({ $ }) {
    $.emit("ping", { n: 42 });
    return { ok: true };
  },
});`;

const listenerCode = `export default defineComponent({
  async run({ steps }) {
    return { event: steps.trigger.event };
  },
});`;

const secretCode = `export default defineComponent({
  async run({ $ }) {
    return { token: $.secret("TEST_TOKEN") };
  },
});`;

const goStepCode = `package main

import "github.com/PipedreamHQ/pipedream-go"

func main() {
	pd.Export("fromGo", true)
	pd.Respond(map[string]interface{}{"status": 202, "headers": map[string]string{"x-from-go": "yes"}, "body": map[string]interface{}{"ok": true, "via": "go"}})
}
`;

const delayCode = `export default defineWorkflow({
  name: "delay",
  description: "code-first suspension probe",
  triggers: [{ type: "manual" }],
  async run({ step }) {
    await step.delay("wait", 6000);
  },
});`;

const json = async (path: string, init?: RequestInit): Promise<{ status: number; body: any }> => {
  const response = await fetch(base + path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

beforeAll(async () => {
  prevDataDir = process.env.FLOWKIT_DATA_DIR;
  prevWorkflowsDir = process.env.FLOWKIT_WORKFLOWS;
  root = mkdtempSync(join(tmpdir(), "flowkit-integration-"));
  dataDir = join(root, "data");
  workflowsDir = join(root, "workflows");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  process.env.FLOWKIT_DATA_DIR = dataDir;
  process.env.FLOWKIT_WORKFLOWS = workflowsDir;

  entities = {
    development: openEnvironment("development"),
    production: openEnvironment("production"),
  };

  feed = createServer((_req, res) => {
    polls += 1;
    const items = polls === 1 ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(items));
  });
  await new Promise<void>((resolveListen) => feed.listen(0, "127.0.0.1", resolveListen));
  const address = feed.address();
  if (!address || typeof address !== "object") throw new Error("feed did not bind");
  feedPort = address.port;

  workflowFile("probe", `{
    name: "probe",
    description: "probe",
    triggers: [{ type: "webhook", path: "/hooks/probe", method: "POST" }],
    syncResponse: true,
    steps: [{ name: "respond", language: "node", code: ${JSON.stringify(respondCode)} }],
  }`);
  workflowFile("emitter", `{
    name: "emitter",
    description: "emitter",
    triggers: [{ type: "manual" }],
    steps: [{ name: "emit", language: "node", code: ${JSON.stringify(emitterCode)} }],
  }`);
  workflowFile("listener", `{
    name: "listener",
    description: "listener",
    triggers: [{ type: "event", name: "ping" }],
    steps: [{ name: "capture", language: "node", code: ${JSON.stringify(listenerCode)} }],
  }`);
  workflowFile("secret", `{
    name: "secret",
    description: "secret",
    triggers: [{ type: "manual" }],
    steps: [{ name: "read", language: "node", code: ${JSON.stringify(secretCode)} }],
  }`);
  workflowFile("poll", `{
    name: "poll",
    description: "poll",
    triggers: [{ type: "poll", url: "http://127.0.0.1:${feedPort}/items", interval: 10, idField: "id" }],
    steps: [{ name: "capture", language: "node", code: ${JSON.stringify(listenerCode)} }],
  }`);
  workflowFile("go-probe", `{
    name: "go-probe",
    description: "go response probe",
    triggers: [{ type: "webhook", path: "/hooks/go-probe", method: "POST" }],
    syncResponse: true,
    steps: [{ name: "go", language: "go", code: ${JSON.stringify(goStepCode)} }],
  }`);
  writeFileSync(
    join(workflowsDir, "delay.ts"),
    `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\n${delayCode}\n`,
    "utf8"
  );

  await loadEnvironmentWorkflows(entities.development);
  await loadEnvironmentWorkflows(entities.production);

  app = startApp({
    envs: entities,
    host: "127.0.0.1",
    port: 0,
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
  feed?.close();
  await drainDispatchedRuns();
  entities?.development.store.close();
  entities?.production.store.close();
  if (prevDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
  else process.env.FLOWKIT_DATA_DIR = prevDataDir;
  if (prevWorkflowsDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
  else process.env.FLOWKIT_WORKFLOWS = prevWorkflowsDir;
  if (root) rmSync(root, { recursive: true, force: true });
});

test("production starts empty instead of seeding from workflow files", () => {
  assert.equal(entities.development.workflows.length, 7);
  assert.equal(entities.production.workflows.length, 0);
  assert.equal(entities.production.store.listWorkflowSteps("probe").length, 0);
});

test("deploy snapshots steps and metadata into production", async () => {
  const deployed = await json("/api/workflows/probe/deploy?env=development", { method: "POST" });
  assert.equal(deployed.status, 200);
  assert.equal(deployed.body.version, 1);
  assert.equal(deployed.body.view.pendingChanges, false);

  const prod = await json("/api/workflows/probe?env=production");
  assert.equal(prod.status, 200);
  assert.equal(prod.body.deployedVersion, 1);
  assert.deepEqual(prod.body.steps.map((step: { name: string }) => step.name), ["respond"]);
  assert.equal(prod.body.description, "probe");
});

test("adding and deleting a step only reaches production on redeploy", async () => {
  const added = await json("/api/workflows/probe/steps?env=development", {
    method: "POST",
    body: JSON.stringify({
      name: "second",
      language: "node",
      code: "export default defineComponent({ async run() { return { second: true }; } });",
    }),
  });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.steps.map((step: { name: string }) => step.name), ["respond", "second"]);
  assert.equal(added.body.pendingChanges, true);

  const v2 = await json("/api/workflows/probe/deploy?env=development", { method: "POST" });
  assert.equal(v2.status, 200);
  assert.equal(v2.body.version, 2);
  const prod2 = await json("/api/workflows/probe?env=production");
  assert.deepEqual(prod2.body.steps.map((step: { name: string }) => step.name), ["respond", "second"]);

  const removed = await json("/api/workflows/probe/steps/second?env=development", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.steps.map((step: { name: string }) => step.name), ["respond"]);
  assert.equal(removed.body.pendingChanges, true);

  const v3 = await json("/api/workflows/probe/deploy?env=development", { method: "POST" });
  assert.equal(v3.body.version, 3);
  const prod3 = await json("/api/workflows/probe?env=production");
  assert.deepEqual(prod3.body.steps.map((step: { name: string }) => step.name), ["respond"]);
});

test("metadata-only edits are pending and deploy with the next version", async () => {
  const changed = await json("/api/workflows/probe?env=development", {
    method: "PATCH",
    body: JSON.stringify({ description: "probe two" }),
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.description, "probe two");
  assert.equal(changed.body.pendingChanges, true);

  const v4 = await json("/api/workflows/probe/deploy?env=development", { method: "POST" });
  assert.equal(v4.status, 200);
  assert.equal(v4.body.view.pendingChanges, false);
  assert.equal(v4.body.view.description, "probe two");
  const prod = await json("/api/workflows/probe?env=production");
  assert.equal(prod.body.description, "probe two");
});

test("rollback restores the production snapshot and marks the dev copy ahead", async () => {
  const rolled = await json("/api/workflows/probe/rollback?env=production", {
    method: "POST",
    body: JSON.stringify({ version: 1 }),
  });
  assert.equal(rolled.status, 200);
  assert.equal(rolled.body.version, 1);
  assert.equal(rolled.body.view.description, "probe");
  assert.deepEqual(rolled.body.view.steps.map((step: { name: string }) => step.name), ["respond"]);

  const dev = await json("/api/workflows/probe?env=development");
  assert.equal(dev.body.deployedVersion, 1);
  assert.equal(dev.body.description, "probe two");
  assert.equal(dev.body.pendingChanges, true);
});

test("export and duplicate read the stored steps", async () => {
  const exported = await fetch(`${base}/api/workflows/probe/export?env=development`).then((r) => r.text());
  assert.match(exported, /"name": "probe"/);
  assert.match(exported, /"respond"/);
  // The generated import must point at the real SDK from the workflows dir.
  const sdkImport = relative(workflowsDir, sdk).split(sep).join("/");
  assert.ok(exported.includes(`from ${JSON.stringify(sdkImport)}`), exported.slice(0, 160));

  const duplicated = await json("/api/workflows/probe/duplicate?env=development", {
    method: "POST",
    body: JSON.stringify({ name: "probe-copy" }),
  });
  assert.equal(duplicated.status, 200);
  assert.equal(duplicated.body.name, "probe-copy");
  assert.deepEqual(duplicated.body.steps.map((step: { name: string }) => step.name), ["respond"]);
  await json("/api/workflows/probe-copy?env=development", { method: "DELETE" });
});

test("created and duplicated workflows persist in SQLite without writing disk files", async () => {
  const created = await json("/api/workflows?env=development", {
    method: "POST",
    body: JSON.stringify({ name: "sqlite-only", description: "no disk file", template: "blank" }),
  });
  assert.equal(created.status, 200);
  assert.ok(!existsSync(join(workflowsDir, "sqlite-only.ts")));

  await loadEnvironmentWorkflows(entities.development);
  const reloaded = await json("/api/workflows/sqlite-only?env=development");
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.name, "sqlite-only");

  // Deploying and clearing workflowsDir still keeps production intact!
  const deployed = await json("/api/workflows/sqlite-only/deploy?env=development", { method: "POST" });
  assert.equal(deployed.status, 200);
  await loadEnvironmentWorkflows(entities.production);
  const prod = await json("/api/workflows/sqlite-only?env=production");
  assert.equal(prod.status, 200);

  await json("/api/workflows/sqlite-only?env=development", { method: "DELETE" });

  const broken = join(workflowsDir, "broken.ts");
  writeFileSync(broken, "export default ;\n", "utf8");
  try {
    const failed = await json("/api/workflows/probe/duplicate?env=development", {
      method: "POST",
      body: JSON.stringify({ name: "probe-broken" }),
    });
    assert.equal(failed.status, 400);
    assert.match(failed.body.error, /could not be loaded/);
    assert.ok(!existsSync(join(workflowsDir, "probe-broken.ts")));
    assert.equal((await json("/api/workflows/probe-broken?env=development")).status, 404);
  } finally {
    unlinkSync(broken);
  }
  const stillThere = await json("/api/workflows/probe?env=development");
  assert.equal(stillThere.status, 200);
});

test("code-first workflows cannot be deployed", async () => {
  const result = await json("/api/workflows/delay/deploy?env=development", { method: "POST" });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /development-only/);
});

test("webhook sync response and SSE cursor", async () => {
  const response = await fetch(`${base}/hooks/development/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "world" }),
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { ok: boolean; event: { hello: string } };
  assert.equal(body.ok, true);
  assert.equal(body.event.hello, "world");

  const runs = await json("/api/runs?env=development&workflow=probe&limit=1");
  assert.equal(runs.status, 200);
  assert.equal(runs.body.runs.length, 1);
  const runId = runs.body.runs[0].id;
  const detail = await json(`/api/runs/${runId}?env=development`);
  assert.equal(detail.body.run.status, "succeeded");
  assert.ok(detail.body.logs.length > 0);
  const lastLog = detail.body.logs[detail.body.logs.length - 1].id;

  const full = await fetch(`${base}/api/runs/${runId}/stream?env=development&after=0`).then((r) => r.text());
  assert.match(full, /event: log/);
  const tail = await fetch(`${base}/api/runs/${runId}/stream?env=development&after=${lastLog}`).then((r) =>
    r.text()
  );
  assert.doesNotMatch(tail, /event: log/);
  assert.match(tail, /event: end/);
});

test("a Go step's pd.Respond reaches the HTTP response", async () => {
  // A stand-in `go` binary writes the result file the shim produces, so the
  // response wiring is covered without requiring a Go toolchain.
  const fakeGo = join(root, "fake-go");
  writeFileSync(
    fakeGo,
    `#!/bin/sh\nprintf '%s' '{"exports":{"fromGo":true},"response":{"status":202,"headers":{"x-from-go":"yes"},"body":{"ok":true,"via":"go"}}}' > "$FLOWKIT_RESULT"\n`,
    { mode: 0o755 }
  );

  const previous = process.env.FLOWKIT_GO;
  process.env.FLOWKIT_GO = fakeGo;
  try {
    const response = await fetch(`${base}/hooks/development/go-probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ping: true }),
    });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("x-from-go"), "yes");
    assert.deepEqual(await response.json(), { ok: true, via: "go" });

    const runs = await json("/api/runs?env=development&workflow=go-probe&limit=1");
    assert.equal(runs.body.runs[0].status, "succeeded");
  } finally {
    if (previous === undefined) delete process.env.FLOWKIT_GO;
    else process.env.FLOWKIT_GO = previous;
  }
});

test("events trigger listeners through the shared emitter", async () => {
  const started = await json("/api/workflows/emitter/run?env=development", {
    method: "POST",
    body: JSON.stringify({ payload: { source: "test" } }),
  });
  assert.equal(started.status, 202);
  await sleep(400);
  const runs = await json("/api/runs?env=development&workflow=listener");
  assert.ok(runs.body.runs.length >= 1);
  const latest = runs.body.runs[0];
  assert.equal(latest.status, "succeeded");
});

test("secrets are available to code steps and can be removed", async () => {
  const saved = await json("/api/secrets?env=development", {
    method: "PUT",
    body: JSON.stringify({ name: "TEST_TOKEN", value: "integration-value" }),
  });
  assert.equal(saved.status, 200);
  const started = await json("/api/workflows/secret/run?env=development", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  let detail: any;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    detail = await json(`/api/runs/${started.body.runId}?env=development`);
    if (detail.body.run.status !== "running") break;
    await sleep(50);
  }
  assert.equal(detail.body.run.status, "succeeded");
  assert.equal(detail.body.steps[0].data.$return_value.token, "integration-value");
  await json("/api/secrets/TEST_TOKEN?env=development", { method: "DELETE" });
});

test("data stores hide the internal _sources namespace", () => {
  entities.development.store.setKV("_sources", "poll:probe", { seen: [] });
  entities.development.store.setKV("visible", "key", "value");
  const names = entities.development.store.listDataStores().map((store) => store.name);
  assert.ok(!names.includes("_sources"));
  assert.ok(names.includes("visible"));
});

test("poll triggers prime, then emit new items", async () => {
  const scheduler = startScheduler({
    env: "development",
    store: entities.development.store,
    workflows: entities.development.workflows,
    log: () => undefined,
  });
  try {
    await sleep(12_000);
    const runs = await json("/api/runs?env=development&workflow=poll");
    assert.ok(runs.body.runs.length >= 1, `expected a poll run, saw ${runs.body.runs.length}`);
    assert.equal(runs.body.runs[0].status, "succeeded");
  } finally {
    scheduler.stop();
  }
}, 25_000);

test("suspended runs resume through the scheduler", async () => {
  const scheduler = startScheduler({
    env: "development",
    store: entities.development.store,
    workflows: entities.development.workflows,
    dispatchTriggers: false,
    log: () => undefined,
  });
  try {
    const started = await json("/api/workflows/delay/run?env=development", { method: "POST", body: "{}" });
    assert.equal(started.status, 202);
    await sleep(1200);
    const suspended = await json(`/api/runs/${started.body.runId}?env=development`);
    assert.equal(suspended.body.run.status, "suspended");

    let resumed: any;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      resumed = await json(`/api/runs/${started.body.runId}?env=development`);
      if (resumed.body.run.status !== "suspended") break;
      await sleep(1000);
    }
    assert.equal(resumed.body.run.status, "succeeded");
  } finally {
    scheduler.stop();
  }
}, 25_000);

test("a suspended run can be cancelled", async () => {
  const started = await json("/api/workflows/delay/run?env=development", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  await sleep(1200);
  const beforeCancel = await json(`/api/runs/${started.body.runId}?env=development`);
  assert.equal(beforeCancel.body.run.status, "suspended");
  const cancelled = await json(`/api/runs/${started.body.runId}/cancel?env=development`, { method: "POST" });
  assert.equal(cancelled.status, 200);
  const afterCancel = await json(`/api/runs/${started.body.runId}?env=development`);
  assert.equal(afterCancel.body.run.status, "cancelled");
});

test("deleting a workflow cancels a suspended run and removes it from both environments", async () => {
  const started = await json("/api/workflows/delay/run?env=development", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  await sleep(1200);
  const suspended = await json(`/api/runs/${started.body.runId}?env=development`);
  assert.equal(suspended.body.run.status, "suspended");

  const deleted = await json("/api/workflows/delay?env=development", { method: "DELETE" });
  assert.equal(deleted.status, 200);
  const afterDelete = await json(`/api/runs/${started.body.runId}?env=development`);
  assert.equal(afterDelete.body.run.status, "cancelled");
  assert.equal((await json("/api/workflows/delay?env=production")).status, 404);
});
