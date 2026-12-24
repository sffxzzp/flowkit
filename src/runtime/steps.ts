import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type {
  StepContext,
  Trigger,
  Workflow,
  WorkflowStepDef,
  WorkflowStepKind,
} from "../sdk/types.ts";
import { normalizeLanguage } from "./code/index.ts";
import { workflowsDir } from "./paths.ts";
import { fromJson } from "./store/types.ts";
import type { StepWriteInput, Store, StoredStep, WorkflowMeta } from "./store.ts";

/** Inline code, or the contents of the step's script file. */
function sourceOf(def: WorkflowStepDef): string {
  if (def.code !== undefined) return def.code;
  if (!def.file) return "";
  try {
    return readFileSync(resolve(process.cwd(), def.file), "utf8");
  } catch {
    return "";
  }
}

/** Convert declared workflow steps into database write payloads. */
export function toSeedStepInputs(steps: WorkflowStepDef[]): StepWriteInput[] {
  return steps.map((def) => {
    const kind: WorkflowStepKind = def.kind ?? "code";
    if (kind === "delay") {
      return {
        name: def.name,
        kind: "delay",
        language: "",
        code: "",
        delayMs: def.delayMs ?? 0,
        condition: def.condition,
      };
    }
    if (kind === "http") {
      return {
        name: def.name,
        kind: "http",
        language: "",
        code: def.code ?? "",
        retries: def.retries,
        timeoutMs: def.timeoutMs,
        condition: def.condition,
        continueOnError: def.continueOnError,
      };
    }
    if (kind === "filter") {
      return {
        name: def.name,
        kind: "filter",
        language: "",
        code: "",
        condition: def.condition,
      };
    }
    return {
      name: def.name,
      kind: "code",
      language: normalizeLanguage(def.language ?? "node"),
      code: sourceOf(def),
      packages: def.packages ?? null,
      env: def.env ?? null,
      retries: def.retries,
      timeoutMs: def.timeoutMs,
      condition: def.condition,
      continueOnError: def.continueOnError,
    };
  });
}

/** Replace the workflow body with one that runs `steps` in order. */
export function applySteps(workflow: Workflow, steps: WorkflowStepDef[]): void {
  workflow.steps = steps;
  workflow.declarative = true;
  workflow.run = async ({ step }: StepContext) => {
    for (const def of steps) {
      if (def.kind === "delay") {
        await step.delay(def.name, def.delayMs ?? 0, { condition: def.condition });
      } else if (def.kind === "http") {
        await step.http(def.name, def.code ?? "", {
          retries: def.retries,
          timeoutMs: def.timeoutMs,
          condition: def.condition,
          continueOnError: def.continueOnError,
        });
      } else if (def.kind === "filter") {
        await step.filter(def.name, def.condition ?? "");
      } else {
        await step.code({ ...def, language: def.language ?? "node" });
      }
    }
  };
}

/**
 * Apply stored metadata overrides onto a disk code-first workflow.
 */
export function applyMeta(workflow: Workflow, meta: WorkflowMeta | undefined): void {
  if (!meta) return;
  workflow.enabled = meta.enabled;
  if (meta.displayName !== undefined && meta.displayName !== null) workflow.displayName = meta.displayName;
  if (meta.category !== undefined && meta.category !== null) workflow.category = meta.category;
  if (meta.description !== null) workflow.description = meta.description;
  if (meta.triggers.length > 0) workflow.triggers = meta.triggers;
  if (meta.timeoutMs !== null) workflow.timeoutMs = meta.timeoutMs;
  if (meta.retries !== undefined && meta.retries !== null) workflow.retries = meta.retries;
  if (meta.concurrency !== null) workflow.concurrency = meta.concurrency;
  if (meta.maxQueue !== null) workflow.maxQueue = meta.maxQueue;
  if (meta.syncResponse !== null) workflow.syncResponse = meta.syncResponse;
  if (meta.muteAlerts !== undefined) workflow.muteAlerts = meta.muteAlerts;
  if (meta.errorWebhook) workflow.errorWebhook = meta.errorWebhook;
}

/** Build a declarative Workflow completely from SQLite rows (no disk file needed). */
export function workflowFromStore(store: Store, meta: WorkflowMeta): Workflow {
  const steps = readSteps(store, meta.workflow);
  const workflow: Workflow = {
    name: meta.workflow,
    displayName: meta.displayName ?? undefined,
    category: meta.category ?? undefined,
    description: meta.description ?? undefined,
    enabled: meta.enabled,
    triggers: meta.triggers.length > 0 ? meta.triggers : [{ type: "manual" }],
    timeoutMs: meta.timeoutMs ?? undefined,
    retries: meta.retries ?? undefined,
    concurrency: meta.concurrency ?? undefined,
    maxQueue: meta.maxQueue ?? undefined,
    syncResponse: meta.syncResponse ?? undefined,
    muteAlerts: meta.muteAlerts === true,
    errorWebhook: meta.errorWebhook ?? undefined,
    source: meta.source ?? undefined,
    declarative: true,
    steps,
    run: async () => undefined,
  };
  applySteps(workflow, steps);
  return workflow;
}

/** Steps exactly as stored, used by publish snapshots and version writes. */
export function storedSteps(store: Store, workflow: string): StoredStep[] {
  return store.listWorkflowSteps(workflow).map((row) => {
    const kind = (row.kind === "delay" || row.kind === "http" || row.kind === "filter"
      ? row.kind
      : "code") as WorkflowStepKind;
    return {
      name: row.name,
      kind,
      language: row.language,
      code: row.code,
      delayMs: row.delay_ms,
      packages: fromJson<string[]>(row.packages) ?? null,
      env: fromJson<Record<string, string>>(row.env) ?? null,
      retries: row.retries,
      timeoutMs: row.timeout_ms,
      condition: row.condition,
      continueOnError: Boolean(row.continue_on_error),
    };
  });
}

export function readSteps(store: Store, workflow: string): WorkflowStepDef[] {
  return storedSteps(store, workflow).map((step) => {
    if (step.kind === "delay") {
      return {
        name: step.name,
        kind: "delay",
        delayMs: step.delayMs ?? 0,
        condition: step.condition ?? undefined,
      };
    }
    if (step.kind === "http") {
      return {
        name: step.name,
        kind: "http",
        code: step.code,
        retries: step.retries ?? undefined,
        timeoutMs: step.timeoutMs ?? undefined,
        condition: step.condition ?? undefined,
        continueOnError: step.continueOnError,
      };
    }
    if (step.kind === "filter") {
      return {
        name: step.name,
        kind: "filter",
        condition: step.condition ?? undefined,
      };
    }
    return {
      name: step.name,
      kind: "code",
      language: (step.language || "node") as WorkflowStepDef["language"],
      code: step.code,
      packages: step.packages ?? undefined,
      env: step.env ?? undefined,
      retries: step.retries ?? undefined,
      timeoutMs: step.timeoutMs ?? undefined,
      condition: step.condition ?? undefined,
      continueOnError: step.continueOnError,
    };
  });
}

/** Effective workflow metadata, excluding version bookkeeping fields. */
export function metaSnapshot(
  workflow: Workflow
): Omit<WorkflowMeta, "updatedAt" | "activeVersion"> {
  return {
    workflow: workflow.name,
    displayName: workflow.displayName ?? null,
    category: workflow.category ?? null,
    description: workflow.description ?? null,
    triggers: workflow.triggers,
    timeoutMs: workflow.timeoutMs ?? null,
    retries: workflow.retries ?? null,
    concurrency: workflow.concurrency ?? null,
    maxQueue: workflow.maxQueue ?? null,
    syncResponse: workflow.syncResponse ?? null,
    muteAlerts: workflow.muteAlerts === true,
    errorWebhook: workflow.errorWebhook ?? null,
    enabled: workflow.enabled !== false,
    source: workflow.source ?? null,
  };
}

/**
 * Generate a standalone workflow module from the stored definition. This is
 * what "Export .ts" writes, intentionally plain JSON-shaped TS.
 */
export function workflowSourceFor(
  workflow: Workflow,
  name: string,
  steps: WorkflowStepDef[]
): string {
  return workflowSource({
    name,
    description: workflow.description ?? null,
    enabled: workflow.enabled !== false,
    triggers: workflow.triggers,
    timeoutMs: workflow.timeoutMs ?? null,
    retries: workflow.retries ?? null,
    concurrency: workflow.concurrency ?? null,
    maxQueue: workflow.maxQueue ?? null,
    syncResponse: workflow.syncResponse ?? null,
    muteAlerts: workflow.muteAlerts === true,
    steps,
  });
}

function workflowSource(input: {
  name: string;
  description?: string | null;
  enabled?: boolean | null;
  triggers: Trigger[];
  timeoutMs?: number | null;
  retries?: number | null;
  concurrency?: number | null;
  maxQueue?: number | null;
  syncResponse?: boolean | null;
  muteAlerts?: boolean;
  steps: WorkflowStepDef[];
}): string {
  const config: Record<string, unknown> = {
    name: input.name,
    triggers: input.triggers,
    steps: input.steps.map((step) => {
      if (step.kind === "delay") {
        const out: Record<string, unknown> = {
          name: step.name,
          kind: "delay",
          delayMs: step.delayMs ?? 0,
        };
        if (step.condition) out.condition = step.condition;
        return out;
      }
      if (step.kind === "filter") {
        return { name: step.name, kind: "filter", condition: step.condition ?? "" };
      }
      if (step.kind === "http") {
        const out: Record<string, unknown> = {
          name: step.name,
          kind: "http",
          code: step.code ?? "",
        };
        if (step.retries !== null && step.retries !== undefined) out.retries = step.retries;
        if (step.timeoutMs !== null && step.timeoutMs !== undefined) out.timeoutMs = step.timeoutMs;
        if (step.condition) out.condition = step.condition;
        if (step.continueOnError) out.continueOnError = true;
        return out;
      }
      const out: Record<string, unknown> = {
        name: step.name,
        language: step.language ?? "node",
        code: step.code ?? "",
      };
      if (step.packages && step.packages.length > 0) out.packages = step.packages;
      if (step.env && Object.keys(step.env).length > 0) out.env = step.env;
      if (step.retries !== null && step.retries !== undefined) out.retries = step.retries;
      if (step.timeoutMs !== null && step.timeoutMs !== undefined) out.timeoutMs = step.timeoutMs;
      if (step.condition) out.condition = step.condition;
      if (step.continueOnError) out.continueOnError = true;
      return out;
    }),
  };
  if (input.description) config.description = input.description;
  if (input.enabled === false) config.enabled = false;
  if (input.timeoutMs !== null && input.timeoutMs !== undefined) config.timeoutMs = input.timeoutMs;
  if (input.retries !== null && input.retries !== undefined) config.retries = input.retries;
  if (input.concurrency !== null && input.concurrency !== undefined) {
    config.concurrency = input.concurrency;
  }
  if (input.maxQueue !== null && input.maxQueue !== undefined) config.maxQueue = input.maxQueue;
  if (input.syncResponse !== null && input.syncResponse !== undefined) {
    config.syncResponse = input.syncResponse;
  }
  if (input.muteAlerts) config.muteAlerts = true;

  return `import { defineWorkflow } from ${JSON.stringify(sdkImportPath())};\n\nexport default defineWorkflow(${JSON.stringify(
    config,
    null,
    2
  )});\n`;
}

/** Import specifier for the SDK entry, relative to the workflows directory. */
function sdkImportPath(): string {
  const sdkEntry = resolve(import.meta.dirname, "..", "sdk", "index.ts");
  const specifier = relative(workflowsDir(), sdkEntry);
  const portable = specifier.split(sep).join("/");
  return portable.startsWith(".") ? portable : `./${portable}`;
}
