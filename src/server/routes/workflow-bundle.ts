import { defineWorkflow } from "../../sdk/index.ts";
import type { Trigger, WorkflowStepDef } from "../../sdk/types.ts";
import type { Runtime } from "../../runtime/runtime.ts";
import { toSeedStepInputs } from "../../runtime/steps.ts";
import type { StepWriteInput } from "../../runtime/store/workflows.ts";
import { pickWorkflowMeta, type WorkflowMetaSource } from "../../runtime/store/types.ts";
import { webhookBase } from "../../runtime/webhooks.ts";
import { assertNoRouteConflicts, validateTriggers } from "../context.ts";

export type BundleConflict = "skip" | "overwrite" | "error";

export interface BundleImportSummary {
  imported: number;
  skipped: number;
  overwritten: number;
  stores: number;
}

interface PlannedWorkflow {
  name: string;
  triggers: Trigger[];
  steps: StepWriteInput[];
  meta: WorkflowMetaSource;
  enabled: boolean;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nullableNumber(value: unknown, field: string, name: string): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`workflow "${name}": ${field} must be a non-negative number`);
  }
  return number;
}

function planWorkflow(raw: unknown, index: number): PlannedWorkflow {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`workflow #${index + 1} must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw new Error(`invalid workflow name ${JSON.stringify(value.name ?? "")}`);
  }
  const stepsRaw = Array.isArray(value.steps) ? (value.steps as WorkflowStepDef[]) : null;
  if (!stepsRaw || stepsRaw.length === 0) {
    throw new Error(`workflow "${name}": at least one step is required`);
  }
  const triggers = validateTriggers(value.triggers ?? [{ type: "manual" }]);
  // Validates step names, languages, delay values and filter conditions.
  defineWorkflow({ name, triggers, steps: stepsRaw });
  const meta: WorkflowMetaSource = {
    displayName: nullableString(value.displayName),
    category: nullableString(value.category),
    description: nullableString(value.description),
    triggers,
    timeoutMs: nullableNumber(value.timeoutMs, "timeoutMs", name),
    retries: nullableNumber(value.retries, "retries", name),
    concurrency: nullableNumber(value.concurrency, "concurrency", name),
    maxQueue: nullableNumber(value.maxQueue, "maxQueue", name),
    syncResponse: typeof value.syncResponse === "boolean" ? value.syncResponse : null,
    muteAlerts: value.muteAlerts === true,
    source: null,
  };
  return {
    name,
    triggers,
    steps: toSeedStepInputs(stepsRaw),
    meta,
    enabled: value.enabled !== false,
  };
}

/**
 * Validate and import a bundle atomically. Throws on the first validation or
 * conflict error, leaving the database unchanged.
 */
export function importBundleData(
  runtime: Runtime,
  bundleInput: unknown,
  onConflict: BundleConflict = "skip"
): BundleImportSummary {
  if (onConflict !== "skip" && onConflict !== "overwrite" && onConflict !== "error") {
    throw new Error("onConflict must be skip, overwrite or error");
  }
  if (!bundleInput || typeof bundleInput !== "object" || Array.isArray(bundleInput)) {
    throw new Error("bundle must be a JSON object");
  }
  const bundle = bundleInput as Record<string, unknown>;
  if (bundle.format !== "flowkit-bundle") {
    throw new Error('not a flowkit bundle (format must be "flowkit-bundle")');
  }
  if (bundle.version !== 1) {
    throw new Error(`unsupported bundle version ${JSON.stringify(bundle.version)}`);
  }
  if (!Array.isArray(bundle.workflows)) {
    throw new Error("bundle.workflows must be an array");
  }

  const planned = bundle.workflows.map((raw, index) => planWorkflow(raw, index));
  const seenNames = new Set<string>();
  for (const workflow of planned) {
    if (seenNames.has(workflow.name)) {
      throw new Error(`duplicate workflow "${workflow.name}" in bundle`);
    }
    seenNames.add(workflow.name);
  }

  const existingNames = new Set<string>([
    ...runtime.workflows.map((workflow) => workflow.name),
    ...runtime.store.listWorkflows().map((meta) => meta.workflow),
  ]);
  const existingDeclarative = new Map(
    runtime.workflows.map((workflow) => [workflow.name, Boolean(workflow.declarative)])
  );

  const summary: BundleImportSummary = { imported: 0, skipped: 0, overwritten: 0, stores: 0 };
  const toWrite: Array<{ workflow: PlannedWorkflow; overwrite: boolean }> = [];
  for (const workflow of planned) {
    const exists = existingNames.has(workflow.name);
    if (exists && onConflict === "skip") {
      summary.skipped += 1;
      continue;
    }
    if (exists && onConflict === "error") {
      throw new Error(`workflow "${workflow.name}" already exists`);
    }
    if (exists && existingDeclarative.has(workflow.name) && existingDeclarative.get(workflow.name) === false) {
      throw new Error(`workflow "${workflow.name}" is code-first and cannot be overwritten by a bundle`);
    }
    toWrite.push({ workflow, overwrite: exists });
  }

  // Validate webhook paths against workflows that stay in place plus each other.
  const writeNames = new Set(toWrite.map((entry) => entry.workflow.name));
  const runtimeWithoutWrites: Runtime = {
    ...runtime,
    workflows: runtime.workflows.filter((workflow) => !writeNames.has(workflow.name)),
  };
  const plannedPaths = new Map<string, string>();
  for (const { workflow } of toWrite) {
    assertNoRouteConflicts(runtimeWithoutWrites, workflow.name, workflow.triggers);
    for (const trigger of workflow.triggers) {
      const base = webhookBase(trigger);
      if (!base) continue;
      const owner = plannedPaths.get(base);
      if (owner && owner !== workflow.name) {
        throw new Error(`webhook path ${base} is used by both "${owner}" and "${workflow.name}"`);
      }
      plannedPaths.set(base, workflow.name);
    }
  }

  const rawStores = bundle.stores;
  if (rawStores !== undefined) {
    if (!rawStores || typeof rawStores !== "object" || Array.isArray(rawStores)) {
      throw new Error("bundle.stores must be an object");
    }
  }

  runtime.store.transaction(() => {
    for (const { workflow, overwrite } of toWrite) {
      runtime.store.upsertWorkflowMeta({
        workflow: workflow.name,
        ...pickWorkflowMeta(workflow.meta),
        enabled: workflow.enabled,
      });
      runtime.store.replaceWorkflowSteps(workflow.name, workflow.steps);
      runtime.store.markWorkflowSeeded(workflow.name, false);
      if (overwrite) summary.overwritten += 1;
      else summary.imported += 1;
    }
    if (rawStores) {
      for (const [storeName, rawEntries] of Object.entries(rawStores as Record<string, unknown>)) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(storeName)) {
          throw new Error(`invalid data store name ${JSON.stringify(storeName)}`);
        }
        if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
          throw new Error(`data store "${storeName}" entries must be an object`);
        }
        runtime.store.ensureDataStore(storeName);
        for (const [key, value] of Object.entries(rawEntries as Record<string, unknown>)) {
          runtime.store.setKV(storeName, key, value);
          summary.stores += 1;
        }
      }
    }
  });

  return summary;
}

