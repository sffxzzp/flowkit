import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  CodeStepOptions,
  Dollar,
  Event,
  HttpResponse,
  KVStore,
  StepApi,
  StepContext,
  StepOptions,
  Workflow,
} from "../sdk/types.ts";
import { runBus } from "./bus.ts";
import { runCode } from "./code/index.ts";
import { CancelledError, clearCancel, isCancelled, registerRunController } from "./cancel.ts";
import { logStructured } from "./log.ts";
import { notifyFailure, resetFailureStreak } from "./notify.ts";
import type { Store } from "./store.ts";

export type RunStatus = "succeeded" | "failed" | "exited" | "timed_out" | "cancelled" | "suspended";

export interface RunResult {
  id: string;
  workflow: string;
  status: RunStatus;
  error?: string;
  durationMs: number;
  exports: Record<string, unknown>;
  response?: HttpResponse;
}

export interface RunOptions {
  /** Reuse an existing run id (resume after a crash). */
  runId?: string;
  /** The run row was created as `queued`; mark it running instead of creating it. */
  queued?: boolean;
  /** Return checkpointed step results instead of re-running those steps. */
  resume?: boolean;
  /** Pre-populate `steps` — used by the builder's step test. */
  seedSteps?: Record<string, unknown>;
  /** Dispatch a named event to other workflows in this environment. */
  emit?: (name: string, payload: unknown) => string[];
  /** Skip failure webhook / error_event / streak tracking (used for ad-hoc step tests). */
  dryRun?: boolean;
}

/** Thrown by $.flow.exit(); ends the run without marking it failed. */
export class FlowExit extends Error {
  reason: string | undefined;

  constructor(reason?: string) {
    super(reason ? `flow.exit: ${reason}` : "flow.exit");
    this.name = "FlowExit";
    this.reason = reason;
  }
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export class SuspendError extends Error {
  constructor() {
    super("run suspended");
    this.name = "SuspendError";
  }
}

/** Delays at or above this are persisted and survive restarts. */
const SUSPEND_AFTER_MS = 5_000;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise((resolveSleep, rejectSleep) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(new CancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * The `steps.trigger.event` a code step sees. HTTP triggers get Pipedream's
 * shape (`body`, `headers`, `method`, `path`, `query`, `url`) with the parsed
 * body also spread at the top level.
 */
function codeEventFor(event: Event): unknown {
  if (event.type !== "webhook") return event.payload;
  const payload = event.payload;
  const body =
    payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  return {
    ...body,
    body: payload,
    headers: event.headers,
    method: event.method,
    path: event.path,
    query: event.query,
    url: event.url,
  };
}

function triggerContextFor(event: Event, workflowName: string) {
  return {
    event: codeEventFor(event),
    context: {
      id: event.id,
      ts: event.at,
      timestamp: event.at,
      workflow_name: workflowName,
      trigger_type: event.type,
      name: event.name,
      method: event.method,
      headers: event.headers,
      query: event.query,
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise<T>((resolveTimeout, rejectTimeout) => {
    const timer = setTimeout(
      () => rejectTimeout(new TimeoutError(`${label} timed out after ${ms}ms`)),
      ms
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolveTimeout(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        rejectTimeout(err);
      }
    );
  });
}

/**
 * Executes one workflow run: persists the run, records every step export and
 * log line, enforces the run budget, and never throws (failures are reported
 * in the result).
 */
export async function execute(
  store: Store,
  workflow: Workflow,
  event: Event,
  options: RunOptions
): Promise<RunResult> {
  const id = options.runId ?? `run_${randomUUID().replace(/-/g, "")}`;
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const timeoutMs = workflow.timeoutMs ?? 60_000;
  const deadline = started + timeoutMs;
  const checkpoints = options.resume ? store.completedSteps(id) : new Map<string, unknown>();
  const signal = registerRunController(id);

  // Build secret map without exposing FLOWKIT_* system env variables.
  const dbSecrets = store.getSecrets();
  const safeSecrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(dbSecrets)) {
    if (!k.startsWith("FLOWKIT_")) safeSecrets[k] = v;
  }

  const secretValues = Object.values(safeSecrets).filter((value) => value.length >= 4);
  if (process.env.FLOWKIT_TOKEN && process.env.FLOWKIT_TOKEN.length >= 4) {
    secretValues.push(process.env.FLOWKIT_TOKEN);
  }
  const addRedacted = (value: string): void => {
    if (value.length >= 4 && !secretValues.includes(value)) {
      secretValues.push(value);
      secretValues.sort((a, b) => b.length - a.length);
    }
  };
  secretValues.sort((a, b) => b.length - a.length);

  /** Never persist or stream a registered secret verbatim. */
  const redact = (message: string): string => {
    let safe = message;
    for (const value of secretValues) safe = safe.split(value).join("***");
    return safe;
  };

  if (options.resume) {
    store.markRunRunning(id);
    store.touchRun(id);
  } else if (options.queued) {
    store.markRunRunning(id);
  } else {
    store.createRun({ id, workflow: workflow.name, trigger: event.type, startedAt, event });
  }
  runBus.emitStatus(id, "running");

  const exports: Record<string, unknown> = {};
  const steps: Record<string, unknown> = { ...(options.seedSteps ?? {}) };
  let response: HttpResponse | undefined;

  const log = (step: string | undefined, level: "info" | "warn" | "error", message: string): void => {
    const safe = redact(message);
    const entry = store.log(id, step ?? null, level, safe);
    runBus.emitLog(id, entry);
    logStructured(safe, { level, workflow: workflow.name, runId: id, step });
  };

  if (options.resume) log(undefined, "warn", `resuming run (${checkpoints.size} step(s) already done)`);

  if (isCancelled(id)) {
    log(undefined, "warn", "cancelled before start");
    store.finishRun({
      id,
      status: "cancelled",
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      error: null,
    });
    runBus.emitStatus(id, "cancelled");
    clearCancel(id);
    return { id, workflow: workflow.name, status: "cancelled", durationMs: 0, exports };
  }

  const kv: KVStore = {
    get<T = unknown>(key: string): T | undefined {
      return store.getKV(workflow.name, key) as T | undefined;
    },
    set(key, value, opts) {
      store.setKV(workflow.name, key, value, opts);
    },
    delete(key) {
      store.deleteKV(workflow.name, key);
    },
    keys(prefix) {
      return store.keysKV(workflow.name, prefix);
    },
    incr(key, delta) {
      return store.incrKV(workflow.name, key, delta);
    },
    setIfAbsent(key, value, opts) {
      return store.setIfAbsentKV(workflow.name, key, value, opts);
    },
    mget(keys) {
      return store.mgetKV(workflow.name, keys);
    },
    mset(entries, opts) {
      return store.msetKV(workflow.name, entries, opts);
    },
  };

  const secretLookup = (name: string): string => {
    if (name.startsWith("FLOWKIT_")) {
      throw new Error(`access to internal variable ${name} is forbidden`);
    }
    const value = safeSecrets[name] ?? process.env[name];
    if (!value) {
      throw new Error(`missing secret ${name}: add it in Settings → Secrets or the process environment`);
    }
    addRedacted(value);
    return value;
  };

  const emitFn = (name: string, payload?: unknown): string[] => {
    return options.emit ? options.emit(name, payload) : [];
  };

  const dollar: Dollar = {
    runId: id,
    workflow: workflow.name,
    export(key, value) {
      exports[key] = value;
    },
    respond(res) {
      response = res;
    },
    flow: {
      exit(reason?: string): never {
        throw new FlowExit(reason);
      },
    },
    secret: secretLookup,
    store: kv,
    emit: emitFn,
    log(message: string) {
      log(undefined, "info", message);
    },
    warn(message: string) {
      log(undefined, "warn", message);
    },
    error(message: string) {
      log(undefined, "error", message);
    },
  };

  const context = (): StepContext => ({ event, steps: { ...steps }, step: stepApi, $: dollar });

  const evaluateExpression = (expression: string, stepName: string): boolean => {
    try {
      const evaluate = new Function(
        "steps",
        "trigger",
        "$",
        `"use strict"; return Boolean(${expression});`
      ) as (steps: unknown, trigger: Event, dollar: Dollar) => boolean;
      return evaluate({ trigger: triggerContextFor(event, workflow.name), ...steps }, event, dollar);
    } catch (err) {
      const message = redact(`condition failed: ${errorMessage(err)}`);
      store.saveStep({ runId: id, step: stepName, status: "failed", durationMs: 0, error: message });
      log(stepName, "error", message);
      throw Object.assign(new Error(message), { stepReported: true });
    }
  };

  const runStep = async <T>(
    name: string,
    fn: (ctx: StepContext) => T | Promise<T>,
    opts: StepOptions = {}
  ): Promise<T> => {
    if (Object.prototype.hasOwnProperty.call(steps, name)) {
      throw new Error(`duplicate step name "${name}" in workflow "${workflow.name}"`);
    }

    if (checkpoints.has(name)) {
      const cached = checkpoints.get(name);
      steps[name] = cached;
      exports[name] = cached;
      log(name, "info", "checkpointed, skipped");
      return cached as T;
    }

    if (isCancelled(id)) throw new CancelledError();

    if (opts.condition) {
      const keep = evaluateExpression(opts.condition, name);
      if (!keep) {
        store.saveStep({ runId: id, step: name, status: "skipped", durationMs: 0 });
        log(name, "info", "skipped (condition false)");
        return undefined as T;
      }
    }

    const attempts = Math.max(0, opts.retries ?? workflow.retries ?? 0) + 1;
    const stepStart = Date.now();
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        lastError = new TimeoutError(`workflow timed out after ${timeoutMs}ms`);
        break;
      }
      if (isCancelled(id)) throw new CancelledError();
      const budget = Math.min(opts.timeoutMs ?? remaining, remaining);

      try {
        if (attempt === 1) log(name, "info", "start");
        else log(name, "warn", `retry ${attempt - 1}/${attempts - 1}`);

        const value = await withTimeout(
          Promise.resolve().then(() => fn(context())),
          budget,
          `step "${name}"`
        );
        steps[name] = value;
        exports[name] = value;
        const durationMs = Date.now() - stepStart;
        store.saveStep({ runId: id, step: name, status: "succeeded", durationMs, data: value });
        log(name, "info", `ok (${durationMs}ms)`);
        return value;
      } catch (err) {
        if (err instanceof FlowExit || err instanceof SuspendError || err instanceof CancelledError) {
          throw err;
        }
        lastError = err;
        if (attempt < attempts) {
          const waitMs = (opts.retryDelayMs ?? 500) * Math.pow(2, attempt - 1);
          log(name, "warn", `${errorMessage(err)} — retrying in ${waitMs}ms`);
          await sleepAbortable(waitMs, signal);
        }
      }
    }

    const durationMs = Date.now() - stepStart;
    const message = redact(errorMessage(lastError));
    store.saveStep({ runId: id, step: name, status: "failed", durationMs, error: message });
    log(name, "error", message);
    if (opts.continueOnError) {
      log(name, "warn", "continuing (continue on error)");
      return undefined as T;
    }
    lastError = Object.assign(lastError instanceof Error ? lastError : new Error(message), {
      stepReported: true,
    });
    throw lastError;
  };

  const code = async <T = Record<string, unknown>>(opts: CodeStepOptions): Promise<T> => {
    const name = opts.name ?? "code";
    return runStep<T>(
      name,
      async (ctx) => {
        const stepsForCode: Record<string, unknown> = {
          trigger: triggerContextFor(event, workflow.name),
          ...ctx.steps,
        };
        const remaining = Math.max(50, deadline - Date.now());
        const budget = Math.min(opts.timeoutMs ?? remaining, remaining);
        try {
          const source =
            opts.code ?? (opts.file ? readFileSync(resolve(process.cwd(), opts.file), "utf8") : "");
          store.saveStepMeta(id, name, opts.language, source);
        } catch {
          // metadata is best effort
        }
        const result = await runCode({
          language: opts.language,
          code: opts.code,
          file: opts.file,
          packages: opts.packages,
          env: opts.env,
          secrets: safeSecrets,
          steps: stepsForCode,
          event,
          runId: id,
          stepName: name,
          dollar,
          kv,
          secretLookup,
          emit: emitFn,
          responder: (res) => {
            response = res;
          },
          log: (message, level = "info") => log(name, level, message),
          timeoutMs: budget,
          cwd: process.cwd(),
          signal,
        });
        if (result.exit) throw new FlowExit(result.exit);
        return result.exports as T;
      },
      opts
    );
  };

  const stepApi: StepApi = {
    run: <T>(name: string, fn: (ctx: StepContext) => T | Promise<T>, opts?: StepOptions) => {
      let recorded = false;
      return runStep<T>(
        name,
        async (ctx) => {
          if (!recorded) {
            recorded = true;
            try {
              const source = Function.prototype.toString.call(fn);
              if (source && !/\{\s*\[native code\]\s*\}/.test(source)) {
                store.saveStepMeta(id, name, "node", source);
              }
            } catch {
              // metadata is best effort
            }
          }
          return fn(ctx);
        },
        opts
      );
    },
    code,
    async filter(name: string, expression: string) {
      if (Object.prototype.hasOwnProperty.call(steps, name)) {
        throw new Error(`duplicate step name "${name}" in workflow "${workflow.name}"`);
      }
      if (checkpoints.has(name)) {
        const cached = checkpoints.get(name);
        steps[name] = cached;
        exports[name] = cached;
        log(name, "info", "checkpointed, skipped");
        return cached as { passed: boolean };
      }
      if (isCancelled(id)) throw new CancelledError();
      const stepStart = Date.now();
      const passed = evaluateExpression(expression, name);
      const value = { passed };
      steps[name] = value;
      exports[name] = value;
      const durationMs = Date.now() - stepStart;
      store.saveStep({ runId: id, step: name, status: "succeeded", durationMs, data: value });
      log(name, "info", passed ? "filter passed" : "filter false — exiting run");
      if (!passed) throw new FlowExit(`filter "${name}"`);
      return value;
    },
    async delay(name: string, ms: number, opts?: Pick<StepOptions, "condition">) {
      await runStep(
        name,
        async () => {
          if (options.dryRun) return { delayedMs: ms };
          const existing = store.getSuspension(id);
          if (existing && existing.step === name) {
            const resumeAt = Date.parse(existing.resumeAt);
            if (Number.isFinite(resumeAt) && Date.now() < resumeAt) throw new SuspendError();
            store.deleteSuspension(id);
            return { delayedMs: ms, resumed: true };
          }
          if (ms >= SUSPEND_AFTER_MS) {
            store.setSuspension({
              runId: id,
              workflow: workflow.name,
              step: name,
              resumeAt: new Date(Date.now() + ms).toISOString(),
            });
            log(name, "info", `suspended for ${Math.round(ms / 1000)}s`);
            throw new SuspendError();
          }
          await sleepAbortable(ms, signal);
          return { delayedMs: ms };
        },
        opts
      );
    },
    http: <T = Record<string, unknown>>(name: string, rawConfig: string, opts?: StepOptions) => {
      return runStep<T>(
        name,
        async () => {
          let parsed: {
            method?: string;
            url?: string;
            headers?: Record<string, string>;
            query?: Record<string, unknown>;
            body?: string;
            failOnError?: boolean;
          };
          try {
            parsed = JSON.parse(rawConfig || "{}") as typeof parsed;
          } catch {
            throw new Error(`http step "${name}" has invalid JSON config`);
          }
          const lookupPath = (path: string): unknown => {
            const parts = path.split(".").filter(Boolean);
            const root = parts.shift();
            if (root === "secrets") {
              const key = parts.join(".");
              return key ? secretLookup(key) : "";
            }
            let cur: unknown =
              root === "trigger"
                ? { event }
                : root === "steps"
                  ? { trigger: { event }, ...steps }
                  : undefined;
            for (const part of parts) {
              if (
                cur &&
                typeof cur === "object" &&
                Object.prototype.hasOwnProperty.call(cur, part)
              ) {
                cur = (cur as Record<string, unknown>)[part];
              } else {
                return "";
              }
            }
            return cur ?? "";
          };
          const isInsideJsonString = (text: string, index: number): boolean => {
            let inString = false;
            for (let i = 0; i < index; i++) {
              const ch = text[i];
              if (ch === "\\") {
                i++;
              } else if (ch === '"') {
                inString = !inString;
              }
            }
            return inString;
          };
          const escapeJsonContent = (value: string): string =>
            JSON.stringify(value).slice(1, -1);
          const interpolate = (input: string): string =>
            input.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, expr: string, offset: number) => {
              const value = lookupPath(expr);
              const text =
                typeof value === "object" && value !== null
                  ? JSON.stringify(value)
                  : String(value ?? "");
              return isInsideJsonString(input, offset) ? escapeJsonContent(text) : text;
            });

          const method = String(parsed.method || "GET").trim().toUpperCase();
          let url = interpolate(String(parsed.url || "").trim());
          if (!url) throw new Error(`http step "${name}" requires a URL`);
          if (parsed.query && typeof parsed.query === "object" && !Array.isArray(parsed.query)) {
            const params = new URLSearchParams();
            for (const [k, v] of Object.entries(parsed.query)) {
              if (v === undefined || v === null) continue;
              params.append(k, interpolate(String(v)));
            }
            const queryString = params.toString();
            if (queryString) url += (url.includes("?") ? "&" : "?") + queryString;
          }

          const headers: Record<string, string> = {};
          if (parsed.headers && typeof parsed.headers === "object") {
            for (const [k, v] of Object.entries(parsed.headers)) {
              if (k.trim()) headers[k.trim()] = interpolate(String(v ?? ""));
            }
          }
          const hasBody = method !== "GET" && method !== "HEAD" && typeof parsed.body === "string" && parsed.body.length > 0;
          const body = hasBody ? interpolate(parsed.body!) : undefined;
          if (hasBody && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
            headers["content-type"] = "application/json";
          }

          log(name, "info", `HTTP ${method} ${url}`);
          const controller = new AbortController();
          const onAbort = () => controller.abort();
          signal?.addEventListener("abort", onAbort, { once: true });
          const timer = opts?.timeoutMs ? setTimeout(() => controller.abort(), opts.timeoutMs) : undefined;
          try {
            const res = await fetch(url, {
              method,
              headers,
              body,
              signal: controller.signal,
            });
            const contentType = res.headers.get("content-type") ?? "";
            const text = await res.text();
            let data: unknown = text;
            if (contentType.includes("json") && text) {
              try {
                data = JSON.parse(text);
              } catch {
                data = text;
              }
            }
            const resHeaders: Record<string, string> = {};
            res.headers.forEach((value, key) => {
              resHeaders[key] = value;
            });
            log(name, res.ok ? "info" : "error", `HTTP ${res.status} ${res.statusText}`);
            if (!res.ok && parsed.failOnError !== false) {
              throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
            }
            return {
              status: res.status,
              ok: res.ok,
              headers: resHeaders,
              data,
            } as T;
          } finally {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
          }
        },
        opts
      );
    },
  };

  let status: RunStatus = "succeeded";
  let error: string | undefined;

  try {
    await withTimeout(
      Promise.resolve().then(() => workflow.run(context())),
      timeoutMs,
      `workflow "${workflow.name}"`
    );
  } catch (err) {
    if (err instanceof SuspendError) {
      status = "suspended";
    } else if (err instanceof CancelledError || isCancelled(id)) {
      status = "cancelled";
      log(undefined, "warn", "cancelled");
    } else if (err instanceof FlowExit) {
      status = "exited";
      log(undefined, "info", err.reason ? `exited: ${err.reason}` : "exited");
    } else if (err instanceof TimeoutError) {
      status = "timed_out";
      error = err.message;
      log(undefined, "error", err.message);
    } else {
      status = "failed";
      error = redact(errorMessage(err));
      if (!(err instanceof Error && "stepReported" in err)) {
        log(undefined, "error", error);
      }
    }
  }

  if (isCancelled(id) && status === "succeeded") status = "cancelled";
  if (status === "succeeded") store.deleteSuspension(id);

  const durationMs = Date.now() - started;
  if (status === "suspended") {
    store.markRunSuspended(id);
  } else {
    store.finishRun({
      id,
      status,
      finishedAt: new Date().toISOString(),
      durationMs,
      error: error ?? null,
    });
  }
  runBus.emitStatus(id, status);
  clearCancel(id);

  const result: RunResult = { id, workflow: workflow.name, status, error, durationMs, exports, response };

  if (!options.dryRun) {
    if (status === "succeeded" || status === "exited") {
      resetFailureStreak(store, workflow.name);
    }

    if (status === "failed" || status === "timed_out") {
      void notifyFailure(store, workflow, event, result);
      const errorEvent = store.getSetting("error_event");
      const isSelfErrorEvent = event.type === "event" && event.name === errorEvent;
      if (errorEvent && !isSelfErrorEvent && options.emit) {
        try {
          options.emit(errorEvent, {
            runId: id,
            workflow: workflow.name,
            status,
            error: error ?? null,
            event,
          });
        } catch {
          // a failing error handler must not change this run's outcome
        }
      }
    }
  }

  return result;
}
