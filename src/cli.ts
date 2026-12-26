import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { Database } from "bun:sqlite";
import type { Event, Workflow } from "./sdk/types.ts";
import {
  dispatch,
  drainDispatchedRuns,
  newEventId,
  setGlobalRunLimit,
} from "./runtime/dispatch.ts";
import { createLocalMcpBackend } from "./mcp/local.ts";
import { createRemoteMcpBackend } from "./mcp/remote.ts";
import { serveMcpStdio } from "./mcp/server.ts";
import { exportBundle } from "./runtime/bundle.ts";
import { createEmitter } from "./runtime/emit.ts";
import { startMaintenance } from "./runtime/maintenance.ts";
import { dataDir, workflowsDir } from "./runtime/paths.ts";
import { convertPipedreamWorkflow, isPipedreamWorkflow } from "./runtime/pipedream-import.ts";
import { recoverUnfinishedRuns } from "./runtime/recovery.ts";
import { type RunResult } from "./runtime/runner.ts";
import {
  loadRuntimeWorkflows,
  openRuntime,
  storePath,
  type Runtime,
} from "./runtime/runtime.ts";
import { cronNextRuns, startScheduler, type SchedulerHandle } from "./runtime/scheduler.ts";
import { readSteps, toSeedStepInputs, workflowSourceFor } from "./runtime/steps.ts";
import { pickWorkflowMeta } from "./runtime/store/types.ts";
import { createSnapshot, rollbackWorkflow } from "./runtime/versions.ts";
import { webhookPath } from "./runtime/webhooks.ts";
import { startApp } from "./server/app.ts";
import { importBundleData } from "./server/routes/workflow-bundle.ts";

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

function actorName(): string {
  return process.env.FLOWKIT_ACTOR?.trim() || "local";
}

async function openLoadedRuntime(): Promise<Runtime> {
  const runtime = openRuntime();
  try {
    await loadRuntimeWorkflows(runtime);
  } catch (err) {
    runtime.store.close();
    throw err;
  }
  return runtime;
}

function describeTrigger(trigger: Workflow["triggers"][number]): string {
  switch (trigger.type) {
    case "webhook":
      return `${trigger.method ?? "ANY"} ${webhookPath(trigger) ?? trigger.path}`;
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
      return trigger.name ? `manual (${trigger.name})` : "manual";
    case "poll":
      return `poll ${trigger.method ?? "GET"} ${trigger.url} every ${trigger.interval}s`;
    case "event":
      return `on event "${trigger.name}"`;
  }
}

function printWorkflows(runtime: Runtime): void {
  if (runtime.workflows.length === 0) {
    console.log(`no workflows found in ${workflowsDir()}`);
    return;
  }
  for (const workflow of runtime.workflows) {
    const meta = runtime.store.getWorkflowMeta(workflow.name);
    const active = workflow.enabled !== false;
    const version = meta?.activeVersion;
    console.log(
      `\n${active ? "ACTIVE" : "PAUSED"} ${workflow.name}${
        workflow.description ? ` — ${workflow.description}` : ""
      }`
    );
    console.log(
      `  source: ${workflow.source ?? "sqlite"} · steps: ${workflow.steps?.length ?? 0} · snapshot: ${
        version ? `v${version}` : "none"
      }`
    );
    for (const trigger of workflow.triggers) {
      console.log(`  trigger: ${describeTrigger(trigger)}`);
    }
    console.log(
      `  concurrency: ${workflow.concurrency ?? 1}, queue: ${workflow.maxQueue ?? 100}, timeout: ${
        workflow.timeoutMs ?? 60_000
      }ms`
    );
  }
}

async function runLocally(runtime: Runtime, workflow: Workflow, payload: unknown): Promise<RunResult> {
  const event: Event = {
    id: newEventId("evt_manual"),
    type: "manual",
    at: new Date().toISOString(),
    payload,
    headers: {},
    query: {},
  };
  const queued = dispatch(runtime.store, workflow, event, {
    emit: createEmitter(runtime),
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
  const runtime = await openLoadedRuntime();
  try {
    printWorkflows(runtime);
    console.log("");
  } finally {
    runtime.store.close();
  }
}

async function commandRun(args: string[]): Promise<void> {
  const positional = stripFlags(args, ["--payload", "--event", "--file", "--url"]);
  const name = positional[0];
  if (!name) {
    console.error("usage: run <workflow> [--payload '<json>'] [--file path] [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }

  const payloadRaw = flagValue(args, "--payload") ?? flagValue(args, "--event");
  const filePath = flagValue(args, "--file");
  let payload: unknown = { manual: true };
  if (args.includes("--payload") || args.includes("--event")) {
    if (payloadRaw === undefined) {
      console.error("--payload needs a JSON value");
      process.exitCode = 1;
      return;
    }
    try {
      payload = JSON.parse(payloadRaw);
    } catch {
      console.error("--payload must be valid JSON");
      process.exitCode = 1;
      return;
    }
  } else if (args.includes("--file")) {
    if (!filePath) {
      console.error("--file needs a path");
      process.exitCode = 1;
      return;
    }
    payload = JSON.parse(readFileSync(filePath, "utf8"));
  }

  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(
      remote,
      `/api/workflows/${encodeURIComponent(name)}/run`,
      "POST",
      { payload }
    );
    console.log(res.text);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const runtime = await openLoadedRuntime();
  try {
    const workflow = runtime.workflows.find((candidate) => candidate.name === name);
    if (!workflow) {
      console.error(
        `unknown workflow "${name}". Available: ${runtime.workflows.map((w) => w.name).join(", ")}`
      );
      process.exitCode = 1;
      return;
    }
    const result = await runLocally(runtime, workflow, payload);
    console.log(`\n${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
    if (result.error) console.log(`error: ${result.error}`);
    console.log(`exports: ${JSON.stringify(result.exports, null, 2)}`);
    if (result.status === "failed" || result.status === "timed_out") process.exitCode = 1;
  } finally {
    runtime.store.close();
  }
}

async function commandSetEnabled(args: string[], enabled: boolean): Promise<void> {
  const positional = stripFlags(args, ["--url"]);
  const name = positional[0];
  if (!name) {
    console.error(`usage: ${enabled ? "enable" : "disable"} <workflow> [--url http://host:3000]`);
    process.exitCode = 1;
    return;
  }
  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(remote, `/api/workflows/${encodeURIComponent(name)}`, "PATCH", {
      enabled,
    });
    if (!res.ok) {
      console.error(res.text);
      process.exitCode = 1;
      return;
    }
    console.log(`${enabled ? "enabled" : "paused"} ${name}`);
    return;
  }

  const runtime = await openLoadedRuntime();
  try {
    const workflow = runtime.workflows.find((candidate) => candidate.name === name);
    if (!workflow) {
      console.error(`unknown workflow "${name}"`);
      process.exitCode = 1;
      return;
    }
    runtime.store.setWorkflowEnabled(name, enabled);
    console.log(`${enabled ? "enabled" : "paused"} ${name}`);
  } finally {
    runtime.store.close();
  }
}

async function commandSnapshot(args: string[], deprecated = false): Promise<void> {
  if (deprecated) {
    console.warn("`deploy` is deprecated; use `flowkit snapshot` instead");
  }
  const positional = stripFlags(args, ["--note", "--url"], ["--json"]);
  const name = positional[0];
  if (!name) {
    console.error("usage: snapshot <workflow> [--note text] [--json] [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }
  const note = flagValue(args, "--note");
  const json = args.includes("--json");
  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(
      remote,
      `/api/workflows/${encodeURIComponent(name)}/versions`,
      "POST",
      { note }
    );
    if (!res.ok) {
      console.error(res.text);
      process.exitCode = 1;
      return;
    }
    const parsed = JSON.parse(res.text) as { version: number };
    if (json) {
      console.log(
        JSON.stringify({ ok: true, workflow: name, version: parsed.version, note: note ?? null })
      );
    } else {
      console.log(`saved snapshot ${name} v${parsed.version}`);
    }
    return;
  }

  const actor = actorName();
  const runtime = await openLoadedRuntime();
  try {
    const version = createSnapshot(runtime, name, { note, actor });
    if (json) {
      console.log(JSON.stringify({ ok: true, workflow: name, version, actor, note: note ?? null }));
    } else {
      console.log(`saved snapshot ${name} v${version}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    runtime.store.close();
  }
}

async function commandVersions(args: string[]): Promise<void> {
  const positional = stripFlags(args, ["--url"], ["--json"]);
  const name = positional[0];
  if (!name) {
    console.error("usage: versions <workflow> [--json] [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }
  const json = args.includes("--json");
  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(remote, `/api/workflows/${encodeURIComponent(name)}/versions`, "GET");
    if (!res.ok) {
      console.error(res.text);
      process.exitCode = 1;
      return;
    }
    if (json) {
      console.log(res.text);
    } else {
      const parsed = JSON.parse(res.text) as {
        activeVersion: number | null;
        versions: Array<{
          version: number;
          active: boolean;
          note: string | null;
          actor: string | null;
          createdAt: string;
          stepCount: number;
        }>;
      };
      console.log(`active: ${parsed.activeVersion ? `v${parsed.activeVersion}` : "none"}`);
      for (const version of parsed.versions) {
        console.log(
          `  ${version.active ? "*" : " "} v${version.version}  ${version.createdAt}  ${version.stepCount} step(s)${
            version.note ? `  ${version.note}` : ""
          }${version.actor ? `  by ${version.actor}` : ""}`
        );
      }
    }
    return;
  }

  const runtime = await openLoadedRuntime();
  try {
    const activeVersion = runtime.store.getWorkflowMeta(name)?.activeVersion ?? null;
    const versions = runtime.store.listVersions(name);
    if (json) {
      console.log(JSON.stringify({ workflow: name, activeVersion, versions }, null, 2));
      return;
    }
    console.log(`active: ${activeVersion ? `v${activeVersion}` : "none"}`);
    if (versions.length === 0) {
      console.log("no snapshots yet");
      return;
    }
    for (const version of versions) {
      console.log(
        `  ${version.active ? "*" : " "} v${version.version}  ${version.createdAt}  ${
          version.stepCount
        } step(s)${version.note ? `  ${version.note}` : ""}${
          version.actor ? `  by ${version.actor}` : ""
        }`
      );
    }
  } finally {
    runtime.store.close();
  }
}

async function commandRollback(args: string[]): Promise<void> {
  const positional = stripFlags(args, ["--url"], ["--json"]);
  const name = positional[0];
  const version = Number(positional[1]);
  if (!name || !Number.isInteger(version) || version < 1) {
    console.error("usage: rollback <workflow> <version> [--json] [--url http://host:3000]");
    process.exitCode = 1;
    return;
  }
  const json = args.includes("--json");
  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL;
  if (remote) {
    const res = await remoteCall(
      remote,
      `/api/workflows/${encodeURIComponent(name)}/rollback`,
      "POST",
      { version }
    );
    if (!res.ok) {
      console.error(res.text);
      process.exitCode = 1;
      return;
    }
    if (json) {
      console.log(res.text);
    } else {
      const parsed = JSON.parse(res.text) as { version: number; backupVersion: number | null };
      console.log(
        `rolled ${name} back to version ${parsed.version}${
          parsed.backupVersion ? ` (saved backup v${parsed.backupVersion})` : ""
        }`
      );
    }
    return;
  }

  const actor = actorName();
  const runtime = await openLoadedRuntime();
  try {
    const result = rollbackWorkflow(runtime, name, version, { actor });
    if (json) {
      console.log(
        JSON.stringify({
          ok: true,
          workflow: name,
          version: result.version,
          backupVersion: result.backupVersion,
        })
      );
    } else {
      console.log(
        `rolled ${name} back to version ${result.version}${
          result.backupVersion ? ` (saved backup v${result.backupVersion})` : ""
        }`
      );
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    runtime.store.close();
  }
}

async function commandLogs(args: string[]): Promise<void> {
  const positional = stripFlags(args, ["--workflow", "--limit"], ["--json"]);
  const workflow = flagValue(args, "--workflow") ?? positional[0];
  const limitRaw = flagValue(args, "--limit");
  const limit = limitRaw !== undefined ? Number(limitRaw) : 20;
  const runtime = await openLoadedRuntime();
  try {
    const runs = runtime.store.searchRuns({
      workflow,
      limit: Number.isFinite(limit) ? limit : 20,
    });
    if (args.includes("--json")) {
      console.log(JSON.stringify(runs, null, 2));
      return;
    }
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
  } finally {
    runtime.store.close();
  }
}

async function commandShow(args: string[]): Promise<void> {
  const positional = stripFlags(args, [], ["--json"]);
  const id = positional[0];
  if (!id) {
    console.error("usage: show <runId> [--json]");
    process.exitCode = 1;
    return;
  }
  const runtime = await openLoadedRuntime();
  try {
    const detail = runtime.store.getRun(id);
    if (!detail) {
      console.error(`run ${id} not found`);
      process.exitCode = 1;
      return;
    }
    if (args.includes("--json")) {
      console.log(JSON.stringify(detail, null, 2));
      return;
    }
    const { run, steps } = detail;
    const duration = run.duration_ms === null ? "-" : `${run.duration_ms}ms`;
    console.log(`${run.id}  ${run.status.toUpperCase()}  ${run.workflow}  ${duration}`);
    console.log(`started ${run.started_at}${run.finished_at ? `  finished ${run.finished_at}` : ""}  trigger ${run.trigger}`);
    if (run.error) console.log(`error: ${run.error}`);
    if (steps.length > 0) {
      console.log("steps:");
      for (const step of steps) {
        const stepDuration = step.duration_ms === null ? "-" : `${step.duration_ms}ms`;
        console.log(
          `  ${step.step.padEnd(24)} ${step.status.padEnd(10)} ${stepDuration}${
            step.error ? `  ${step.error}` : ""
          }`
        );
      }
    }
  } finally {
    runtime.store.close();
  }
}

async function commandResume(args: string[]): Promise<void> {
  const positional = stripFlags(args, []);
  const id = positional[0];
  const runtime = await openLoadedRuntime();
  try {
    if (!id) {
      const recovery = recoverUnfinishedRuns(
        runtime.store,
        runtime.workflows,
        (message) => console.log(message),
        { emit: createEmitter(runtime) }
      );
      console.log(
        `resumed ${recovery.resumed.length}, requeued ${recovery.requeued.length}, failed ${recovery.failed.length}`
      );
      const outcomes = await Promise.allSettled(recovery.pending);
      await drainDispatchedRuns();
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          const value = outcome.value as { id: string; status: string; durationMs: number };
          console.log(`  ${value.id} ${value.status} (${value.durationMs}ms)`);
        } else {
          console.log(`  failed: ${String(outcome.reason)}`);
        }
      }
      return;
    }

    const detail = runtime.store.getRun(id);
    if (!detail) {
      console.error(`run ${id} not found`);
      process.exitCode = 1;
      return;
    }
    if (detail.run.status !== "suspended") {
      console.error(`run ${id} is not suspended (status: ${detail.run.status})`);
      process.exitCode = 1;
      return;
    }
    const workflow = runtime.workflows.find((candidate) => candidate.name === detail.run.workflow);
    if (!workflow) {
      console.error(`workflow "${detail.run.workflow}" no longer exists`);
      process.exitCode = 1;
      return;
    }
    let event: Event;
    try {
      event = JSON.parse(detail.run.event ?? "null") as Event;
    } catch {
      console.error("stored event is not valid JSON");
      process.exitCode = 1;
      return;
    }
    if (!event) {
      console.error("run has no event");
      process.exitCode = 1;
      return;
    }
    const suspension = runtime.store.getSuspension(id);
    if (suspension) {
      runtime.store.setSuspension({ ...suspension, resumeAt: new Date().toISOString() });
    }
    const queued = dispatch(runtime.store, workflow, event, {
      emit: createEmitter(runtime),
      runId: id,
      resume: true,
    });
    if (!queued) {
      console.error("queue is full");
      process.exitCode = 1;
      return;
    }
    const result = await queued.done;
    await drainDispatchedRuns();
    console.log(`${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
    if (result.status === "failed" || result.status === "timed_out") process.exitCode = 1;
  } finally {
    runtime.store.close();
  }
}

async function commandEvents(args: string[]): Promise<void> {
  const positional = stripFlags(args, ["--workflow", "--trigger", "--limit"], ["--json"]);
  const workflow = flagValue(args, "--workflow") ?? positional[0];
  const trigger = flagValue(args, "--trigger");
  const limitRaw = flagValue(args, "--limit");
  const limit = limitRaw !== undefined ? Number(limitRaw) : 30;
  const runtime = await openLoadedRuntime();
  try {
    const events = runtime.store.listEvents({
      workflow,
      trigger,
      limit: Number.isFinite(limit) ? limit : 30,
    });
    if (args.includes("--json")) {
      console.log(JSON.stringify(events, null, 2));
      return;
    }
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
  } finally {
    runtime.store.close();
  }
}

async function commandReplay(args: string[]): Promise<void> {
  const positional = stripFlags(args, []);
  const id = positional[0];
  if (!id) {
    console.error("usage: replay <eventId|runId>");
    process.exitCode = 1;
    return;
  }
  const runtime = await openLoadedRuntime();
  try {
    const run = runtime.store.getRun(id);
    const stored = run ? undefined : runtime.store.getEvent(id);
    const workflowName = run?.run.workflow ?? stored?.workflow;
    if (!workflowName) {
      console.error(`run or event ${id} not found`);
      process.exitCode = 1;
      return;
    }
    const workflow = runtime.workflows.find((candidate) => candidate.name === workflowName);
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
    const queued = dispatch(runtime.store, workflow, event, {
      emit: createEmitter(runtime),
    });
    if (!queued) {
      console.error("queue is full");
      process.exitCode = 1;
      return;
    }
    const result = await queued.done;
    await drainDispatchedRuns();
    console.log(`${result.status.toUpperCase()} ${result.id} (${result.durationMs}ms)`);
    if (result.status === "failed" || result.status === "timed_out") process.exitCode = 1;
  } finally {
    runtime.store.close();
  }
}

async function commandExport(args: string[]): Promise<void> {
  const positional = stripFlags(args, ["--out"]);
  const name = positional[0];
  if (!name) {
    console.error("usage: export <workflow> [--out file.ts]");
    process.exitCode = 1;
    return;
  }
  const out = flagValue(args, "--out");
  const runtime = await openLoadedRuntime();
  try {
    const workflow = runtime.workflows.find((candidate) => candidate.name === name);
    if (!workflow) {
      console.error(`unknown workflow "${name}"`);
      process.exitCode = 1;
      return;
    }
    const source = workflowSourceFor(workflow, name, readSteps(runtime.store, name));
    if (out) {
      writeFileSync(out, source, "utf8");
      console.log(`wrote ${out}`);
    } else {
      console.log(source);
    }
  } finally {
    runtime.store.close();
  }
}

async function commandBundle(args: string[]): Promise<void> {
  const clean = stripFlags(args, ["--workflows", "--on-conflict"], ["--include-stores"]);
  const action = clean[0];
  if (action === "export") {
    const out = clean[1] ?? "flowkit-bundle.json";
    const namesRaw = flagValue(args, "--workflows");
    const names = namesRaw
      ? namesRaw
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
      : undefined;
    const includeStores = args.includes("--include-stores");
    const runtime = await openLoadedRuntime();
    try {
      const bundle = exportBundle(runtime, { names, includeStores });
      writeFileSync(out, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
      console.log(`wrote ${out} (${bundle.workflows.length} workflow(s))`);
    } finally {
      runtime.store.close();
    }
    return;
  }
  if (action === "import") {
    const file = clean[1];
    if (!file) {
      console.error("usage: bundle import <in.json> [--on-conflict skip|overwrite|error]");
      process.exitCode = 1;
      return;
    }
    const onConflict = flagValue(args, "--on-conflict") ?? "skip";
    if (onConflict !== "skip" && onConflict !== "overwrite" && onConflict !== "error") {
      console.error("on-conflict must be skip, overwrite or error");
      process.exitCode = 1;
      return;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const runtime = await openLoadedRuntime();
    try {
      const result = importBundleData(runtime, parsed, onConflict);
      console.log(
        `imported ${result.imported}, skipped ${result.skipped}, overwritten ${result.overwritten}` +
          (result.stores ? `, store records ${result.stores}` : "")
      );
    } finally {
      runtime.store.close();
    }
    return;
  }
  console.error(
    "usage: bundle export [out.json] [--workflows a,b] [--include-stores]\n       bundle import <in.json> [--on-conflict skip|overwrite|error]"
  );
  process.exitCode = 1;
}

async function commandSecrets(args: string[]): Promise<void> {
  const clean = stripFlags(args, []);
  const action = clean[0] ?? "list";
  const runtime = await openLoadedRuntime();
  try {
    if (action === "list") {
      const secrets = runtime.store.listSecrets();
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
      runtime.store.setSecret(name, value);
      console.log(`set ${name}`);
      return;
    }
    if (action === "delete") {
      const name = clean[1];
      if (!name) {
        console.error("usage: secrets delete NAME");
        process.exitCode = 1;
        return;
      }
      runtime.store.deleteSecret(name);
      console.log(`deleted ${name}`);
      return;
    }
    console.error(`unknown secrets action "${action}"; use list, set or delete`);
    process.exitCode = 1;
  } finally {
    runtime.store.close();
  }
}

async function commandBackup(args: string[]): Promise<void> {
  const positional = stripFlags(args, []);
  const runtime = openRuntime();
  const target = positional[0] ?? join(dataDir(), `backup-${Date.now()}.db`);
  const tmp = `${target}.tmp-${Date.now()}`;
  try {
    runtime.store.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    renameSync(tmp, target);
  } catch (err) {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
    throw err;
  } finally {
    runtime.store.close();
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
  const positional = stripFlags(args, []);
  const file = positional[0];
  if (!file) {
    console.error("usage: restore <backup.db>");
    process.exitCode = 1;
    return;
  }
  try {
    validateBackup(file);
    const target = storePath();
    mkdirSync(dataDir(), { recursive: true });
    if (existsSync(target)) {
      const safety = `${target}.bak-${Date.now()}`;
      copyFileSync(target, safety);
      console.log(`saved current database to ${safety}`);
    }
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${target}${suffix}`)) rmSync(`${target}${suffix}`, { force: true });
    }
    copyFileSync(file, target);
    console.log(`restored ${file} → ${target}. Restart the server to load it.`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

async function commandDev(args: string[]): Promise<void> {
  const portRaw = flagValue(args, "--port") ?? process.env.PORT ?? "3000";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port ${JSON.stringify(portRaw)}`);
  }
  const host = flagValue(args, "--host") ?? process.env.HOST ?? "127.0.0.1";

  const runtime = openRuntime();
  await loadRuntimeWorkflows(runtime);
  setGlobalRunLimit(Number(process.env.FLOWKIT_MAX_ACTIVE_RUNS ?? 0));
  printWorkflows(runtime);

  const emit = createEmitter(runtime);
  const recovery = recoverUnfinishedRuns(
    runtime.store,
    runtime.workflows,
    (message) => console.log(message),
    { emit }
  );
  if (recovery.resumed.length > 0) {
    console.log(`resumed ${recovery.resumed.length} interrupted run(s)`);
  }
  if (recovery.requeued.length > 0) {
    console.log(`requeued ${recovery.requeued.length} waiting run(s)`);
  }

  let scheduler: SchedulerHandle | undefined;
  const app = startApp({
    runtime,
    port,
    host,
    reload: async () => {
      await loadRuntimeWorkflows(runtime);
      scheduler?.reload(runtime.workflows);
    },
  });
  const maintenance = startMaintenance(runtime);
  scheduler = startScheduler({
    store: runtime.store,
    workflows: runtime.workflows,
    emit,
  });

  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  console.log(`flowkit UI      http://${displayHost}:${app.port}/`);
  console.log(`flowkit API     http://${displayHost}:${app.port}/api/workflows`);
  for (const route of app.webhooks()) {
    console.log(`  webhook ${route.method ?? "ANY"} ${route.path}`);
  }

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\nshutting down (unfinished runs will resume on next start)");
    scheduler?.stop();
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
      runtime.store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function commandMcp(args: string[]): Promise<void> {
  // stdout carries JSON-RPC frames only; redirect incidental logs to stderr.
  const toStderr = (...items: unknown[]): void => {
    console.error(...items);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL?.trim();
  if (remote) {
    const token = process.env.FLOWKIT_TOKEN?.trim() || undefined;
    await serveMcpStdio(createRemoteMcpBackend(remote, token));
    return;
  }
  const runtime = await openLoadedRuntime();
  const backend = createLocalMcpBackend(runtime, {
    reload: async () => {
      await loadRuntimeWorkflows(runtime);
    },
    emit: createEmitter(runtime, () => undefined),
    actor: actorName(),
  });
  try {
    await serveMcpStdio(backend);
  } finally {
    runtime.store.close();
  }
}

async function commandImportPipedream(args: string[]): Promise<void> {
  const target = stripFlags(args, ["--url"])[0];
  if (!target) {
    throw new Error("usage: flowkit import-pipedream <workflow.json|export-dir> [--url http://host:3000]");
  }
  if (!existsSync(target)) throw new Error(`path not found: ${target}`);

  const files: string[] = [];
  const collect = (path: string): void => {
    const stat = statSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) {
        collect(join(path, entry));
      }
    } else if (path.toLowerCase().endsWith(".json") && basename(path).toLowerCase() !== "manifest.json") {
      files.push(path);
    }
  };
  collect(target);
  if (files.length === 0) throw new Error(`no Pipedream workflow .json files found in ${target}`);

  const remote = flagValue(args, "--url") ?? process.env.FLOWKIT_URL?.trim();
  let imported = 0;
  let skipped = 0;

  if (remote) {
    const token = process.env.FLOWKIT_TOKEN?.trim();
    for (const file of files) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        skipped += 1;
        continue;
      }
      if (!isPipedreamWorkflow(parsed)) {
        skipped += 1;
        continue;
      }
      const res = await fetch(`${remote.replace(/\/+$/, "")}/api/workflows/import`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ ...(parsed as Record<string, unknown>), filename: basename(file) }),
      });
      const data = (await res.json()) as { name?: string; warnings?: string[]; error?: string };
      if (!res.ok) {
        throw new Error(`import ${file} failed (${res.status}): ${data.error ?? "unknown error"}`);
      }
      imported += 1;
      console.log(`✓ imported ${data.name} (from ${basename(file)})`);
      for (const w of data.warnings ?? []) console.log(`  ⚠ ${w}`);
    }
    console.log(`done: ${imported} imported, ${skipped} skipped`);
    return;
  }

  const runtime = await openLoadedRuntime();
  try {
    const { store } = runtime;
    const existingNames = new Set<string>([
      ...runtime.workflows.map((wf) => wf.name),
      ...store.listWorkflows().map((meta) => meta.workflow),
    ]);
    for (const file of files) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        skipped += 1;
        continue;
      }
      if (!isPipedreamWorkflow(parsed)) {
        skipped += 1;
        continue;
      }
      const converted = convertPipedreamWorkflow(parsed as Record<string, unknown>, {
        existingNames,
        filename: basename(file),
      });
      const wf = converted.workflow;
      existingNames.add(wf.name);
      store.transaction(() => {
        store.upsertWorkflowMeta({
          workflow: wf.name,
          ...pickWorkflowMeta({
            displayName: wf.displayName,
            category: wf.category,
            description: wf.description,
            triggers: wf.triggers,
            timeoutMs: wf.timeoutMs,
            retries: wf.retries,
            syncResponse: wf.syncResponse,
            muteAlerts: wf.muteAlerts,
            source: null,
          }),
          enabled: wf.enabled,
        });
        store.replaceWorkflowSteps(wf.name, toSeedStepInputs(wf.steps));
        store.markWorkflowSeeded(wf.name, false);
      });
      imported += 1;
      console.log(`✓ imported ${wf.name} (from ${basename(file)})`);
      for (const w of converted.warnings) console.log(`  ⚠ ${w}`);
    }
    console.log(`done: ${imported} imported, ${skipped} skipped`);
  } finally {
    runtime.store.close();
  }
}

function usage(): void {
  console.log(`flowkit — self-hosted automation runtime

usage:
  flowkit dev [--port N] [--host H]    UI + API + scheduler + recovery
  flowkit list                         list workflows with ACTIVE / PAUSED state
  flowkit run <workflow> [--payload '<json>'] [--file path] [--url http://host:3000]
  flowkit enable <workflow> [--url http://host:3000]
  flowkit disable <workflow> [--url http://host:3000]
  flowkit snapshot <workflow> [--note "..."] [--json] [--url http://host:3000]
  flowkit versions <workflow> [--json] [--url http://host:3000]
  flowkit rollback <workflow> <version> [--json] [--url http://host:3000]
  flowkit logs [workflow] [--limit N] [--json]
  flowkit show <runId> [--json]
  flowkit resume [runId]               resume a suspended run (or interrupted runs)
  flowkit events [workflow] [--limit N] [--json]
  flowkit replay <eventId|runId>
  flowkit export <workflow> [--out file.ts]
  flowkit bundle export [out.json] [--workflows a,b] [--include-stores]
  flowkit bundle import <in.json> [--on-conflict skip|overwrite|error]
  flowkit import-pipedream <file.json|dir> [--url http://host:3000]
  flowkit secrets [list|set KEY VALUE|delete KEY]
  flowkit backup [out.db]
  flowkit restore <in.db>
  flowkit mcp [--url http://host:3000]   MCP server over stdio (local data dir, or remote via --url/FLOWKIT_URL)

env:
  PORT                     UI/API port (default 3000)
  HOST                     bind address (default 127.0.0.1)
  FLOWKIT_DATA_DIR         sqlite + state directory (default .data)
  FLOWKIT_WORKFLOWS        workflow directory (default workflows)
  FLOWKIT_TOKEN            require this token for the UI/API (unset = local open mode)
  FLOWKIT_ACTOR            name recorded on snapshots (default local)
  FLOWKIT_MAX_ACTIVE_RUNS  global admission cap across workflows (0 = unlimited)
  FLOWKIT_LOG_FORMAT       text or json (default text)
  FLOWKIT_URL              default server URL for run, snapshot, rollback, enable, disable, mcp
`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (rest.includes("--env")) {
    console.error("the --env flag was removed; flowkit now has one runtime and one database");
    process.exitCode = 1;
    return;
  }
  try {
    switch (command) {
      case "dev":
        await commandDev(rest);
        return;
      case "resume":
        await commandResume(rest);
        return;
      case "list":
        await commandList();
        return;
      case "run":
      case "trigger":
        await commandRun(rest);
        return;
      case "enable":
        await commandSetEnabled(rest, true);
        return;
      case "disable":
        await commandSetEnabled(rest, false);
        return;
      case "snapshot":
        await commandSnapshot(rest, false);
        return;
      case "deploy":
        await commandSnapshot(rest, true);
        return;
      case "versions":
        await commandVersions(rest);
        return;
      case "rollback":
        await commandRollback(rest);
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
      case "export":
        await commandExport(rest);
        return;
      case "bundle":
        await commandBundle(rest);
        return;
      case "import-pipedream":
        await commandImportPipedream(rest);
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
      case "mcp":
        await commandMcp(rest);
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
