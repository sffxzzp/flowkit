import { copyFileSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Event, Workflow } from "./sdk/types.ts";
import {
  dispatch,
  drainDispatchedRuns,
  newEventId,
  setGlobalRunLimit,
} from "./runtime/dispatch.ts";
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
import { createEmitter } from "./runtime/emit.ts";
import { startMaintenance } from "./runtime/maintenance.ts";
import { dataDir, workflowsDir } from "./runtime/paths.ts";
import { deployWorkflow, PublishError, rollbackWorkflow } from "./runtime/publish.ts";
import { recoverUnfinishedRuns } from "./runtime/recovery.ts";
import { type RunResult } from "./runtime/runner.ts";
import { cronNextRuns, startScheduler, type SchedulerHandle } from "./runtime/scheduler.ts";
import { readSteps, workflowSourceFor } from "./runtime/steps.ts";
import { webhookPath } from "./runtime/webhooks.ts";
import { startApp } from "./server/app.ts";

function parseEnvFlag(args: string[], fallback: EnvName = DEFAULT_ENV): {
  env: EnvName;
  rest: string[];
  explicit: boolean;
} {
  const idx = args.indexOf("--env");
  if (idx !== -1) {
    const raw = args[idx + 1];
    if (!raw || raw.startsWith("--") || !isEnvName(raw)) {
      throw new Error(
        `invalid --env ${JSON.stringify(raw ?? "")}: use one of ${ENVIRONMENTS.join(", ")}`
      );
    }
    return {
      env: raw,
      rest: [...args.slice(0, idx), ...args.slice(idx + 2)],
      explicit: true,
    };
  }
  const fromEnv = process.env.FLOWKIT_ENV?.trim();
  if (fromEnv) {
    if (!isEnvName(fromEnv)) {
      throw new Error(
        `invalid FLOWKIT_ENV ${JSON.stringify(fromEnv)}: use one of ${ENVIRONMENTS.join(", ")}`
      );
    }
    return { env: fromEnv, rest: args, explicit: false };
  }
  return { env: fallback, rest: args, explicit: false };
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

function stripFlags(args: string[], valuedFlags: string[], boolFlags: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (valuedFlags.includes(arg)) {
      i += 1;
      continue;
    }
    if (boolFlags.includes(arg)) continue;
    out.push(arg);
  }
  return out;
}

function describeTrigger(trigger: Workflow["triggers"][number], env: EnvName): string {
  switch (trigger.type) {
    case "webhook":
      return `${trigger.method ?? "ANY"} ${webhookPath(trigger, env) ?? trigger.path}`;
    case "cron": {
      let next: Date | null = null;
      try {
        next = cronNextRuns(trigger.schedule, trigger.timezone, 1)[0] ?? null;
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
    console.log(`  source: ${workflow.source ?? "sqlite"}`);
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

async function runLocally(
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
  const queued = dispatch(env.store, workflow, event, {
    env: env.name,
    emit: emitterFor(env),
  });
  if (!queued) throw new Error("queue is full");
  const result = await queued.done;
  await drainDispatchedRuns();
  return result;
}

async function remoteCall(
  remote: string,
  path: string,
  method: string,
  body?: unknown
): Promise<{ ok: boolean; status: number; text: string }> {
  const token = process.env.FLOWKIT_TOKEN?.trim();
  const response = await fetch(`${remote.replace(/\/$/, "")}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ok: response.ok, status: response.status, text: await response.text() };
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
  const { env: envName, rest } = parseEnvFlag(args);
  const positional = stripFlags(rest, ["--event", "--file"]);
  const name = positional[0];
  if (!name) {
    console.error("usage: run <workflow> [--event '<json>'] [--file path] [--env development|production]");
    process.exitCode = 1;
    return;
  }

  const eventRaw = flagValue(rest, "--event");
  const filePath = flagValue(rest, "--file");
  let payload: unknown = { manual: true };
  if (rest.includes("--event")) {
    if (!eventRaw) {
      console.error("--event needs a JSON value");
      process.exitCode = 1;
      return;
    }
    payload = JSON.parse(eventRaw);
  } else if (rest.includes("--file")) {
    if (!filePath) {
      console.error("--file needs a path");
      process.exitCode = 1;
      return;
    }
    payload = JSON.parse(readFileSync(filePath, "utf8"));
  }

  const env = await openRuntime(envName);
  const workflow = env.workflows.find((candidate) => candidate.name === name);
  if (!workflow) {
    console.error(
      `unknown workflow "${name}" in ${env.name}. Available: ${env.workflows.map((w) => w.name).join(", ")}`
    );
    env.store.close();
    process.exitCode = 1;
    return;
  }

  try {
    const result = await runLocally(env, workflow, payload);
    console.log(`\n${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
    if (result.error) console.log(`error: ${result.error}`);
    console.log(`exports: ${JSON.stringify(result.exports, null, 2)}`);
    if (result.status === "failed" || result.status === "timed_out") process.exitCode = 1;
  } finally {
    env.store.close();
  }
}

async function commandLogs(args: string[]): Promise<void> {
  const { env: envName, rest } = parseEnvFlag(args);
  const workflow = flagValue(rest, "--workflow");
  const limitRaw = flagValue(rest, "--limit");
  const limit = limitRaw !== undefined ? Number(limitRaw) : 20;

  const env = await openRuntime(envName);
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
  const { env: envName, rest, explicit } = parseEnvFlag(args);
  const id = rest[0];
  if (!id) {
    console.error("usage: show <runId> [--env development|production]");
    process.exitCode = 1;
    return;
  }
  const candidates = explicit ? [envName] : [...ENVIRONMENTS];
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
  const { env: envName, explicit } = parseEnvFlag(args);
  const envs = explicit ? [envName] : [...ENVIRONMENTS];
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
    await drainDispatchedRuns();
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

async function commandDeploy(args: string[]): Promise<void> {
  const { rest } = parseEnvFlag(args);
  const positional = stripFlags(rest, ["--note", "--url"], ["--json"]);
  const name = positional[0];
  if (!name) {
    console.error("usage: deploy <workflow> [--note text] [--json] [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }
  const note = flagValue(rest, "--note");
  const remote = flagValue(rest, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(
      remote,
      `/api/workflows/${encodeURIComponent(name)}/deploy?env=development`,
      "POST",
      { note }
    );
    if (!res.ok) {
      console.error(res.text);
      process.exitCode = 1;
      return;
    }
    const parsed = JSON.parse(res.text) as { version: number };
    if (rest.includes("--json")) {
      console.log(JSON.stringify({ ok: true, workflow: name, version: parsed.version, note: note ?? null }));
    } else {
      console.log(`deployed ${name} to production as version ${parsed.version}`);
    }
    return;
  }

  const actor = process.env.FLOWKIT_ACTOR?.trim() || "local";
  migrateLegacyData();
  const dev = await openRuntime("development");
  const prod = await openRuntime("production");
  try {
    const version = deployWorkflow({ development: dev, production: prod }, name, { note, actor });
    if (rest.includes("--json")) {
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
  const { rest } = parseEnvFlag(args);
  const positional = stripFlags(rest, ["--url"]);
  const name = positional[0];
  const version = Number(positional[1]);
  if (!name || !Number.isInteger(version) || version < 1) {
    console.error("usage: rollback <workflow> <version> [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }

  const remote = flagValue(rest, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(
      remote,
      `/api/workflows/${encodeURIComponent(name)}/rollback?env=production`,
      "POST",
      { version }
    );
    if (!res.ok) {
      console.error(res.text);
      process.exitCode = 1;
      return;
    }
    console.log(`rolled ${name} back to version ${version}`);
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
  const { env: envName, rest } = parseEnvFlag(args);
  const workflow = flagValue(rest, "--workflow");
  const env = await openRuntime(envName);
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
  const { env: envName, rest } = parseEnvFlag(args);
  const id = rest[0];
  if (!id) {
    console.error("usage: replay <runId|eventId> [--env development|production]");
    process.exitCode = 1;
    return;
  }
  const env = await openRuntime(envName);
  try {
    const run = env.store.getRun(id);
    const stored = run ? undefined : env.store.getEvent(id);
    const workflowName = run?.run.workflow ?? stored?.workflow;
    if (!workflowName) {
      console.error(`run or event ${id} not found`);
      process.exitCode = 1;
      return;
    }
    const workflow = env.workflows.find((candidate) => candidate.name === workflowName);
    if (!workflow) {
      console.error(`workflow "${workflowName}" no longer exists`);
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
        path: stored?.path ?? undefined,
        url: stored?.url ?? undefined,
        name: stored?.name ?? undefined,
      };
    }
    const queued = dispatch(env.store, workflow, event, {
      env: env.name,
      emit: emitterFor(env),
    });
    if (!queued) {
      console.error("queue is full");
      process.exitCode = 1;
      return;
    }
    const result = await queued.done;
    await drainDispatchedRuns();
    console.log(`${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
  } finally {
    env.store.close();
  }
}

async function commandExport(args: string[]): Promise<void> {
  const { env: envName, rest } = parseEnvFlag(args);
  const name = rest[0];
  if (!name) {
    console.error("usage: export <workflow>");
    process.exitCode = 1;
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
  const source = workflowSourceFor(workflow, name, readSteps(env.store, name));
  env.store.close();
  console.log(source);
}

async function commandSecrets(args: string[]): Promise<void> {
  const { env: envName, rest } = parseEnvFlag(args);
  const clean = stripFlags(rest, ["--to"], ["--overwrite"]);
  const action = clean[0] ?? "list";
  const env = await openRuntime(envName);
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
      if (name.startsWith("FLOWKIT_")) {
        console.error("secret names starting with FLOWKIT_ are reserved");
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
      const to = flagValue(rest, "--to");
      if (!to || !isEnvName(to) || to === env.name) {
        console.error("usage: secrets copy --to development|production [--overwrite] [--env name]");
        process.exitCode = 1;
        return;
      }
      const target = openEnvironment(to);
      try {
        const copied = target.store.importSecrets(
          env.store.getSecrets(),
          rest.includes("--overwrite")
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
  const { env: envName, rest } = parseEnvFlag(args);
  const env = await openRuntime(envName);
  const target = rest[0] ?? join(dataDir(), `backup-${env.name}.db`);
  const tmp = `${target}.tmp-${Date.now()}`;
  try {
    env.store.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    renameSync(tmp, target);
  } catch (err) {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
    throw err;
  } finally {
    env.store.close();
  }
  console.log(`wrote ${target}`);
}

/** Validate a SQLite backup before replacing the live database. */
function validateBackup(file: string): void {
  if (!existsSync(file)) throw new Error(`backup not found: ${file}`);
  const db = new Database(file, { readonly: true });
  try {
    const integrity = db.query<{ integrity_check?: string }, []>("PRAGMA integrity_check").get();
    if (!integrity || integrity.integrity_check !== "ok") {
      throw new Error(`integrity check failed: ${JSON.stringify(integrity)}`);
    }
    const rows = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    const tables = new Set(rows.map((row) => row.name));
    for (const required of ["runs", "workflow_steps", "secrets", "settings"]) {
      if (!tables.has(required)) throw new Error(`backup is missing table "${required}"`);
    }
  } finally {
    db.close();
  }
}

async function commandRestore(args: string[]): Promise<void> {
  const { env: name, rest } = parseEnvFlag(args);
  const file = rest[0];
  if (!file) {
    console.error("usage: restore <backup.db> [--env development|production]");
    process.exitCode = 1;
    return;
  }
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
  const { env: envName, rest } = parseEnvFlag(args);
  const positional = stripFlags(rest, ["--payload", "--url"]);
  const name = positional[0];
  if (!name) {
    console.error("usage: trigger <workflow> [--payload '<json>'] [--env name] [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }
  const rawPayload = flagValue(rest, "--payload");
  let payload: unknown = { manual: true };
  if (rawPayload !== undefined) {
    try {
      payload = JSON.parse(rawPayload);
    } catch {
      console.error("--payload must be valid JSON");
      process.exitCode = 1;
      return;
    }
  }

  const remote = flagValue(rest, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(
      remote,
      `/api/workflows/${encodeURIComponent(name)}/trigger?env=${envName}`,
      "POST",
      { payload }
    );
    console.log(res.text);
    if (!res.ok) process.exitCode = 1;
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
  try {
    const result = await runLocally(env, workflow, payload);
    console.log(`${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
    if (result.status === "failed" || result.status === "timed_out") process.exitCode = 1;
  } finally {
    env.store.close();
  }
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

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\nshutting down (unfinished runs will resume on next start)");
    productionScheduler?.stop();
    developmentScheduler?.stop();
    maintenance.stop();
    void Promise.race([
      app.close().then(() =>
        Promise.race([
          drainDispatchedRuns(),
          new Promise<void>((r) => setTimeout(r, 1_500)),
        ])
      ),
      new Promise<void>((r) => setTimeout(r, 2_000)),
    ]).finally(() => {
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
  flowkit deploy <workflow> [--note text] [--json] [--url http://host:3000]
  flowkit rollback <workflow> <version> [--url http://host:3000]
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
  FLOWKIT_URL              default server URL for "trigger", "deploy", "rollback"
`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  try {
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
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

await main();
