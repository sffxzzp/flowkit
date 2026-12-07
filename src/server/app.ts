import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, join, resolve } from "node:path";
import type { Event, Trigger, Workflow, WorkflowStepDef } from "../sdk/types.ts";
import { normalizeLanguage } from "../runtime/code/index.ts";
import { requestCancel } from "../runtime/cancel.ts";
import {
  dispatch,
  forgetQueue,
  globalQueueStats,
  newEventId,
  queueSnapshot,
  type DispatchResult,
} from "../runtime/dispatch.ts";
import {
  DEFAULT_ENV,
  ENVIRONMENTS,
  isEnvName,
  type EnvName,
  type RuntimeEnv,
} from "../runtime/environments.ts";
import { createEmitter } from "../runtime/emit.ts";
import { pruneEnvironment, retentionFor } from "../runtime/maintenance.ts";
import { dataDir, workflowsDir } from "../runtime/paths.ts";
import {
  deployWorkflow,
  diffWorkflow,
  pendingChanges,
  PublishError,
  rollbackWorkflow,
} from "../runtime/publish.ts";
import { execute } from "../runtime/runner.ts";
import { cronNextRuns } from "../runtime/scheduler.ts";
import { applyMeta, applySteps, readSteps, workflowSource, workflowSourceFor } from "../runtime/steps.ts";
import type { Store } from "../runtime/store.ts";
import { webhookBase, webhookPath } from "../runtime/webhooks.ts";
import {
  authFromEnv,
  clearedCookie,
  isAuthorized,
  isCookieAuth,
  isSameOrigin,
  isSecureRequest,
  loginPage,
  sessionCookie,
  tokensMatch,
  verifyWebhookSignature,
} from "./auth.ts";

const UI_FILE = resolve(import.meta.dirname, "..", "ui", "index.html");
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface WebhookRoute {
  env: EnvName;
  workflow: Workflow;
  trigger: Trigger;
  method?: string;
  /** Path the runtime answers on, including the environment prefix. */
  path: string;
}

export interface AppOptions {
  envs: Record<EnvName, RuntimeEnv>;
  port: number;
  host: string;
  reload: (env: EnvName) => Promise<void>;
  log?: (message: string) => void;
  /** Overrides FLOWKIT_TOKEN; unset keeps the server open for local use. */
  token?: string;
  /** Recorded on deploys; defaults to FLOWKIT_ACTOR or "local". */
  actor?: string;
}

interface StepView {
  name: string;
  language: string;
  code: string;
  retries: number | null;
  timeoutMs: number | null;
  condition: string | null;
  continueOnError: boolean;
  editable: boolean;
  file?: string | null;
}

interface WorkflowView {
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

export function startApp(options: AppOptions): {
  close: () => Promise<void>;
  port: number;
  webhooks: () => WebhookRoute[];
} {
  const log = options.log ?? console.log;
  const envAuth = authFromEnv();
  const auth = {
    token: options.token ?? envAuth.token,
    actor: options.actor ?? envAuth.actor,
  };
  let sseConnections = 0;

  function findWorkflow(env: RuntimeEnv, name: string): Workflow | undefined {
    return env.workflows.find((candidate) => candidate.name === name);
  }

  function stepViewsFor(env: RuntimeEnv, workflow: Workflow): StepView[] {
    if (workflow.declarative) {
      return (workflow.steps ?? []).map((step) => ({
        name: step.name,
        language: step.language,
        code: step.code ?? "",
        retries: step.retries ?? null,
        timeoutMs: step.timeoutMs ?? null,
        condition: step.condition ?? null,
        continueOnError: Boolean(step.continueOnError),
        editable: true,
        file: step.file ?? null,
      }));
    }
    // Code-first workflow: show what the last run executed, read-only.
    const last = env.store.listRuns(workflow.name, 1)[0];
    const detail = last ? env.store.getRun(last.id) : undefined;
    return (detail?.steps ?? []).map((step) => ({
      name: step.step,
      language: step.language ?? "node",
      code: step.source ?? "",
      retries: null,
      timeoutMs: null,
      condition: null,
      continueOnError: false,
      editable: false,
      file: null,
    }));
  }

  function webhookUrls(env: EnvName, workflow: Workflow): WorkflowView["webhooks"] {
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
  }

  function describe(env: RuntimeEnv, workflow: Workflow): WorkflowView {
    const queue = queueSnapshot(env.name, workflow);
    const meta = env.store.getWorkflowMeta(workflow.name);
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
      deployedVersion: meta?.deployedVersion ?? null,
      pendingChanges: env.name === "development" && pendingChanges(options.envs, workflow),
      steps: stepViewsFor(env, workflow),
    };
  }

  function webhookRoutes(): WebhookRoute[] {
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
  }

  function findWebhook(path: string): WebhookRoute | undefined {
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
    // Bare legacy path: development wins, then production.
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
  }

  function envOf(req: IncomingMessage, url: URL): RuntimeEnv | null {
    const header = req.headers["x-flowkit-env"];
    const raw =
      url.searchParams.get("env") ??
      (typeof header === "string" ? header : undefined) ??
      DEFAULT_ENV;
    if (!isEnvName(raw)) return null;
    return options.envs[raw];
  }

  const emitters = new Map<EnvName, (name: string, payload: unknown) => string[]>();
  function emitter(envName: EnvName): (name: string, payload: unknown) => string[] {
    let emit = emitters.get(envName);
    if (!emit) {
      emit = createEmitter(options.envs[envName], log);
      emitters.set(envName, emit);
    }
    return emit;
  }

  function sendQueueFull(res: ServerResponse): void {
    res.setHeader("retry-after", "5");
    sendJson(res, 429, { error: "queue_full", retryAfter: 5 });
  }

  /** Enqueue a run or answer 429; the caller only has to handle success. */
  function enqueueRun(
    res: ServerResponse,
    env: RuntimeEnv,
    workflow: Workflow,
    event: Event
  ): DispatchResult | null {
    const queued = dispatch(env.store, workflow, event, {
      env: env.name,
      emit: emitter(env.name),
    });
    if (!queued) sendQueueFull(res);
    return queued;
  }

  function requireEditable(res: ServerResponse, env: RuntimeEnv): boolean {
    if (env.name === "development") return true;
    sendJson(res, 403, {
      error: "production is read-only; edit and deploy from the development environment",
    });
    return false;
  }

  function requireWorkflow(
    res: ServerResponse,
    env: RuntimeEnv,
    name: string
  ): Workflow | undefined {
    const workflow = findWorkflow(env, name);
    if (!workflow) {
      sendJson(res, 404, { error: `unknown workflow "${name}" in ${env.name}` });
      return undefined;
    }
    return workflow;
  }

  function applyWorkflowEdits(env: RuntimeEnv, workflow: Workflow): void {
    applySteps(workflow, readSteps(env.store, workflow.name));
    applyMeta(workflow, env.store.getWorkflowMeta(workflow.name));
  }

  function validateTriggers(input: unknown): Trigger[] {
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
          if (
            value.secret !== undefined &&
            value.secret !== null &&
            (typeof value.secret !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.secret))
          ) {
            throw new Error("webhook secret must be a secret name (letters, digits, underscores)");
          }
          trigger = {
            type: "webhook",
            path: value.path.trim(),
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

  function assertNoRouteConflicts(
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

  function validateStepName(name: unknown): string {
    if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      throw new Error("step name must be letters, digits, dashes or underscores");
    }
    return name;
  }

  function optionalNumber(value: unknown, field: string): number | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) throw new Error(`${field} must be a positive number`);
    return number;
  }

  function stepInput(body: Record<string, unknown>): {
    code?: string;
    language?: string;
    retries?: number | null;
    timeoutMs?: number | null;
    condition?: string | null;
    continueOnError?: boolean;
  } {
    const out: ReturnType<typeof stepInput> = {};
    if (typeof body.code === "string") out.code = body.code;
    if (typeof body.language === "string") {
      normalizeLanguage(body.language);
      out.language = body.language;
    }
    out.retries = optionalNumber(body.retries, "retries");
    out.timeoutMs = optionalNumber(body.timeoutMs, "timeoutMs");
    if (body.condition === null || typeof body.condition === "string") {
      out.condition = body.condition;
    }
    if (typeof body.continueOnError === "boolean") out.continueOnError = body.continueOnError;
    return out;
  }

  function defaultStepCode(): string {
    return `export default defineComponent({
  async run({ steps, $ }) {
    $.export("ok", true);
    return { hello: "world" };
  },
});
`;
  }

  function fileFor(name: string): string {
    return join(workflowsDir(), `${name}.ts`);
  }

  function deleteWorkflowFile(workflow: Workflow): void {
    if (!workflow.source) return;
    const dir = resolve(workflowsDir());
    const path = resolve(join(dir, workflow.source));
    if (!path.startsWith(dir)) return;
    if (existsSync(path)) unlinkSync(path);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      log(`[server] ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { error: err instanceof Error ? err.message : "internal error" });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    const method = req.method ?? "GET";
    const webhookRoute = findWebhook(path);

    // ---------------------------------------------------------------- auth
    if (auth.token) {
      if (path === "/login" && method === "GET") {
        if (isAuthorized(req, auth.token)) {
          redirect(res, "/");
          return;
        }
        sendHtml(res, 200, loginPage());
        return;
      }
      if (path === "/auth/login" && method === "POST") {
        if (!isSameOrigin(req)) {
          sendHtml(res, 403, loginPage("Cross-origin sign-in is not allowed."));
          return;
        }
        const raw = await readBody(req).catch(() => "");
        const provided = new URLSearchParams(raw).get("token") ?? "";
        if (!tokensMatch(provided, auth.token)) {
          sendHtml(res, 401, loginPage("That token is not valid."));
          return;
        }
        res.writeHead(303, {
          location: "/",
          "set-cookie": sessionCookie(auth.token, isSecureRequest(req)),
          "cache-control": "no-store",
        });
        res.end();
        return;
      }
      if (path === "/auth/logout") {
        res.writeHead(303, {
          location: "/login",
          "set-cookie": clearedCookie(),
          "cache-control": "no-store",
        });
        res.end();
        return;
      }

      const isApi = path.startsWith("/api/") || path === "/metrics";
      const isPublic =
        path === "/api/health" || path.startsWith("/ui/") || Boolean(webhookRoute);
      if (!isPublic && !isAuthorized(req, auth.token)) {
        if (isApi) {
          res.setHeader("www-authenticate", "Bearer");
          sendJson(res, 401, { error: "unauthorized" });
        } else {
          redirect(res, "/login");
        }
        return;
      }
      const mutating = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
      if (mutating && isCookieAuth(req, auth.token) && !isSameOrigin(req)) {
        sendJson(res, 403, { error: "cross-origin request rejected" });
        return;
      }
    }

    if (path === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        workflows: options.envs.production.workflows.length,
        environments: ENVIRONMENTS.map((name) => ({
          name,
          workflows: options.envs[name].workflows.length,
          runs: options.envs[name].store.stats().runs,
          dbSizeBytes: options.envs[name].store.dbSizeBytes(),
        })),
        queues: globalQueueStats(),
        sseConnections,
      });
      return;
    }

    if (path === "/metrics") {
      const lines: string[] = [];
      for (const envName of ENVIRONMENTS) {
        const stats = options.envs[envName].store.stats();
        for (const [key, value] of Object.entries(stats)) {
          lines.push(`flowkit_${key}{env="${envName}"} ${value}`);
        }
        lines.push(`flowkit_db_bytes{env="${envName}"} ${options.envs[envName].store.dbSizeBytes()}`);
        for (const workflow of options.envs[envName].workflows) {
          const queue = queueSnapshot(envName, workflow);
          const labels = `env="${envName}",workflow="${workflow.name}"`;
          lines.push(`flowkit_queue_active{${labels}} ${queue.active}`);
          lines.push(`flowkit_queue_pending{${labels}} ${queue.pending}`);
          lines.push(`flowkit_queue_rejected{${labels}} ${queue.rejected}`);
          lines.push(`flowkit_queue_oldest_wait_ms{${labels}} ${queue.oldestWaitMs}`);
        }
      }
      const global = globalQueueStats();
      lines.push(`flowkit_global_active ${global.active}`);
      lines.push(`flowkit_global_rejected ${global.rejected}`);
      lines.push(`flowkit_global_limit ${global.limit}`);
      lines.push(`flowkit_sse_connections ${sseConnections}`);
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(`${lines.join("\n")}\n`);
      return;
    }

    if (path === "/api/openapi.json") {
      sendJson(res, 200, openApiDocument());
      return;
    }

    if (path === "/api/environments" && method === "GET") {
      sendJson(
        res,
        200,
        {
          default: DEFAULT_ENV,
          environments: ENVIRONMENTS.map((name) => {
            const env = options.envs[name];
            const stats = env.store.stats();
            return {
              name,
              workflows: env.workflows.length,
              runs: stats.runs,
              running: stats.running,
              stores: env.store.listDataStores().length,
            };
          }),
        }
      );
      return;
    }

    const env = envOf(req, url);
    if (!env) {
      sendJson(res, 400, { error: `unknown environment; use one of ${ENVIRONMENTS.join(", ")}` });
      return;
    }

    if (path === "/api/queues" && method === "GET") {
      sendJson(res, 200, {
        global: globalQueueStats(),
        queues: ENVIRONMENTS.flatMap((envName) =>
          options.envs[envName].workflows.map((workflow) => ({
            env: envName,
            workflow: workflow.name,
            ...queueSnapshot(envName, workflow),
          }))
        ),
      });
      return;
    }

    if (path === "/api/triggers/preview" && method === "POST") {
      const body = await readJson(req);
      const schedule = typeof body?.schedule === "string" ? body.schedule.trim() : "";
      const timezone =
        typeof body?.timezone === "string" && body.timezone.trim() ? body.timezone.trim() : undefined;
      const count = Number(body?.count ?? 5);
      if (!schedule) {
        sendJson(res, 400, { error: "schedule is required" });
        return;
      }
      try {
        const next = cronNextRuns(schedule, timezone, Number.isFinite(count) ? count : 5).map((date) =>
          date.toISOString()
        );
        sendJson(res, 200, { next });
      } catch (err) {
        sendJson(res, 400, { error: errorMessage(err) });
      }
      return;
    }

    if (path === "/api/workflows" && method === "GET") {
      sendJson(res, 200, env.workflows.map((workflow) => describe(env, workflow)));
      return;
    }

    if (path === "/api/workflows" && method === "POST") {
      if (!requireEditable(res, env)) return;
      const body = await readJson(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
        sendJson(res, 400, { error: "name must be letters, digits, dashes or underscores" });
        return;
      }
      if (findWorkflow(env, name) || existsSync(fileFor(name))) {
        sendJson(res, 409, { error: `workflow "${name}" already exists` });
        return;
      }
      const template = typeof body?.template === "string" ? body.template : "blank";
      const triggers: Trigger[] =
        template === "webhook"
          ? [{ type: "webhook", path: `/hooks/${name}`, method: "POST" }]
          : template === "cron"
            ? [{ type: "cron", schedule: "0 8 * * *" }]
            : [{ type: "manual" }];
      const description = typeof body?.description === "string" ? body.description : "";
      const source = workflowSource({
        name,
        description,
        triggers,
        steps: [
          {
            name: "step_1",
            language: "node",
            code: defaultStepCode(),
          },
        ],
      });
      writeFileSync(fileFor(name), source, "utf8");
      try {
        await options.reload("development");
      } catch (err) {
        unlinkSync(fileFor(name));
        await options.reload("development").catch((cleanupError: unknown) => {
          log(`[create] cleanup reload failed: ${errorMessage(cleanupError)}`);
        });
        sendJson(res, 400, { error: `workflow could not be loaded: ${errorMessage(err)}` });
        return;
      }
      const created = findWorkflow(options.envs.development, name);
      sendJson(res, 200, created ? describe(options.envs.development, created) : { name });
      return;
    }

    if (path === "/api/workflows/import" && method === "POST") {
      if (!requireEditable(res, env)) return;
      const body = await readJson(req);
      const filename = typeof body?.filename === "string" ? basename(body.filename) : "";
      const content = typeof body?.content === "string" ? body.content : "";
      if (!filename.endsWith(".ts") || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.ts$/.test(filename)) {
        sendJson(res, 400, { error: "filename must be a workflow name ending in .ts" });
        return;
      }
      if (!content.trim()) {
        sendJson(res, 400, { error: "file is empty" });
        return;
      }
      const target = join(workflowsDir(), filename);
      if (existsSync(target)) {
        sendJson(res, 409, { error: `${filename} already exists` });
        return;
      }
      writeFileSync(target, content, "utf8");
      try {
        await options.reload("development");
      } catch (err) {
        unlinkSync(target);
        await options.reload("development").catch((cleanupError: unknown) => {
          log(`[import] cleanup reload failed: ${errorMessage(cleanupError)}`);
        });
        sendJson(res, 400, { error: `import failed: ${errorMessage(err)}` });
        return;
      }
      sendJson(res, 200, { ok: true, filename });
      return;
    }

    const workflowMatch = path.match(/^\/api\/workflows\/([^/]+)$/);
    if (workflowMatch && method === "GET") {
      const workflow = requireWorkflow(res, env, decodeURIComponent(workflowMatch[1]));
      if (!workflow) return;
      sendJson(res, 200, describe(env, workflow));
      return;
    }

    if (workflowMatch && method === "PATCH") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(workflowMatch[1]));
      if (!workflow) return;
      const body = await readJson(req);
      if (!body) {
        sendJson(res, 400, { error: "body is required" });
        return;
      }
      try {
        let triggers: Trigger[] | undefined;
        if (body.triggers !== undefined) {
          triggers = validateTriggers(body.triggers);
          assertNoRouteConflicts(env, workflow.name, triggers);
        }
        env.store.upsertWorkflowMeta({
          workflow: workflow.name,
          description:
            body.description === null
              ? null
              : typeof body.description === "string"
                ? body.description
                : undefined,
          triggers,
          timeoutMs: optionalNumber(body.timeoutMs, "timeoutMs"),
          concurrency: optionalNumber(body.concurrency, "concurrency"),
          maxQueue: optionalNumber(body.maxQueue, "maxQueue"),
          syncResponse:
            body.syncResponse === null || typeof body.syncResponse === "boolean"
              ? (body.syncResponse as boolean | null)
              : undefined,
        });
        applyWorkflowEdits(env, workflow);
      } catch (err) {
        sendJson(res, 400, { error: errorMessage(err) });
        return;
      }
      sendJson(res, 200, describe(env, workflow));
      return;
    }

    if (workflowMatch && method === "DELETE") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(workflowMatch[1]));
      if (!workflow) return;
      deleteWorkflowFile(workflow);
      env.store.deleteWorkflowData(workflow.name);
      options.envs.production.store.deleteWorkflowData(workflow.name);
      forgetQueue("development", workflow.name);
      forgetQueue("production", workflow.name);
      await options.reload("development");
      await options.reload("production");
      sendJson(res, 200, { ok: true });
      return;
    }

    const exportMatch = path.match(/^\/api\/workflows\/([^/]+)\/export$/);
    if (exportMatch && method === "GET") {
      const workflow = requireWorkflow(res, env, decodeURIComponent(exportMatch[1]));
      if (!workflow) return;
      const source = workflowSourceFor(workflow, workflow.name, readSteps(env.store, workflow.name));
      res.writeHead(200, {
        "content-type": "text/typescript; charset=utf-8",
        "content-disposition": `attachment; filename="${workflow.name}.ts"`,
        "cache-control": "no-store",
      });
      res.end(source);
      return;
    }

    const duplicateMatch = path.match(/^\/api\/workflows\/([^/]+)\/duplicate$/);
    if (duplicateMatch && method === "POST") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(duplicateMatch[1]));
      if (!workflow) return;
      const body = await readJson(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
        sendJson(res, 400, { error: "name must be letters, digits, dashes or underscores" });
        return;
      }
      if (findWorkflow(env, name) || existsSync(fileFor(name))) {
        sendJson(res, 409, { error: `workflow "${name}" already exists` });
        return;
      }
      const source = workflowSourceFor(workflow, name, readSteps(env.store, workflow.name));
      writeFileSync(fileFor(name), source, "utf8");
      try {
        await options.reload("development");
      } catch (err) {
        unlinkSync(fileFor(name));
        // Another file may be the one that fails to load; restore the previous
        // state as far as possible, but still report why the duplicate failed.
        await options.reload("development").catch((cleanupError: unknown) => {
          log(`[duplicate] cleanup reload failed: ${errorMessage(cleanupError)}`);
        });
        sendJson(res, 400, { error: `workflow could not be loaded: ${errorMessage(err)}` });
        return;
      }
      const created = findWorkflow(options.envs.development, name);
      sendJson(res, 200, created ? describe(options.envs.development, created) : { name });
      return;
    }

    const syncMatch = path.match(/^\/api\/workflows\/([^/]+)\/sync$/);
    if (syncMatch && method === "POST") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(syncMatch[1]));
      if (!workflow) return;
      if (!workflow.declarative) {
        sendJson(res, 409, { error: "only declarative workflows can be re-synced from their file" });
        return;
      }
      // Clear stored edits, then reload the module so the file on disk (not
      // the copy loaded at boot) is what gets re-seeded.
      env.store.replaceWorkflowSteps(workflow.name, []);
      env.store.resetWorkflowSeeding(workflow.name);
      await options.reload(env.name);
      const fresh = findWorkflow(env, workflow.name);
      if (!fresh) {
        sendJson(res, 404, { error: "workflow file no longer declares this workflow" });
        return;
      }
      sendJson(res, 200, describe(env, fresh));
      return;
    }

    const deployMatch = path.match(/^\/api\/workflows\/([^/]+)\/deploy$/);
    if (deployMatch && method === "POST") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(deployMatch[1]));
      if (!workflow) return;
      try {
        const body = await readJson(req);
        const note = typeof body?.note === "string" ? body.note : undefined;
        const version = deployWorkflow(options.envs, workflow.name, { note, actor: auth.actor });
        await options.reload("production");
        sendJson(res, 200, {
          version,
          view: describe(env, workflow),
        });
      } catch (err) {
        sendJson(res, err instanceof PublishError ? err.status : 500, {
          error: errorMessage(err),
        });
      }
      return;
    }

    const versionsMatch = path.match(/^\/api\/workflows\/([^/]+)\/versions$/);
    if (versionsMatch && method === "GET") {
      const name = decodeURIComponent(versionsMatch[1]);
      const workflow = requireWorkflow(res, env, name);
      if (!workflow) return;
      const target = env.name === "development" ? options.envs.production : env;
      sendJson(res, 200, {
        deployedVersion: target.store.getWorkflowMeta(name)?.deployedVersion ?? null,
        versions: target.store.listVersions(name),
      });
      return;
    }

    const diffMatch = path.match(/^\/api\/workflows\/([^/]+)\/diff$/);
    if (diffMatch && method === "GET") {
      if (env.name !== "development") {
        sendJson(res, 400, { error: "compare diffs in the development environment" });
        return;
      }
      const name = decodeURIComponent(diffMatch[1]);
      const workflow = requireWorkflow(res, env, name);
      if (!workflow) return;
      try {
        sendJson(res, 200, diffWorkflow(options.envs, name));
      } catch (err) {
        sendJson(res, err instanceof PublishError ? err.status : 500, {
          error: errorMessage(err),
        });
      }
      return;
    }

    const rollbackMatch = path.match(/^\/api\/workflows\/([^/]+)\/rollback$/);
    if (rollbackMatch && method === "POST") {
      if (env.name !== "production") {
        sendJson(res, 400, { error: "rollback runs against the production environment" });
        return;
      }
      const name = decodeURIComponent(rollbackMatch[1]);
      const workflow = requireWorkflow(res, env, name);
      if (!workflow) return;
      const body = await readJson(req);
      const version = Number(body?.version);
      if (!Number.isInteger(version) || version < 1) {
        sendJson(res, 400, { error: "version must be a positive integer" });
        return;
      }
      try {
        rollbackWorkflow(options.envs, name, version);
        await options.reload("production");
        sendJson(res, 200, {
          version,
          view: describe(env, findWorkflow(env, name) ?? workflow),
        });
      } catch (err) {
        sendJson(res, err instanceof PublishError ? err.status : 500, {
          error: errorMessage(err),
        });
      }
      return;
    }

    const runMatch = path.match(/^\/api\/workflows\/([^/]+)\/(run|trigger)$/);
    if (runMatch && method === "POST") {
      const workflow = requireWorkflow(res, env, decodeURIComponent(runMatch[1]));
      if (!workflow) return;
      const body = await readJson(req);
      const key = idempotencyKey(req.headers, body);
      if (key) {
        const existing = env.store.getIdempotentRun(env.name, workflow.name, key);
        if (existing) {
          sendJson(res, 202, { runId: existing, deduplicated: true });
          return;
        }
      }
      const trigger = runMatch[2] === "trigger" ? "trigger" : "manual";
      const event: Event = {
        id: newEventId(),
        type: "manual",
        at: new Date().toISOString(),
        payload: {
          ...(body?.payload && typeof body.payload === "object" ? (body.payload as object) : {}),
          ...(trigger === "trigger" ? { manualTrigger: true } : {}),
        },
        headers: {},
        query: {},
      };
      const queued = enqueueRun(res, env, workflow, event);
      if (!queued) return;
      if (key) env.store.saveIdempotency(env.name, workflow.name, key, queued.runId);
      sendJson(res, 202, { runId: queued.runId, manualTrigger: trigger === "trigger" });
      return;
    }

    const testMatch = path.match(/^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/test$/);
    if (testMatch && method === "POST") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(testMatch[1]));
      if (!workflow) return;
      const stepName = decodeURIComponent(testMatch[2]);
      const def = workflow.steps?.find((step) => step.name === stepName);
      if (!def) {
        sendJson(res, 404, { error: `workflow "${workflow.name}" has no step "${stepName}"` });
        return;
      }
      const body = await readJson(req);
      const overrides = body ? stepInput(body) : {};
      const testDef: WorkflowStepDef = {
        ...def,
        code: overrides.code ?? def.code,
        language: (overrides.language ?? def.language) as WorkflowStepDef["language"],
        retries:
          overrides.retries === null || overrides.retries === undefined
            ? def.retries
            : overrides.retries,
        timeoutMs:
          overrides.timeoutMs === null || overrides.timeoutMs === undefined
            ? def.timeoutMs
            : overrides.timeoutMs,
        condition: overrides.condition === undefined ? def.condition : overrides.condition ?? undefined,
        continueOnError:
          overrides.continueOnError === undefined ? def.continueOnError : overrides.continueOnError,
      };
      const seed =
        body?.steps && typeof body.steps === "object"
          ? { ...(body.steps as Record<string, unknown>) }
          : {};
      delete seed[stepName];
      const event: Event = {
        id: newEventId("evt_test"),
        type: "manual",
        at: new Date().toISOString(),
        payload: body?.event ?? { manual: true },
        headers: {},
        query: {},
      };
      const synthetic: Workflow = {
        ...workflow,
        triggers: [{ type: "manual" }],
        run: async ({ step }) => {
          await step.code({ ...testDef });
        },
      };
      const result = await execute(env.store, synthetic, event, {
        env: env.name,
        seedSteps: seed,
        emit: emitter(env.name),
      });
      sendJson(res, 200, {
        runId: result.id,
        status: result.status,
        error: result.error ?? null,
        durationMs: result.durationMs,
        exports: result.exports,
      });
      return;
    }

    const moveMatch = path.match(/^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/move$/);
    if (moveMatch && method === "POST") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(moveMatch[1]));
      if (!workflow) return;
      const body = await readJson(req);
      const name = decodeURIComponent(moveMatch[2]);
      const rows = env.store.listWorkflowSteps(workflow.name);
      const current = rows.findIndex((row) => row.name === name);
      if (current === -1) {
        sendJson(res, 404, { error: `step "${name}" not found` });
        return;
      }
      let target: number;
      if (body?.toIndex !== undefined) {
        target = Number(body.toIndex);
        if (!Number.isFinite(target)) {
          sendJson(res, 400, { error: "toIndex must be a number" });
          return;
        }
      } else {
        target = current + (body?.direction === "up" ? -1 : 1);
      }
      env.store.moveWorkflowStep(workflow.name, name, target);
      applySteps(workflow, readSteps(env.store, workflow.name));
      sendJson(res, 200, describe(env, workflow));
      return;
    }

    const duplicateStepMatch = path.match(
      /^\/api\/workflows\/([^/]+)\/steps\/([^/]+)\/duplicate$/
    );
    if (duplicateStepMatch && method === "POST") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(duplicateStepMatch[1]));
      if (!workflow) return;
      const name = decodeURIComponent(duplicateStepMatch[2]);
      const rows = env.store.listWorkflowSteps(workflow.name);
      const index = rows.findIndex((row) => row.name === name);
      if (index === -1) {
        sendJson(res, 404, { error: `step "${name}" not found` });
        return;
      }
      const row = rows[index];
      const body = await readJson(req);
      let nextName = typeof body?.name === "string" ? body.name : `${name}_copy`;
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(nextName)) {
        sendJson(res, 400, { error: "invalid step name" });
        return;
      }
      let suffix = 2;
      while (rows.some((candidate) => candidate.name === nextName)) {
        nextName = `${name}_copy${suffix}`;
        suffix += 1;
      }
      env.store.addWorkflowStep({
        workflow: workflow.name,
        name: nextName,
        language: row.language,
        code: row.code,
        position: index + 1,
        retries: row.retries,
        timeoutMs: row.timeout_ms,
        condition: row.condition,
        continueOnError: Boolean(row.continue_on_error),
      });
      applySteps(workflow, readSteps(env.store, workflow.name));
      sendJson(res, 200, describe(env, workflow));
      return;
    }

    const stepMatch = path.match(/^\/api\/workflows\/([^/]+)\/steps\/([^/]+)$/);
    if (stepMatch && (method === "PUT" || method === "DELETE")) {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(stepMatch[1]));
      if (!workflow) return;
      const stepName = decodeURIComponent(stepMatch[2]);
      if (!workflow.steps?.some((step) => step.name === stepName)) {
        sendJson(res, 404, { error: `workflow "${workflow.name}" has no step "${stepName}"` });
        return;
      }
      if (method === "DELETE") {
        if (workflow.steps.length <= 1) {
          sendJson(res, 400, { error: "a workflow needs at least one step" });
          return;
        }
        env.store.deleteWorkflowStep(workflow.name, stepName);
        applySteps(workflow, readSteps(env.store, workflow.name));
        sendJson(res, 200, describe(env, workflow));
        return;
      }
      const body = await readJson(req);
      if (!body) {
        sendJson(res, 400, { error: "body is required" });
        return;
      }
      try {
        const nextName = body.name === undefined ? undefined : validateStepName(body.name);
        if (
          nextName &&
          workflow.steps.some((step) => step.name === nextName && step.name !== stepName)
        ) {
          throw new Error(`step "${nextName}" already exists`);
        }
        env.store.updateWorkflowStep({
          workflow: workflow.name,
          name: stepName,
          newName: nextName,
          ...stepInput(body),
        });
        applySteps(workflow, readSteps(env.store, workflow.name));
      } catch (err) {
        sendJson(res, 400, { error: errorMessage(err) });
        return;
      }
      sendJson(res, 200, describe(env, workflow));
      return;
    }

    const addStepMatch = path.match(/^\/api\/workflows\/([^/]+)\/steps$/);
    if (addStepMatch && method === "POST") {
      if (!requireEditable(res, env)) return;
      const workflow = requireWorkflow(res, env, decodeURIComponent(addStepMatch[1]));
      if (!workflow) return;
      if (!workflow.declarative) {
        sendJson(res, 409, {
          error: "this workflow is code-first; declare `steps: [...]` in its file to edit it here",
        });
        return;
      }
      const body = await readJson(req);
      try {
        const name = validateStepName(body?.name);
        if (workflow.steps?.some((step) => step.name === name)) {
          throw new Error(`step "${name}" already exists`);
        }
        const rows = env.store.listWorkflowSteps(workflow.name);
        let position = rows.length;
        if (body?.after !== undefined) {
          if (typeof body.after !== "string") throw new Error("after must be a step name");
          const index = rows.findIndex((row) => row.name === body.after);
          if (index === -1) throw new Error(`step "${body.after}" not found`);
          position = index + 1;
        } else if (body?.position !== undefined) {
          position = Number(body.position);
          if (!Number.isFinite(position)) throw new Error("position must be a number");
        }
        const input = stepInput(body ?? {});
        env.store.addWorkflowStep({
          workflow: workflow.name,
          name,
          language: input.language ?? "node",
          code: input.code ?? defaultStepCode(),
          position,
          retries: input.retries,
          timeoutMs: input.timeoutMs,
          condition: input.condition,
          continueOnError: input.continueOnError,
        });
        applySteps(workflow, readSteps(env.store, workflow.name));
      } catch (err) {
        sendJson(res, 400, { error: errorMessage(err) });
        return;
      }
      sendJson(res, 200, describe(env, workflow));
      return;
    }

    if (path === "/api/runs" && method === "GET") {
      const workflow = url.searchParams.get("workflow") ?? undefined;
      const status = url.searchParams.get("status") ?? undefined;
      const query = url.searchParams.get("q") ?? undefined;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      sendJson(res, 200, {
        runs: env.store.searchRuns({
          workflow,
          status,
          query,
          limit: Number.isFinite(limit) ? limit : 50,
          offset: Number.isFinite(offset) ? offset : 0,
        }),
        total: env.store.countRuns({ workflow, status, query }),
      });
      return;
    }

    if (path.startsWith("/api/runs/") && method === "GET") {
      const rest = path.slice("/api/runs/".length);
      if (rest.endsWith("/stream")) {
        const id = decodeURIComponent(rest.slice(0, -"/stream".length));
        streamRun(env, id, req, res, url);
        return;
      }
      const id = decodeURIComponent(rest);
      const detail = env.store.getRun(id);
      if (!detail) {
        sendJson(res, 404, { error: "run not found" });
        return;
      }
      sendJson(res, 200, {
        run: detail.run,
        steps: detail.steps.map((step) => ({ ...step, data: parseMaybe(step.data) })),
        logs: detail.logs,
      });
      return;
    }

    const cancelMatch = path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
    if (cancelMatch && method === "POST") {
      const id = decodeURIComponent(cancelMatch[1]);
      const status = env.store.getRunStatus(id);
      if (!status) {
        sendJson(res, 404, { error: "run not found" });
        return;
      }
      if (status === "queued") {
        requestCancel(id);
        env.store.finishRun({
          id,
          status: "cancelled",
          finishedAt: new Date().toISOString(),
          durationMs: 0,
          error: null,
        });
        sendJson(res, 200, { ok: true, status: "cancelled" });
        return;
      }
      if (status === "suspended") {
        env.store.deleteSuspension(id);
        env.store.finishRun({
          id,
          status: "cancelled",
          finishedAt: new Date().toISOString(),
          durationMs: 0,
          error: null,
        });
        sendJson(res, 200, { ok: true, status: "cancelled" });
        return;
      }
      if (status !== "running") {
        sendJson(res, 409, { error: `run is already ${status}` });
        return;
      }
      requestCancel(id);
      sendJson(res, 200, { ok: true, status: "cancelling" });
      return;
    }

    const replayRunMatch = path.match(/^\/api\/runs\/([^/]+)\/replay$/);
    if (replayRunMatch && method === "POST") {
      const id = decodeURIComponent(replayRunMatch[1]);
      const detail = env.store.getRun(id);
      if (!detail) {
        sendJson(res, 404, { error: "run not found" });
        return;
      }
      let event: Event;
      try {
        event = JSON.parse(detail.run.event ?? "null") as Event;
      } catch {
        sendJson(res, 400, { error: "stored event is not valid JSON" });
        return;
      }
      if (!event) {
        sendJson(res, 400, { error: "run has no event" });
        return;
      }
      const workflow = findWorkflow(env, detail.run.workflow);
      if (!workflow) {
        sendJson(res, 404, { error: "workflow no longer exists" });
        return;
      }
      const replay: Event = { ...event, id: newEventId("evt_replay"), at: new Date().toISOString() };
      const queued = enqueueRun(res, env, workflow, replay);
      if (!queued) return;
      sendJson(res, 202, { runId: queued.runId });
      return;
    }

    if (path === "/api/events" && method === "GET") {
      const workflow = url.searchParams.get("workflow") ?? undefined;
      const trigger = url.searchParams.get("trigger") ?? undefined;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      sendJson(res, 200, {
        events: env.store.listEvents({
          workflow,
          trigger,
          limit: Number.isFinite(limit) ? limit : 50,
          offset: Number.isFinite(offset) ? offset : 0,
        }),
        total: env.store.countEvents({ workflow, trigger }),
      });
      return;
    }

    if (path.startsWith("/api/events/") && method === "GET") {
      const id = decodeURIComponent(path.slice("/api/events/".length));
      const event = env.store.getEvent(id);
      if (!event) {
        sendJson(res, 404, { error: "event not found" });
        return;
      }
      sendJson(res, 200, event);
      return;
    }

    const replayEventMatch = path.match(/^\/api\/events\/([^/]+)\/replay$/);
    if (replayEventMatch && method === "POST") {
      const id = decodeURIComponent(replayEventMatch[1]);
      const stored = env.store.getEvent(id);
      if (!stored) {
        sendJson(res, 404, { error: "event not found" });
        return;
      }
      const workflow = findWorkflow(env, stored.workflow);
      if (!workflow) {
        sendJson(res, 404, { error: "workflow no longer exists" });
        return;
      }
      const event: Event = {
        id: newEventId("evt_replay"),
        type: stored.trigger as Event["type"],
        at: new Date().toISOString(),
        payload: stored.payload,
        headers: stored.headers,
        query: stored.query,
        method: stored.method ?? undefined,
        name: stored.name ?? undefined,
      };
      const queued = enqueueRun(res, env, workflow, event);
      if (!queued) return;
      sendJson(res, 202, { runId: queued.runId });
      return;
    }

    if (path === "/api/data-stores" && method === "GET") {
      sendJson(res, 200, env.store.listDataStores());
      return;
    }

    if (path === "/api/data-stores" && method === "POST") {
      const body = await readJson(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) {
        sendJson(res, 400, { error: "store name must be letters, digits, . _ or -" });
        return;
      }
      env.store.createDataStore(name);
      sendJson(res, 200, env.store.listDataStores());
      return;
    }

    const storeMatch = path.match(/^\/api\/data-stores\/([^/]+)$/);
    if (storeMatch && method === "DELETE") {
      env.store.deleteDataStore(decodeURIComponent(storeMatch[1]));
      sendJson(res, 200, { ok: true });
      return;
    }

    const renameStoreMatch = path.match(/^\/api\/data-stores\/([^/]+)\/rename$/);
    if (renameStoreMatch && method === "POST") {
      const body = await readJson(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) {
        sendJson(res, 400, { error: "invalid store name" });
        return;
      }
      env.store.renameDataStore(decodeURIComponent(renameStoreMatch[1]), name);
      sendJson(res, 200, env.store.listDataStores());
      return;
    }

    if (path === "/api/kv" && method === "GET") {
      const namespace = url.searchParams.get("namespace") ?? "";
      if (!namespace) {
        sendJson(res, 400, { error: "namespace is required" });
        return;
      }
      const query = url.searchParams.get("q") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? 200);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const entries = env.store.searchKV(
        namespace,
        query,
        Number.isFinite(limit) ? limit : 200,
        Number.isFinite(offset) ? offset : 0
      );
      sendJson(res, 200, {
        entries: entries.map((entry) => ({
          namespace: entry.namespace,
          key: entry.key,
          value: parseMaybe(entry.value),
          updatedAt: entry.updated_at,
        })),
        total: env.store.countKV(namespace, query),
      });
      return;
    }

    if (path === "/api/kv" && method === "PUT") {
      const body = await readJson(req);
      if (!body || typeof body.namespace !== "string" || typeof body.key !== "string") {
        sendJson(res, 400, { error: "namespace and key are required" });
        return;
      }
      env.store.setKV(body.namespace, body.key, body.value);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === "/api/kv" && method === "DELETE") {
      const namespace = url.searchParams.get("namespace");
      const key = url.searchParams.get("key");
      if (!namespace || !key) {
        sendJson(res, 400, { error: "namespace and key are required" });
        return;
      }
      env.store.deleteKV(namespace, key);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === "/api/kv/import" && method === "POST") {
      const body = await readJson(req);
      if (!body || typeof body.namespace !== "string" || !body.entries) {
        sendJson(res, 400, { error: "namespace and entries are required" });
        return;
      }
      const entries = body.entries as Record<string, unknown>;
      let count = 0;
      for (const [key, value] of Object.entries(entries)) {
        env.store.setKV(body.namespace, key, value);
        count += 1;
      }
      sendJson(res, 200, { ok: true, count });
      return;
    }

    if (path === "/api/secrets" && method === "GET") {
      sendJson(res, 200, env.store.listSecrets(env.name));
      return;
    }

    if (path === "/api/secrets/copy" && method === "POST") {
      const body = await readJson(req);
      const from = typeof body?.from === "string" ? body.from : env.name;
      const to = typeof body?.to === "string" ? body.to : from === "development" ? "production" : "development";
      if (!isEnvName(from) || !isEnvName(to)) {
        sendJson(res, 400, { error: `from/to must be one of ${ENVIRONMENTS.join(", ")}` });
        return;
      }
      if (from === to) {
        sendJson(res, 400, { error: "from and to must differ" });
        return;
      }
      const copied = options.envs[from].store.copySecrets(from, to, body?.overwrite === true);
      sendJson(res, 200, { ok: true, copied, from, to });
      return;
    }

    if (path === "/api/secrets" && method === "PUT") {
      const body = await readJson(req);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        sendJson(res, 400, { error: "secret name must be letters, digits and underscores" });
        return;
      }
      if (typeof body?.value !== "string" || !body.value) {
        sendJson(res, 400, { error: "value is required" });
        return;
      }
      env.store.setSecret(env.name, name, body.value);
      sendJson(res, 200, { ok: true, name, env: env.name });
      return;
    }

    const secretMatch = path.match(/^\/api\/secrets\/([^/]+)$/);
    if (secretMatch && method === "DELETE") {
      env.store.deleteSecret(env.name, decodeURIComponent(secretMatch[1]));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === "/api/settings" && method === "GET") {
      const settings = env.store.listSettings();
      const retention = retentionFor(env);
      sendJson(res, 200, {
        error_webhook: settings.error_webhook ?? "",
        error_event: settings.error_event ?? "",
        alert_after_failures: settings.alert_after_failures ?? "1",
        retention_days: String(retention.retentionDays),
        max_runs_per_workflow: String(retention.maxRunsPerWorkflow),
        max_versions_per_workflow: String(retention.maxVersionsPerWorkflow),
        retention,
        dbSizeBytes: env.store.dbSizeBytes(),
      });
      return;
    }

    if (path === "/api/settings" && method === "PUT") {
      const body = await readJson(req);
      if (!body || typeof body !== "object") {
        sendJson(res, 400, { error: "body is required" });
        return;
      }
      try {
        for (const key of ["error_webhook", "error_event"]) {
          if (typeof body[key] === "string") env.store.setSetting(key, body[key] as string);
        }
        for (const [key, min] of [
          ["alert_after_failures", 1],
          ["retention_days", 0],
          ["max_runs_per_workflow", 1],
          ["max_versions_per_workflow", 1],
        ] as const) {
          if (body[key] === undefined) continue;
          const value = Number(body[key]);
          if (!Number.isInteger(value) || value < min) {
            throw new Error(`${key} must be an integer >= ${min}`);
          }
          env.store.setSetting(key, String(value));
        }
      } catch (err) {
        sendJson(res, 400, { error: errorMessage(err) });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === "/api/maintenance/prune" && method === "POST") {
      const summaries = ENVIRONMENTS.map((envName) => pruneEnvironment(options.envs[envName]));
      sendJson(res, 200, { pruned: summaries });
      return;
    }

    if (path === "/api/backup" && method === "GET") {
      const temp = join(dataDir(), `backup-${env.name}-${Date.now()}.db`);
      try {
        env.store.db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
        const data = readFileSync(temp);
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="flowkit-${env.name}.db"`,
          "cache-control": "no-store",
        });
        res.end(data);
      } finally {
        if (existsSync(temp)) unlinkSync(temp);
      }
      return;
    }

    const asset = /^\/ui\/(app\.js|app\.css|vendor\/[a-z0-9-]+\.js)$/.exec(path);
    if (asset && method === "GET") {
      const file = join(resolve(import.meta.dirname, "..", "ui"), asset[1]);
      try {
        const content = readFileSync(file);
        res.writeHead(200, {
          "content-type": asset[1].endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(content);
      } catch {
        sendJson(res, 404, { error: "asset not found" });
      }
      return;
    }

    if (path === "/" || path === "/ui" || path === "/index.html") {
      try {
        const html = readFileSync(UI_FILE);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(html);
      } catch {
        sendJson(res, 500, { error: "ui not found" });
      }
      return;
    }

    const route = webhookRoute;
    if (!route) {
      sendJson(res, 404, { error: "not found", path });
      return;
    }
    const routeEnv = options.envs[route.env];
    if (route.method && route.method.toUpperCase() !== method) {
      sendJson(res, 405, { error: "method not allowed", expected: route.method });
      return;
    }

    let raw: string;
    try {
      raw = await readBody(req);
    } catch (err) {
      sendJson(res, 413, { error: errorMessage(err) });
      return;
    }

    if (route.trigger.type === "webhook" && route.trigger.secret) {
      const secret =
        routeEnv.store.getSecrets(route.env)[route.trigger.secret] ??
        process.env[route.trigger.secret];
      const signatureHeader = req.headers["x-flowkit-signature"] ?? req.headers["x-hub-signature-256"];
      const signature = typeof signatureHeader === "string" ? signatureHeader : undefined;
      if (!secret || !verifyWebhookSignature(secret, raw, signature)) {
        sendJson(res, 401, { error: "invalid webhook signature" });
        return;
      }
    }

    const key = idempotencyKey(req.headers, null);
    if (key) {
      const existing = routeEnv.store.getIdempotentRun(route.env, route.workflow.name, key);
      if (existing) {
        sendJson(res, 202, { accepted: true, runId: existing, deduplicated: true });
        return;
      }
    }

    const event: Event = {
      id: newEventId(),
      type: "webhook",
      at: new Date().toISOString(),
      payload: parseBody(raw, req.headers["content-type"]),
      headers: flattenHeaders(req),
      query: Object.fromEntries(url.searchParams),
      method,
    };

    const queued = enqueueRun(res, routeEnv, route.workflow, event);
    if (!queued) return;
    if (key) routeEnv.store.saveIdempotency(route.env, route.workflow.name, key, queued.runId);

    if (!route.workflow.syncResponse) {
      queued.done.catch(() => undefined);
      sendJson(res, 202, { accepted: true, runId: queued.runId });
      return;
    }

    const result = await queued.done;
    if (result.status === "suspended") {
      sendJson(res, 202, { runId: result.id, status: "suspended" });
      return;
    }
    const response = result.response;
    if (response) {
      sendJson(res, response.status ?? 200, response.body ?? null, response.headers);
      return;
    }
    sendJson(res, result.status === "succeeded" ? 200 : 500, {
      runId: result.id,
      status: result.status,
      error: result.error ?? null,
    });
  }

  function streamRun(
    env: RuntimeEnv,
    id: string,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): void {
    const detail = env.store.getRun(id);
    if (!detail) {
      sendJson(res, 404, { error: "run not found" });
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    sseConnections += 1;
    const after = Number(url.searchParams.get("after") ?? 0);
    let lastLog = Number.isFinite(after) && after > 0 ? after : 0;
    let closed = false;
    const send = (): void => {
      if (closed) return;
      for (const entry of env.store.logsAfter(id, lastLog)) {
        if (entry.id) lastLog = entry.id;
        res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
      }
      const status = env.store.getRunStatus(id);
      if (status && status !== "running" && status !== "suspended") {
        res.write(`event: end\ndata: ${JSON.stringify({ status })}\n\n`);
        closed = true;
        sseConnections = Math.max(0, sseConnections - 1);
        clearInterval(timer);
        res.end();
      }
    };
    const timer = setInterval(send, 700);
    send();
    req.on("close", () => {
      if (closed) return;
      closed = true;
      sseConnections = Math.max(0, sseConnections - 1);
      clearInterval(timer);
    });
  }

  let boundPort = options.port;
  server.on("listening", () => {
    const address = server.address();
    if (address && typeof address === "object") boundPort = address.port;
  });
  server.listen(options.port, options.host);

  return {
    get port(): number {
      return boundPort;
    },
    webhooks: webhookRoutes,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}

function idempotencyKey(
  headers: IncomingMessage["headers"],
  body: Record<string, unknown> | null
): string | undefined {
  const header = headers["idempotency-key"] ?? headers["x-idempotency-key"];
  const raw =
    typeof header === "string"
      ? header
      : Array.isArray(header)
        ? header[0]
        : typeof body?.idempotencyKey === "string"
          ? body.idempotencyKey
          : undefined;
  const key = raw?.trim();
  if (!key) return undefined;
  if (key.length > 200) return undefined;
  return key;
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

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        reject(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req);
  if (!raw.trim()) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseBody(raw: string, contentType: string | undefined): unknown {
  if (!raw) return null;
  if (contentType && contentType.includes("json")) {
    try {
      return JSON.parse(raw);
    } catch {
      return { raw, parseError: "invalid json" };
    }
  }
  return raw;
}

function parseMaybe(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function flattenHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>
): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body ?? null));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function openApiDocument(): Record<string, unknown> {
  const paths: Record<string, string[]> = {
    "/api/health": ["get"],
    "/api/openapi.json": ["get"],
    "/api/environments": ["get"],
    "/api/workflows": ["get", "post"],
    "/api/workflows/import": ["post"],
    "/api/workflows/{name}": ["get", "patch", "delete"],
    "/api/workflows/{name}/sync": ["post"],
    "/api/workflows/{name}/run": ["post"],
    "/api/workflows/{name}/deploy": ["post"],
    "/api/workflows/{name}/versions": ["get"],
    "/api/workflows/{name}/diff": ["get"],
    "/api/workflows/{name}/rollback": ["post"],
    "/api/workflows/{name}/trigger": ["post"],
    "/api/workflows/{name}/export": ["get"],
    "/api/workflows/{name}/duplicate": ["post"],
    "/api/workflows/{name}/steps": ["post"],
    "/api/workflows/{name}/steps/{step}": ["put", "delete"],
    "/api/workflows/{name}/steps/{step}/test": ["post"],
    "/api/workflows/{name}/steps/{step}/move": ["post"],
    "/api/runs": ["get"],
    "/api/runs/{id}": ["get"],
    "/api/runs/{id}/stream": ["get"],
    "/api/runs/{id}/cancel": ["post"],
    "/api/runs/{id}/replay": ["post"],
    "/api/events": ["get"],
    "/api/events/{id}": ["get"],
    "/api/events/{id}/replay": ["post"],
    "/api/data-stores": ["get", "post"],
    "/api/data-stores/{name}": ["delete"],
    "/api/data-stores/{name}/rename": ["post"],
    "/api/kv": ["get", "put", "delete"],
    "/api/kv/import": ["post"],
    "/api/secrets": ["get", "put"],
    "/api/secrets/copy": ["post"],
    "/api/secrets/{name}": ["delete"],
    "/api/settings": ["get", "put"],
    "/api/maintenance/prune": ["post"],
    "/api/queues": ["get"],
    "/api/triggers/preview": ["post"],
    "/api/backup": ["get"],
    "/metrics": ["get"]
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "flowkit",
      version: "0.3.0",
      description:
        "Self-hosted automation runtime. Pass ?env=development|production on every API call.",
    },
    paths: Object.fromEntries(
      Object.entries(paths).map(([path, methods]) => [
        path,
        Object.fromEntries(methods.map((method) => [method, { responses: { "200": { description: "ok" } } }])),
      ])
    ),
  };
}
