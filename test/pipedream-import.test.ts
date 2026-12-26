import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "bun:test";
import { convertPipedreamWorkflow, isPipedreamWorkflow } from "../src/runtime/pipedream-import.ts";
import { loadRuntimeWorkflows, openRuntime } from "../src/runtime/runtime.ts";
import { startApp } from "../src/server/app.ts";

function runCliAsync(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["src/cli.ts", ...args], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("isPipedreamWorkflow distinguishes Pipedream exports from native flowkit JSON and bundles", () => {
  assert.equal(
    isPipedreamWorkflow({
      schema: "workflow.json/2026.01",
      name: "My Pipedream Flow",
      triggers: [{ type: "http" }],
      steps: [],
    }),
    true
  );
  assert.equal(
    isPipedreamWorkflow({
      name: "legacy-pd",
      triggers: [{ type: "timer", cron: "0 9 * * *" }],
      steps: [{ namespace: "code", runtime: "nodejs20.x", code: "export default defineComponent({ async run() {} })" }],
    }),
    true
  );
  assert.equal(
    isPipedreamWorkflow({
      format: "flowkit-bundle",
      version: 1,
      workflows: [],
    }),
    false
  );
  assert.equal(
    isPipedreamWorkflow({
      name: "native-flowkit",
      triggers: [{ type: "cron", schedule: "0 9 * * *" }],
      steps: [{ name: "step_1", kind: "code", language: "node", code: "export default defineComponent({ async run() {} })" }],
    }),
    false
  );
});

test("convertPipedreamWorkflow maps triggers, code/http/delay/filter steps, and flags OAuth actions & redacted props", () => {
  const result = convertPipedreamWorkflow({
    schema: "workflow.json/2026.01",
    name: "Sync Leads to Sheets",
    description: "Pipedream export test",
    settings: { timeout_ms: 45_000, auto_retry: true },
    triggers: [
      { type: "http", method: "POST", response_type: "custom" },
      { type: "timer", interval_seconds: 900, timezone: "UTC" },
      { type: "source", component: "rss-new-item-in-feed", props: { url: "https://example.com/feed.xml" } },
      { type: "source", component: "gmail-new-email-received", props: { gmail: { authProvisionId: "apn_123" } } },
    ],
    steps: [
      {
        namespace: "parse_python",
        runtime: "python3.12",
        code: 'def handler(pd):\n  return {"ok": True}\n',
      },
      {
        namespace: "call_api",
        component: "http-custom-request",
        props: {
          httpRequest: {
            method: "POST",
            url: "https://api.example.com/hook",
            headers: [{ name: "x-test", value: "1" }],
            auth: "<redacted>",
            body: '{"hello":"world"}',
          },
        },
      },
      {
        namespace: "wait_a_bit",
        component: "delay-delay-workflow",
        props: { duration: 10, unit: "seconds" },
      },
      {
        namespace: "only_paid",
        type: "filter",
        props: { condition: "steps.parse_python.$return_value.ok === true" },
      },
      {
        namespace: "add_row",
        component: "google_sheets-add-single-row",
        props: { sheetId: "sheet_1", api_key: "<redacted>" },
      },
    ],
  });

  const wf = result.workflow;
  assert.equal(wf.name, "sync-leads-to-sheets");
  assert.equal(wf.displayName, "Sync Leads to Sheets");
  assert.equal(wf.category, "Pipedream");
  assert.equal(wf.timeoutMs, 45_000);
  assert.equal(wf.retries, 2);
  assert.equal(wf.syncResponse, true);
  assert.equal(wf.enabled, false, "must stay paused when warnings exist");

  assert.equal(wf.triggers.length, 3);
  assert.deepEqual(wf.triggers[0], { type: "webhook", path: "/hooks/sync-leads-to-sheets", method: "POST" });
  assert.deepEqual(wf.triggers[1], { type: "cron", schedule: "*/15 * * * *", timezone: "UTC" });
  assert.deepEqual(wf.triggers[2], { type: "poll", url: "https://example.com/feed.xml", interval: 300, format: "rss" });

  assert.equal(wf.steps.length, 5);
  assert.equal(wf.steps[0].language, "python");
  assert.equal(wf.steps[1].kind, "http");
  assert.equal(wf.steps[2].kind, "delay");
  assert.equal(wf.steps[2].delayMs, 10_000);
  assert.equal(wf.steps[3].kind, "filter");
  assert.equal(wf.steps[3].condition, "steps.parse_python.$return_value.ok === true");
  assert.equal(wf.steps[4].kind, "code");
  assert.match(wf.steps[4].code ?? "", /google_sheets-add-single-row/);

  assert.ok(result.warnings.some((w) => w.includes("gmail-new-email-received")));
  assert.ok(result.warnings.some((w) => w.includes("google_sheets-add-single-row")));
  assert.ok(result.warnings.some((w) => w.includes("redacted")));
});

test("convertPipedreamWorkflow handles real workflow.json/2026.01 CodeCell uses.code, lang, and http-custom-request shapes", () => {
  const pyResult = convertPipedreamWorkflow({
    schema: "workflow.json/2026.01",
    name: "代码-Daily Sync",
    settings: { error_notification: false },
    triggers: [{ type: "timer", props: { cron: "54 9 * * *", timezone: "Asia/Shanghai" } }],
    steps: [
      {
        namespace: "sync_job",
        type: "CodeCell",
        lang: "python3.12",
        component: true,
        uses: { registry: false, code: 'def handler(pd):\n  return {"ok": True}\n' },
        props: { data_store: { storeId: "ds_test" } },
      },
    ],
  });
  assert.equal(pyResult.workflow.name, "daily-sync");
  assert.equal(pyResult.workflow.displayName, "代码-Daily Sync");
  assert.equal(pyResult.workflow.enabled, true);
  assert.equal(pyResult.workflow.muteAlerts, true);
  assert.deepEqual(pyResult.workflow.triggers, [
    { type: "cron", schedule: "54 9 * * *", timezone: "Asia/Shanghai" },
  ]);
  assert.equal(pyResult.workflow.steps.length, 1);
  assert.equal(pyResult.workflow.steps[0].kind, "code");
  assert.equal(pyResult.workflow.steps[0].language, "python");
  assert.match(pyResult.workflow.steps[0].code ?? "", /def handler/);
  assert.deepEqual(pyResult.warnings, []);

  const httpResult = convertPipedreamWorkflow({
    schema: "workflow.json/2026.01",
    name: "其他-RSS Refresh",
    inactive: true,
    triggers: [{ type: "timer", props: { interval_seconds: 7200, timezone: "Asia/Hong_Kong" } }],
    steps: [
      {
        namespace: "custom_request",
        type: "CodeCell",
        lang: "nodejs14.x",
        component: true,
        uses: { key: "http-custom-request", version: "1.0.1", registry: true },
        component_key: "http-custom-request",
        props: {
          httpRequest: {
            auth: "<redacted>",
            body: { contentType: "none", fields: [], mode: "fields", type: "raw" },
            headers: [
              { name: "X-Auth-Token", value: "\tdemo-token" },
              { name: "X-Disabled", value: "skip", disabled: true },
            ],
            method: "PUT",
            params: [{ name: "", value: "", disabled: true }],
            url: "https://example.com/v1/feeds/refresh",
          },
        },
      },
    ],
  });
  assert.equal(httpResult.workflow.name, "rss-refresh");
  assert.equal(httpResult.workflow.enabled, false);
  assert.deepEqual(httpResult.workflow.triggers, [
    { type: "cron", schedule: "0 */2 * * *", timezone: "Asia/Hong_Kong" },
  ]);
  assert.equal(httpResult.workflow.steps.length, 1);
  assert.equal(httpResult.workflow.steps[0].kind, "http");
  const httpConfig = JSON.parse(httpResult.workflow.steps[0].code ?? "{}") as {
    method: string;
    url: string;
    headers: Record<string, string>;
    query: Record<string, string>;
    body: string;
  };
  assert.equal(httpConfig.method, "PUT");
  assert.equal(httpConfig.url, "https://example.com/v1/feeds/refresh");
  assert.deepEqual(httpConfig.headers, { "X-Auth-Token": "demo-token" });
  assert.deepEqual(httpConfig.query, {});
  assert.equal(httpConfig.body, "");
  assert.equal(httpResult.warnings.length, 1, "should not duplicate httpRequest.auth redacted warning");
});

test("POST /api/workflows/import auto-imports Pipedream JSON and CLI import-pipedream imports a folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "flowkit-pd-import-"));
  const prevData = process.env.FLOWKIT_DATA_DIR;
  const prevWf = process.env.FLOWKIT_WORKFLOWS;
  const prevToken = process.env.FLOWKIT_TOKEN;
  process.env.FLOWKIT_DATA_DIR = join(root, "data");
  process.env.FLOWKIT_WORKFLOWS = join(root, "workflows");
  delete process.env.FLOWKIT_TOKEN;

  const runtime = openRuntime();
  await loadRuntimeWorkflows(runtime);
  const app = startApp({
    runtime,
    port: 0,
    host: "127.0.0.1",
    reload: async () => {
      await loadRuntimeWorkflows(runtime);
    },
    log: () => undefined,
  });

  try {
    const deadline = Date.now() + 2000;
    while (app.port === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const base = `http://127.0.0.1:${app.port}`;
    const pdJson = {
      schema: "workflow.json/2026.01",
      name: "Clean Node Flow",
      triggers: [{ type: "timer", cron: "0 9 * * *" }],
      steps: [
        {
          namespace: "greet",
          runtime: "nodejs20.x",
          code: 'export default defineComponent({ async run() { return { hi: "from-pipedream" }; } });',
        },
      ],
    };

    const imported = await fetch(`${base}/api/workflows/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(pdJson),
    });
    assert.equal(imported.status, 200);
    const body = (await imported.json()) as { ok: boolean; name: string; importedFrom: string; warnings: string[] };
    assert.equal(body.ok, true);
    assert.equal(body.name, "clean-node-flow");
    assert.equal(body.importedFrom, "pipedream");
    assert.deepEqual(body.warnings, []);

    // Verify CLI import-pipedream on a directory with manifest.json + workflow JSON
    const exportDir = join(root, "pd-export");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(exportDir, { recursive: true });
    writeFileSync(join(exportDir, "manifest.json"), JSON.stringify({ schema: "project-export/2026.01", workflows: [] }));
    writeFileSync(
      join(exportDir, "second-flow.json"),
      JSON.stringify({
        schema: "workflow.json/2026.01",
        name: "Second PD Flow",
        triggers: [{ type: "http", method: "POST" }],
        steps: [
          {
            namespace: "run_sh",
            runtime: "bash",
            code: 'echo "ok"',
          },
        ],
      })
    );

    const cli = await runCliAsync(["import-pipedream", exportDir, "--url", base]);
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    assert.match(cli.stdout, /imported second-pd-flow/);

    const listRes = await fetch(`${base}/api/workflows`);
    const list = (await listRes.json()) as Array<{ name: string }>;
    assert.ok(list.some((w) => w.name === "second-pd-flow"));
  } finally {
    await app.close();
    runtime.store.close();
    if (prevData === undefined) delete process.env.FLOWKIT_DATA_DIR;
    else process.env.FLOWKIT_DATA_DIR = prevData;
    if (prevWf === undefined) delete process.env.FLOWKIT_WORKFLOWS;
    else process.env.FLOWKIT_WORKFLOWS = prevWf;
    if (prevToken === undefined) delete process.env.FLOWKIT_TOKEN;
    else process.env.FLOWKIT_TOKEN = prevToken;
    rmSync(root, { recursive: true, force: true });
  }
});
