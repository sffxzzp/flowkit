import type { IncomingMessage, ServerResponse } from "node:http";
import type { Event, Trigger, Workflow, WorkflowStepKind } from "../sdk/types.ts";
import { normalizeLanguage } from "../runtime/code/index.ts";
import { dispatch, queueSnapshot, type DispatchResult } from "../runtime/dispatch.ts";
import { createEmitter } from "../runtime/emit.ts";
import {
  DEFAULT_ENV,
  ENVIRONMENTS,
  isEnvName,
  type EnvName,
  type RuntimeEnv,
} from "../runtime/environments.ts";
import { deployedVersionOf, pendingChanges } from "../runtime/publish.ts";
import { cronNextRuns } from "../runtime/scheduler.ts";
import { applyMeta, applySteps, readSteps } from "../runtime/steps.ts";
import type { Store } from "../runtime/store.ts";
import { validateWebhookPath, webhookBase, webhookPath } from "../runtime/webhooks.ts";
import { errorMessage, sendJson } from "./router.ts";

export interface WebhookRoute {
  env: EnvName;
  workflow: Workflow;
  trigger: Trigger;
  method?: string;
  /** Path the runtime answers on, including the environment prefix. */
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
  env: EnvName;
  description: string | null;
  source: string | null;
  triggers: Trigger[];
  webhooks: Array<{ path: string; url: string; method: string }>;
  concurrency: number;
  maxQueue: number;
  timeoutMs: number;
  syncResponse: boolean;
  queue: {
    active: number;
    pending: number;
    rejected: number;
    oldestWaitMs: number;
    concurrency: number;
    maxQueue: number;
  };
  lastRun: ReturnType<Store["listRuns"]>[number] | null;
  editable: boolean;
  declarative: boolean;
  deployedVersion: number | null;
  pendingChanges: boolean;
  steps: StepView[];
}

export interface ServerContext {
  envs: Record<EnvName, RuntimeEnv>;
  reload: (env: EnvName) => Promise<void>;
  log: (message: string) => void;
  actor: string;
  activeStreams: Set<ServerResponse>;
  emitter: (envName: EnvName) => (name: string, payload: unknown) => string[];
  describe: (env: RuntimeEnv, workflow: Workflow) => WorkflowView;
  findWorkflow: (env: RuntimeEnv, name: string) => Workflow | undefined;
  requireEditable: (res: ServerResponse, env: RuntimeEnv) => boolean;
  requireWorkflow: (res: ServerResponse, env: RuntimeEnv, name: string) => Workflow | undefined;
  enqueueRun: (
    res: ServerResponse,
    env: RuntimeEnv,
    workflow: Workflow,
    event: Event
  ) => DispatchResult | null;
  applyWorkflowEdits: (env: RuntimeEnv, workflow: Workflow) => void;
  webhookRoutes: () => WebhookRoute[];
  findWebhook: (path: string) => WebhookRoute | undefined;
}

export interface RouteRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  path: string;
  env: RuntimeEnv;
  ctx: ServerContext;
}

export function createServerContext(options: {
  envs: Record<EnvName, RuntimeEnv>;
  reload: (env: EnvName) => Promise<void>;
  log: (message: string) => void;
  actor: string;
}): ServerContext {
  const emitters = new Map<EnvName, (name: string, payload: unknown) => string[]>();
  const activeStreams = new Set<ServerResponse>();

  const emitter = (envName: EnvName): ((name: string, payload: unknown) => string[]) => {
    let emit = emitters.get(envName);
    if (!emit) {
      emit = createEmitter(options.envs[envName], options.log);
      emitters.set(envName, emit);
    }
    return emit;
  };

  const findWorkflow = (env: RuntimeEnv, name: string): Workflow | undefined =>
    env.workflows.find((candidate) => candidate.name === name);

  const stepViewsFor = (env: RuntimeEnv, workflow: Workflow): StepView[] => {
    if (workflow.declarative) {
      return (workflow.steps ?? []).map((step) => ({
        name: step.name,
        kind: step.kind ?? "code",
        language: step.kind === "delay" ? "" : step.language ?? "node",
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
    const last = env.store.listRuns(workflow.name, 1)[0];
    const detail = last ? env.store.getRun(last.id) : undefined;
    return (detail?.steps ?? []).map((step) => ({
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
  };

  const webhookUrls = (env: EnvName, workflow: Workflow): WorkflowView["webhooks"] => {
    const result: WorkflowView["webhooks"] = [];
    for (const trigger of workflow.triggers) {
      if (trigger.type !== "webhook") continue;
      const base = webhookBase(trigger);
      const url = webhookPath(trigger, env);
      if (!base || !url) continue;
      result.push({
        path: base,
        url,
        method: trigger.method?.toUpperCase() ?? "ANY",
      });
    }
    return result;
  };

  const describe = (env: RuntimeEnv, workflow: Workflow): WorkflowView => {
    const queue = queueSnapshot(env.name, workflow);
    return {
      name: workflow.name,
      env: env.name,
      description: workflow.description ?? null,
      source: workflow.source ?? null,
      triggers: workflow.triggers,
      webhooks: webhookUrls(env.name, workflow),
      concurrency: workflow.concurrency ?? 1,
      maxQueue: workflow.maxQueue ?? 100,
      timeoutMs: workflow.timeoutMs ?? 60_000,
      syncResponse: Boolean(workflow.syncResponse),
      queue,
      lastRun: env.store.listRuns(workflow.name, 1)[0] ?? null,
      editable: env.name === "development" && Boolean(workflow.declarative),
      declarative: Boolean(workflow.declarative),
      deployedVersion: deployedVersionOf(options.envs, workflow.name),
      pendingChanges: env.name === "development" && pendingChanges(options.envs, workflow),
      steps: stepViewsFor(env, workflow),
    };
  };

  const webhookRoutes = (): WebhookRoute[] => {
    const routes: WebhookRoute[] = [];
    for (const envName of ENVIRONMENTS) {
      const env = options.envs[envName];
      for (const workflow of env.workflows) {
        for (const trigger of workflow.triggers) {
          if (trigger.type !== "webhook") continue;
          const path = webhookPath(trigger, envName);
          if (!path) continue;
          routes.push({ env: envName, workflow, trigger, method: trigger.method, path });
        }
      }
    }
    return routes;
  };

  const findWebhook = (path: string): WebhookRoute | undefined => {
    for (const envName of ENVIRONMENTS) {
      const env = options.envs[envName];
      for (const workflow of env.workflows) {
        for (const trigger of workflow.triggers) {
          if (trigger.type !== "webhook") continue;
          if (webhookPath(trigger, envName) === path) {
            return { env: envName, workflow, trigger, method: trigger.method, path };
          }
        }
      }
    }
    for (const envName of ENVIRONMENTS) {
      const env = options.envs[envName];
      for (const workflow of env.workflows) {
        for (const trigger of workflow.triggers) {
          if (trigger.type !== "webhook") continue;
          if (webhookBase(trigger) === path) {
            return { env: envName, workflow, trigger, method: trigger.method, path };
          }
        }
      }
    }
    return undefined;
  };

  const enqueueRun = (
    res: ServerResponse,
    env: RuntimeEnv,
    workflow: Workflow,
    event: Event
  ): DispatchResult | null => {
    const queued = dispatch(env.store, workflow, event, {
      env: env.name,
      emit: emitter(env.name),
    });
    if (!queued) {
      res.setHeader("retry-after", "5");
      sendJson(res, 429, { error: "queue_full", retryAfter: 5 });
    }
    return queued;
  };

  const requireEditable = (res: ServerResponse, env: RuntimeEnv): boolean => {
    if (env.name === "development") return true;
    sendJson(res, 403, {
      error: "production is read-only; edit and deploy from the development environment",
    });
    return false;
  };

  const requireWorkflow = (
    res: ServerResponse,
    env: RuntimeEnv,
    name: string
  ): Workflow | undefined => {
    const workflow = findWorkflow(env, name);
    if (!workflow) {
      sendJson(res, 404, { error: `unknown workflow "${name}" in ${env.name}` });
      return undefined;
    }
    return workflow;
  };

  const applyWorkflowEdits = (env: RuntimeEnv, workflow: Workflow): void => {
    const meta = env.store.getWorkflowMeta(workflow.name);
    if (workflow.declarative && meta) {
      workflow.description = meta.description ?? undefined;
      workflow.triggers = meta.triggers.length > 0 ? meta.triggers : [{ type: "manual" }];
      workflow.timeoutMs = meta.timeoutMs ?? undefined;
      workflow.concurrency = meta.concurrency ?? undefined;
      workflow.maxQueue = meta.maxQueue ?? undefined;
      workflow.syncResponse = meta.syncResponse ?? undefined;
      applySteps(workflow, readSteps(env.store, workflow.name));
      return;
    }
    applySteps(workflow, readSteps(env.store, workflow.name));
    applyMeta(workflow, meta);
  };

  return {
    envs: options.envs,
    reload: options.reload,
    log: options.log,
    actor: options.actor,
    activeStreams,
    emitter,
    describe,
    findWorkflow,
    requireEditable,
    requireWorkflow,
    enqueueRun,
    applyWorkflowEdits,
    webhookRoutes,
    findWebhook,
  };
}

export function resolveEnv(
  envs: Record<EnvName, RuntimeEnv>,
  req: IncomingMessage,
  url: URL
): RuntimeEnv | null {
  const header = req.headers["x-flowkit-env"];
  const raw =
    url.searchParams.get("env") ??
    (typeof header === "string" ? header : undefined) ??
    DEFAULT_ENV;
  if (!isEnvName(raw)) return null;
  return envs[raw];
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
  env: RuntimeEnv,
  workflowName: string,
  triggers: Trigger[]
): void {
  const seen = new Map<string, string>();
  for (const workflow of env.workflows) {
    const candidate = workflow.name === workflowName ? triggers : workflow.triggers;
    for (const trigger of candidate) {
      const base = webhookBase(trigger);
      if (!base) continue;
      const variants = [base, webhookPath(trigger, env.name) ?? base];
      for (const variant of variants) {
        const existing = seen.get(variant);
        if (existing && existing !== workflow.name) {
          throw new Error(`webhook path ${variant} is already used by workflow "${existing}"`);
        }
        seen.set(variant, workflow.name);
      }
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
  if (body.kind === "code" || body.kind === "delay") out.kind = body.kind;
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

export function triggerKey(trigger: Trigger): string {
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
