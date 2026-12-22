import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { openRuntime } from "../src/runtime/runtime.ts";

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
  triggers: [{ type: "manual" }, { type: "webhook", path: "/hooks/cli-smoke", method: "POST" }],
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

test("snapshot records a note and actor, and --json is machine readable", () => {
  const snapshot = cli(["snapshot", "smoke", "--note", "ci release", "--json"]);
  assert.equal(snapshot.status, 0, snapshot.stderr);
  const parsed = JSON.parse(snapshot.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.workflow, "smoke");
  assert.equal(parsed.version, 1);
  assert.equal(parsed.actor, "ci");
  assert.equal(parsed.note, "ci release");

  const runtime = openRuntime();
  try {
    const versions = runtime.store.listVersions("smoke");
    assert.equal(versions.length, 1);
    assert.equal(versions[0].note, "ci release");
    assert.equal(versions[0].actor, "ci");
    assert.equal(versions[0].active, true);
    assert.equal(runtime.store.getWorkflowMeta("smoke")?.activeVersion, 1);
  } finally {
    runtime.store.close();
  }

  const versions = cli(["versions", "smoke", "--json"]);
  assert.equal(versions.status, 0, versions.stderr);
  const listed = JSON.parse(versions.stdout.trim());
  assert.equal(listed.activeVersion, 1);
  assert.equal(listed.versions[0].version, 1);
  assert.equal(listed.versions[0].note, "ci release");

  const list = cli(["list"]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /ACTIVE smoke/);
  assert.match(list.stdout, /POST \/hooks\/cli-smoke/);
});

test("disable and enable toggle ACTIVE / PAUSED without --env", () => {
  const disabled = cli(["disable", "smoke"]);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stdout, /paused smoke/);
  let list = cli(["list"]);
  assert.match(list.stdout, /PAUSED smoke/);

  const enabled = cli(["enable", "smoke"]);
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /enabled smoke/);
  list = cli(["list"]);
  assert.match(list.stdout, /ACTIVE smoke/);
});

test("run and trigger run a workflow locally and exit non-zero on failure", () => {
  const ok = cli(["run", "smoke", "--payload", JSON.stringify({ hello: "cli" })]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /SUCCEEDED/);

  const alias = cli(["trigger", "smoke", "--payload", JSON.stringify({ hello: "alias" })]);
  assert.equal(alias.status, 0, alias.stderr);
  assert.match(alias.stdout, /SUCCEEDED/);

  const missing = cli(["run", "does-not-exist"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /unknown workflow/);
});

test("show prints a readable run summary and --json returns full details", () => {
  const ok = cli(["run", "smoke", "--payload", JSON.stringify({ hello: "show" })]);
  assert.equal(ok.status, 0, ok.stderr);
  const runtime = openRuntime();
  let runId = "";
  try {
    runId = runtime.store.listRuns("smoke", 1)[0].id;
  } finally {
    runtime.store.close();
  }

  const plain = cli(["show", runId]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, new RegExp(runId));
  assert.match(plain.stdout, /SUCCEEDED/);
  assert.match(plain.stdout, /echo/);

  const machine = cli(["show", runId, "--json"]);
  assert.equal(machine.status, 0, machine.stderr);
  const parsed = JSON.parse(machine.stdout.trim());
  assert.equal(parsed.run.id, runId);
  assert.ok(Array.isArray(parsed.steps));
  assert.equal(parsed.steps[0].step, "echo");
});

test("rollback restores a snapshot and saves an auto-backup of live edits", () => {
  const before = openRuntime();
  try {
    before.store.setWorkflowEnabled("smoke", false);
    before.store.updateWorkflowStep({
      workflow: "smoke",
      name: "echo",
      code: "export default defineComponent({ async run() { return { edited: true }; } });",
    });
  } finally {
    before.store.close();
  }

  const rolled = cli(["rollback", "smoke", "1", "--json"]);
  assert.equal(rolled.status, 0, rolled.stderr);
  const parsed = JSON.parse(rolled.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.backupVersion, 2);

  const runtime = openRuntime();
  try {
    const versions = runtime.store.listVersions("smoke");
    assert.equal(versions.length, 2);
    const backup = versions.find((version) => version.version === 2);
    assert.ok(backup);
    assert.equal(backup.note, "Auto-backup before rollback to v1");
    assert.equal(runtime.store.getWorkflowMeta("smoke")?.activeVersion, 1);
    // Rollback must keep the current paused state.
    assert.equal(runtime.store.getWorkflowMeta("smoke")?.enabled, false);
    const step = runtime.store.listWorkflowSteps("smoke")[0];
    assert.doesNotMatch(step.code, /edited/);
  } finally {
    runtime.store.close();
  }
});

test("backup and restore round-trip the single flowkit.db database", () => {
  const backupPath = join(root, "smoke-backup.db");
  const backup = cli(["backup", backupPath]);
  assert.equal(backup.status, 0, backup.stderr);

  const runtime = openRuntime();
  const marker = "run_cli_restore_marker";
  try {
    runtime.store.createRun({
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
    runtime.store.close();
  }

  const restored = cli(["restore", backupPath]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /flowkit\.db/);
  const reopened = openRuntime();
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
  const restored = cli(["restore", bogus]);
  assert.equal(restored.status, 1);
  assert.match(restored.stderr, /integrity|not a database|file is not/i);
});

test("CLI rejects the removed --env flag cleanly", () => {
  const result = cli(["logs", "--env", "development"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--env flag was removed/i);
});

test("bundle export/import round-trips workflows and store records with conflict policies", () => {
  const seed = openRuntime();
  try {
    seed.store.setKV("smoke", "cli-bundle-key", { n: 1 });
  } finally {
    seed.store.close();
  }

  const out = join(root, "cli-bundle.json");
  const exported = cli(["bundle", "export", out, "--workflows", "smoke", "--include-stores"]);
  assert.equal(exported.status, 0, exported.stderr);
  assert.match(exported.stdout, /\(1 workflow\(s\)\)/);
  const bundle = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(bundle.format, "flowkit-bundle");
  assert.equal(bundle.version, 1);
  assert.equal(bundle.workflows.length, 1);
  assert.equal(bundle.workflows[0].name, "smoke");
  assert.deepEqual(bundle.stores.smoke["cli-bundle-key"], { n: 1 });

  const skipped = cli(["bundle", "import", out]);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /imported 0, skipped 1, overwritten 0/);

  const conflict = cli(["bundle", "import", out, "--on-conflict", "error"]);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /already exists/i);

  const copyPath = join(root, "cli-bundle-copy.json");
  writeFileSync(
    copyPath,
    JSON.stringify({
      ...bundle,
      workflows: [{ ...bundle.workflows[0], name: "smoke-copy", triggers: [{ type: "manual" }] }],
      stores: { "cli-store": { imported: true } },
    }),
    "utf8"
  );
  const imported = cli(["bundle", "import", copyPath, "--on-conflict", "skip"]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /imported 1, skipped 0, overwritten 0/);
  assert.match(imported.stdout, /store records 1/);

  const verify = openRuntime();
  try {
    assert.equal(verify.store.getWorkflowMeta("smoke-copy")?.workflow, "smoke-copy");
    assert.ok(verify.store.listWorkflowSteps("smoke-copy").length > 0);
    assert.deepEqual(verify.store.getKV("cli-store", "imported"), true);
  } finally {
    verify.store.close();
  }
});
