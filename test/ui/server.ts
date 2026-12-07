/**
 * Boots flowkit on a temporary data directory with a handful of fixture
 * workflows, so the Playwright suite never touches the developer's state.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadEnvironmentWorkflows, openEnvironment } from "../../src/runtime/environments.ts";
import { startApp } from "../../src/server/app.ts";

const root = mkdtempSync(join(tmpdir(), "flowkit-ui-"));
const dataDir = join(root, "data");
const workflowsDir = join(root, "workflows");
mkdirSync(dataDir, { recursive: true });
mkdirSync(workflowsDir, { recursive: true });
process.env.FLOWKIT_DATA_DIR = dataDir;
process.env.FLOWKIT_WORKFLOWS = workflowsDir;
process.env.FLOWKIT_LOG_FORMAT = "text";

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
  steps: [{ name: "wait", language: "bash", code: "echo starting; sleep 2; echo finished" }],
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

const envs = {
  development: openEnvironment("development"),
  production: openEnvironment("production"),
};
await loadEnvironmentWorkflows(envs.development);
await loadEnvironmentWorkflows(envs.production);

const port = Number(process.env.UI_PORT ?? 4173);
const host = process.env.UI_HOST ?? "127.0.0.1";
const app = startApp({
  envs,
  host,
  port,
  reload: async (name) => {
    await loadEnvironmentWorkflows(envs[name]);
  },
  log: (message) => console.log(`[ui-fixture] ${message}`),
});

console.log(`ui fixture listening on http://127.0.0.1:${app.port}`);

function shutdown(): void {
  void app.close().finally(() => {
    envs.development.store.close();
    envs.production.store.close();
    rmSync(root, { recursive: true, force: true });
    process.exit(0);
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
