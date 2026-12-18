import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drainDispatchedRuns } from "../src/runtime/dispatch.ts";
import {
  loadRuntimeWorkflows,
  migrateLegacyDatabases,
  openRuntime,
  type Runtime,
} from "../src/runtime/runtime.ts";
import { startApp } from "../src/server/app.ts";
import { startScheduler } from "../src/runtime/scheduler.ts";
import { Store } from "../src/runtime/store.ts";

const sdk = resolve(process.cwd(), "src/sdk/index.ts");
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

let root = "";
let dataDir = "";
let workflowsDir = "";
let prevDataDir: string | undefined;
let prevWorkflowsDir: string | undefined;
let runtime: Runtime;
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

  runtime = openRuntime();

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

  await loadRuntimeWorkflows(runtime);

  app = startApp({
    runtime,
    host: "127.0.0.1",
    port: 0,
    reload: async () => {
      await loadRuntimeWorkflows(runtime);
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
  runtime?.store.close();
  if (prevDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
  else process.env.FLOWKIT_DATA_DIR = prevDataDir;
  if (prevWorkflowsDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
  else process.env.FLOWKIT_WORKFLOWS = prevWorkflowsDir;
  if (root) rmSync(root, { recursive: true, force: true });
});

test("single runtime seeds declarative workflows from disk into flowkit.db", () => {
  assert.equal(runtime.workflows.length, 7);
  // Six declarative workflows live in SQLite; "delay" is code-first and has no row yet.
  assert.equal(runtime.store.listWorkflows().length, 6);
  const names = runtime.workflows.map((workflow) => workflow.name).sort();
  assert.deepEqual(names, ["delay", "emitter", "go-probe", "listener", "poll", "probe", "secret"]);
  const probe = runtime.store.getWorkflowMeta("probe");
  assert.equal(probe?.enabled, true);
  assert.equal(probe?.activeVersion, null);
});

test("snapshot API stores the current steps and metadata as the active version", async () => {
  const saved = await json("/api/workflows/probe/versions", {
    method: "POST",
    body: JSON.stringify({ note: "release one" }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.version, 1);
  assert.equal(saved.body.view.activeVersion, 1);
  assert.equal(saved.body.view.unsnapshottedChanges, false);
  assert.equal(saved.body.view.versionCount, 1);

  const versions = await json("/api/workflows/probe/versions");
  assert.equal(versions.status, 200);
  assert.equal(versions.body.activeVersion, 1);
  assert.equal(versions.body.versions.length, 1);
  assert.equal(versions.body.versions[0].active, true);
  assert.equal(versions.body.versions[0].note, "release one");
  assert.equal(versions.body.versions[0].actor, "local");

  const diff = await json("/api/workflows/probe/diff");
  assert.equal(diff.status, 200);
  assert.equal(diff.body.baseVersion, 1);
  assert.equal(diff.body.changed, false);
});

test("step edits take effect immediately and snapshots capture them", async () => {
  const added = await json("/api/workflows/probe/steps", {
    method: "POST",
    body: JSON.stringify({
      name: "second",
      language: "node",
      code: "export default defineComponent({ async run() { return { second: true }; } });",
    }),
  });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.steps.map((step: { name: string }) => step.name), ["respond", "second"]);
  assert.equal(added.body.unsnapshottedChanges, true);

  const v2 = await json("/api/workflows/probe/versions", { method: "POST", body: "{}" });
  assert.equal(v2.status, 200);
  assert.equal(v2.body.version, 2);
  assert.equal(v2.body.view.unsnapshottedChanges, false);

  const removed = await json("/api/workflows/probe/steps/second", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.steps.map((step: { name: string }) => step.name), ["respond"]);
  assert.equal(removed.body.unsnapshottedChanges, true);

  const v3 = await json("/api/workflows/probe/versions", { method: "POST", body: "{}" });
  assert.equal(v3.status, 200);
  assert.equal(v3.body.version, 3);
  assert.equal(v3.body.view.unsnapshottedChanges, false);
});

test("metadata edits show up in diff and the next snapshot", async () => {
  const changed = await json("/api/workflows/probe", {
    method: "PATCH",
    body: JSON.stringify({ description: "probe two" }),
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.description, "probe two");
  assert.equal(changed.body.unsnapshottedChanges, true);

  const diff = await json("/api/workflows/probe/diff");
  assert.equal(diff.status, 200);
  assert.equal(diff.body.changed, true);
  assert.ok(diff.body.meta.some((entry: { field: string }) => entry.field === "description"));

  const v4 = await json("/api/workflows/probe/versions", {
    method: "POST",
    body: JSON.stringify({ note: "description update" }),
  });
  assert.equal(v4.status, 200);
  assert.equal(v4.body.version, 4);
  assert.equal(v4.body.view.unsnapshottedChanges, false);
  assert.equal(v4.body.view.activeVersion, 4);
});

test("rollback restores a version and auto-backs up unsnapshotted live edits", async () => {
  const edited = await json("/api/workflows/probe", {
    method: "PATCH",
    body: JSON.stringify({ description: "live edit after snapshot", enabled: false }),
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.enabled, false);

  const rolled = await json("/api/workflows/probe/rollback", {
    method: "POST",
    body: JSON.stringify({ version: 1 }),
  });
  assert.equal(rolled.status, 200);
  assert.equal(rolled.body.version, 1);
  assert.equal(rolled.body.backupVersion, 5);
  assert.equal(rolled.body.view.description, "probe");
  assert.equal(rolled.body.view.activeVersion, 1);
  assert.equal(rolled.body.view.enabled, false);
  assert.deepEqual(rolled.body.view.steps.map((step: { name: string }) => step.name), ["respond"]);

  const versions = await json("/api/workflows/probe/versions");
  assert.equal(versions.body.versions.length, 5);
  assert.equal(versions.body.activeVersion, 1);
  const backup = versions.body.versions.find((version: any) => version.version === 5);
  assert.equal(backup.note, "Auto-backup before rollback to v1");
  assert.equal(backup.active, false);

  const reenabled = await json("/api/workflows/probe", {
    method: "PATCH",
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(reenabled.status, 200);
  assert.equal(reenabled.body.enabled, true);
});

test("export and duplicate read the stored steps", async () => {
  const exported = await fetch(`${base}/api/workflows/probe/export`).then((r) => r.text());
  assert.match(exported, /"name": "probe"/);
  assert.match(exported, /"respond"/);
  // The generated import must point at the real SDK from the workflows dir.
  const sdkImport = relative(workflowsDir, sdk).split(sep).join("/");
  assert.ok(exported.includes(`from ${JSON.stringify(sdkImport)}`), exported.slice(0, 160));

  const duplicated = await json("/api/workflows/probe/duplicate", {
    method: "POST",
    body: JSON.stringify({ name: "probe-copy" }),
  });
  assert.equal(duplicated.status, 200);
  assert.equal(duplicated.body.name, "probe-copy");
  assert.deepEqual(duplicated.body.steps.map((step: { name: string }) => step.name), ["respond"]);
  await json("/api/workflows/probe-copy", { method: "DELETE" });
});

test("created and duplicated workflows persist in SQLite without writing disk files", async () => {
  const created = await json("/api/workflows", {
    method: "POST",
    body: JSON.stringify({ name: "sqlite-only", description: "no disk file", template: "blank" }),
  });
  assert.equal(created.status, 200);
  assert.ok(!existsSync(join(workflowsDir, "sqlite-only.ts")));

  await loadRuntimeWorkflows(runtime);
  const reloaded = await json("/api/workflows/sqlite-only");
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.name, "sqlite-only");

  // Snapshots stay in SQLite and survive reloads.
  const saved = await json("/api/workflows/sqlite-only/versions", {
    method: "POST",
    body: JSON.stringify({ note: "sqlite only" }),
  });
  assert.equal(saved.status, 200);
  await loadRuntimeWorkflows(runtime);
  const stillThereAfterReload = await json("/api/workflows/sqlite-only");
  assert.equal(stillThereAfterReload.body.activeVersion, 1);

  await json("/api/workflows/sqlite-only", { method: "DELETE" });

  const broken = join(workflowsDir, "broken.ts");
  writeFileSync(broken, "export default ;\n", "utf8");
  try {
    const failed = await json("/api/workflows/probe/duplicate", {
      method: "POST",
      body: JSON.stringify({ name: "probe-broken" }),
    });
    assert.equal(failed.status, 400);
    assert.match(failed.body.error, /could not be loaded/);
    assert.ok(!existsSync(join(workflowsDir, "probe-broken.ts")));
    assert.equal((await json("/api/workflows/probe-broken")).status, 404);
  } finally {
    unlinkSync(broken);
  }
  const stillThere = await json("/api/workflows/probe");
  assert.equal(stillThere.status, 200);
});

test("code-first workflows reject step edits and snapshots but allow pause and metadata", async () => {
  const view = await json("/api/workflows/delay");
  assert.equal(view.status, 200);
  assert.equal(view.body.declarative, false);
  assert.equal(view.body.steps.length, 1);
  assert.equal(view.body.steps[0].editable, false);
  assert.match(view.body.steps[0].code, /defineWorkflow/);

  const snapshot = await json("/api/workflows/delay/versions", { method: "POST", body: "{}" });
  assert.equal(snapshot.status, 409);
  assert.match(snapshot.body.error, /code-first/);

  const edit = await json("/api/workflows/delay/steps/wait", {
    method: "PUT",
    body: JSON.stringify({ code: "// no" }),
  });
  assert.equal(edit.status, 409);

  const paused = await json("/api/workflows/delay", {
    method: "PATCH",
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.enabled, false);
  assert.equal(paused.body.declarative, false);

  const enabled = await json("/api/workflows/delay", {
    method: "PATCH",
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.enabled, true);
});

test("step test endpoint returns exports and logs", async () => {
  const tested = await json("/api/workflows/probe/steps/respond/test", {
    method: "POST",
    body: JSON.stringify({
      code: `export default defineComponent({
  async run({ $ }) {
    $.log("step test log line");
    return { tested: true };
  },
});`,
      event: { hello: "test" },
    }),
  });
  assert.equal(tested.status, 200);
  assert.equal(tested.body.status, "succeeded");
  assert.ok(Array.isArray(tested.body.logs));
  assert.ok(
    tested.body.logs.some((entry: { message: string }) => entry.message === "step test log line"),
    JSON.stringify(tested.body.logs)
  );
  assert.ok(tested.body.runId);
});

test("webhook sync response, bare path, legacy prefix fallback and SSE cursor", async () => {
  const response = await fetch(`${base}/hooks/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "world" }),
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { ok: boolean; event: { hello: string; path: string } };
  assert.equal(body.ok, true);
  assert.equal(body.event.hello, "world");
  assert.equal(body.event.path, "/hooks/probe");

  // Legacy callers using the old environment prefix keep working.
  const legacy = await fetch(`${base}/hooks/development/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "legacy" }),
  });
  assert.equal(legacy.status, 200);
  const legacyBody = (await legacy.json()) as { ok: boolean; event: { hello: string } };
  assert.equal(legacyBody.ok, true);
  assert.equal(legacyBody.event.hello, "legacy");

  const prodLegacy = await fetch(`${base}/hooks/production/probe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "prod-legacy" }),
  });
  assert.equal(prodLegacy.status, 200);

  const runs = await json("/api/runs?workflow=probe&limit=1");
  assert.equal(runs.status, 200);
  assert.equal(runs.body.runs.length, 1);
  const runId = runs.body.runs[0].id;
  const detail = await json(`/api/runs/${runId}`);
  assert.equal(detail.body.run.status, "succeeded");
  assert.ok(detail.body.logs.length > 0);
  const lastLog = detail.body.logs[detail.body.logs.length - 1].id;

  const full = await fetch(`${base}/api/runs/${runId}/stream?after=0`).then((r) => r.text());
  assert.match(full, /event: log/);
  const tail = await fetch(`${base}/api/runs/${runId}/stream?after=${lastLog}`).then((r) => r.text());
  assert.doesNotMatch(tail, /event: log/);
  assert.match(tail, /event: end/);

  // Legacy ?env= query parameters are ignored rather than rejected.
  const ignoredEnv = await json("/api/runs?env=production&workflow=probe&limit=1");
  assert.equal(ignoredEnv.status, 200);
  assert.equal(ignoredEnv.body.runs.length, 1);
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
    const response = await fetch(`${base}/hooks/go-probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ping: true }),
    });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("x-from-go"), "yes");
    assert.deepEqual(await response.json(), { ok: true, via: "go" });

    const runs = await json("/api/runs?workflow=go-probe&limit=1");
    assert.equal(runs.body.runs[0].status, "succeeded");
  } finally {
    if (previous === undefined) delete process.env.FLOWKIT_GO;
    else process.env.FLOWKIT_GO = previous;
  }
});

test("events trigger listeners through the shared emitter", async () => {
  const started = await json("/api/workflows/emitter/run", {
    method: "POST",
    body: JSON.stringify({ payload: { source: "test" } }),
  });
  assert.equal(started.status, 202);
  await sleep(400);
  const runs = await json("/api/runs?workflow=listener");
  assert.ok(runs.body.runs.length >= 1);
  const latest = runs.body.runs[0];
  assert.equal(latest.status, "succeeded");
});

test("secrets are available to code steps and can be removed", async () => {
  const saved = await json("/api/secrets", {
    method: "PUT",
    body: JSON.stringify({ name: "TEST_TOKEN", value: "integration-value" }),
  });
  assert.equal(saved.status, 200);
  const started = await json("/api/workflows/secret/run", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  let detail: any;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    detail = await json(`/api/runs/${started.body.runId}`);
    if (detail.body.run.status !== "running") break;
    await sleep(50);
  }
  assert.equal(detail.body.run.status, "succeeded");
  assert.equal(detail.body.steps[0].data.$return_value.token, "integration-value");
  await json("/api/secrets/TEST_TOKEN", { method: "DELETE" });
});

test("data stores hide the internal _sources namespace", () => {
  runtime.store.setKV("_sources", "poll:probe", { seen: [] });
  runtime.store.setKV("visible", "key", "value");
  const names = runtime.store.listDataStores().map((store) => store.name);
  assert.ok(!names.includes("_sources"));
  assert.ok(names.includes("visible"));
});

test("poll triggers prime, then emit new items", async () => {
  const scheduler = startScheduler({
    store: runtime.store,
    workflows: runtime.workflows,
    log: () => undefined,
  });
  try {
    await sleep(12_000);
    const runs = await json("/api/runs?workflow=poll");
    assert.ok(runs.body.runs.length >= 1, `expected a poll run, saw ${runs.body.runs.length}`);
    assert.equal(runs.body.runs[0].status, "succeeded");
  } finally {
    scheduler.stop();
  }
}, 25_000);

test("suspended runs resume through the scheduler", async () => {
  const delayWorkflow = runtime.workflows.find((workflow) => workflow.name === "delay")!;
  const scheduler = startScheduler({
    store: runtime.store,
    workflows: [delayWorkflow],
    log: () => undefined,
  });
  try {
    const started = await json("/api/workflows/delay/run", { method: "POST", body: "{}" });
    assert.equal(started.status, 202);
    await sleep(1200);
    const suspended = await json(`/api/runs/${started.body.runId}`);
    assert.equal(suspended.body.run.status, "suspended");

    let resumed: any;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      resumed = await json(`/api/runs/${started.body.runId}`);
      if (resumed.body.run.status !== "suspended") break;
      await sleep(1000);
    }
    assert.equal(resumed.body.run.status, "succeeded");
  } finally {
    scheduler.stop();
  }
}, 25_000);

test("a suspended run can be resumed manually through the API", async () => {
  const started = await json("/api/workflows/delay/run", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  await sleep(1200);
  const before = await json(`/api/runs/${started.body.runId}`);
  assert.equal(before.body.run.status, "suspended");

  const resumed = await json(`/api/runs/${started.body.runId}/resume`, { method: "POST", body: "{}" });
  assert.equal(resumed.status, 202);
  assert.equal(resumed.body.runId, started.body.runId);

  let after: any;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    after = await json(`/api/runs/${started.body.runId}`);
    if (after.body.run.status !== "suspended" && after.body.run.status !== "running") break;
    await sleep(50);
  }
  assert.equal(after.body.run.status, "succeeded");

  const conflict = await json(`/api/runs/${started.body.runId}/resume`, { method: "POST", body: "{}" });
  assert.equal(conflict.status, 409);
});

test("a suspended run can be cancelled", async () => {
  const started = await json("/api/workflows/delay/run", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  await sleep(1200);
  const beforeCancel = await json(`/api/runs/${started.body.runId}`);
  assert.equal(beforeCancel.body.run.status, "suspended");
  const cancelled = await json(`/api/runs/${started.body.runId}/cancel`, { method: "POST" });
  assert.equal(cancelled.status, 200);
  const afterCancel = await json(`/api/runs/${started.body.runId}`);
  assert.equal(afterCancel.body.run.status, "cancelled");
});

test("deleting a workflow cancels a suspended run and removes it", async () => {
  const started = await json("/api/workflows/delay/run", { method: "POST", body: "{}" });
  assert.equal(started.status, 202);
  await sleep(1200);
  const suspended = await json(`/api/runs/${started.body.runId}`);
  assert.equal(suspended.body.run.status, "suspended");

  const deleted = await json("/api/workflows/delay", { method: "DELETE" });
  assert.equal(deleted.status, 200);
  const afterDelete = await json(`/api/runs/${started.body.runId}`);
  assert.equal(afterDelete.body.run.status, "cancelled");
  assert.equal((await json("/api/workflows/delay")).status, 404);
});

test("legacy dual-database migration keeps data, pauses dev-only workflows and backs up old files", () => {
  const migrationRoot = mkdtempSync(join(tmpdir(), "flowkit-migrate-"));
  const migrationData = join(migrationRoot, "data");
  mkdirSync(migrationData, { recursive: true });
  const oldDataDir = process.env.FLOWKIT_DATA_DIR;
  const oldWorkflowDir = process.env.FLOWKIT_WORKFLOWS;
  process.env.FLOWKIT_DATA_DIR = migrationData;
  process.env.FLOWKIT_WORKFLOWS = join(migrationRoot, "workflows");

  try {
    const prodPath = join(migrationData, "production.db");
    const devPath = join(migrationData, "development.db");
    const prod = new Store(prodPath);
    try {
      prod.upsertWorkflowMeta({
        workflow: "prod-wf",
        description: "from production",
        triggers: [{ type: "webhook", path: "/hooks/prod", method: "POST" }],
        enabled: true,
      });
      prod.replaceWorkflowSteps("prod-wf", [
        { name: "prod-step", language: "node", code: "export default {};" },
      ]);
      prod.markWorkflowSeeded("prod-wf", false);
      prod.setSecret("SHARED_SECRET", "prod-value");
      prod.setSecret("PROD_ONLY", "prod-only");
      prod.createDataStore("prod_store");
      prod.setKV("prod_ns", "prod_key", { from: "prod" });
      prod.setSetting("shared_setting", "prod");
      prod.setSetting("prod_setting", "prod");
      prod.createRun({
        id: "run_prod_marker",
        workflow: "prod-wf",
        trigger: "manual",
        startedAt: new Date().toISOString(),
        event: {
          id: "evt_prod",
          type: "manual",
          at: new Date().toISOString(),
          payload: null,
          headers: {},
          query: {},
        },
      });
      prod.finishRun({
        id: "run_prod_marker",
        status: "succeeded",
        finishedAt: new Date().toISOString(),
        durationMs: 1,
        error: null,
      });
    } finally {
      prod.close();
    }

    const dev = new Store(devPath);
    try {
      // Same workflow exists in production: production metadata must win.
      dev.upsertWorkflowMeta({
        workflow: "prod-wf",
        description: "from development (must lose)",
        triggers: [{ type: "manual" }],
        enabled: true,
      });
      // Draft workflow only in development: must be imported paused.
      dev.upsertWorkflowMeta({
        workflow: "dev-draft",
        description: "draft in development",
        triggers: [{ type: "cron", schedule: "0 3 * * *" }],
        enabled: true,
      });
      dev.replaceWorkflowSteps("dev-draft", [
        { name: "dev-step", language: "node", code: "export default { draft: true };" },
      ]);
      dev.markWorkflowSeeded("dev-draft", false);
      dev.setSecret("SHARED_SECRET", "dev-value-must-lose");
      dev.setSecret("DEV_ONLY", "dev-only");
      dev.createDataStore("dev_store");
      dev.setKV("dev_ns", "dev_key", { from: "dev" });
      dev.setKV("prod_ns", "dev_conflict", { from: "dev" });
      dev.setSetting("shared_setting", "dev-must-lose");
      dev.setSetting("dev_setting", "dev");
    } finally {
      dev.close();
    }

    const messages: string[] = [];
    migrateLegacyDatabases((message) => messages.push(message));

    const target = join(migrationData, "flowkit.db");
    assert.ok(existsSync(target), "flowkit.db should be created");
    assert.ok(existsSync(`${prodPath}.legacy.bak`), "production.db should be backed up");
    assert.ok(existsSync(`${devPath}.legacy.bak`), "development.db should be backed up");
    assert.ok(!existsSync(prodPath), "old production.db should be renamed");
    assert.ok(!existsSync(devPath), "old development.db should be renamed");
    assert.ok(
      messages.some((message) => /merged production\.db \+ development\.db/.test(message)),
      messages.join("\n")
    );
    assert.ok(
      messages.some((message) => /dev-draft/.test(message) && /paused/.test(message)),
      messages.join("\n")
    );

    const migrated = openRuntime();
    try {
      const prodMeta = migrated.store.getWorkflowMeta("prod-wf");
      assert.equal(prodMeta?.description, "from production");
      assert.equal(prodMeta?.enabled, true);
      assert.equal(migrated.store.listWorkflowSteps("prod-wf")[0].name, "prod-step");

      const draftMeta = migrated.store.getWorkflowMeta("dev-draft");
      assert.equal(draftMeta?.description, "draft in development");
      assert.equal(draftMeta?.enabled, false, "dev-only workflows must import paused");
      assert.equal(draftMeta?.activeVersion, null);
      assert.equal(migrated.store.isWorkflowSeeded("dev-draft"), true);
      assert.deepEqual(
        migrated.store.listWorkflowSteps("dev-draft").map((step) => step.name),
        ["dev-step"]
      );

      assert.deepEqual(migrated.store.getSecrets(), {
        DEV_ONLY: "dev-only",
        PROD_ONLY: "prod-only",
        SHARED_SECRET: "prod-value",
      });
      assert.equal(migrated.store.getKV("prod_ns", "prod_key")?.from, "prod");
      assert.equal(migrated.store.getKV("prod_ns", "dev_conflict")?.from, "dev");
      assert.equal(migrated.store.getKV("dev_ns", "dev_key")?.from, "dev");
      assert.equal(migrated.store.getSetting("shared_setting"), "prod");
      assert.equal(migrated.store.getSetting("prod_setting"), "prod");
      assert.equal(migrated.store.getSetting("dev_setting"), "dev");
      const stores = migrated.store.listDataStores().map((store) => store.name);
      assert.ok(stores.includes("prod_store"));
      assert.ok(stores.includes("dev_store"));
      assert.equal(migrated.store.getRunStatus("run_prod_marker"), "succeeded");
    } finally {
      migrated.store.close();
    }

    // Migration is a no-op once flowkit.db exists.
    const before = new Store(target);
    try {
      before.setSetting("after_migration", "yes");
    } finally {
      before.close();
    }
    const secondMessages: string[] = [];
    migrateLegacyDatabases((message) => secondMessages.push(message));
    assert.equal(secondMessages.length, 0);
    const reopened = openRuntime();
    try {
      assert.equal(reopened.store.getSetting("after_migration"), "yes");
    } finally {
      reopened.store.close();
    }
  } finally {
    if (oldDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
    else process.env.FLOWKIT_DATA_DIR = oldDataDir;
    if (oldWorkflowDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
    else process.env.FLOWKIT_WORKFLOWS = oldWorkflowDir;
    rmSync(migrationRoot, { recursive: true, force: true });
  }
});

test("legacy migration upgrades pre-enabled v0.2 schemas and pauses merged dev drafts", () => {
  const migrationRoot = mkdtempSync(join(tmpdir(), "flowkit-migrate-legacy-schema-"));
  const migrationData = join(migrationRoot, "data");
  mkdirSync(migrationData, { recursive: true });
  const oldDataDir = process.env.FLOWKIT_DATA_DIR;
  const oldWorkflowDir = process.env.FLOWKIT_WORKFLOWS;
  process.env.FLOWKIT_DATA_DIR = migrationData;
  process.env.FLOWKIT_WORKFLOWS = join(migrationRoot, "workflows");
  const now = new Date().toISOString();
  const createLegacy = (file: string, workflow: string, description: string, secret: string) => {
    const db = new Database(file);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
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
        CREATE TABLE workflow_steps (
          workflow TEXT NOT NULL,
          name TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'code',
          language TEXT NOT NULL DEFAULT 'node',
          code TEXT NOT NULL DEFAULT '',
          delay_ms INTEGER,
          packages TEXT,
          env TEXT,
          retries INTEGER,
          timeout_ms INTEGER,
          condition TEXT,
          continue_on_error INTEGER NOT NULL DEFAULT 0,
          position INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (workflow, name)
        );
        CREATE TABLE workflow_seeded (
          workflow TEXT PRIMARY KEY,
          seeded_at TEXT NOT NULL,
          dismissed INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE secrets (
          name TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      db.query(
        `INSERT INTO workflows (workflow, description, triggers, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(workflow, description, JSON.stringify([{ type: "manual" }]), `${workflow}.ts`, now, now);
      db.query(
        `INSERT INTO workflow_steps (workflow, name, language, code, position, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(workflow, "legacy-step", "node", `// ${workflow}`, 0, now);
      db.query("INSERT INTO workflow_seeded (workflow, seeded_at, dismissed) VALUES (?, ?, 0)").run(
        workflow,
        now
      );
      db.query("INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?)").run(
        secret,
        `${secret}-value`,
        now
      );
    } finally {
      db.close();
    }
  };

  try {
    createLegacy(join(migrationData, "production.db"), "legacy-prod", "old prod", "PROD_OLD");
    createLegacy(join(migrationData, "development.db"), "legacy-dev", "old dev", "DEV_OLD");
    const messages: string[] = [];
    migrateLegacyDatabases((message) => messages.push(message));
    assert.ok(messages.some((message) => /legacy-dev/.test(message)));

    const migrated = openRuntime();
    try {
      const prod = migrated.store.getWorkflowMeta("legacy-prod");
      assert.equal(prod?.enabled, true);
      assert.equal(prod?.description, "old prod");
      assert.equal(migrated.store.listWorkflowSteps("legacy-prod")[0].name, "legacy-step");
      const draft = migrated.store.getWorkflowMeta("legacy-dev");
      assert.equal(draft?.enabled, false);
      assert.equal(draft?.description, "old dev");
      assert.equal(migrated.store.listWorkflowSteps("legacy-dev")[0].name, "legacy-step");
      assert.equal(migrated.store.getSecrets().PROD_OLD, "PROD_OLD-value");
      assert.equal(migrated.store.getSecrets().DEV_OLD, "DEV_OLD-value");
    } finally {
      migrated.store.close();
    }
  } finally {
    if (oldDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
    else process.env.FLOWKIT_DATA_DIR = oldDataDir;
    if (oldWorkflowDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
    else process.env.FLOWKIT_WORKFLOWS = oldWorkflowDir;
    rmSync(migrationRoot, { recursive: true, force: true });
  }
});

test("legacy migration also handles a single old database", () => {
  const migrationRoot = mkdtempSync(join(tmpdir(), "flowkit-migrate-single-"));
  const migrationData = join(migrationRoot, "data");
  mkdirSync(migrationData, { recursive: true });
  const oldDataDir = process.env.FLOWKIT_DATA_DIR;
  process.env.FLOWKIT_DATA_DIR = migrationData;
  try {
    const devPath = join(migrationData, "development.db");
    const dev = new Store(devPath);
    try {
      dev.upsertWorkflowMeta({
        workflow: "solo",
        triggers: [{ type: "manual" }],
        enabled: true,
      });
      dev.replaceWorkflowSteps("solo", [{ name: "one", language: "node", code: "return {};" }]);
      dev.markWorkflowSeeded("solo", false);
      dev.setSecret("SOLO_SECRET", "solo-value");
    } finally {
      dev.close();
    }

    const messages: string[] = [];
    migrateLegacyDatabases((message) => messages.push(message));
    assert.ok(existsSync(join(migrationData, "flowkit.db")));
    assert.ok(existsSync(`${devPath}.legacy.bak`));
    assert.ok(!existsSync(devPath));
    assert.ok(messages.some((message) => /copied development\.db -> flowkit\.db/.test(message)));

    const migrated = openRuntime();
    try {
      assert.equal(migrated.store.getWorkflowMeta("solo")?.enabled, true);
      assert.equal(migrated.store.getSecrets().SOLO_SECRET, "solo-value");
    } finally {
      migrated.store.close();
    }
  } finally {
    if (oldDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
    else process.env.FLOWKIT_DATA_DIR = oldDataDir;
    rmSync(migrationRoot, { recursive: true, force: true });
  }
});
