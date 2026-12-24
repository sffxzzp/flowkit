export interface WebhookTrigger {
  type: "webhook";
  /** Path to mount. Without a leading slash it is mounted under /hooks/. */
  path: string;
  method?: string;
  /**
   * Name of the secret used to verify an HMAC-SHA256 body signature
   * (`x-flowkit-signature: sha256=<hex>`). Unset means no verification.
   */
  secret?: string;
}

export interface CronTrigger {
  type: "cron";
  /** Standard 5-field cron expression, e.g. "0 8 * * *". */
  schedule: string;
  timezone?: string;
  /**
   * After downtime, run once if at least one scheduled fire was missed.
   * Overlapping live fires are still skipped by croner's protect mode.
   */
  catchUp?: boolean;
}

export interface ManualTrigger {
  type: "manual";
  name?: string;
}

export type PollFormat = "json" | "rss" | "text";

/**
 * Poll an HTTP endpoint on an interval and emit one event per new item.
 * `format` selects the parser: JSON API (default), RSS 2.0 / Atom feed, or
 * plain-text change detection. For `json`, `path` is a dot path to the array
 * in the response (default: the body itself). For `text`, `path` is an
 * optional regular expression that extracts the compared fragment.
 * `idField` is the field used to dedupe items (default: a JSON hash).
 */
export interface PollTrigger {
  type: "poll";
  url: string;
  /** Seconds between polls. Minimum 10. */
  interval: number;
  path?: string;
  idField?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  name?: string;
  format?: PollFormat;
}

/** A workflow can emit a named event, which triggers workflows listening for it. */
export interface EventTrigger {
  type: "event";
  name: string;
}

export type Trigger = WebhookTrigger | CronTrigger | ManualTrigger | PollTrigger | EventTrigger;

export type EventType = "webhook" | "cron" | "manual" | "poll" | "event";

export interface Event {
  id: string;
  type: EventType;
  at: string;
  payload: unknown;
  headers: Record<string, string>;
  query: Record<string, string>;
  method?: string;
  /** Set for webhook triggers: the request path, `null` for other triggers. */
  path?: string;
  /** Set for webhook triggers: the absolute request URL. */
  url?: string;
  /** Set for event triggers: the emitted event name. */
  name?: string;
}

export interface HttpResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface KVSetOptions {
  /** Expire this entry after the given number of milliseconds. null/0 clears expiry. */
  ttlMs?: number | null;
}

export interface KVStore {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown, opts?: KVSetOptions): void;
  delete(key: string): void;
  keys(prefix?: string): string[];
  /** Atomically add delta to a numeric entry (missing entries start at 0). */
  incr(key: string, delta?: number): number;
  /** Set only when no live entry exists. Returns true when written. */
  setIfAbsent(key: string, value: unknown, opts?: KVSetOptions): boolean;
  /** Read several keys; missing keys are omitted. */
  mget(keys: string[]): Record<string, unknown>;
  /** Write several keys atomically. Returns the number of entries written. */
  mset(entries: Record<string, unknown>, opts?: KVSetOptions): number;
}

export interface Dollar {
  runId: string;
  workflow: string;
  /** Attach a named value to the run, readable in the UI/history. */
  export(key: string, value: unknown): void;
  /** Send the HTTP response for webhook-triggered, syncResponse workflows. */
  respond(res: HttpResponse): void;
  flow: { exit(reason?: string): never };
  /** Read a secret from the environment, failing loudly when unset. */
  secret(name: string): string;
  /** Small persistent key/value store, scoped per workflow. */
  store: KVStore;
  /** Trigger every workflow listening for `name`. Returns run ids. */
  emit(name: string, payload?: unknown): string[];
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type CodeLanguage =
  | "node"
  | "python"
  | "bash"
  | "go"
  | "js"
  | "javascript"
  | "ts"
  | "typescript"
  | "py"
  | "sh"
  | "shell"
  | "golang";

export interface CodeStepOptions extends StepOptions {
  /** Step name shown in history. Default "code". */
  name?: string;
  language: CodeLanguage;
  /** Inline source. Use `file` to point at a script on disk instead. */
  code?: string;
  /** Path to a script file, resolved from the working directory. */
  file?: string;
  /** Python only: PyPI packages to install (also read from # pipedream add-package). */
  packages?: string[];
  /** Extra environment variables for the child process. */
  env?: Record<string, string>;
}

export interface StepOptions {
  /** Extra attempts after the first failure. Default 0. */
  retries?: number;
  /** Base backoff; doubles per retry. Default 500ms. */
  retryDelayMs?: number;
  /** Per-attempt timeout. Defaults to the remaining workflow budget. */
  timeoutMs?: number;
  /** Keep going when this step fails. The step is recorded as failed. */
  continueOnError?: boolean;
  /** JavaScript expression evaluated against `steps`, `trigger` and `$`. False skips the step. */
  condition?: string;
}

export interface StepApi {
  /**
   * Run one named step. Its return value is JSON-serialized, persisted, and
   * exposed to later steps as `steps.<name>`.
   */
  run<T>(name: string, fn: (ctx: StepContext) => T | Promise<T>, opts?: StepOptions): Promise<T>;
  /** Sleep, recorded as a step so long waits stay visible in history. */
  delay(name: string, ms: number, opts?: Pick<StepOptions, "condition">): Promise<void>;
  /**
   * Evaluate a JS expression. When false, end the run cleanly with status
   * `exited` (no failure, retry or alert).
   */
  filter(name: string, expression: string): Promise<{ passed: boolean }>;
  /**
   * Run a Pipedream-style code step in node, python, bash or go.
   * Returns that step's exports, also available as `steps.<name>`.
   */
  code<T = Record<string, unknown>>(opts: CodeStepOptions): Promise<T>;
  /** Send an HTTP request using a JSON config ({ method, url, headers, body }). */
  http<T = Record<string, unknown>>(
    name: string,
    config: string,
    opts?: StepOptions
  ): Promise<T>;
}

export interface StepContext {
  event: Event;
  /** Exports of steps that already finished in this run. */
  steps: Readonly<Record<string, unknown>>;
  $: Dollar;
  step: StepApi;
}

export type WorkflowStepKind = "code" | "delay" | "http" | "filter";

/**
 * A step declared up front, so the editor can draw and edit it without
 * running the workflow. Steps run in order and their exports land in
 * `steps.<name>`.
 */
export interface WorkflowStepDef {
  name: string;
  kind?: WorkflowStepKind;
  language?: CodeLanguage;
  /** Inline source. Use `file` to keep the source in its own file. */
  code?: string;
  /** Path to a script, resolved from the working directory. */
  file?: string;
  /** Delay duration in ms when `kind === "delay"`. */
  delayMs?: number;
  /** Python only: PyPI packages to install. */
  packages?: string[];
  env?: Record<string, string>;
  retries?: number;
  timeoutMs?: number;
  /** JS expression. When false the step is skipped, not failed. For filter steps this is the filter expression. */
  condition?: string;
  /** Continue with later steps when this step fails. */
  continueOnError?: boolean;
}

export interface WorkflowConfig {
  /** Unique, stable id (letters, digits, dashes, underscores). */
  name: string;
  /** Optional human-friendly display name (supports Unicode, Chinese, spaces, etc.). */
  displayName?: string;
  /** Optional category tag for grouping workflows in the UI. */
  category?: string;
  description?: string;
  /** Whether cron, poll, event and webhook triggers are active. Default true. */
  enabled?: boolean;
  triggers: Trigger[];
  /** Max parallel runs for this workflow. Default 1 (serialized). */
  concurrency?: number;
  /** Events buffered while workers are busy before dropping. Default 100. */
  maxQueue?: number;
  /** Whole-run budget. Default 60000ms. */
  timeoutMs?: number;
  /** Default retry count for failed steps that don't set their own retries. Default 0. */
  retries?: number;
  /** Wait for the run and forward $.respond() output instead of 202. */
  syncResponse?: boolean;
  /** Suppress failure webhook and error_event alerts for this workflow. */
  muteAlerts?: boolean;
  /** Workflow-level failure webhook URL; overrides the global setting when set. */
  errorWebhook?: string | null;
  /** Declarative steps: editable in the UI and drawn in the builder. */
  steps?: WorkflowStepDef[];
  /** Imperative body. Optional when `steps` is given. */
  run?(ctx: StepContext): void | Promise<void>;
}

export interface Workflow extends WorkflowConfig {
  /** Always present: synthesized from `steps` when the file has none. */
  run(ctx: StepContext): void | Promise<void>;
  /** Set by the registry: source file that defined the workflow. */
  source?: string;
  /** True when the workflow was declared with `steps: [...]` and is UI-editable. */
  declarative?: boolean;
  /** The steps as written in the file, before DB edits replaced `steps`. */
  declaredSteps?: WorkflowStepDef[];
}
