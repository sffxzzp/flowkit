import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { openEnvironment } from "../src/runtime/environments.ts";

const sdk = resolve(process.cwd(), "src/sdk/index.ts");
let root = "";
let dataDir = "";
let workflowsDir = "";
let prevDataDir: string | undefined;
let prevWorkflowsDir: string | undefined;

function cli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      FLOWKIT_DATA_DIR: dataDir,
      FLOWKIT_WORKFLOWS: workflowsDir,
      FLOWKIT_ACTOR: "ci",
      FLOWKIT_LOG_FORMAT: "text",
    },
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

beforeAll(() => {
  prevDataDir = process.env.FLOWKIT_DATA_DIR;
  prevWorkflowsDir = process.env.FLOWKIT_WORKFLOWS;
  root = mkdtempSync(join(tmpdir(), "flowkit-cli-"));
  dataDir = join(root, "data");
  workflowsDir = join(root, "workflows");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  process.env.FLOWKIT_DATA_DIR = dataDir;
  process.env.FLOWKIT_WORKFLOWS = workflowsDir;

  writeFileSync(
    join(workflowsDir, "smoke.ts"),
    `import { defineWorkflow } from ${JSON.stringify(sdk)};\n\nexport default defineWorkflow({
  name: "smoke",
  description: "cli smoke",
  triggers: [{ type: "manual" }],
  steps: [{ name: "echo", language: "node", code: "export default defineComponent({ async run({ steps }) { return { payload: steps.trigger.event }; } });" }],
});\n`,
    "utf8"
  );
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.FLOWKIT_DATA_DIR;
  else process.env.FLOWKIT_DATA_DIR = prevDataDir;
  if (prevWorkflowsDir === undefined) delete process.env.FLOWKIT_WORKFLOWS;
  else process.env.FLOWKIT_WORKFLOWS = prevWorkflowsDir;
  if (root) rmSync(root, { recursive: true, force: true });
});

test("deploy records a note and actor, and --json is machine readable", () => {
  const deploy = cli(["deploy", "smoke", "--note", "ci release", "--json"]);
  assert.equal(deploy.status, 0, deploy.stderr);
  const parsed = JSON.parse(deploy.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.workflow, "smoke");
  assert.equal(parsed.version, 1);
  assert.equal(parsed.actor, "ci");
  assert.equal(parsed.note, "ci release");

  const prod = openEnvironment("production");
  try {
    const versions = prod.store.listVersions("smoke");
    assert.equal(versions.length, 1);
    assert.equal(versions[0].note, "ci release");
    assert.equal(versions[0].actor, "ci");
  } finally {
    prod.store.close();
  }
});

test("trigger runs a workflow locally and exits non-zero on failure", () => {
  const ok = cli(["trigger", "smoke", "--payload", JSON.stringify({ hello: "cli" })]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /SUCCEEDED/);

  const missing = cli(["trigger", "does-not-exist"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /unknown workflow/);
});

test("backup and restore round-trip a validated database", () => {
  const backupPath = join(root, "smoke-backup.db");
  const backup = cli(["backup", backupPath, "--env", "development"]);
  assert.equal(backup.status, 0, backup.stderr);

  const dev = openEnvironment("development");
  const marker = "run_cli_restore_marker";
  try {
    dev.store.createRun({
      id: marker,
      workflow: "smoke",
      trigger: "manual",
      startedAt: new Date().toISOString(),
      event: {
        id: "evt_marker",
        type: "manual",
        at: new Date().toISOString(),
        payload: null,
        headers: {},
        query: {},
      },
    });
  } finally {
    dev.store.close();
  }

  const restored = cli(["restore", backupPath, "--env", "development"]);
  assert.equal(restored.status, 0, restored.stderr);
  const reopened = openEnvironment("development");
  try {
    assert.equal(reopened.store.getRunStatus(marker), undefined);
    assert.ok(reopened.store.listWorkflowSteps("smoke").length > 0);
  } finally {
    reopened.store.close();
  }
});

test("restore refuses a file that is not a flowkit database", () => {
  const bogus = join(root, "bogus.db");
  writeFileSync(bogus, "not a sqlite database", "utf8");
  const restored = cli(["restore", bogus, "--env", "development"]);
  assert.equal(restored.status, 1);
  assert.match(restored.stderr, /integrity|not a database|file is not/i);
});
