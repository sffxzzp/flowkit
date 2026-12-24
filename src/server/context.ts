import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import type { Event, PollFormat, Trigger, Workflow, WorkflowStepKind } from "../sdk/types.ts";
import { normalizeLanguage } from "../runtime/code/index.ts";
import { dispatch, queueSnapshot, type DispatchResult } from "../runtime/dispatch.ts";
import { createEmitter } from "../runtime/emit.ts";
import { workflowsDir } from "../runtime/paths.ts";
import type { Runtime } from "../runtime/runtime.ts";
import { cronNextRuns } from "../runtime/scheduler.ts";
import { applyMeta, applySteps, readSteps } from "../runtime/steps.ts";
import type { Store } from "../runtime/store.ts";
import { hasUnsavedSnapshotChanges } from "../runtime/versions.ts";
import { validateWebhookPath, webhookBase } from "../runtime/webhooks.ts";
import { errorMessage, sendJson } from "./router.ts";

export interface WebhookRoute {
  workflow: Workflow;
  trigger: Trigger;
  method?: string;
  /** Bare path the runtime answers on, e.g. /hooks/my-hook. */
  path: string;
}

export interface StepView {
  name: string;
  kind: WorkflowStepKind;
  language: string;
  code: string;
  delayMs: number | null;
  packages: string[] | null;
  env: Record<string, string> | null;
  retries: number | null;
  timeoutMs: number | null;
  condition: string | null;
  continueOnError: boolean;
  editable: boolean;
  file?: string | null;
}

export interface WorkflowView {
  name: string;
  displayName: string | null;
  category: string | null;
  description: string | null;
  enabled: boolean;
  source: string | null;
  triggers: Trigger[];
  webhooks: Array<{ path: string; url: string; method: string }>;
  concurrency: number;
  maxQueue: number;
  timeoutMs: number;
  retries: number;
  syncResponse: boolean;
  muteAlerts: boolean;
  errorWebhook: string | null;
  health7d: { runs: number; failures: number };
  queue: ReturnType<typeof queueSnapshot>;
  lastRun: ReturnType<Store["listRuns"]>[number] | null;
  editable: boolean;
  declarative: boolean;
  activeVersion: number | null;
  unsnapshottedChanges: boolean;
  versionCount: number;
  steps: StepView[];
}

export interface ServerContext {
  runtime: Runtime;
  reload: () => Promise<void>;
  log: (message: string) => void;
  actor: string;
  authEnabled: boolean;
  activeStreams: Set<ServerResponse>;
  emitter: (name: string, payload: unknown, meta?: { parentRunId?: string }) => string[];
  describe: (workflow: Workflow) => WorkflowView;
  findWorkflow: (name: string) => Workflow | undefined;
  requireWorkflow: (res: ServerResponse, name: string) => Workflow | undefined;
  enqueueRun: (
    res: ServerResponse,
    workflow: Workflow,
    event: Event
  ) => DispatchResult | null;
  applyWorkflowEdits: (workflow: Workflow) => void;
  webhookRoutes: () => WebhookRoute[];
  findWebhook: (path: string) => WebhookRoute | undefined;
}

export interface RouteRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  path: string;
  ctx: ServerContext;
}

export function createServerContext(options: {
  runtime: Runtime;
  reload: () => Promise<void>;
  log: (message: string) => void;
  actor: string;
  authEnabled: boolean;
}): ServerContext {
  const activeStreams = new Set<ServerResponse>();
  const emit = createEmitter(options.runtime, options.log);

  const findWorkflow = (name: string): Workflow | undefined =>
    options.runtime.workflows.find((candidate) => candidate.name === name);

  const stepViewsFor = (workflow: Workflow): StepView[] => {
    if (workflow.declarative) {
      return (workflow.steps ?? []).map((step) => ({
        name: step.name,
        kind: step.kind ?? "code",
        language:
          step.kind === "delay" || step.kind === "http" || step.kind === "filter"
            ? ""
            : step.language ?? "node",
        code: step.code ?? "",
        delayMs: step.kind === "delay" ? step.delayMs ?? 0 : null,
        packages: step.packages ?? null,
        env: step.env ?? null,
        retries: step.retries ?? null,
        timeoutMs: step.timeoutMs ?? null,
        condition: step.condition ?? null,
        continueOnError: Boolean(step.continueOnError),
        editable: true,
        file: step.file ?? null,
      }));
    }
    const last = options.runtime.store.listRuns(workflow.name, 1)[0];
    const detail = last ? options.runtime.store.getRun(last.id) : undefined;
    const fromRun = (detail?.steps ?? []).map<StepView>((step) => ({
      name: step.step,
      kind: "code",
      language: step.language ?? "node",
      code: step.source ?? "",
      delayMs: null,
      packages: null,
      env: null,
      retries: null,
      timeoutMs: null,
      condition: null,
      continueOnError: false,
      editable: false,
      file: null,
    }));
    if (fromRun.some((step) => step.code.trim().length > 0)) return fromRun;

    // Before the first run (or when a run captured no source), show the
    // workflow module itself as a read-only preview.
    if (!workflow.source) return fromRun;
    try {
      const file = join(workflowsDir(), basename(workflow.source));
      if (!existsSync(file)) return fromRun;
      const code = readFileSync(file, "utf8");
      if (!code) return fromRun;
      return [
        {
          name: workflow.name,
          kind: "code",
          language: workflow.source.endsWith(".py") ? "python" : "node",
          code,
          delayMs: null,
          packages: null,
          env: null,
          retries: null,
          timeoutMs: null,
          condition: null,
          continueOnError: false,
          editable: false,
          file: workflow.source,
        },
      ];
    } catch {
      return fromRun;
    }
  };

  const webhookUrls = (workflow: Workflow): WorkflowView["webhooks"] => {
    const result: WorkflowView["webhooks"] = [];
    for (const trigger of workflow.triggers) {
      if (trigger.type !== "webhook") continue;
      const base = webhookBase(trigger);
      if (!base) continue;
      result.push({
        path: base,
        url: base,
        method: trigger.method?.toUpperCase() ?? "ANY",
      });
    }
    return result;
  };

  const describe = (workflow: Workflow): WorkflowView => {
    const { store } = options.runtime;
    const meta = store.getWorkflowMeta(workflow.name);
    const activeVersion = meta?.activeVersion ?? null;
    const declarative = Boolean(workflow.declarative);
    return {
      name: workflow.name,
      displayName: workflow.displayName ?? null,
      category: workflow.category ?? null,
      description: workflow.description ?? null,
      enabled: workflow.enabled !== false,
      source: workflow.source ?? null,
      triggers: workflow.triggers,
      webhooks: webhookUrls(workflow),
      concurrency: workflow.concurrency ?? 1,
      maxQueue: workflow.maxQueue ?? 100,
      timeoutMs: workflow.timeoutMs ?? 60_000,
      retries: workflow.retries ?? 0,
      syncResponse: Boolean(workflow.syncResponse),
      muteAlerts: workflow.muteAlerts === true,
      errorWebhook: workflow.errorWebhook ?? null,
      health7d: (() => {
        const health = store.workflowHealth(workflow.name, 7);
        return { runs: health.runs, failures: health.failures };
      })(),
      queue: queueSnapshot(workflow),
      lastRun: store.listRuns(workflow.name, 1)[0] ?? null,
      editable: declarative,
      declarative,
      activeVersion,
      unsnapshottedChanges: declarative ? hasUnsavedSnapshotChanges(options.runtime, workflow) : false,
      versionCount: store.listVersions(workflow.name).length,
      steps: stepViewsFor(workflow),
    };
  };

  const webhookRoutes = (): WebhookRoute[] => {
    const routes: WebhookRoute[] = [];
    for (const workflow of options.runtime.workflows) {
      for (const trigger of workflow.triggers) {
        if (trigger.type !== "webhook") continue;
        const path = webhookBase(trigger);
        if (!path) continue;
        routes.push({ workflow, trigger, method: trigger.method, path });
      }
    }
    return routes;
  };

  const findWebhook = (path: string): WebhookRoute | undefined => {
    for (const workflow of options.runtime.workflows) {
      for (const trigger of workflow.triggers) {
        if (trigger.type !== "webhook") continue;
        if (webhookBase(trigger) === path) {
          return { workflow, trigger, method: trigger.method, path };
        }
      }
    }
    return undefined;
  };

  const enqueueRun = (
    res: ServerResponse,
    workflow: Workflow,
    event: Event
  ): DispatchResult | null => {
    const queued = dispatch(options.runtime.store, workflow, event, { emit });
    if (!queued) {
      res.setHeader("retry-after", "5");
      sendJson(res, 429, { error: "queue_full", retryAfter: 5 });
    }
    return queued;
  };

  const requireWorkflow = (res: ServerResponse, name: string): Workflow | undefined => {
    const workflow = findWorkflow(name);
    if (!workflow) {
      sendJson(res, 404, { error: `unknown workflow "${name}"` });
      return undefined;
    }
    return workflow;
  };

  const applyWorkflowEdits = (workflow: Workflow): void => {
    const meta = options.runtime.store.getWorkflowMeta(workflow.name);
    if (workflow.declarative) {
      if (meta) {
        workflow.displayName = meta.displayName ?? undefined;
        workflow.category = meta.category ?? undefined;
        workflow.description = meta.description ?? undefined;
        workflow.triggers = meta.triggers.length > 0 ? meta.triggers : [{ type: "manual" }];
        workflow.timeoutMs = meta.timeoutMs ?? undefined;
        workflow.retries = meta.retries ?? undefined;
        workflow.concurrency = meta.concurrency ?? undefined;
        workflow.maxQueue = meta.maxQueue ?? undefined;
        workflow.syncResponse = meta.syncResponse ?? undefined;
        workflow.muteAlerts = meta.muteAlerts === true;
        workflow.errorWebhook = meta.errorWebhook ?? undefined;
        workflow.enabled = meta.enabled;
      }
      applySteps(workflow, readSteps(options.runtime.store, workflow.name));
      return;
    }
    // Code-first bodies live in their .ts files; metadata overrides never replace the body.
    applyMeta(workflow, meta);
  };

  return {
    runtime: options.runtime,
    reload: options.reload,
    log: options.log,
    actor: options.actor,
    authEnabled: options.authEnabled,
    activeStreams,
    emitter: emit,
    describe,
    findWorkflow,
    requireWorkflow,
    enqueueRun,
    applyWorkflowEdits,
    webhookRoutes,
    findWebhook,
  };
}

export function validateTriggers(input: unknown): Trigger[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error("at least one trigger is required");
  }
  const triggers: Trigger[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== "object") throw new Error("trigger must be an object");
    const value = raw as Record<string, unknown>;
    const type = value.type;
    let trigger: Trigger;
    switch (type) {
      case "manual":
        trigger = {
          type: "manual",
          name: typeof value.name === "string" ? value.name : undefined,
        };
        break;
      case "webhook": {
        if (typeof value.path !== "string" || !value.path.trim()) {
          throw new Error("webhook trigger needs a path");
        }
        const validPath = validateWebhookPath(value.path);
        if (
          value.secret !== undefined &&
          value.secret !== null &&
          (typeof value.secret !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.secret))
        ) {
          throw new Error("webhook secret must be a secret name (letters, digits, underscores)");
        }
        trigger = {
          type: "webhook",
          path: validPath,
          method:
            typeof value.method === "string" && value.method.trim()
              ? value.method.trim().toUpperCase()
              : undefined,
          secret:
            typeof value.secret === "string" && value.secret.trim()
              ? value.secret.trim()
              : undefined,
        };
        break;
      }
      case "cron": {
        if (typeof value.schedule !== "string" || !value.schedule.trim()) {
          throw new Error("cron trigger needs a schedule");
        }
        const timezone =
          typeof value.timezone === "string" && value.timezone.trim()
            ? value.timezone.trim()
            : undefined;
        try {
          cronNextRuns(value.schedule.trim(), timezone, 1);
        } catch (err) {
          throw new Error(
            `invalid cron schedule or timezone: ${errorMessage(err)} ("${value.schedule}")`
          );
        }
        trigger = {
          type: "cron",
          schedule: value.schedule.trim(),
          timezone,
          catchUp: value.catchUp === true ? true : undefined,
        };
        break;
      }
      case "poll": {
        if (typeof value.url !== "string" || !/^https?:\/\//.test(value.url)) {
          throw new Error("poll trigger needs an http(s) url");
        }
        const interval = Number(value.interval ?? 60);
        if (!Number.isFinite(interval) || interval < 10) {
          throw new Error("poll interval must be at least 10 seconds");
        }
        let format: PollFormat | undefined;
        if (value.format !== undefined && value.format !== null && value.format !== "") {
          if (value.format !== "json" && value.format !== "rss" && value.format !== "text") {
            throw new Error("poll format must be json, rss or text");
          }
          format = value.format;
        }
        trigger = {
          type: "poll",
          url: value.url,
          interval,
          path: typeof value.path === "string" ? value.path : undefined,
          idField: typeof value.idField === "string" ? value.idField : undefined,
          method: typeof value.method === "string" ? value.method : undefined,
          headers:
            value.headers && typeof value.headers === "object"
              ? (value.headers as Record<string, string>)
              : undefined,
          body: value.body,
          name: typeof value.name === "string" ? value.name : undefined,
          format,
        };
        break;
      }
      case "event": {
        if (typeof value.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value.name)) {
          throw new Error("event trigger needs a name (letters, digits, . _ : -)");
        }
        trigger = { type: "event", name: value.name };
        break;
      }
      default:
        throw new Error(`unknown trigger type ${JSON.stringify(type)}`);
    }
    const key = triggerKey(trigger);
    if (seen.has(key)) throw new Error(`duplicate trigger ${key}`);
    seen.add(key);
    triggers.push(trigger);
  }
  return triggers;
}

export function assertNoRouteConflicts(
  runtime: Runtime,
  workflowName: string,
  triggers: Trigger[]
): void {
  const occupied = new Map<string, string>();
  for (const workflow of runtime.workflows) {
    if (workflow.name === workflowName) continue;
    for (const trigger of workflow.triggers) {
      const base = webhookBase(trigger);
      if (!base) continue;
      const existing = occupied.get(base);
      if (existing && existing !== workflow.name) {
        throw new Error(`webhook path ${base} is already used by workflow "${existing}"`);
      }
      occupied.set(base, workflow.name);
    }
  }
  const local = new Set<string>();
  for (const trigger of triggers) {
    const base = webhookBase(trigger);
    if (!base) continue;
    if (local.has(base)) {
      throw new Error(`webhook path ${base} is used more than once in workflow "${workflowName}"`);
    }
    local.add(base);
    const existing = occupied.get(base);
    if (existing && existing !== workflowName) {
      throw new Error(`webhook path ${base} is already used by workflow "${existing}"`);
    }
  }
}

export function validateStepName(name: unknown): string {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw new Error("step name must be letters, digits, dashes or underscores");
  }
  return name;
}

export function optionalNumber(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${field} must be a positive number`);
  return number;
}

export function optionalErrorWebhook(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("errorWebhook must be a string or null");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed)) throw new Error("errorWebhook must be an http(s) URL");
  return trimmed;
}

export function stepInput(body: Record<string, unknown>): {
  kind?: WorkflowStepKind;
  code?: string;
  language?: string;
  delayMs?: number | null;
  packages?: string[] | null;
  env?: Record<string, string> | null;
  retries?: number | null;
  timeoutMs?: number | null;
  condition?: string | null;
  continueOnError?: boolean;
} {
  const out: ReturnType<typeof stepInput> = {};
  if (
    body.kind === "code" ||
    body.kind === "delay" ||
    body.kind === "http" ||
    body.kind === "filter"
  ) {
    out.kind = body.kind;
  }
  if (typeof body.code === "string") out.code = body.code;
  if (typeof body.language === "string") {
    if (body.language !== "") normalizeLanguage(body.language);
    out.language = body.language;
  }
  out.delayMs = optionalNumber(body.delayMs, "delayMs");
  if (body.packages === null) out.packages = null;
  else if (Array.isArray(body.packages)) {
    out.packages = body.packages.map((p) => String(p).trim()).filter(Boolean);
  }
  if (body.env === null) out.env = null;
  else if (body.env && typeof body.env === "object" && !Array.isArray(body.env)) {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
      if (!k.startsWith("FLOWKIT_")) cleanEnv[k] = String(v);
    }
    out.env = cleanEnv;
  }
  out.retries = optionalNumber(body.retries, "retries");
  out.timeoutMs = optionalNumber(body.timeoutMs, "timeoutMs");
  if (body.condition === null || typeof body.condition === "string") {
    out.condition = body.condition;
  }
  if (typeof body.continueOnError === "boolean") out.continueOnError = body.continueOnError;
  return out;
}

export function defaultStepCode(): string {
  return `export default defineComponent({
  async run({ steps, $ }) {
    $.export("ok", true);
    return { hello: "world" };
  },
});
`;
}

function triggerKey(trigger: Trigger): string {
  switch (trigger.type) {
    case "webhook":
      return `webhook:${trigger.method ?? "ANY"} ${trigger.path}`;
    case "cron":
      return `cron:${trigger.schedule}:${trigger.timezone ?? ""}`;
    case "manual":
      return "manual";
    case "poll":
      return `poll:${trigger.url}`;
    case "event":
      return `event:${trigger.name}`;
  }
}
