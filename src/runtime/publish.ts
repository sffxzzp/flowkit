import type { Workflow } from "../sdk/types.ts";
import type { EnvName, RuntimeEnv } from "./environments.ts";
import { metaSnapshot, storedSteps } from "./steps.ts";

/**
 * Publishing is the single owner of the development -> production contract.
 * Production holds the authoritative deployed version and snapshot; development
 * does not mirror `deployed_version` so cross-DB state can never drift.
 */

export class PublishError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PublishError";
    this.status = status;
  }
}

export function deployedVersionOf(
  envs: Record<EnvName, RuntimeEnv>,
  name: string
): number | null {
  return envs.production.store.getWorkflowMeta(name)?.deployedVersion ?? null;
}

export function deployWorkflow(
  envs: Record<EnvName, RuntimeEnv>,
  name: string,
  options: { note?: string; actor?: string } = {}
): number {
  const dev = envs.development;
  const workflow = dev.workflows.find((candidate) => candidate.name === name);
  if (!workflow) throw new PublishError(404, `unknown workflow "${name}" in development`);
  if (!workflow.declarative) {
    throw new PublishError(
      409,
      "code-first workflows are development-only; convert it to steps[] or run it from development"
    );
  }
  const steps = storedSteps(dev.store, name);
  if (steps.length === 0) throw new PublishError(400, "workflow has no steps to deploy");
  const meta = metaSnapshot(workflow);
  const deployedAt = new Date().toISOString();
  const audit = {
    note: options.note?.trim() || null,
    actor: options.actor?.trim() || null,
    deployedAt,
  };
  return envs.production.store.publishSnapshot(name, steps, meta, audit);
}

export function rollbackWorkflow(
  envs: Record<EnvName, RuntimeEnv>,
  name: string,
  version: number
): void {
  const ok = envs.production.store.activateVersion(name, version);
  if (!ok) throw new PublishError(404, `version ${version} of "${name}" not found`);
}

export interface StepDiff {
  name: string;
  status: "added" | "removed" | "changed" | "same";
  before: unknown;
  after: unknown;
}

export interface WorkflowDiff {
  workflow: string;
  deployedVersion: number | null;
  changed: boolean;
  reordered: boolean;
  steps: StepDiff[];
  meta: Array<{ field: string; before: unknown; after: unknown }>;
}

/** Compare the development copy with what production is currently running. */
export function diffWorkflow(
  envs: Record<EnvName, RuntimeEnv>,
  name: string
): WorkflowDiff {
  const dev = envs.development.workflows.find((candidate) => candidate.name === name);
  if (!dev) throw new PublishError(404, `unknown workflow "${name}" in development`);
  const before = storedSteps(envs.production.store, name);
  const after = storedSteps(envs.development.store, name);

  const beforeSet = new Set(before.map((step) => step.name));
  const afterSet = new Set(after.map((step) => step.name));
  const commonBefore = before.filter((step) => afterSet.has(step.name)).map((s) => s.name);
  const commonAfter = after.filter((step) => beforeSet.has(step.name)).map((s) => s.name);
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
    const status = !old
      ? "added"
      : !next
        ? "removed"
        : JSON.stringify(old) !== JSON.stringify(next) || movedNames.has(stepName)
          ? "changed"
          : "same";
    steps.push({ name: stepName, status, before: old ?? null, after: next ?? null });
  }

  const prodRow = envs.production.store.getWorkflowMeta(name);
  const devMeta = metaSnapshot(dev);
  const meta: WorkflowDiff["meta"] = [];
  if (prodRow) {
    for (const field of Object.keys(devMeta) as Array<keyof typeof devMeta>) {
      if (field === "workflow" || field === "source") continue;
      if (JSON.stringify(devMeta[field]) !== JSON.stringify(prodRow[field])) {
        meta.push({ field, before: prodRow[field], after: devMeta[field] });
      }
    }
  } else {
    meta.push({ field: "workflow", before: null, after: "not deployed" });
  }

  return {
    workflow: name,
    deployedVersion: prodRow?.deployedVersion ?? null,
    changed: steps.some((step) => step.status !== "same") || meta.length > 0 || reordered,
    reordered,
    steps,
    meta,
  };
}

/** True when development differs from the active production snapshot. */
export function pendingChanges(
  envs: Record<EnvName, RuntimeEnv>,
  workflow: Workflow
): boolean {
  if (!workflow.declarative) return false;
  return diffWorkflow(envs, workflow.name).changed;
}
