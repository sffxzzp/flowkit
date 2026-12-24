import type { Workflow } from "../sdk/types.ts";
import type { Runtime } from "./runtime.ts";
import { metaSnapshot, storedSteps, workflowFromStore } from "./steps.ts";
import type { StoredStep, WorkflowVersion } from "./store.ts";

export class VersionError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "VersionError";
    this.status = status;
  }
}

export interface StepDiff {
  name: string;
  status: "added" | "removed" | "changed" | "same";
  before: unknown;
  after: unknown;
}

export interface WorkflowDiff {
  workflow: string;
  /** Version the diff is computed against; null when no snapshot exists. */
  baseVersion: number | null;
  changed: boolean;
  reordered: boolean;
  steps: StepDiff[];
  meta: Array<{ field: string; before: unknown; after: unknown }>;
}

const META_FIELDS = [
  "description",
  "triggers",
  "timeoutMs",
  "retries",
  "concurrency",
  "maxQueue",
  "syncResponse",
  "muteAlerts",
] as const;

function findWorkflow(runtime: Runtime, name: string): Workflow {
  const workflow = runtime.workflows.find((candidate) => candidate.name === name);
  if (!workflow) throw new VersionError(404, `unknown workflow "${name}"`);
  return workflow;
}

function assertDeclarative(workflow: Workflow): void {
  if (!workflow.declarative) {
    throw new VersionError(
      409,
      "code-first workflows do not support snapshots; convert it to steps[] first"
    );
  }
}

function canonicalStep(step: unknown): string {
  if (!step || typeof step !== "object") return JSON.stringify(step ?? null);
  const value = step as Record<string, unknown>;
  return JSON.stringify({
    name: value.name ?? "",
    kind: value.kind ?? "code",
    language: value.language ?? "",
    code: value.code ?? "",
    delayMs: value.delayMs ?? null,
    packages: value.packages ?? null,
    env: value.env ?? null,
    retries: value.retries ?? null,
    timeoutMs: value.timeoutMs ?? null,
    condition: value.condition ?? null,
    continueOnError: Boolean(value.continueOnError),
  });
}

function compareSteps(before: StoredStep[], after: StoredStep[]): {
  steps: StepDiff[];
  reordered: boolean;
} {
  const beforeSet = new Set(before.map((step) => step.name));
  const afterSet = new Set(after.map((step) => step.name));
  const commonBefore = before.filter((step) => afterSet.has(step.name)).map((step) => step.name);
  const commonAfter = after.filter((step) => beforeSet.has(step.name)).map((step) => step.name);
  const movedNames = new Set<string>();
  for (let i = 0; i < commonBefore.length; i += 1) {
    if (commonBefore[i] !== commonAfter[i]) {
      movedNames.add(commonBefore[i]);
      movedNames.add(commonAfter[i]);
    }
  }
  const reordered = movedNames.size > 0;

  const names = new Set([...before.map((step) => step.name), ...after.map((step) => step.name)]);
  const steps: StepDiff[] = [];
  for (const stepName of names) {
    const old = before.find((step) => step.name === stepName);
    const next = after.find((step) => step.name === stepName);
    const status: StepDiff["status"] = !old
      ? "added"
      : !next
        ? "removed"
        : canonicalStep(old) !== canonicalStep(next) || movedNames.has(stepName)
          ? "changed"
          : "same";
    steps.push({ name: stepName, status, before: old ?? null, after: next ?? null });
  }
  return { steps, reordered };
}

function buildDiff(
  runtime: Runtime,
  workflow: Workflow,
  baseVersion: number | null,
  snapshot: WorkflowVersion | undefined
): WorkflowDiff {
  const after = storedSteps(runtime.store, workflow.name);
  if (baseVersion === null || !snapshot) {
    return {
      workflow: workflow.name,
      baseVersion: null,
      changed: true,
      reordered: false,
      steps: after.map((step) => ({ name: step.name, status: "added", before: null, after: step })),
      meta: [],
    };
  }

  const compared = compareSteps(snapshot.steps, after);
  const liveMeta = metaSnapshot(workflow);
  const meta: WorkflowDiff["meta"] = [];
  for (const field of META_FIELDS) {
    const rawBefore = snapshot.meta[field] ?? null;
    const rawNext = liveMeta[field] ?? null;
    const normalize = (value: unknown): unknown =>
      field === "muteAlerts" ? Boolean(value ?? false) : value;
    const before = normalize(field === "retries" ? rawBefore ?? 0 : rawBefore);
    const next = normalize(field === "retries" ? rawNext ?? 0 : rawNext);
    if (JSON.stringify(before) !== JSON.stringify(next)) {
      meta.push({ field, before, after: next });
    }
  }
  return {
    workflow: workflow.name,
    baseVersion,
    changed: compared.steps.some((step) => step.status !== "same") || meta.length > 0,
    reordered: compared.reordered,
    steps: compared.steps,
    meta,
  };
}

/** Create an immutable snapshot of the current live workflow state. */
export function createSnapshot(
  runtime: Runtime,
  name: string,
  options: { note?: string; actor?: string } = {}
): number {
  const workflow = findWorkflow(runtime, name);
  assertDeclarative(workflow);
  const steps = storedSteps(runtime.store, name);
  if (steps.length === 0) {
    throw new VersionError(400, "workflow has no steps to snapshot");
  }
  const meta = metaSnapshot(workflow);
  const actor = options.actor?.trim() || null;
  const note = options.note?.trim() || null;
  return runtime.store.saveSnapshot(name, steps, meta, {
    note,
    actor,
    createdAt: new Date().toISOString(),
  });
}

/**
 * Compare the live workflow with a snapshot. Defaults to the active snapshot;
 * when no snapshot exists yet, returns baseVersion=null and changed=true.
 */
export function diffWorkflow(
  runtime: Runtime,
  name: string,
  targetVersion?: number
): WorkflowDiff {
  const workflow = findWorkflow(runtime, name);
  const activeVersion = runtime.store.getWorkflowMeta(name)?.activeVersion ?? null;
  if (!workflow.declarative) {
    return {
      workflow: name,
      baseVersion: activeVersion,
      changed: false,
      reordered: false,
      steps: [],
      meta: [],
    };
  }

  const baseVersion = targetVersion ?? activeVersion;
  if (baseVersion === null) {
    return buildDiff(runtime, workflow, null, undefined);
  }
  const snapshot = runtime.store.getVersion(name, baseVersion);
  if (!snapshot) {
    if (targetVersion !== undefined) {
      throw new VersionError(404, `version ${baseVersion} of "${name}" not found`);
    }
    return buildDiff(runtime, workflow, null, undefined);
  }
  return buildDiff(runtime, workflow, baseVersion, snapshot);
}

/** True when the live workflow has edits not captured by its active snapshot. */
export function hasUnsavedSnapshotChanges(runtime: Runtime, workflow: Workflow): boolean {
  return workflow.declarative ? diffWorkflow(runtime, workflow.name).changed : false;
}

/**
 * Restore a snapshot to the live workflow. If the current live state differs
 * from the active snapshot, a safety snapshot is saved first so edits are
 * never lost. The current enabled/paused switch is preserved.
 */
export function rollbackWorkflow(
  runtime: Runtime,
  name: string,
  version: number,
  options: { actor?: string } = {}
): { version: number; backupVersion: number | null } {
  const workflow = findWorkflow(runtime, name);
  assertDeclarative(workflow);
  const target = runtime.store.getVersion(name, version);
  if (!target) {
    throw new VersionError(404, `version ${version} of "${name}" not found`);
  }

  let backupVersion: number | null = null;
  const diff = diffWorkflow(runtime, name);
  if (diff.changed) {
    const liveSteps = storedSteps(runtime.store, name);
    const liveMeta = metaSnapshot(workflow);
    backupVersion = runtime.store.saveSnapshot(name, liveSteps, liveMeta, {
      note: `Auto-backup before rollback to v${version}`,
      actor: options.actor?.trim() || null,
      createdAt: new Date().toISOString(),
    });
  }

  const activated = runtime.store.activateVersion(name, version);
  if (!activated) {
    throw new VersionError(404, `version ${version} of "${name}" not found`);
  }
  const meta = runtime.store.getWorkflowMeta(name);
  if (meta) {
    Object.assign(workflow, workflowFromStore(runtime.store, meta));
  }
  return { version, backupVersion };
}

/** Delete a stored snapshot without changing the live workflow steps. */
export function deleteSnapshot(
  runtime: Runtime,
  name: string,
  version: number
): { version: number; activeVersion: number | null } {
  const workflow = findWorkflow(runtime, name);
  assertDeclarative(workflow);
  const result = runtime.store.deleteVersion(name, version);
  if (result.active) {
    throw new VersionError(409, `cannot delete active snapshot v${version}`);
  }
  if (!result.deleted) {
    throw new VersionError(404, `version ${version} of "${name}" not found`);
  }
  return { version, activeVersion: result.activeVersion };
}
