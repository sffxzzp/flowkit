import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  CodeStepOptions,
  Dollar,
  Event,
  HttpResponse,
  StepApi,
  StepContext,
  StepOptions,
  Workflow,
} from "../sdk/types.ts";
import { runCode } from "./code/index.ts";
import { CancelledError, clearCancel, isCancelled } from "./cancel.ts";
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
  /** Environment name; selects the secret scope. */
  env: string;
  /** Return checkpointed step results instead of re-running those steps. */
  resume?: boolean;
  /** Pre-populate `steps` — used by the builder's step test. */
  seedSteps?: Record<string, unknown>;
  /** Dispatch a named event to other workflows in this environment. */
  emit?: (name: string, payload: unknown) => string[];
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
 * body also spread at the top level, which keeps workflows written against the
 * earlier "the event is the body" shape working.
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

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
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
  const envName = options.env;
  const secrets = store.getSecrets();
  const secretValues = Object.values(secrets)
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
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

  const exports: Record<string, unknown> = {};
  const steps: Record<string, unknown> = { ...(options.seedSteps ?? {}) };
  let response: HttpResponse | undefined;

  const log = (step: string | undefined, level: "info" | "warn" | "error", message: string): void => {
    const safe = redact(message);
    store.log(id, step ?? null, level, safe);
    logStructured(safe, { level, env: envName, workflow: workflow.name, runId: id, step });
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
    clearCancel(id);
    return { id, workflow: workflow.name, status: "cancelled", durationMs: 0, exports };
  }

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
    secret(name) {
      const value = secrets[name] ?? process.env[name];
      if (!value) {
        throw new Error(`missing secret ${name}: add it in Settings → Secrets or the process environment`);
      }
      return value;
    },
    store: {
      get<T = unknown>(key: string): T | undefined {
        return store.getKV(workflow.name, key) as T | undefined;
      },
      set(key, value) {
        store.setKV(workflow.name, key, value);
      },
      delete(key) {
        store.deleteKV(workflow.name, key);
      },
      keys() {
        return store.listKVEntries(workflow.name).map((entry) => entry.key);
      },
    },
    emit(name, payload) {
      return options.emit ? options.emit(name, payload) : [];
    },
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
      let keep: boolean;
      try {
        const evaluate = new Function(
          "steps",
          "trigger",
          "$",
          `"use strict"; return Boolean(${opts.condition});`
        ) as (steps: unknown, trigger: Event, dollar: Dollar) => boolean;
        keep = evaluate({ ...steps }, event, dollar);
      } catch (err) {
        const message = redact(`condition failed: ${errorMessage(err)}`);
        store.saveStep({ runId: id, step: name, status: "failed", durationMs: 0, error: message });
        log(name, "error", message);
        throw Object.assign(new Error(message), { stepReported: true });
      }
      if (!keep) {
        store.saveStep({ runId: id, step: name, status: "skipped", durationMs: 0 });
        log(name, "info", "skipped (condition false)");
        return undefined as T;
      }
    }

    const attempts = Math.max(0, opts.retries ?? 0) + 1;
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
          await sleep(waitMs);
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
    // Mark it so the run-level handler doesn't print the same error twice.
    lastError = Object.assign(lastError instanceof Error ? lastError : new Error(message), {
      stepReported: true,
    });
    throw lastError;
  };

  const code = async <T = Record<string, unknown>>(opts: CodeStepOptions): Promise<T> => {
    const name = opts.name ?? "code";
    return runStep<T>(name, async (ctx) => {
      const stepsForCode: Record<string, unknown> = {
        trigger: {
          event: codeEventFor(event),
          context: {
            id: event.id,
            // `ts` matches Pipedream's steps.trigger.context; keep `timestamp`
            // for workflows written against the earlier shape.
            ts: event.at,
            timestamp: event.at,
            workflow_name: workflow.name,
            trigger_type: event.type,
            name: event.name,
            method: event.method,
            headers: event.headers,
            query: event.query,
          },
        },
        ...ctx.steps,
      };
      const budget = Math.max(1000, Math.min(opts.timeoutMs ?? deadline - Date.now(), deadline - Date.now()));
      try {
        const source = opts.code ?? (opts.file ? readFileSync(resolve(process.cwd(), opts.file), "utf8") : "");
        store.saveStepMeta(id, name, opts.language, source);
      } catch {
        // metadata is best effort
      }
      const result = await runCode({
        language: opts.language,
        code: opts.code,
        file: opts.file,
        packages: opts.packages,
        env: { ...secrets, ...opts.env, FLOWKIT_DB: store.file },
        steps: stepsForCode,
        event,
        runId: id,
        stepName: name,
        dollar,
        responder: (res) => {
          response = res;
        },
        log: (message, level = "info") => log(name, level, message),
        timeoutMs: budget,
        cwd: process.cwd(),
      });
      if (result.exit) throw new FlowExit(result.exit);
      return result.exports as T;
    }, opts);
  };

  const stepApi: StepApi = {
    run: runStep,
    code,
    async delay(name: string, ms: number) {
      await runStep(name, async () => {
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
        await sleep(ms);
        return { delayedMs: ms };
      });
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
  clearCancel(id);

  const result: RunResult = { id, workflow: workflow.name, status, error, durationMs, exports, response };

  if (status === "succeeded" || status === "exited") {
    resetFailureStreak(store, workflow.name);
  }

  if (status === "failed" || status === "timed_out") {
    void notifyFailure(store, workflow, event, result);
    const errorEvent = store.getSetting("error_event");
    if (errorEvent && options.emit) {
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

  return result;
}
