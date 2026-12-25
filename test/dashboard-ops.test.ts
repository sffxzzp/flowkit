import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { createLocalMcpBackend } from "../src/mcp/local.ts";
import { parseRss } from "../src/runtime/poll-parse.ts";
import { drainDispatchedRuns } from "../src/runtime/dispatch.ts";
import { loadRuntimeWorkflows, openRuntime, type Runtime } from "../src/runtime/runtime.ts";
import { startScheduler } from "../src/runtime/scheduler.ts";
import { startApp } from "../src/server/app.ts";
import type { Workflow } from "../src/sdk/types.ts";

const TOKEN = "dashboard-ops-token-123";
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const FAIL_CODE = `export default defineComponent({
  async run() {
    throw new Error("dashboard boom");
  },
});`;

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

async function waitRun(id: string, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let detail: any;
  while (Date.now() < deadline) {
    detail = await call(`/api/runs/${encodeURIComponent(id)}`);
    const status = detail.body?.run?.status;
    if (status && status !== "running" && status !== "queued" && status !== "suspended") {
      return detail.body;
    }
    await sleep(40);
  }
  return detail?.body;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(40);
  }
  throw new Error("condition not met before timeout");
}

async function importWorkflow(payload: Record<string, unknown>): Promise<void> {
  const res = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200, `import failed: ${res.raw}`);
}

async function runWorkflow(name: string, payload: unknown = {}): Promise<any> {
  const res = await call(`/api/workflows/${encodeURIComponent(name)}/run`, {
    method: "POST",
    body: JSON.stringify({ payload }),
  });
  assert.equal(res.status, 202, `run failed: ${res.raw}`);
  return waitRun(res.body.runId);
}

let alertServer: Server | undefined;

beforeAll(async () => {
  prevDataDir = process.env.FLOWKIT_DATA_DIR;
  prevWorkflowsDir = process.env.FLOWKIT_WORKFLOWS;
  prevToken = process.env.FLOWKIT_TOKEN;

  root = mkdtempSync(join(tmpdir(), "flowkit-dashboard-ops-"));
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
  alertServer?.close();
});

/* ------------------------------------------------------------ 1. dashboard */

test("GET /api/dashboard aggregates KPIs, daily buckets, unhealthy list, crons and recent failures", async () => {
  await importWorkflow({
    name: "dash-ok",
    displayName: "Dashboard OK",
    triggers: [{ type: "manual" }],
    steps: [
      {
        name: "ok",
        language: "node",
        code: "export default defineComponent({ async run() { return { ok: true }; } });",
      },
    ],
  });
  await importWorkflow({
    name: "dash-fail",
    displayName: "Dashboard Fail",
    triggers: [{ type: "manual" }],
    steps: [{ name: "boom", language: "node", code: FAIL_CODE }],
  });
  await importWorkflow({
    name: "dash-cron",
    displayName: "Dashboard Cron",
    triggers: [{ type: "cron", schedule: "0 9 * * *", timezone: "UTC" }],
    steps: [{ name: "noop", language: "bash", code: "echo cron" }],
  });

  const okRun = await runWorkflow("dash-ok");
  assert.equal(okRun.run.status, "succeeded");
  const failRun = await runWorkflow("dash-fail");
  assert.equal(failRun.run.status, "failed");
  assert.match(failRun.run.error, /dashboard boom/);

  const res = await call("/api/dashboard?days=7");
  assert.equal(res.status, 200);
  assert.equal(res.body.days, 7);
  const summary = res.body.summary;
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.timedOut, 0);
  assert.equal(summary.runs, 2);
  assert.equal(typeof summary.exited, "number");
  assert.equal(typeof summary.running, "number");
  assert.equal(typeof summary.queued, "number");
  assert.equal(typeof summary.suspended, "number");
  assert.ok(summary.totalWorkflows >= 3);
  assert.ok(summary.activeWorkflows >= 3);
  assert.equal(summary.totalWorkflows, summary.activeWorkflows + summary.pausedWorkflows);
  assert.equal(typeof summary.dbSizeBytes, "number");
  const denom = summary.succeeded + summary.failed + summary.timedOut;
  assert.equal(summary.successRate, Math.round((summary.succeeded / denom) * 1000) / 10);
  assert.equal(summary.successRate, 50);

  assert.ok(Array.isArray(res.body.daily));
  assert.equal(res.body.daily.length, 7);
  const today = new Date().toISOString().slice(0, 10);
  const todayBucket = res.body.daily.find((row: any) => row.date === today);
  assert.ok(todayBucket, "today bucket must exist");
  assert.equal(todayBucket.succeeded, 1);
  assert.equal(todayBucket.failed, 1);
  assert.equal(typeof todayBucket.exited, "number");
  assert.equal(typeof todayBucket.timedOut, "number");
  assert.equal(typeof todayBucket.cancelled, "number");
  assert.deepEqual(
    res.body.daily.map((row: any) => row.date).sort(),
    [...res.body.daily.map((row: any) => row.date)].sort(),
    "daily rows are defined"
  );

  assert.ok(Array.isArray(res.body.unhealthy));
  const unhealthy = res.body.unhealthy.find((row: any) => row.workflow === "dash-fail");
  assert.ok(unhealthy, "dash-fail must be listed as unhealthy");
  assert.equal(unhealthy.displayName, "Dashboard Fail");
  assert.equal(unhealthy.runs, 1);
  assert.equal(unhealthy.failures, 1);
  assert.match(unhealthy.lastError, /dashboard boom/);
  assert.ok(unhealthy.lastFailedAt);
  assert.equal(
    res.body.unhealthy.some((row: any) => row.workflow === "dash-ok"),
    false
  );

  assert.ok(Array.isArray(res.body.upcomingCrons));
  const cron = res.body.upcomingCrons.find((row: any) => row.workflow === "dash-cron");
  assert.ok(cron, "active cron must appear in upcomingCrons");
  assert.equal(cron.schedule, "0 9 * * *");
  assert.equal(cron.timezone, "UTC");
  assert.equal(cron.displayName, "Dashboard Cron");
  assert.ok(!Number.isNaN(Date.parse(cron.nextRunAt)));
  assert.ok(res.body.upcomingCrons.length <= 8);
  for (let i = 1; i < res.body.upcomingCrons.length; i += 1) {
    assert.ok(res.body.upcomingCrons[i - 1].nextRunAt <= res.body.upcomingCrons[i].nextRunAt);
  }

  assert.ok(Array.isArray(res.body.recentFailures));
  const recent = res.body.recentFailures.find((row: any) => row.id === failRun.run.id);
  assert.ok(recent, "failed run must appear in recentFailures");
  assert.equal(recent.workflow, "dash-fail");
  assert.equal(recent.displayName, "Dashboard Fail");
  assert.equal(recent.status, "failed");
  assert.match(recent.error, /dashboard boom/);
  assert.ok(recent.startedAt);
  assert.equal(typeof recent.durationMs, "number");
  assert.ok(res.body.recentFailures.length <= 5);

  // Window validation and sizes.
  for (const days of [1, 14, 30]) {
    const sized = await call(`/api/dashboard?days=${days}`);
    assert.equal(sized.status, 200);
    assert.equal(sized.body.days, days);
    assert.equal(sized.body.daily.length, days);
  }
  for (const bad of ["5", "0", "-1", "abc", "1.5"]) {
    const invalid = await call(`/api/dashboard?days=${bad}`);
    assert.equal(invalid.status, 400, `days=${bad} must be rejected`);
    assert.equal(invalid.body.error, "days must be 1, 7, 14 or 30");
  }

  // Workflow list carries health7d.
  const workflows = await call("/api/workflows");
  assert.equal(workflows.status, 200);
  const failView = workflows.body.find((wf: any) => wf.name === "dash-fail");
  const okView = workflows.body.find((wf: any) => wf.name === "dash-ok");
  assert.deepEqual(failView.health7d, { runs: 1, failures: 1 });
  assert.deepEqual(okView.health7d, { runs: 1, failures: 0 });
});

test("Dashboard hides recovered workflow failures and supports dismissing recent failures", async () => {
  await importWorkflow({
    name: "dash-recover",
    displayName: "Dashboard Recover",
    triggers: [{ type: "manual" }],
    steps: [
      {
        name: "maybe",
        language: "node",
        code: 'export default defineComponent({ async run({ steps }) { if (steps.trigger.event?.fail) throw new Error("temporary failure"); return { ok: true }; } });',
      },
    ],
  });

  // 1. Fail first -> appears in both unhealthy and recentFailures.
  const firstFail = await runWorkflow("dash-recover", { fail: true });
  assert.equal(firstFail.run.status, "failed");
  const afterFail = await call("/api/dashboard?days=7");
  assert.equal(afterFail.status, 200);
  assert.ok(afterFail.body.unhealthy.some((row: any) => row.workflow === "dash-recover"));
  assert.ok(afterFail.body.recentFailures.some((row: any) => row.id === firstFail.run.id));

  // 2. Subsequent successful run -> disappears from both unhealthy and recentFailures.
  const recovered = await runWorkflow("dash-recover", { fail: false });
  assert.equal(recovered.run.status, "succeeded");
  const afterRecover = await call("/api/dashboard?days=7");
  assert.equal(afterRecover.status, 200);
  assert.equal(
    afterRecover.body.unhealthy.some((row: any) => row.workflow === "dash-recover"),
    false,
    "recovered workflow must not appear in unhealthy"
  );
  assert.equal(
    afterRecover.body.recentFailures.some((row: any) => row.workflow === "dash-recover"),
    false,
    "recovered workflow's prior failure must not appear in recentFailures"
  );
  const wfAfterRecover = await call("/api/workflows");
  const recoverView = wfAfterRecover.body.find((wf: any) => wf.name === "dash-recover");
  assert.equal(recoverView.health7d.failures, 0, "workflows list health7d must clear after recovery");

  // 3. Fail again, then dismiss manually -> disappears from recentFailures, unhealthy and health7d.
  const secondFail = await runWorkflow("dash-recover", { fail: true });
  assert.equal(secondFail.run.status, "failed");
  const beforeDismiss = await call("/api/dashboard?days=7");
  assert.ok(beforeDismiss.body.recentFailures.some((row: any) => row.id === secondFail.run.id));
  assert.ok(beforeDismiss.body.unhealthy.some((row: any) => row.workflow === "dash-recover"));

  const dismissed = await call(`/api/runs/${encodeURIComponent(secondFail.run.id)}/dismiss`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(dismissed.status, 200, dismissed.raw);
  assert.equal(dismissed.body.ok, true);

  const afterDismiss = await call("/api/dashboard?days=7");
  assert.equal(
    afterDismiss.body.recentFailures.some((row: any) => row.id === secondFail.run.id),
    false,
    "dismissed failure must not appear in recentFailures"
  );
  assert.equal(
    afterDismiss.body.unhealthy.some((row: any) => row.workflow === "dash-recover"),
    false,
    "workflow with all unresolved failures dismissed must not appear in unhealthy"
  );
  const wfAfterDismiss = await call("/api/workflows");
  const dismissedView = wfAfterDismiss.body.find((wf: any) => wf.name === "dash-recover");
  assert.equal(dismissedView.health7d.failures, 0, "workflows list health7d must clear after dismiss");
});

/* --------------------------------------------------------- 2. alert overrides */

test("muteAlerts silences alerts, errorWebhook overrides global, and bundles never leak alert URLs", async () => {
  const hits: Array<{ path: string; body: string }> = [];
  alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      hits.push({ path: req.url ?? "", body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolveListen) => alertServer!.listen(0, "127.0.0.1", resolveListen));
  const address = alertServer.address();
  if (!address || typeof address !== "object") throw new Error("alert server did not bind");
  const receiver = `http://127.0.0.1:${address.port}`;
  const globalUrl = `${receiver}/global`;
  const overrideUrl = `${receiver}/override`;

  const settings = await call("/api/settings", {
    method: "PUT",
    body: JSON.stringify({ error_webhook: globalUrl, alert_after_failures: 1, error_event: "alert_evt" }),
  });
  assert.equal(settings.status, 200);

  try {
    await importWorkflow({
      name: "alert-muted",
      triggers: [{ type: "manual" }],
      muteAlerts: true,
      steps: [{ name: "boom", language: "node", code: FAIL_CODE }],
    });
    await importWorkflow({
      name: "alert-override",
      triggers: [{ type: "manual" }],
      errorWebhook: overrideUrl,
      steps: [{ name: "boom", language: "node", code: FAIL_CODE }],
    });
    await importWorkflow({
      name: "alert-global",
      triggers: [{ type: "manual" }],
      steps: [{ name: "boom", language: "node", code: FAIL_CODE }],
    });
    await importWorkflow({
      name: "alert-listener",
      triggers: [{ type: "event", name: "alert_evt" }],
      steps: [{ name: "capture", language: "bash", code: "echo alert-event-captured" }],
    });

    const mutedRun = await runWorkflow("alert-muted");
    assert.equal(mutedRun.run.status, "failed");
    await sleep(350);
    assert.equal(hits.length, 0, "muteAlerts workflow must not call any alert webhook");
    assert.equal(
      runtime.store.listRuns("alert-listener", 10).length,
      0,
      "muteAlerts workflow must not emit error_event alerts"
    );

    const overrideRun = await runWorkflow("alert-override");
    assert.equal(overrideRun.run.status, "failed");
    await waitFor(() => hits.some((hit) => hit.path === "/override"));
    await waitFor(() => runtime.store.listRuns("alert-listener", 10).length >= 1);
    assert.equal(
      hits.some((hit) => hit.path === "/global" && hit.body.includes("alert-override")),
      false,
      "override workflow must not fall back to the global webhook"
    );
    assert.equal(hits.filter((hit) => hit.path === "/override").length, 1);

    const globalRun = await runWorkflow("alert-global");
    assert.equal(globalRun.run.status, "failed");
    await waitFor(() => hits.some((hit) => hit.path === "/global"));
    assert.equal(hits.filter((hit) => hit.path === "/global").length, 1);
    assert.ok(hits.find((hit) => hit.path === "/global")!.body.includes("alert-global"));

    // Workflow view exposes muteAlerts/errorWebhook for the settings dialog.
    const overrideView = await call("/api/workflows/alert-override");
    assert.equal(overrideView.status, 200);
    assert.equal(overrideView.body.errorWebhook, overrideUrl);
    assert.equal(overrideView.body.muteAlerts, false);
    const mutedView = await call("/api/workflows/alert-muted");
    assert.equal(mutedView.body.muteAlerts, true);

    // PATCH validation for errorWebhook.
    const badPatch = await call("/api/workflows/alert-muted", {
      method: "PATCH",
      body: JSON.stringify({ errorWebhook: "ftp://not-allowed" }),
    });
    assert.equal(badPatch.status, 400);
    const badType = await call("/api/workflows/alert-muted", {
      method: "PATCH",
      body: JSON.stringify({ muteAlerts: "yes" }),
    });
    assert.equal(badType.status, 400);
    const cleared = await call("/api/workflows/alert-muted", {
      method: "PATCH",
      body: JSON.stringify({ errorWebhook: overrideUrl, muteAlerts: true }),
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.errorWebhook, overrideUrl);
    assert.equal(cleared.body.muteAlerts, true);
    const reset = await call("/api/workflows/alert-muted", {
      method: "PATCH",
      body: JSON.stringify({ errorWebhook: null }),
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.errorWebhook, null);

    // Bundle export keeps muteAlerts but never exports errorWebhook.
    const bundle = await call(
      `/api/workflows/bundle?names=${encodeURIComponent("alert-muted,alert-override")}`
    );
    assert.equal(bundle.status, 200);
    const exported = bundle.body.workflows.find((wf: any) => wf.name === "alert-override");
    assert.ok(exported);
    assert.equal("errorWebhook" in exported, false);
    assert.equal(exported.muteAlerts, false);
    assert.equal(bundle.raw.includes(overrideUrl), false, "bundle must not leak the override URL");
    assert.equal(bundle.raw.includes("/override"), false);
    const mutedExport = bundle.body.workflows.find((wf: any) => wf.name === "alert-muted");
    assert.equal(mutedExport.muteAlerts, true);

    const exportedTs = await call("/api/workflows/alert-override/export");
    assert.equal(exportedTs.status, 200);
    assert.equal(String(exportedTs.raw).includes(overrideUrl), false);
    assert.equal(String(exportedTs.raw).includes("/override"), false);
  } finally {
    await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ error_webhook: "", alert_after_failures: 1, error_event: "" }),
    });
    await new Promise<void>((resolveClose) => alertServer!.close(() => resolveClose()));
    alertServer = undefined;
  }
});

test("alert metadata survives disk seeding, TypeScript import, sync, and TS export round-trip", async () => {
  const sdkPath = resolve(process.cwd(), "src/sdk/index.ts");
  const source = (name: string, url: string) => `import { defineWorkflow } from ${JSON.stringify(sdkPath)};

export default defineWorkflow(${JSON.stringify(
    {
      name,
      triggers: [{ type: "manual" }],
      muteAlerts: true,
      errorWebhook: url,
      steps: [{ name: "noop", language: "bash", code: "echo ok" }],
    },
    null,
    2
  )});
`;

  writeFileSync(join(workflowsDir, "meta-disk.ts"), source("meta-disk", "https://hooks.example.test/disk"), "utf8");
  await loadRuntimeWorkflows(runtime);
  const seeded = runtime.store.getWorkflowMeta("meta-disk");
  assert.equal(seeded?.muteAlerts, true);
  assert.equal(seeded?.errorWebhook, "https://hooks.example.test/disk");
  const seededDisk = runtime.workflows.find((wf) => wf.name === "meta-disk");
  assert.equal(seededDisk?.errorWebhook, "https://hooks.example.test/disk");

  const importedRes = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({
      filename: "meta-import.ts",
      content: source("meta-import", "https://hooks.example.test/import"),
    }),
  });
  assert.equal(importedRes.status, 200, importedRes.raw);
  const importedView = await call("/api/workflows/meta-import");
  assert.equal(importedView.body.muteAlerts, true);
  assert.equal(importedView.body.errorWebhook, "https://hooks.example.test/import");

  writeFileSync(join(workflowsDir, "meta-sync.ts"), source("meta-sync", "https://hooks.example.test/sync-old"), "utf8");
  await loadRuntimeWorkflows(runtime);
  // Replace the source file under a new basename so the module cache picks up the edit.
  renameSync(join(workflowsDir, "meta-sync.ts"), join(workflowsDir, "meta-sync-v2.ts"));
  writeFileSync(join(workflowsDir, "meta-sync-v2.ts"), source("meta-sync", "https://hooks.example.test/sync-new"), "utf8");
  const syncRes = await call("/api/workflows/meta-sync/sync", { method: "POST", body: "{}" });
  assert.equal(syncRes.status, 200, syncRes.raw);
  assert.equal(syncRes.body.muteAlerts, true);
  assert.equal(syncRes.body.errorWebhook, "https://hooks.example.test/sync-new");

  // Exported TypeScript keeps muteAlerts, omits the webhook URL, and re-imports cleanly.
  const exported = await call("/api/workflows/meta-disk/export");
  assert.equal(exported.status, 200);
  const exportedText = String(exported.raw);
  assert.ok(exportedText.includes("muteAlerts"));
  assert.equal(exportedText.includes("hooks.example.test"), false);
  const roundtripSource = exportedText.replace(/"name":\s*"meta-disk"/, '"name": "meta-roundtrip"');
  const roundtripRes = await call("/api/workflows/import", {
    method: "POST",
    body: JSON.stringify({ filename: "meta-roundtrip.ts", content: roundtripSource }),
  });
  assert.equal(roundtripRes.status, 200, roundtripRes.raw);
  const roundtripView = await call("/api/workflows/meta-roundtrip");
  assert.equal(roundtripView.body.muteAlerts, true);
  assert.equal(roundtripView.body.errorWebhook, null);
});

/* ------------------------------------------------------- 3. secret usage map */

test("GET /api/secrets/usage statically detects secret references without returning values", async () => {
  const secretKeys = [
    "UI_SEC",
    "PD_SEC",
    "ENV_DOT",
    "ENV_BRACKET",
    "PY_BRACKET",
    "PY_ENV_GET",
    "PY_GETENV",
    "ENV_IN_ENV",
    "TRIG_SEC",
    "UNUSED_KEY",
  ];
  for (const key of secretKeys) {
    const put = await call("/api/secrets", {
      method: "PUT",
      body: JSON.stringify({ name: key, value: `secret-value-${key}`, isSecret: true }),
    });
    assert.equal(put.status, 200, `failed to store ${key}`);
  }

  await importWorkflow({
    name: "usage-probe",
    displayName: "Usage Probe",
    triggers: [
      { type: "manual" },
      { type: "webhook", path: "/hooks/usage-probe", secret: "TRIG_SEC" },
    ],
    steps: [
      {
        name: "main",
        language: "node",
        env: { ENV_IN_ENV: "prefix-{{secrets.ENV_IN_ENV}}" },
        code: `export default defineComponent({
  async run({ $ }) {
    const a = "{{secrets.UI_SEC}}";
    const b = $.secret("PD_SEC");
    const c = pd.secret("PD_SEC");
    const d = process.env.ENV_DOT;
    const e = process.env["ENV_BRACKET"];
    return { a, b, c, d, e };
  },
});`,
      },
      {
        name: "pythonStep",
        language: "python",
        code: `import os
from os import environ, getenv
a = os.environ["PY_BRACKET"]
b = os.environ.get("PY_ENV_GET")
c = os.getenv("PY_GETENV")
d = environ.get("PY_BARE_ENV_GET")
e = getenv("PY_BARE_GETENV")
print(a, b, c, d, e)
`,
      },
      {
        name: "bashStep",
        language: "bash",
        code: 'echo "$BASH_SEC" "${BASH_BRACE_SEC:-fallback}"',
      },
    ],
  });

  const res = await call("/api/secrets/usage");
  assert.equal(res.status, 200);
  const usage = res.body;
  const probe = { workflow: "usage-probe", displayName: "Usage Probe", steps: ["main"] };
  assert.deepEqual(usage.UI_SEC, [probe]);
  assert.equal(usage.PD_SEC.length, 1);
  assert.deepEqual(usage.PD_SEC[0].steps, ["main"]);
  assert.deepEqual(usage.ENV_DOT, [probe]);
  assert.deepEqual(usage.ENV_BRACKET, [probe]);
  assert.deepEqual(usage.ENV_IN_ENV, [probe]);
  assert.deepEqual(usage.PY_BRACKET, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["pythonStep"] },
  ]);
  assert.deepEqual(usage.PY_ENV_GET, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["pythonStep"] },
  ]);
  assert.deepEqual(usage.PY_GETENV, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["pythonStep"] },
  ]);
  assert.deepEqual(usage.PY_BARE_ENV_GET, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["pythonStep"] },
  ]);
  assert.deepEqual(usage.PY_BARE_GETENV, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["pythonStep"] },
  ]);
  assert.deepEqual(usage.BASH_SEC, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["bashStep"] },
  ]);
  assert.deepEqual(usage.BASH_BRACE_SEC, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["bashStep"] },
  ]);
  assert.deepEqual(usage.TRIG_SEC, [
    { workflow: "usage-probe", displayName: "Usage Probe", steps: ["trigger"] },
  ]);
  assert.equal("UNUSED_KEY" in usage, false);
  for (const key of secretKeys) {
    assert.equal(res.raw.includes(`secret-value-${key}`), false, `response leaked ${key}`);
  }
});

/* --------------------------------------------------------- 4. webhook simulator */

test("POST /api/workflows/{name}/test-webhook returns $.respond output and skips failure alerts", async () => {
  const hits: string[] = [];
  const receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      hits.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolveListen) => receiver.listen(0, "127.0.0.1", resolveListen));
  const address = receiver.address();
  if (!address || typeof address !== "object") throw new Error("receiver did not bind");
  const settings = await call("/api/settings", {
    method: "PUT",
    body: JSON.stringify({
      error_webhook: `http://127.0.0.1:${address.port}/alerts`,
      alert_after_failures: 1,
    }),
  });
  assert.equal(settings.status, 200);

  try {
    await importWorkflow({
      name: "sim-hook",
      triggers: [{ type: "webhook", path: "/hooks/sim-hook", method: "POST" }],
      steps: [
        {
          name: "sim",
          language: "node",
          code: `export default defineComponent({
  async run({ steps, $ }) {
    const ev = steps.trigger.event;
    $.log("simulating webhook");
    $.respond({
      status: 201,
      headers: { "x-sim": "yes", "content-type": "application/json" },
      body: {
        ok: true,
        hello: ev.hello,
        method: ev.method,
        path: ev.path,
        header: ev.headers["x-custom"],
        query: ev.query.source,
      },
    });
    throw new Error("simulated webhook failure");
  },
});`,
        },
      ],
    });
    await importWorkflow({
      name: "manual-only-hook",
      triggers: [{ type: "manual" }],
      steps: [{ name: "noop", language: "bash", code: "echo noop" }],
    });

    const withoutWebhook = await call("/api/workflows/manual-only-hook/test-webhook", {
      method: "POST",
      body: JSON.stringify({ method: "POST" }),
    });
    assert.equal(withoutWebhook.status, 400);
    assert.match(String(withoutWebhook.body.error), /no webhook trigger/i);

    const res = await call("/api/workflows/sim-hook/test-webhook", {
      method: "POST",
      body: JSON.stringify({
        method: "POST",
        headers: { "X-Custom": "abc" },
        query: { source: "sim" },
        body: { hello: "world" },
      }),
    });
    assert.equal(res.status, 200, res.raw);
    assert.match(res.body.runId, /^run_/);
    assert.equal(res.body.status, "failed");
    assert.match(res.body.error, /simulated webhook failure/);
    assert.equal(typeof res.body.durationMs, "number");
    assert.equal(res.body.response.status, 201);
    assert.equal(res.body.response.headers["x-sim"], "yes");
    assert.equal(res.body.response.headers["content-type"], "application/json");
    assert.deepEqual(res.body.response.body, {
      ok: true,
      hello: "world",
      method: "POST",
      path: "/hooks/sim-hook",
      header: "abc",
      query: "sim",
    });
    assert.equal(res.body.steps.length, 1);
    assert.equal(res.body.steps[0].step, "sim");
    assert.equal(res.body.steps[0].status, "failed");
    assert.ok(Array.isArray(res.body.logs));
    assert.ok(res.body.logs.some((line: any) => String(line.message).includes("simulating webhook")));

    await sleep(350);
    assert.equal(hits.length, 0, "dry-run test-webhook must not trigger failure alerts");

    // A real run of the same failing workflow does notify, proving dryRun suppressed it.
    const realRun = await runWorkflow("sim-hook");
    assert.equal(realRun.run.status, "failed");
    await waitFor(() => hits.length >= 1);
    assert.ok(hits.length >= 1);
  } finally {
    await call("/api/settings", {
      method: "PUT",
      body: JSON.stringify({ error_webhook: "", alert_after_failures: 1 }),
    });
    await new Promise<void>((resolveClose) => receiver.close(() => resolveClose()));
  }
});

/* ------------------------------------------------------- 5. poll rss + text */

test("poll supports RSS 2.0, Atom CDATA and text change detection with priming and dedupe", async () => {
  const rssItem = (id: string, title: string, description: string) =>
    `<item><guid>${id}</guid><title>${title}</title><link>https://example.com/${id}</link><pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate><description><![CDATA[${description}]]></description></item>`;
  let rssXml = `<rss version="2.0"><channel><title>Feed</title>${rssItem(
    "rss-1",
    "First Item",
    "<p>Body one</p>"
  )}</channel></rss>`;
  const atomXml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>
    <entry><id>urn:atom:1</id><title type="html"><![CDATA[Atom & Co]]></title>
      <link rel="self" href="https://example.com/atom/self"/>
      <link rel="alternate" href="https://example.com/atom/1"/>
      <updated>2026-01-01T00:00:00Z</updated>
      <summary><![CDATA[Atom summary <b>bold</b>]]></summary></entry></feed>`;
  let textBody = "Status: ok\nPrice: 10\nUpdated: 1";
  const feed = createServer((req, res) => {
    if (req.url === "/rss.xml") {
      res.writeHead(200, { "content-type": "application/rss+xml" });
      res.end(rssXml);
      return;
    }
    if (req.url === "/text") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(textBody);
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  await new Promise<void>((resolveListen) => feed.listen(0, "127.0.0.1", resolveListen));
  const address = feed.address();
  if (!address || typeof address !== "object") throw new Error("feed did not bind");
  const feedBase = `http://127.0.0.1:${address.port}`;
  const fixtureCode = `export default defineComponent({
  async run({ steps }) {
    return { item: steps.trigger.event };
  },
});`;

  const triggerPoll = async (workflow: Workflow): Promise<void> => {
    const scheduler = startScheduler({
      store: runtime.store,
      workflows: [workflow],
      log: () => undefined,
    });
    try {
      await sleep(350);
    } finally {
      scheduler.stop();
    }
  };

  try {
    // Atom parser unit checks: CDATA, entities, alternate link preference.
    const atomItems = parseRss(atomXml);
    assert.equal(atomItems.length, 1);
    assert.equal(atomItems[0].id, "urn:atom:1");
    assert.equal(atomItems[0].title, "Atom & Co");
    assert.equal(atomItems[0].link, "https://example.com/atom/1");
    assert.equal(atomItems[0].published, "2026-01-01T00:00:00Z");
    assert.equal(atomItems[0].summary, "Atom summary <b>bold</b>");
    const rssItems = parseRss(
      `<rss><channel><item><title>Tom &amp; Jerry &#169;</title><link>https://example.com/x? a=1&amp;b=2</link></item></channel></rss>`
    );
    assert.equal(rssItems.length, 1);
    assert.equal(rssItems[0].title, "Tom & Jerry ©");
    assert.equal(rssItems[0].link, "https://example.com/x? a=1&b=2");
    assert.equal(rssItems[0].id, "https://example.com/x? a=1&b=2");
    const weirdEntities = parseRss(
      `<rss><channel><item><title>Bad &#x110000; &nbsp; &#999999999999;</title></item></channel></rss>`
    );
    assert.equal(weirdEntities.length, 1);
    assert.ok(weirdEntities[0].title.includes("&#x110000;"));
    assert.ok(weirdEntities[0].title.includes("&nbsp;"));

    await importWorkflow({
      name: "poll-rss",
      triggers: [
        { type: "poll", url: `${feedBase}/rss.xml`, interval: 10, format: "rss" },
      ],
      steps: [{ name: "capture", language: "node", code: fixtureCode }],
    });
    await importWorkflow({
      name: "poll-text",
      triggers: [
        {
          type: "poll",
          url: `${feedBase}/text`,
          interval: 10,
          format: "text",
          path: "Price: ([0-9.]+)",
        },
      ],
      steps: [{ name: "capture", language: "node", code: fixtureCode }],
    });
    const rssWorkflow = runtime.workflows.find((wf) => wf.name === "poll-rss")!;
    const textWorkflow = runtime.workflows.find((wf) => wf.name === "poll-text")!;

    // RSS: first poll primes, unchanged feed does not run, new item emits once.
    await triggerPoll(rssWorkflow);
    assert.equal(runtime.store.listRuns("poll-rss", 10).length, 0, "prime must not trigger");
    await triggerPoll(rssWorkflow);
    assert.equal(runtime.store.listRuns("poll-rss", 10).length, 0, "unchanged feed must not trigger");

    rssXml = `<rss version="2.0"><channel><title>Feed</title>${rssItem(
      "rss-1",
      "First Item",
      "<p>Body one</p>"
    )}${rssItem("rss-2", "Tom &amp; Jerry", "<p>Second &lt;b&gt;</p>")}</channel></rss>`;
    await triggerPoll(rssWorkflow);
    let rssRuns: any[] = [];
    await waitFor(() => {
      rssRuns = runtime.store.listRuns("poll-rss", 10);
      return rssRuns.length >= 1;
    });
    assert.equal(rssRuns.length, 1, "only the new RSS item triggers");
    const rssDetail = await waitRun(rssRuns[0].id);
    const rssItemData = rssDetail.steps[0].data.$return_value.item;
    assert.equal(rssItemData.id, "rss-2");
    assert.equal(rssItemData.title, "Tom & Jerry");
    assert.equal(rssItemData.link, "https://example.com/rss-2");
    // CDATA keeps its content verbatim (no entity decoding inside CDATA).
    assert.equal(rssItemData.summary, "<p>Second &lt;b&gt;</p>");

    await triggerPoll(rssWorkflow);
    assert.equal(runtime.store.listRuns("poll-rss", 10).length, 1, "already-seen RSS ids stay deduped");

    // Text: prime, unchanged skip, changed content emits one event with hashes.
    await triggerPoll(textWorkflow);
    assert.equal(runtime.store.listRuns("poll-text", 10).length, 0, "text prime must not trigger");
    await triggerPoll(textWorkflow);
    assert.equal(runtime.store.listRuns("poll-text", 10).length, 0, "unchanged text must not trigger");

    textBody = "Status: ok\nPrice: 25\nUpdated: 2";
    await triggerPoll(textWorkflow);
    let textRuns: any[] = [];
    await waitFor(() => {
      textRuns = runtime.store.listRuns("poll-text", 10);
      return textRuns.length >= 1;
    });
    assert.equal(textRuns.length, 1);
    const textDetail = await waitRun(textRuns[0].id);
    const textData = textDetail.steps[0].data.$return_value.item;
    assert.equal(textData.content, "25");
    assert.match(textData.hash, /^[a-f0-9]{64}$/);
    assert.match(textData.previousHash, /^[a-f0-9]{64}$/);
    assert.notEqual(textData.hash, textData.previousHash);
    assert.equal(textData.url, `${feedBase}/text`);
    assert.ok(!Number.isNaN(Date.parse(textData.changedAt)));

    await triggerPoll(textWorkflow);
    assert.equal(runtime.store.listRuns("poll-text", 10).length, 1, "same text hash stays quiet");
  } finally {
    await new Promise<void>((resolveClose) => feed.close(() => resolveClose()));
  }
});

/* ------------------------------------------------------------- 6. MCP server */

const EXPECTED_TOOLS = [
  "create_snapshot",
  "get_dashboard",
  "get_run",
  "get_workflow",
  "list_runs",
  "list_workflows",
  "rollback_workflow",
  "run_workflow",
  "toggle_workflow",
  "upsert_workflow",
];

function parseToolContent(response: any): any {
  assert.equal(response.error, undefined, `unexpected RPC error: ${JSON.stringify(response.error)}`);
  assert.ok(Array.isArray(response.result?.content), "result.content must be an array");
  assert.equal(response.result.content[0].type, "text");
  return JSON.parse(response.result.content[0].text);
}

test("MCP stdio transport speaks JSON-RPC 2.0 and exposes the 10 tools end to end", async () => {
  const childRoot = mkdtempSync(join(tmpdir(), "flowkit-mcp-stdio-"));
  const childData = join(childRoot, "data");
  const childWorkflows = join(childRoot, "workflows");
  mkdirSync(childData, { recursive: true });
  mkdirSync(childWorkflows, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.FLOWKIT_DATA_DIR = childData;
  env.FLOWKIT_WORKFLOWS = childWorkflows;
  delete env.FLOWKIT_TOKEN;
  delete env.FLOWKIT_URL;
  // A code-first workflow for get_workflow preview parity checks.
  writeFileSync(
    join(childWorkflows, "stdio-codeonly.ts"),
    `export default {\n  name: "stdio-codeonly",\n  triggers: [{ type: "manual" }],\n  run: async ({ $ }) => {\n    $.export("ran", true);\n  },\n};\n`,
    "utf8"
  );

  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ["src/cli.ts", "mcp"], {
    cwd: process.cwd(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdoutBuffer = "";
  let stderr = "";
  const pendingLines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let index = stdoutBuffer.indexOf("\n");
    while (index !== -1) {
      const line = stdoutBuffer.slice(0, index).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line.trim()) {
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else pendingLines.push(line);
      }
      index = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const nextLine = (timeoutMs = 10_000): Promise<string> =>
    new Promise((resolveLine, rejectLine) => {
      const existing = pendingLines.shift();
      if (existing) {
        resolveLine(existing);
        return;
      }
      const timer = setTimeout(() => {
        rejectLine(new Error(`timed out waiting for MCP stdout; stderr=${stderr}`));
      }, timeoutMs);
      waiters.push((line) => {
        clearTimeout(timer);
        resolveLine(line);
      });
    });

  let nextId = 0;
  const request = async (method: string, params?: unknown): Promise<any> => {
    const id = ++nextId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const raw = await nextLine();
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`stdout line is not JSON: ${raw}`);
    }
    assert.equal(parsed.jsonrpc, "2.0");
    assert.equal(parsed.id, id, `response id mismatch for ${method}: ${raw}`);
    return parsed;
  };
  const notify = (method: string): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  };

  try {
    const init = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "dashboard-ops-test", version: "1.0.0" },
    });
    assert.equal(init.result.protocolVersion, "2024-11-05");
    assert.equal(init.result.serverInfo.name, "flowkit");
    assert.ok(init.result.capabilities.tools);
    notify("notifications/initialized");
    const ping = await request("ping");
    assert.deepEqual(ping.result, {});

    const list = await request("tools/list");
    const names = list.result.tools.map((tool: any) => tool.name).sort();
    assert.deepEqual(names, EXPECTED_TOOLS);
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.description, "string");
    }

    const codeFirstWf = parseToolContent(
      await request("tools/call", { name: "get_workflow", arguments: { name: "stdio-codeonly" } })
    );
    assert.equal(codeFirstWf.declarative, false);
    assert.equal(codeFirstWf.source, "stdio-codeonly.ts");
    assert.equal(codeFirstWf.steps.length, 1);
    assert.equal(codeFirstWf.steps[0].kind, "code");
    assert.equal(codeFirstWf.steps[0].language, "node");
    assert.equal(codeFirstWf.steps[0].editable, false);
    assert.equal(codeFirstWf.steps[0].file, "stdio-codeonly.ts");
    assert.match(codeFirstWf.steps[0].code, /stdio-codeonly/);

    const secretUrl = "https://hooks.example.test/secret-token-abc";
    const upsert = await request("tools/call", {
      name: "upsert_workflow",
      arguments: {
        name: "mcp-stdio-wf",
        displayName: "MCP Stdio Workflow",
        category: "ops",
        description: "created over stdio",
        triggers: [{ type: "manual" }],
        steps: [
          {
            name: "hello",
            language: "node",
            code: "export default defineComponent({ async run({ $, steps }) { $.log('mcp hello'); $.export('marker', 'stdio-extra'); return { ok: true, value: 7, payload: steps.trigger.event }; } });",
          },
        ],
        muteAlerts: true,
        errorWebhook: secretUrl,
      },
    });
    const upsertData = parseToolContent(upsert);
    assert.equal(upsertData.ok, true);
    assert.equal(upsertData.created, true);
    assert.equal(upsertData.name, "mcp-stdio-wf");
    assert.equal(upsertData.workflow.muteAlerts, true);
    assert.equal(upsertData.workflow.errorWebhookConfigured, true);
    assert.equal(upsertResultLeaks(upsert, secretUrl), false, "upsert must not echo errorWebhook");
    assert.equal(upsertData.workflow.steps[0].name, "hello");

    const getWf = await request("tools/call", { name: "get_workflow", arguments: { name: "mcp-stdio-wf" } });
    assert.equal(upsertResultLeaks(getWf, secretUrl), false, "get_workflow must not expose errorWebhook");
    const getWfData = parseToolContent(getWf);
    assert.equal(getWfData.name, "mcp-stdio-wf");
    assert.equal(getWfData.errorWebhookConfigured, true);
    assert.equal("errorWebhook" in getWfData, false);
    assert.equal(getWfData.steps[0].name, "hello");
    assert.match(getWfData.steps[0].code, /mcp hello/);

    const run = await request("tools/call", {
      name: "run_workflow",
      arguments: { name: "mcp-stdio-wf", wait: true, payload: { from: "stdio" } },
    });
    const runData = parseToolContent(run);
    assert.equal(runData.status, "succeeded");
    assert.match(runData.runId, /^run_/);
    assert.equal(runData.waited, true);
    assert.equal(runData.exports.hello.marker, "stdio-extra");
    assert.equal(runData.exports.hello.$return_value.ok, true);
    assert.equal(runData.exports.hello.$return_value.value, 7);
    assert.equal(runData.exports.hello.$return_value.payload.from, "stdio");

    const runDetail = await request("tools/call", {
      name: "get_run",
      arguments: { id: runData.runId },
    });
    const runDetailData = parseToolContent(runDetail);
    assert.equal(runDetailData.run.status, "succeeded");
    assert.deepEqual(runDetailData.exports, runData.exports);
    assert.equal(runDetailData.steps[0].step, "hello");
    assert.equal(runDetailData.steps[0].data.$return_value.value, 7);
    assert.equal(runDetailData.steps[0].data.$return_value.payload.from, "stdio");
    assert.ok(runDetailData.logs.some((line: any) => String(line.message).includes("mcp hello")));
    assert.equal(runDetailData.parentRun, null);
    assert.deepEqual(runDetailData.childRuns, []);

    const listed = parseToolContent(
      await request("tools/call", { name: "list_workflows", arguments: {} })
    );
    const listedWf = listed.find((wf: any) => wf.name === "mcp-stdio-wf");
    assert.ok(listedWf);
    assert.equal(listedWf.displayName, "MCP Stdio Workflow");
    assert.equal(listedWf.enabled, true);
    assert.deepEqual(listedWf.health7d, { runs: 1, failures: 0 });

    const dashboard = parseToolContent(
      await request("tools/call", { name: "get_dashboard", arguments: { days: 7 } })
    );
    assert.equal(dashboard.days, 7);
    assert.ok(dashboard.summary.totalWorkflows >= 1);
    assert.equal(dashboard.summary.succeeded, 1);
    assert.equal(dashboard.daily.length, 7);

    const runsList = parseToolContent(
      await request("tools/call", {
        name: "list_runs",
        arguments: { workflow: "mcp-stdio-wf", status: "succeeded", limit: 5 },
      })
    );
    assert.equal(runsList.total, 1);
    assert.equal(runsList.runs[0].id, runData.runId);

    const snap = parseToolContent(
      await request("tools/call", {
        name: "create_snapshot",
        arguments: { name: "mcp-stdio-wf", note: "stdio snapshot" },
      })
    );
    assert.equal(snap.ok, true);
    assert.equal(typeof snap.version, "number");

    const toggledOff = parseToolContent(
      await request("tools/call", {
        name: "toggle_workflow",
        arguments: { name: "mcp-stdio-wf", enabled: false },
      })
    );
    assert.equal(toggledOff.enabled, false);

    const rollback = parseToolContent(
      await request("tools/call", {
        name: "rollback_workflow",
        arguments: { name: "mcp-stdio-wf", version: snap.version },
      })
    );
    assert.equal(rollback.ok, true);

    // Protocol errors stay JSON-RPC errors; tool failures use isError results.
    const unknownTool = await request("tools/call", { name: "nope", arguments: {} });
    assert.equal(unknownTool.error?.code, -32602);
    const badDays = await request("tools/call", { name: "get_dashboard", arguments: { days: 5 } });
    assert.equal(badDays.error?.code, -32602);
    const toolError = await request("tools/call", {
      name: "get_workflow",
      arguments: { name: "does-not-exist" },
    });
    assert.equal(toolError.error, undefined);
    assert.equal(toolError.result.isError, true);
    assert.match(toolError.result.content[0].text, /unknown workflow/);
    const parseErrorLine = await (async () => {
      child.stdin.write("{not json\n");
      return nextLine();
    })();
    const parseError = JSON.parse(parseErrorLine);
    assert.equal(parseError.error?.code, -32700);
    assert.equal(parseError.id, null);

    assert.equal(pendingLines.length, 0, `unexpected extra stdout lines: ${pendingLines.join("\n")}`);
  } finally {
    child.stdin.end();
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveExit();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
    rmSync(childRoot, { recursive: true, force: true });
  }
});

function upsertResultLeaks(response: any, secret: string): boolean {
  return JSON.stringify(response).includes(secret);
}

test("POST /api/mcp reuses auth and supports initialize, notification 202, tools/list and tools/call", async () => {
  const init = await call("/api/mcp", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "http-test" } },
    }),
  });
  assert.equal(init.status, 200);
  assert.equal(init.body.jsonrpc, "2.0");
  assert.equal(init.body.id, 1);
  assert.equal(init.body.result.protocolVersion, "2024-11-05");
  assert.equal(init.body.result.serverInfo.name, "flowkit");

  const notified = await call("/api/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notified.status, 202);
  assert.equal(notified.raw, "");

  const noAuth = await call("/api/mcp", {
    auth: false,
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  });
  assert.equal(noAuth.status, 401);

  const badJson = await call("/api/mcp", { method: "POST", body: "{not json" });
  assert.equal(badJson.status, 400);

  const ping = await call("/api/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
  });
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.body.result, {});

  const list = await call("/api/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
  });
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.result.tools.map((tool: any) => tool.name).sort(),
    EXPECTED_TOOLS
  );

  const callTool = async (name: string, args: Record<string, unknown>, id = ++mcpHttpId) => {
    const res = await call("/api/mcp", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200, res.raw);
    return res;
  };

  const secretUrl = "https://hooks.example.test/http-mcp-token";
  const upsert = await callTool("upsert_workflow", {
    name: "mcp-http-wf",
    displayName: "MCP HTTP Workflow",
    description: "v1",
    triggers: [{ type: "manual" }],
    steps: [
      {
        name: "echo",
        language: "node",
        code: "export default defineComponent({ async run({ $, steps }) { $.export('source', 'http-mcp'); return { got: steps.trigger.event }; } });",
      },
    ],
      muteAlerts: true,
      errorWebhook: secretUrl,
    });
  const upsertData = parseToolContent(upsert.body);
  assert.equal(upsertData.created, true);
  assert.equal(upsertData.workflow.muteAlerts, true);
  assert.equal(upsertData.workflow.errorWebhookConfigured, true);
  assert.equal(upsert.raw.includes(secretUrl), false, "HTTP MCP must not echo errorWebhook");

  const getWf = await callTool("get_workflow", { name: "mcp-http-wf" });
  assert.equal(getWf.raw.includes(secretUrl), false, "HTTP MCP get_workflow must not expose errorWebhook");
  const getWfData = parseToolContent(getWf.body);
  assert.equal("errorWebhook" in getWfData, false);
  assert.equal(getWfData.errorWebhookConfigured, true);

  const run = await callTool("run_workflow", {
    name: "mcp-http-wf",
    wait: true,
    payload: { hello: "http" },
  });
  const runData = parseToolContent(run.body);
  assert.equal(runData.status, "succeeded");
  assert.equal(runData.exports.echo.source, "http-mcp");
  assert.equal(runData.exports.echo.$return_value.got.hello, "http");
  const detail = await callTool("get_run", { id: runData.runId });
  const detailData = parseToolContent(detail.body);
  assert.equal(detailData.run.status, "succeeded");
  assert.deepEqual(detailData.exports, runData.exports);
  assert.equal(detailData.steps[0].data.$return_value.got.hello, "http");
  assert.ok(Array.isArray(detailData.logs));
  assert.equal(detailData.parentRun, null);
  assert.deepEqual(detailData.childRuns, []);

  // The REST run detail exposes the same exports, with a step-map fallback for older rows.
  const restDetail = await call(`/api/runs/${runData.runId}`);
  assert.deepEqual(restDetail.body.exports, runData.exports);
  runtime.store.db.query("DELETE FROM run_custom_exports WHERE run_id = ?").run(runData.runId);
  const legacyDetail = await call(`/api/runs/${runData.runId}`);
  assert.equal(legacyDetail.body.exports.echo.source, "http-mcp");
  assert.equal(legacyDetail.body.exports.echo.$return_value.got.hello, "http");
  assert.equal("echo" in legacyDetail.body.exports, true);

  const listRuns = parseToolContent(
    (await callTool("list_runs", { workflow: "mcp-http-wf", limit: 10 })).body
  );
  assert.equal(listRuns.total, 1);
  assert.equal(listRuns.runs[0].id, runData.runId);

  const listWf = parseToolContent((await callTool("list_workflows", {})).body);
  const httpWf = listWf.find((wf: any) => wf.name === "mcp-http-wf");
  assert.ok(httpWf);
  assert.deepEqual(httpWf.health7d, { runs: 1, failures: 0 });

  const dashboard = parseToolContent((await callTool("get_dashboard", { days: 14 })).body);
  assert.equal(dashboard.days, 14);
  assert.equal(dashboard.daily.length, 14);

  const off = parseToolContent((await callTool("toggle_workflow", { name: "mcp-http-wf", enabled: false })).body);
  assert.equal(off.enabled, false);
  const on = parseToolContent((await callTool("toggle_workflow", { name: "mcp-http-wf", enabled: true })).body);
  assert.equal(on.enabled, true);

  const snapshot = parseToolContent(
    (await callTool("create_snapshot", { name: "mcp-http-wf", note: "http snap" })).body
  );
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.version, 1);

  // Update via upsert keeps steps when omitted and bumps description; rollback restores v1.
  const updated = parseToolContent(
    (await callTool("upsert_workflow", { name: "mcp-http-wf", description: "v2" })).body
  );
  assert.equal(updated.created, false);
  assert.equal(updated.workflow.description, "v2");
  assert.equal(updated.workflow.steps[0].name, "echo");
  const rolledBack = parseToolContent(
    (await callTool("rollback_workflow", { name: "mcp-http-wf", version: 1 })).body
  );
  assert.equal(rolledBack.ok, true);
  const afterRollback = parseToolContent((await callTool("get_workflow", { name: "mcp-http-wf" })).body);
  assert.equal(afterRollback.description, "v1");
  assert.equal(afterRollback.activeVersion, 1);

  const unknownTool = await callTool("no_such_tool", {});
  assert.equal(unknownTool.body.error?.code, -32602);
  const missingRun = await callTool("get_run", { id: "run_missing" });
  assert.equal(missingRun.body.error, undefined);
  assert.equal(missingRun.body.result.isError, true);
  const unknownWorkflow = await callTool("get_workflow", { name: "missing-wf" });
  assert.equal(unknownWorkflow.body.result.isError, true);

  const missingJsonrpc = await call("/api/mcp", {
    method: "POST",
    body: JSON.stringify({ id: ++mcpHttpId, method: "ping" }),
  });
  assert.equal(missingJsonrpc.status, 200);
  assert.equal(missingJsonrpc.body.error?.code, -32600);

  const nullId = await call("/api/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
  });
  assert.equal(nullId.status, 200);
  assert.equal(nullId.body.id, null);
  assert.deepEqual(nullId.body.result, {});

  const badArgs = await call("/api/mcp", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++mcpHttpId,
      method: "tools/call",
      params: { name: "list_workflows", arguments: [] },
    }),
  });
  assert.equal(badArgs.status, 200);
  assert.equal(badArgs.body.error?.code, -32602);

  const emptyBatch = await call("/api/mcp", { method: "POST", body: "[]" });
  assert.equal(emptyBatch.status, 200);
  assert.equal(emptyBatch.body.error?.code, -32600);
});

test("remote MCP mode proxies REST and keeps upsert atomic, payloads intact, and secrets hidden", async () => {
  const remoteData = join(root, "remote-mcp-data");
  mkdirSync(remoteData, { recursive: true });
  await importWorkflow({
    name: "mcp-wait-suspend",
    triggers: [{ type: "manual" }],
    steps: [
      {
        name: "prepare",
        language: "node",
        code: "export default defineComponent({ async run() { return { ready: true }; } });",
      },
      { name: "pause", kind: "delay", delayMs: 6000 },
    ],
  });
  writeFileSync(
    join(workflowsDir, "remote-codeonly.ts"),
    `export default {\n  name: "remote-codeonly",\n  triggers: [{ type: "manual" }],\n  run: async ({ $ }) => {\n    $.export("ran", true);\n  },\n};\n`,
    "utf8"
  );
  await loadRuntimeWorkflows(runtime);
  const env: NodeJS.ProcessEnv = { ...process.env };
  env.FLOWKIT_DATA_DIR = remoteData;
  env.FLOWKIT_WORKFLOWS = join(root, "remote-mcp-workflows");
  env.FLOWKIT_URL = base;
  env.FLOWKIT_TOKEN = TOKEN;
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ["src/cli.ts", "mcp"], {
    cwd: process.cwd(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdoutBuffer = "";
  let stderr = "";
  const pendingLines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let index = stdoutBuffer.indexOf("\n");
    while (index !== -1) {
      const line = stdoutBuffer.slice(0, index).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line.trim()) {
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else pendingLines.push(line);
      }
      index = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const nextLine = (timeoutMs = 15_000): Promise<string> =>
    new Promise((resolveLine, rejectLine) => {
      const existing = pendingLines.shift();
      if (existing) {
        resolveLine(existing);
        return;
      }
      const timer = setTimeout(() => {
        rejectLine(new Error(`timed out waiting for remote MCP stdout; stderr=${stderr}`));
      }, timeoutMs);
      waiters.push((line) => {
        clearTimeout(timer);
        resolveLine(line);
      });
    });
  let nextId = 0;
  const rpc = async (method: string, params?: unknown): Promise<any> => {
    const id = ++nextId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const raw = await nextLine();
    const parsed = JSON.parse(raw);
    assert.equal(parsed.id, id, `response id mismatch for ${method}: ${raw}`);
    return parsed;
  };
  const callRemoteTool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const response = await rpc("tools/call", { name, arguments: args });
    assert.ok(response.result, `tool ${name} failed: ${JSON.stringify(response)}`);
    return response;
  };

  try {
    const init = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "remote-test" },
    });
    assert.equal(init.result.protocolVersion, "2024-11-05");

    // Local and remote MCP must return identical get_workflow payloads, including
    // the read-only source preview for code-first workflows.
    const localBackend = createLocalMcpBackend(runtime, {
      reload: async () => {
        await loadRuntimeWorkflows(runtime);
      },
    });
    const codeFirstLocal = JSON.parse(JSON.stringify(await localBackend.getWorkflow("remote-codeonly")));
    const codeFirstRemote = parseToolContent(
      await callRemoteTool("get_workflow", { name: "remote-codeonly" })
    );

    // Suspended runs are terminal for wait results: duration and exports must match local mode.
    const localSuspend = (await localBackend.runWorkflow({
      name: "mcp-wait-suspend",
      wait: true,
    })) as any;
    assert.equal(localSuspend.status, "suspended");
    assert.equal(typeof localSuspend.durationMs, "number");
    const remoteSuspend = parseToolContent(
      await callRemoteTool("run_workflow", { name: "mcp-wait-suspend", wait: true })
    );
    assert.equal(remoteSuspend.status, "suspended");
    assert.equal(typeof remoteSuspend.durationMs, "number");
    assert.equal(remoteSuspend.error, null);
    assert.deepEqual(remoteSuspend.exports, localSuspend.exports);
    assert.equal(remoteSuspend.exports.prepare.$return_value.ready, true);
    const suspendDetail = await call(`/api/runs/${remoteSuspend.runId}`);
    assert.equal(suspendDetail.body.run.duration_ms, remoteSuspend.durationMs);
    assert.equal(codeFirstRemote.declarative, false);
    assert.equal(codeFirstRemote.steps.length, 1);
    assert.equal(codeFirstRemote.steps[0].kind, "code");
    assert.equal(codeFirstRemote.steps[0].language, "node");
    assert.equal(codeFirstRemote.steps[0].editable, false);
    assert.equal(codeFirstRemote.steps[0].file, "remote-codeonly.ts");
    assert.match(codeFirstRemote.steps[0].code, /remote-codeonly/);
    assert.deepEqual(codeFirstRemote, codeFirstLocal);

    const listed = await callRemoteTool("list_workflows", {});
    const listedData = parseToolContent(listed);
    const httpWf = listedData.find((wf: any) => wf.name === "mcp-http-wf");
    assert.ok(httpWf);
    assert.deepEqual(httpWf.health7d, { runs: 1, failures: 0 });
    assert.equal(listed.result.content[0].text.includes("hooks.example.test"), false);

    const invalid = await callRemoteTool("upsert_workflow", {
      name: "mcp-remote-invalid",
      triggers: [{ type: "manual" }],
      steps: [{ name: "noop", language: "bash", code: "echo ok" }],
      errorWebhook: "ftp://bad.example.test/hook",
    });
    assert.equal(invalid.result.isError, true);
    const afterInvalid = await call("/api/workflows/mcp-remote-invalid");
    assert.equal(afterInvalid.status, 404, "failed remote upsert must not leave a partial workflow");

    const remoteSecret = "https://hooks.example.test/remote-hidden";
    const upsert = await callRemoteTool("upsert_workflow", {
      name: "mcp-remote-wf",
      triggers: [{ type: "manual" }],
      steps: [
        {
          name: "echo",
          language: "node",
          code: "export default defineComponent({ async run({ $, steps }) { $.export('remoteFlag', true); return { got: steps.trigger.event }; } });",
        },
      ],
      muteAlerts: true,
      errorWebhook: remoteSecret,
    });
    const upsertData = parseToolContent(upsert);
    assert.equal(upsertData.created, true);
    assert.equal(upsertData.workflow.muteAlerts, true);
    assert.equal(upsertData.workflow.errorWebhookConfigured, true);
    assert.equal(upsert.result.content[0].text.includes(remoteSecret), false);

    const run = await callRemoteTool("run_workflow", {
      name: "mcp-remote-wf",
      wait: true,
      payload: "hello-remote",
    });
    const runData = parseToolContent(run);
    assert.equal(runData.status, "succeeded");
    assert.equal(runData.exports.echo.remoteFlag, true);
    assert.equal(runData.exports.echo.$return_value.got, "hello-remote");
    const detail = await callRemoteTool("get_run", { id: runData.runId });
    const detailData = parseToolContent(detail);
    assert.deepEqual(detailData.exports, runData.exports);
    assert.equal(detailData.steps[0].data.$return_value.got, "hello-remote");

    const got = await callRemoteTool("get_workflow", { name: "mcp-remote-wf" });
    assert.equal(got.result.content[0].text.includes(remoteSecret), false);
    assert.equal(parseToolContent(got).errorWebhookConfigured, true);
    const remoteWfLocal = JSON.parse(JSON.stringify(await localBackend.getWorkflow("mcp-remote-wf")));
    assert.deepEqual(parseToolContent(got), remoteWfLocal);

    const codeFirstRun = parseToolContent(
      await callRemoteTool("run_workflow", { name: "remote-codeonly", wait: true })
    );
    assert.equal(codeFirstRun.status, "succeeded");
    assert.deepEqual(codeFirstRun.exports, { ran: true });
  } finally {
    child.kill();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveExit();
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveExit();
      }, 2_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
    // Let the server observe the closed client sockets before afterAll closes it.
    await sleep(100);
  }
});

let mcpHttpId = 10;
