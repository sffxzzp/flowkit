import type { Event, Trigger, WorkflowStepDef } from "../sdk/types.ts";
import { defineWorkflow } from "../sdk/index.ts";
import { dispatch, newEventId } from "../runtime/dispatch.ts";
import { createEmitter } from "../runtime/emit.ts";
import { buildDashboard, isDashboardDays, runDetail } from "../runtime/insights.ts";
import type { Runtime } from "../runtime/runtime.ts";
import { readSteps, toSeedStepInputs } from "../runtime/steps.ts";
import { pickWorkflowMeta, type WorkflowMetaSource } from "../runtime/store/types.ts";
import { createSnapshot, rollbackWorkflow } from "../runtime/versions.ts";
import {
  assertNoRouteConflicts,
  optionalErrorWebhook,
  optionalNumber,
  validateTriggers,
} from "../server/context.ts";
import type { McpBackend, UpsertWorkflowInput } from "./tools.ts";

export type Emitter = (name: string, payload: unknown, meta?: { parentRunId?: string }) => string[];

export interface LocalMcpOptions {
  reload: () => Promise<void> | void;
  emit?: Emitter;
  actor?: string;
}

function nullableText(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error(`${field} must be a string or null`);
  return value.trim() || null;
}

/** MCP backend that operates directly on the local SQLite runtime. */
export function createLocalMcpBackend(runtime: Runtime, options: LocalMcpOptions): McpBackend {
  const actor = options.actor ?? "mcp";
  let fallbackEmit: Emitter | undefined;
  const emit: Emitter = (...args) => {
    if (options.emit) return options.emit(...args);
    fallbackEmit ??= createEmitter(runtime, () => undefined);
    return fallbackEmit(...args);
  };

  const findWorkflow = (name: string) => {
    const workflow = runtime.workflows.find((candidate) => candidate.name === name);
    if (!workflow) throw new Error(`unknown workflow "${name}"`);
    return workflow;
  };

  const getWorkflow = (name: string) => {
    const workflow = findWorkflow(name);
    const meta = runtime.store.getWorkflowMeta(name);
    const steps = workflow.declarative ? readSteps(runtime.store, name) : workflow.steps ?? [];
    return {
      name: workflow.name,
      displayName: workflow.displayName ?? null,
      category: workflow.category ?? null,
      description: workflow.description ?? null,
      enabled: workflow.enabled !== false,
      source: workflow.source ?? null,
      declarative: Boolean(workflow.declarative),
      triggers: workflow.triggers,
      timeoutMs: workflow.timeoutMs ?? null,
      retries: workflow.retries ?? null,
      concurrency: workflow.concurrency ?? null,
      maxQueue: workflow.maxQueue ?? null,
      syncResponse: workflow.syncResponse ?? null,
      muteAlerts: workflow.muteAlerts === true,
      errorWebhookConfigured: Boolean(workflow.errorWebhook),
      activeVersion: meta?.activeVersion ?? null,
      versionCount: runtime.store.listVersions(name).length,
      steps,
    };
  };

  const listWorkflows = () =>
    runtime.workflows.map((workflow) => {
      const health = runtime.store.workflowHealth(workflow.name, 7);
      return {
        name: workflow.name,
        displayName: workflow.displayName ?? null,
        category: workflow.category ?? null,
        description: workflow.description ?? null,
        enabled: workflow.enabled !== false,
        triggers: workflow.triggers,
        health7d: { runs: health.runs, failures: health.failures },
      };
    });

  const upsertWorkflow = async (input: UpsertWorkflowInput) => {
    const name = input.name.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      throw new Error("invalid workflow name: use letters, digits, dashes or underscores");
    }
    const existing = runtime.workflows.find((candidate) => candidate.name === name);
    if (existing && !existing.declarative) {
      throw new Error(`workflow "${name}" is code-first and cannot be updated`);
    }
    const rawSteps = input.steps !== undefined ? input.steps : existing ? readSteps(runtime.store, name) : undefined;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      throw new Error(
        input.steps !== undefined
          ? "steps must be a non-empty array"
          : `steps are required to create workflow "${name}"`
      );
    }
    const steps = rawSteps as WorkflowStepDef[];
    const triggers: Trigger[] =
      input.triggers !== undefined ? validateTriggers(input.triggers) : existing?.triggers ?? [{ type: "manual" }];
    defineWorkflow({ name, triggers, steps });
    assertNoRouteConflicts(runtime, name, triggers);

    const meta: WorkflowMetaSource = { triggers };
    if (input.displayName !== undefined) meta.displayName = nullableText(input.displayName, "displayName");
    if (input.category !== undefined) meta.category = nullableText(input.category, "category");
    if (input.description !== undefined) meta.description = nullableText(input.description, "description");
    meta.timeoutMs = optionalNumber(input.timeoutMs, "timeoutMs");
    meta.retries = optionalNumber(input.retries, "retries");
    meta.concurrency = optionalNumber(input.concurrency, "concurrency");
    meta.maxQueue = optionalNumber(input.maxQueue, "maxQueue");
    if (input.syncResponse !== undefined) {
      if (input.syncResponse !== null && typeof input.syncResponse !== "boolean") {
        throw new Error("syncResponse must be a boolean or null");
      }
      meta.syncResponse = input.syncResponse;
    }
    if (input.muteAlerts !== undefined) {
      if (typeof input.muteAlerts !== "boolean") throw new Error("muteAlerts must be a boolean");
      meta.muteAlerts = input.muteAlerts;
    }
    if (input.errorWebhook !== undefined) {
      meta.errorWebhook = optionalErrorWebhook(input.errorWebhook) ?? null;
    }
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
      throw new Error("enabled must be a boolean");
    }
    const enabled =
      typeof input.enabled === "boolean"
        ? input.enabled
        : existing
          ? existing.enabled !== false
          : true;
    const stepInputs = toSeedStepInputs(steps);
    const source = existing?.source ?? null;

    runtime.store.transaction(() => {
      runtime.store.upsertWorkflowMeta({
        workflow: name,
        ...pickWorkflowMeta(meta),
        enabled,
        source,
      });
      runtime.store.replaceWorkflowSteps(name, stepInputs);
      runtime.store.markWorkflowSeeded(name, false);
    });
    await options.reload();
    return { ok: true, created: !existing, name, workflow: getWorkflow(name) };
  };

  const toggleWorkflow = async (name: string, enabled: boolean) => {
    findWorkflow(name);
    runtime.store.setWorkflowEnabled(name, enabled);
    await options.reload();
    return { ok: true, name, enabled };
  };

  const runWorkflow = async (input: { name: string; payload?: unknown; wait?: boolean }) => {
    const workflow = findWorkflow(input.name);
    const event: Event = {
      id: newEventId("evt_manual"),
      type: "manual",
      at: new Date().toISOString(),
      payload: input.payload === undefined ? {} : input.payload,
      headers: {},
      query: {},
    };
    const queued = dispatch(runtime.store, workflow, event, { emit });
    if (!queued) throw new Error("queue is full");
    if (!input.wait) {
      queued.done.catch(() => undefined);
      return { runId: queued.runId, waited: false, status: "queued" };
    }
    const result = await queued.done;
    return {
      runId: queued.runId,
      waited: true,
      status: result.status,
      durationMs: result.durationMs,
      error: result.error ?? null,
      exports: result.exports,
    };
  };

  const listRuns = (input: { workflow?: string; status?: string; limit?: number; offset?: number }) => {
    const filters = { workflow: input.workflow, status: input.status };
    const runs = runtime.store.searchRuns({
      ...filters,
      limit: input.limit ?? 50,
      offset: input.offset ?? 0,
    });
    const total = runtime.store.countRuns(filters);
    return { runs, total };
  };

  const getRun = (id: string) => {
    const detail = runDetail(runtime.store, id);
    if (!detail) throw new Error(`run "${id}" not found`);
    return detail;
  };

  const snapshot = async (input: { name: string; note?: string }) => {
    findWorkflow(input.name);
    const version = createSnapshot(runtime, input.name, {
      note: input.note?.trim() || undefined,
      actor,
    });
    await options.reload();
    return { ok: true, name: input.name, version };
  };

  const rollback = async (input: { name: string; version: number }) => {
    findWorkflow(input.name);
    const result = rollbackWorkflow(runtime, input.name, input.version, { actor });
    await options.reload();
    return {
      ok: true,
      name: input.name,
      version: result.version,
      backupVersion: result.backupVersion,
    };
  };

  const dashboard = (days: number) => {
    if (!isDashboardDays(days)) throw new Error("days must be 1, 7, 14 or 30");
    return buildDashboard(runtime, days);
  };

  return {
    listWorkflows,
    getWorkflow,
    upsertWorkflow,
    toggleWorkflow,
    runWorkflow,
    listRuns,
    getRun,
    createSnapshot: snapshot,
    rollbackWorkflow: rollback,
    getDashboard: dashboard,
  };
}
