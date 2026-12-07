import type { Workflow } from "../sdk/types.ts";
import type { EnvName, RuntimeEnv } from "./environments.ts";
import { metaSnapshot, storedSteps } from "./steps.ts";

/**
 * Publishing is the single owner of the development -> production contract.
 * A deployment stores one effective {steps, meta} snapshot, writes the
 * production rows, and advances both environments' deployed version.
 */

export class PublishError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PublishError";
    this.status = status;
  }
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
  const prod = envs.production;
  const deployedAt = new Date().toISOString();
  const audit = {
    note: options.note?.trim() || null,
    actor: options.actor?.trim() || null,
    deployedAt,
  };
  const version = prod.store.createVersion(name, steps, {
    ...meta,
    ...audit,
    updatedAt: deployedAt,
    deployedVersion: null,
  });
  activate(envs, name, steps, meta, version);
  return version;
}

/** Write one snapshot into production and point development at it. */
function activate(
  envs: Record<EnvName, RuntimeEnv>,
  name: string,
  steps: ReturnType<typeof storedSteps>,
  meta: ReturnType<typeof metaSnapshot>,
  version: number
): void {
  envs.production.store.replaceWorkflowSteps(name, steps);
  envs.production.store.upsertWorkflowMeta({ ...meta, deployedVersion: version });
  envs.development.store.setDeployedVersion(name, version);
}

export function rollbackWorkflow(
  envs: Record<EnvName, RuntimeEnv>,
  name: string,
  version: number
): void {
  const prod = envs.production;
  const snapshot = prod.store.getVersion(name, version);
  if (!snapshot) throw new PublishError(404, `version ${version} of "${name}" not found`);
  const { updatedAt: _updatedAt, ...meta } = snapshot.meta;
  activate(envs, name, snapshot.steps, meta, version);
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
  const names = new Set([...before.map((step) => step.name), ...after.map((step) => step.name)]);
  const steps: StepDiff[] = [];
  for (const stepName of names) {
    const old = before.find((step) => step.name === stepName);
    const next = after.find((step) => step.name === stepName);
    const status = !old ? "added" : !next ? "removed" : JSON.stringify(old) !== JSON.stringify(next) ? "changed" : "same";
    steps.push({ name: stepName, status, before: old ?? null, after: next ?? null });
  }

  const prodWorkflow = envs.production.workflows.find((candidate) => candidate.name === name);
  const devMeta = metaSnapshot(dev);
  const prodMeta = prodWorkflow ? metaSnapshot(prodWorkflow) : null;
  const meta: WorkflowDiff["meta"] = [];
  if (prodMeta) {
    for (const field of Object.keys(devMeta) as Array<keyof typeof devMeta>) {
      if (field === "workflow") continue;
      if (JSON.stringify(devMeta[field]) !== JSON.stringify(prodMeta[field])) {
        meta.push({ field, before: prodMeta[field], after: devMeta[field] });
      }
    }
  } else {
    meta.push({ field: "workflow", before: null, after: "not deployed" });
  }

  return {
    workflow: name,
    deployedVersion: envs.production.store.getWorkflowMeta(name)?.deployedVersion ?? null,
    changed: steps.some((step) => step.status !== "same") || meta.length > 0,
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
