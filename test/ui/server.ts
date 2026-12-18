/**
 * Boots flowkit on a temporary single-runtime data directory with a handful of
 * fixture workflows, so the Playwright suite never touches developer state.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drainDispatchedRuns } from "../../src/runtime/dispatch.ts";
import { createEmitter } from "../../src/runtime/emit.ts";
import { startMaintenance } from "../../src/runtime/maintenance.ts";
import { loadRuntimeWorkflows, openRuntime } from "../../src/runtime/runtime.ts";
import { startScheduler } from "../../src/runtime/scheduler.ts";
import { startApp } from "../../src/server/app.ts";

const root = mkdtempSync(join(tmpdir(), "flowkit-ui-"));
const dataDir = join(root, "data");
const workflowsDir = join(root, "workflows");
mkdirSync(dataDir, { recursive: true });
mkdirSync(workflowsDir, { recursive: true });
process.env.FLOWKIT_DATA_DIR = dataDir;
process.env.FLOWKIT_WORKFLOWS = workflowsDir;
process.env.FLOWKIT_LOG_FORMAT = "text";
delete process.env.FLOWKIT_TOKEN;

const sdk = resolve(process.cwd(), "src/sdk/index.ts");

function workflowFile(name: string, body: string): void {
  writeFileSync(
    join(workflowsDir, `${name}.ts`),
    `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\n${body}\n`,
    "utf8"
  );
}

const echoCode = `export default defineComponent({
  async run({ steps, $ }) {
    $.log("echoed");
    return { payload: steps.trigger.event };
  },
});`;

workflowFile(
  "ui-demo",
  `export default defineWorkflow({
  name: "ui-demo",
  description: "browser fixture",
  triggers: [
    { type: "manual" },
    { type: "webhook", path: "/hooks/ui-demo", method: "POST" },
  ],
  steps: [{ name: "echo", language: "node", code: ${JSON.stringify(echoCode)} }],
});`
);

workflowFile(
  "ui-slow",
  `export default defineWorkflow({
  name: "ui-slow",
  description: "SSE fixture",
  triggers: [{ type: "manual" }],
  timeoutMs: 20000,
  steps: [{ name: "wait", language: "bash", code: "echo starting; sleep 1; echo finished" }],
});`
);

workflowFile(
  "ui-code",
  `export default defineWorkflow({
  name: "ui-code",
  description: "code-first fixture",
  triggers: [{ type: "manual" }],
  async run({ step }) {
    await step.run("lookup", () => ({ ok: true }));
  },
});`
);

const runtime = openRuntime();
await loadRuntimeWorkflows(runtime);

const fixtureLog = (message: string): void => console.log(`[ui-fixture] ${message}`);
const emit = createEmitter(runtime, fixtureLog);
let scheduler: ReturnType<typeof startScheduler> | undefined;
let maintenance: ReturnType<typeof startMaintenance> | undefined;

const port = Number(process.env.UI_PORT ?? 4173);
const host = process.env.UI_HOST ?? "127.0.0.1";
const app = startApp({
  runtime,
  host,
  port,
  reload: async () => {
    await loadRuntimeWorkflows(runtime);
    scheduler?.reload(runtime.workflows);
  },
  log: fixtureLog,
});

scheduler = startScheduler({
  store: runtime.store,
  workflows: runtime.workflows,
  emit,
  log: fixtureLog,
});
maintenance = startMaintenance(runtime, { log: fixtureLog });

console.log(`ui fixture listening on http://127.0.0.1:${app.port}`);

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  scheduler?.stop();
  maintenance?.stop();
  void app
    .close()
    .catch(() => undefined)
    .finally(async () => {
      try {
        await drainDispatchedRuns();
      } catch {
        /* ignore */
      }
      try {
        runtime.store.close();
      } catch {
        /* ignore */
      }
      rmSync(root, { recursive: true, force: true });
      process.exit(0);
    });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
