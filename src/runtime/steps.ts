import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { StepContext, Trigger, Workflow, WorkflowStepDef } from "../sdk/types.ts";
import { normalizeLanguage } from "./code/index.ts";
import { workflowsDir } from "./paths.ts";
import type { Store, StoredStep, WorkflowMeta } from "./store.ts";

/** Inline code, or the contents of the step's script file. */
export function sourceOf(def: WorkflowStepDef): string {
  if (def.code !== undefined) return def.code;
  if (!def.file) return "";
  try {
    return readFileSync(resolve(process.cwd(), def.file), "utf8");
  } catch {
    return "";
  }
}

/** Replace the workflow body with one that runs `steps` in order. */
export function applySteps(workflow: Workflow, steps: WorkflowStepDef[]): void {
  workflow.steps = steps;
  workflow.declarative = workflow.declarative ?? steps.length > 0;
  workflow.run = async ({ step }: StepContext) => {
    for (const def of steps) {
      await step.code({ ...def });
    }
  };
}

/**
 * Put a declarative workflow's steps in the database (first run only, so edits
 * made in the UI survive restarts, including deleted steps) and point the
 * workflow at the stored ones.
 */
export function syncWorkflowSteps(store: Store, workflow: Workflow): void {
  const declared = workflow.steps ?? [];
  if (workflow.declarative && declared.length > 0 && !store.isWorkflowSeeded(workflow.name)) {
    store.seedWorkflowSteps(
      workflow.name,
      declared.map((def) => ({
        name: def.name,
        language: normalizeLanguage(def.language),
        code: sourceOf(def),
        retries: def.retries,
        timeoutMs: def.timeoutMs,
        condition: def.condition,
        continueOnError: def.continueOnError,
      }))
    );
  }
  if (workflow.declarative) {
    applySteps(workflow, readSteps(store, workflow.name));
  }
}

/**
 * Apply stored metadata (description, triggers, settings) on top of the file
 * definition. Nulls mean "keep whatever the file declared".
 */
export function applyMeta(workflow: Workflow, meta: WorkflowMeta | undefined): void {
  if (!meta) return;
  if (meta.description !== null) workflow.description = meta.description;
  if (meta.triggers.length > 0) workflow.triggers = meta.triggers;
  if (meta.timeoutMs !== null) workflow.timeoutMs = meta.timeoutMs;
  if (meta.concurrency !== null) workflow.concurrency = meta.concurrency;
  if (meta.maxQueue !== null) workflow.maxQueue = meta.maxQueue;
  if (meta.syncResponse !== null) workflow.syncResponse = meta.syncResponse;
}

/** Steps exactly as stored, used by publish snapshots and version writes. */
export function storedSteps(store: Store, workflow: string): StoredStep[] {
  return store.listWorkflowSteps(workflow).map((row) => ({
    name: row.name,
    language: row.language,
    code: row.code,
    retries: row.retries,
    timeoutMs: row.timeout_ms,
    condition: row.condition,
    continueOnError: Boolean(row.continue_on_error),
  }));
}

export function readSteps(store: Store, workflow: string): WorkflowStepDef[] {
  return storedSteps(store, workflow).map((step) => ({
    name: step.name,
    language: step.language as WorkflowStepDef["language"],
    code: step.code,
    retries: step.retries ?? undefined,
    timeoutMs: step.timeoutMs ?? undefined,
    condition: step.condition ?? undefined,
    continueOnError: step.continueOnError,
  }));
}

/** Effective workflow metadata, excluding version bookkeeping fields. */
export function metaSnapshot(
  workflow: Workflow
): Omit<WorkflowMeta, "updatedAt" | "deployedVersion"> {
  return {
    workflow: workflow.name,
    description: workflow.description ?? null,
    triggers: workflow.triggers,
    timeoutMs: workflow.timeoutMs ?? null,
    concurrency: workflow.concurrency ?? null,
    maxQueue: workflow.maxQueue ?? null,
    syncResponse: workflow.syncResponse ?? null,
  };
}

/**
 * Generate a standalone workflow module from the stored definition. This is
 * what "Export .ts" and "Duplicate" write, and it is intentionally plain
 * JSON-shaped TS so it can be reviewed and committed.
 */
export function workflowSourceFor(
  workflow: Workflow,
  name: string,
  steps: WorkflowStepDef[]
): string {
  return workflowSource({
    name,
    description: workflow.description ?? null,
    triggers: workflow.triggers,
    timeoutMs: workflow.timeoutMs ?? null,
    concurrency: workflow.concurrency ?? null,
    maxQueue: workflow.maxQueue ?? null,
    syncResponse: workflow.syncResponse ?? null,
    steps,
  });
}

export function workflowSource(input: {
  name: string;
  description?: string | null;
  triggers: Trigger[];
  timeoutMs?: number | null;
  concurrency?: number | null;
  maxQueue?: number | null;
  syncResponse?: boolean | null;
  steps: WorkflowStepDef[];
}): string {
  const config: Record<string, unknown> = {
    name: input.name,
    triggers: input.triggers,
    steps: input.steps.map((step) => {
      const out: Record<string, unknown> = {
        name: step.name,
        language: step.language,
        code: step.code ?? "",
      };
      if (step.retries !== null && step.retries !== undefined) out.retries = step.retries;
      if (step.timeoutMs !== null && step.timeoutMs !== undefined) out.timeoutMs = step.timeoutMs;
      if (step.condition) out.condition = step.condition;
      if (step.continueOnError) out.continueOnError = true;
      return out;
    }),
  };
  if (input.description) config.description = input.description;
  if (input.timeoutMs !== null && input.timeoutMs !== undefined) config.timeoutMs = input.timeoutMs;
  if (input.concurrency !== null && input.concurrency !== undefined) {
    config.concurrency = input.concurrency;
  }
  if (input.maxQueue !== null && input.maxQueue !== undefined) config.maxQueue = input.maxQueue;
  if (input.syncResponse !== null && input.syncResponse !== undefined) {
    config.syncResponse = input.syncResponse;
  }

  return `import { defineWorkflow } from ${JSON.stringify(sdkImportPath())};\n\nexport default defineWorkflow(${JSON.stringify(
    config,
    null,
    2
  )});\n`;
}

/** Import specifier for the SDK entry, relative to the workflows directory. */
function sdkImportPath(): string {
  const specifier = relative(workflowsDir(), resolve(process.cwd(), "src/sdk/index.ts"));
  const portable = specifier.split(sep).join("/");
  return portable.startsWith(".") ? portable : `./${portable}`;
}
