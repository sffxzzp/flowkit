import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Cron } from "croner";
import type { Event, Workflow } from "./sdk/types.ts";
import { dispatch, newEventId, setGlobalRunLimit } from "./runtime/dispatch.ts";
import {
  DEFAULT_ENV,
  ENVIRONMENTS,
  envStorePath,
  isEnvName,
  loadEnvironmentWorkflows,
  migrateLegacyData,
  openEnvironment,
  type EnvName,
  type RuntimeEnv,
} from "./runtime/environments.ts";
import { startMaintenance } from "./runtime/maintenance.ts";
import { createEmitter } from "./runtime/emit.ts";
import { dataDir, workflowsDir } from "./runtime/paths.ts";
import { deployWorkflow, PublishError, rollbackWorkflow } from "./runtime/publish.ts";
import { recoverUnfinishedRuns } from "./runtime/recovery.ts";
import { execute, type RunResult } from "./runtime/runner.ts";
import { startScheduler, type SchedulerHandle } from "./runtime/scheduler.ts";
import { readSteps, workflowSourceFor } from "./runtime/steps.ts";
import { webhookPath } from "./runtime/webhooks.ts";
import { startApp } from "./server/app.ts";

function loadEnv(): void {
  if (!existsSync(".env")) return;
  const loader = (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile;
  if (loader) loader.call(process, ".env");
}

function envArg(args: string[], fallback: EnvName = DEFAULT_ENV): EnvName {
  const index = args.indexOf("--env");
  const raw = index === -1 ? process.env.FLOWKIT_ENV : args[index + 1];
  if (raw && isEnvName(raw)) return raw;
  return fallback;
}

function withoutEnvArgs(args: string[]): string[] {
  const index = args.indexOf("--env");
  if (index === -1) return args;
  return [...args.slice(0, index), ...args.slice(index + 2)];
}

function describeTrigger(trigger: Workflow["triggers"][number], env: EnvName): string {
  switch (trigger.type) {
    case "webhook":
      return `${trigger.method ?? "ANY"} ${webhookPath(trigger, env) ?? trigger.path}`;
    case "cron": {
      let next: Date | null = null;
      try {
        next = new Cron(trigger.schedule, { paused: true, timezone: trigger.timezone }).nextRun();
      } catch {
        next = null;
      }
      const tz = trigger.timezone ? ` ${trigger.timezone}` : "";
      return `cron "${trigger.schedule}"${tz} · next ${next ? next.toISOString() : "never"}`;
    }
    case "manual":
      return "manual";
    case "poll":
      return `poll ${trigger.method ?? "GET"} ${trigger.url} every ${trigger.interval}s`;
    case "event":
      return `on event "${trigger.name}"`;
  }
}

function printWorkflows(env: RuntimeEnv): void {
  console.log(`\n== ${env.name} ==`);
  if (env.workflows.length === 0) {
    console.log(`no workflows found in ${workflowsDir()}`);
    return;
  }
  for (const workflow of env.workflows) {
    console.log(`\n${workflow.name}${workflow.description ? ` — ${workflow.description}` : ""}`);
    console.log(`  source: ${workflow.source}`);
    for (const trigger of workflow.triggers) {
      console.log(`  trigger: ${describeTrigger(trigger, env.name)}`);
    }
    console.log(
      `  steps: ${workflow.steps?.length ?? 0}, concurrency: ${workflow.concurrency ?? 1}, queue: ${
        workflow.maxQueue ?? 100
      }, timeout: ${workflow.timeoutMs ?? 60_000}ms`
    );
  }
}

async function openRuntime(name: EnvName): Promise<RuntimeEnv> {
  const env = openEnvironment(name);
  await loadEnvironmentWorkflows(env);
  return env;
}

function emitterFor(env: RuntimeEnv): (name: string, payload: unknown) => string[] {
  return createEmitter(env);
}

async function runManually(
  env: RuntimeEnv,
  workflow: Workflow,
  payload: unknown
): Promise<RunResult> {
  const event: Event = {
    id: newEventId("evt_manual"),
    type: "manual",
    at: new Date().toISOString(),
    payload,
    headers: {},
    query: {},
  };
  return execute(env.store, workflow, event, { env: env.name, emit: emitterFor(env) });
}

async function commandList(): Promise<void> {
  migrateLegacyData();
  for (const name of ENVIRONMENTS) {
    const env = await openRuntime(name);
    printWorkflows(env);
    env.store.close();
  }
  console.log("");
}

async function commandRun(args: string[]): Promise<void> {
  const name = withoutEnvArgs(args).find((arg) => !arg.startsWith("--"));
  if (!name) {
    console.error("usage: run <workflow> [--event '<json>'] [--file path] [--env development|production]");
    process.exitCode = 1;
    return;
  }

  const env = await openRuntime(envArg(args));
  const workflow = env.workflows.find((candidate) => candidate.name === name);
  if (!workflow) {
    console.error(
      `unknown workflow "${name}" in ${env.name}. Available: ${env.workflows.map((w) => w.name).join(", ")}`
    );
    env.store.close();
    process.exitCode = 1;
    return;
  }

  const eventFlag = args.indexOf("--event");
  const fileFlag = args.indexOf("--file");
  let payload: unknown = { manual: true };
  if (eventFlag !== -1) {
    const raw = args[eventFlag + 1];
    if (!raw) {
      console.error("--event needs a JSON value");
      env.store.close();
      process.exitCode = 1;
      return;
    }
    payload = JSON.parse(raw);
  } else if (fileFlag !== -1) {
    const path = args[fileFlag + 1];
    if (!path) {
      console.error("--file needs a path");
      env.store.close();
      process.exitCode = 1;
      return;
    }
    payload = JSON.parse(readFileSync(path, "utf8"));
  }

  const result = await runManually(env, workflow, payload);
  env.store.close();

  console.log(`\n${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
  if (result.error) console.log(`error: ${result.error}`);
  console.log(`exports: ${JSON.stringify(result.exports, null, 2)}`);
  if (result.status === "failed" || result.status === "timed_out") process.exitCode = 1;
}

async function commandLogs(args: string[]): Promise<void> {
  const clean = withoutEnvArgs(args);
  const workflowFlag = clean.indexOf("--workflow");
  const limitFlag = clean.indexOf("--limit");
  const workflow = workflowFlag === -1 ? undefined : clean[workflowFlag + 1];
  const limit = limitFlag === -1 ? 20 : Number(clean[limitFlag + 1] ?? 20);

  const env = await openRuntime(envArg(args));
  const runs = env.store.searchRuns({ workflow, limit: Number.isFinite(limit) ? limit : 20 });
  env.store.close();

  if (runs.length === 0) {
    console.log("no runs yet");
    return;
  }
  for (const run of runs) {
    const duration = run.duration_ms === null ? "-" : `${run.duration_ms}ms`;
    console.log(
      `${run.id}  ${run.started_at}  ${run.workflow.padEnd(24)} ${run.status.padEnd(10)} ${duration}${
        run.error ? `  ${run.error}` : ""
      }`
    );
  }
}

async function commandShow(args: string[]): Promise<void> {
  const id = withoutEnvArgs(args)[0];
  if (!id) {
    console.error("usage: show <runId> [--env development|production]");
    process.exitCode = 1;
    return;
  }
  const candidates = args.includes("--env") ? [envArg(args)] : [...ENVIRONMENTS];
  for (const name of candidates) {
    const env = await openRuntime(name);
    const detail = env.store.getRun(id);
    env.store.close();
    if (detail) {
      console.log(JSON.stringify({ env: name, ...detail }, null, 2));
      return;
    }
  }
  console.error(`run ${id} not found`);
  process.exitCode = 1;
}

async function commandResume(args: string[]): Promise<void> {
  const envs = args.includes("--env") ? [envArg(args)] : [...ENVIRONMENTS];
  for (const name of envs) {
    const env = await openRuntime(name);
    const result = recoverUnfinishedRuns(
      env.store,
      env.workflows,
      (message) => console.log(`[${name}] ${message}`),
      { env: name, emit: emitterFor(env) }
    );
    console.log(
      `[${name}] resumed ${result.resumed.length}, requeued ${result.requeued.length}, failed ${result.failed.length}`
    );
    const outcomes = await Promise.allSettled(result.pending);
    for (const outcome of outcomes) {
      if (outcome.status === "fulfilled") {
        const value = outcome.value as { id: string; status: string; durationMs: number };
        console.log(`  ${value.id} ${value.status} (${value.durationMs}ms)`);
      } else {
        console.log(`  failed: ${String(outcome.reason)}`);
      }
    }
    env.store.close();
  }
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

async function commandDeploy(args: string[]): Promise<void> {
  const name = withoutEnvArgs(args).find((arg) => !arg.startsWith("--"));
  if (!name) {
    console.error("usage: deploy <workflow> [--note text] [--json]");
    process.exitCode = 1;
    return;
  }
  const note = flagValue(args, "--note");
  const actor = process.env.FLOWKIT_ACTOR?.trim() || "local";
  migrateLegacyData();
  const dev = await openRuntime("development");
  const prod = await openRuntime("production");
  try {
    const version = deployWorkflow({ development: dev, production: prod }, name, { note, actor });
    if (args.includes("--json")) {
      console.log(JSON.stringify({ ok: true, workflow: name, version, actor, note: note ?? null }));
    } else {
      console.log(`deployed ${name} to production as version ${version}`);
    }
  } catch (err) {
    console.error(err instanceof PublishError ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    dev.store.close();
    prod.store.close();
  }
}

async function commandRollback(args: string[]): Promise<void> {
  const clean = withoutEnvArgs(args);
  const name = clean[0];
  const version = Number(clean[1]);
  if (!name || !Number.isFinite(version)) {
    console.error("usage: rollback <workflow> <version>");
    process.exitCode = 1;
    return;
  }
  migrateLegacyData();
  const prod = await openRuntime("production");
  const dev = await openRuntime("development");
  try {
    rollbackWorkflow({ development: dev, production: prod }, name, version);
    console.log(`rolled ${name} back to version ${version}`);
  } catch (err) {
    console.error(err instanceof PublishError ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    dev.store.close();
    prod.store.close();
  }
}

async function commandEvents(args: string[]): Promise<void> {
  const clean = withoutEnvArgs(args);
  const workflowFlag = clean.indexOf("--workflow");
  const workflow = workflowFlag === -1 ? undefined : clean[workflowFlag + 1];
  const env = await openRuntime(envArg(args));
  const events = env.store.listEvents({ workflow, limit: 30 });
  env.store.close();
  if (events.length === 0) {
    console.log("no events yet");
    return;
  }
  for (const event of events) {
    console.log(
      `${event.id}  ${event.at}  ${event.workflow.padEnd(24)} ${event.trigger.padEnd(8)} ${
        event.runId ?? "-"
      }`
    );
  }
}

async function commandReplay(args: string[]): Promise<void> {
  const id = withoutEnvArgs(args)[0];
  if (!id) {
    console.error("usage: replay <runId|eventId> [--env development|production]");
    process.exitCode = 1;
    return;
  }
  const env = await openRuntime(envArg(args));
  const run = env.store.getRun(id);
  const stored = run ? undefined : env.store.getEvent(id);
  const workflowName = run?.run.workflow ?? stored?.workflow;
  if (!workflowName) {
    console.error(`run or event ${id} not found`);
    env.store.close();
    process.exitCode = 1;
    return;
  }
  const workflow = env.workflows.find((candidate) => candidate.name === workflowName);
  if (!workflow) {
    console.error(`workflow "${workflowName}" no longer exists`);
    env.store.close();
    process.exitCode = 1;
    return;
  }
  let event: Event;
  if (run) {
    event = JSON.parse(run.run.event ?? "null") as Event;
    event = { ...event, id: newEventId("evt_replay"), at: new Date().toISOString() };
  } else {
    event = {
      id: newEventId("evt_replay"),
      type: (stored?.trigger ?? "manual") as Event["type"],
      at: new Date().toISOString(),
      payload: stored?.payload ?? null,
      headers: stored?.headers ?? {},
      query: stored?.query ?? {},
      method: stored?.method ?? undefined,
      name: stored?.name ?? undefined,
    };
  }
  const queued = dispatch(env.store, workflow, event, {
    env: env.name,
    emit: emitterFor(env),
  });
  if (!queued) {
    console.error("queue is full");
    env.store.close();
    process.exitCode = 1;
    return;
  }
  const result = await queued.done;
  env.store.close();
  console.log(`${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
}

async function commandExport(args: string[]): Promise<void> {
  const name = withoutEnvArgs(args)[0];
  if (!name) {
    console.error("usage: export <workflow>");
    process.exitCode = 1;
    return;
  }
  const env = await openRuntime(envArg(args));
  const workflow = env.workflows.find((candidate) => candidate.name === name);
  if (!workflow) {
    console.error(`unknown workflow "${name}" in ${env.name}`);
    env.store.close();
    process.exitCode = 1;
    return;
  }
  const source = workflowSourceFor(workflow, name, readSteps(env.store, name));
  env.store.close();
  console.log(source);
}

async function commandSecrets(args: string[]): Promise<void> {
  const clean = withoutEnvArgs(args);
  const action = clean[0] ?? "list";
  const env = await openRuntime(envArg(args));
  try {
    if (action === "list") {
      const secrets = env.store.listSecrets();
      if (secrets.length === 0) console.log("no secrets");
      for (const secret of secrets) console.log(`${secret.name}  (updated ${secret.updatedAt})`);
      return;
    }
    if (action === "set") {
      const name = clean[1];
      const value = clean[2];
      if (!name || value === undefined) {
        console.error("usage: secrets set NAME VALUE");
        process.exitCode = 1;
        return;
      }
      env.store.setSecret(name, value);
      console.log(`set ${name} in ${env.name}`);
      return;
    }
    if (action === "delete") {
      const name = clean[1];
      if (!name) {
        console.error("usage: secrets delete NAME");
        process.exitCode = 1;
        return;
      }
      env.store.deleteSecret(name);
      console.log(`deleted ${name} from ${env.name}`);
      return;
    }
    if (action === "copy") {
      const to = flagValue(args, "--to");
      if (!to || !isEnvName(to) || to === env.name) {
        console.error("usage: secrets copy --to development|production [--overwrite] [--env name]");
        process.exitCode = 1;
        return;
      }
      // Each environment is its own database, so copy by writing into the
      // target store rather than re-labelling rows in the source file.
      const target = openEnvironment(to);
      try {
        const copied = target.store.importSecrets(
          env.store.getSecrets(),
          args.includes("--overwrite")
        );
        console.log(`copied ${copied} secret(s) ${env.name} → ${to}`);
      } finally {
        target.store.close();
      }
      return;
    }
    console.error(`unknown secrets action "${action}"`);
    process.exitCode = 1;
  } finally {
    env.store.close();
  }
}

async function commandBackup(args: string[]): Promise<void> {
  migrateLegacyData();
  const env = await openRuntime(envArg(args));
  const target = withoutEnvArgs(args)[0] ?? join(dataDir(), `backup-${env.name}.db`);
  env.store.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  env.store.close();
  console.log(`wrote ${target}`);
}

/** Validate a SQLite backup before replacing the live database. */
function validateBackup(file: string): void {
  if (!existsSync(file)) throw new Error(`backup not found: ${file}`);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
    if (!integrity || integrity.integrity_check !== "ok") {
      throw new Error(`integrity check failed: ${JSON.stringify(integrity)}`);
    }
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as { name: string }[];
    const tables = new Set(rows.map((row) => row.name));
    for (const required of ["runs", "workflow_steps", "secrets", "settings"]) {
      if (!tables.has(required)) throw new Error(`backup is missing table "${required}"`);
    }
  } finally {
    db.close();
  }
}

async function commandRestore(args: string[]): Promise<void> {
  const file = withoutEnvArgs(args)[0];
  if (!file) {
    console.error("usage: restore <backup.db> [--env development|production]");
    process.exitCode = 1;
    return;
  }
  const name = envArg(args);
  try {
    validateBackup(file);
    const target = envStorePath(name);
    if (existsSync(target)) {
      const safety = `${target}.bak-${Date.now()}`;
      copyFileSync(target, safety);
      console.log(`saved current ${name} database to ${safety}`);
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${target}${suffix}`)) rmSync(`${target}${suffix}`, { force: true });
    }
    copyFileSync(file, target);
    console.log(`restored ${file} → ${target} (${name}). Restart the server to load it.`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

async function commandTrigger(args: string[]): Promise<void> {
  const name = withoutEnvArgs(args).find((arg) => !arg.startsWith("--"));
  if (!name) {
    console.error("usage: trigger <workflow> [--payload '<json>'] [--env name] [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }
  const envName = envArg(args);
  const rawPayload = flagValue(args, "--payload");
  let payload: unknown = { manual: true };
  if (rawPayload) {
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      console.error("--payload must be valid JSON");
      process.exitCode = 1;
      return;
    }
  }

  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const token = process.env.FLOWKIT_TOKEN?.trim();
    const response = await fetch(
      `${remote.replace(/\/$/, "")}/api/workflows/${encodeURIComponent(name)}/trigger?env=${envName}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ payload }),
      }
    );
    const text = await response.text();
    console.log(text);
    if (!response.ok) process.exitCode = 1;
    return;
  }

  const env = await openRuntime(envName);
  const workflow = env.workflows.find((candidate) => candidate.name === name);
  if (!workflow) {
    console.error(`unknown workflow "${name}" in ${env.name}`);
    env.store.close();
    process.exitCode = 1;
    return;
  }
  const result = await runManually(env, workflow, payload);
  env.store.close();
  console.log(`${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
  if (result.status === "failed" || result.status === "timed_out") process.exitCode = 1;
}

async function commandDev(): Promise<void> {
  migrateLegacyData();
  const envs = {} as Record<EnvName, RuntimeEnv>;
  for (const name of ENVIRONMENTS) envs[name] = await openRuntime(name);

  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? "127.0.0.1";
  setGlobalRunLimit(Number(process.env.FLOWKIT_MAX_ACTIVE_RUNS ?? 0));

  for (const name of ENVIRONMENTS) printWorkflows(envs[name]);

  let productionScheduler: SchedulerHandle | undefined;
  let developmentScheduler: SchedulerHandle | undefined;
  const emitFor = (name: EnvName): ((event: string, payload: unknown) => string[]) =>
    emitterFor(envs[name]);

  const app = startApp({
    envs,
    port,
    host,
    reload: async (name) => {
      await loadEnvironmentWorkflows(envs[name]);
      if (name === "production") productionScheduler?.reload(envs.production.workflows);
      else developmentScheduler?.reload(envs.development.workflows);
    },
  });

  const maintenance = startMaintenance(envs);

  productionScheduler = startScheduler({
    env: "production",
    store: envs.production.store,
    workflows: envs.production.workflows,
    emit: emitFor("production"),
  });
  developmentScheduler = startScheduler({
    env: "development",
    store: envs.development.store,
    workflows: envs.development.workflows,
    emit: emitFor("development"),
    dispatchTriggers: false,
  });

  console.log(`flowkit UI      http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/`);
  console.log(`flowkit API     http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/api/workflows`);
  for (const route of app.webhooks()) {
    console.log(`  webhook ${route.env.padEnd(12)} ${route.method ?? "ANY"} ${route.path}`);
  }

  for (const name of ENVIRONMENTS) {
    const env = envs[name];
    const recovery = recoverUnfinishedRuns(
      env.store,
      env.workflows,
      (message) => console.log(`[${name}] ${message}`),
      { env: name, emit: emitFor(name) }
    );
    if (recovery.resumed.length > 0) {
      console.log(`[${name}] resumed ${recovery.resumed.length} interrupted run(s)`);
    }
    if (recovery.requeued.length > 0) {
      console.log(`[${name}] requeued ${recovery.requeued.length} waiting run(s)`);
    }
  }

  const shutdown = (): void => {
    console.log("\nshutting down (unfinished runs will resume on next start)");
    productionScheduler?.stop();
    developmentScheduler?.stop();
    maintenance.stop();
    void app.close().finally(() => {
      for (const name of ENVIRONMENTS) envs[name].store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function usage(): void {
  console.log(`flowkit — self-hosted automation runtime

usage:
  flowkit dev                      UI + API + production scheduler + recovery
  flowkit list                     list workflows in both environments
  flowkit run <workflow> [--event '<json>'] [--file path] [--env name]
  flowkit resume [--env name]      resume runs interrupted by a crash
  flowkit logs [--workflow name] [--limit n] [--env name]
  flowkit show <runId> [--env name]
  flowkit events [--workflow name] [--env name]
  flowkit replay <runId|eventId> [--env name]
  flowkit deploy <workflow> [--note text] [--json]
  flowkit rollback <workflow> <version>
  flowkit trigger <workflow> [--payload '<json>'] [--env name] [--url http://host:3000]
  flowkit export <workflow> [--env name]
  flowkit secrets [list|set NAME VALUE|delete NAME|copy --to env] [--env name]
  flowkit backup [path] [--env name]
  flowkit restore <backup.db> [--env name]

env:
  PORT                     UI/API port (default 3000)
  HOST                     bind address (default 127.0.0.1)
  FLOWKIT_DATA_DIR         sqlite + state directory (default .data)
  FLOWKIT_WORKFLOWS        workflow directory (default workflows)
  FLOWKIT_ENV              default environment for CLI commands (development)
  FLOWKIT_TOKEN            require this token for the UI/API (unset = local open mode)
  FLOWKIT_ACTOR            name recorded on deploys (default local)
  FLOWKIT_MAX_ACTIVE_RUNS  global admission cap across workflows (0 = unlimited)
  FLOWKIT_LOG_FORMAT       text or json (default text)
  FLOWKIT_URL              default server URL for "trigger"
`);
}

async function main(): Promise<void> {
  loadEnv();
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "dev":
      await commandDev();
      return;
    case "resume":
      await commandResume(rest);
      return;
    case "list":
      await commandList();
      return;
    case "run":
      await commandRun(rest);
      return;
    case "logs":
      await commandLogs(rest);
      return;
    case "show":
      await commandShow(rest);
      return;
    case "events":
      await commandEvents(rest);
      return;
    case "replay":
      await commandReplay(rest);
      return;
    case "deploy":
      await commandDeploy(rest);
      return;
    case "trigger":
      await commandTrigger(rest);
      return;
    case "rollback":
      await commandRollback(rest);
      return;
    case "export":
      await commandExport(rest);
      return;
    case "secrets":
      await commandSecrets(rest);
      return;
    case "backup":
      await commandBackup(rest);
      return;
    case "restore":
      await commandRestore(rest);
      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      usage();
      return;
    default:
      console.error(`unknown command "${command}"\n`);
      usage();
      process.exitCode = 1;
  }
}

await main();
