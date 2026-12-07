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
  name: string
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
  const version = prod.store.createVersion(name, steps, {
    ...meta,
    updatedAt: new Date().toISOString(),
    deployedVersion: null,
  });
  prod.store.replaceWorkflowSteps(name, steps);
  prod.store.upsertWorkflowMeta({ ...meta, deployedVersion: version });
  dev.store.setDeployedVersion(name, version);
  return version;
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
  prod.store.replaceWorkflowSteps(name, snapshot.steps);
  prod.store.upsertWorkflowMeta({ ...meta, deployedVersion: version });
  prod.store.setDeployedVersion(name, version);
  envs.development.store.setDeployedVersion(name, version);
}

/** True when development differs from the active production snapshot. */
export function pendingChanges(
  envs: Record<EnvName, RuntimeEnv>,
  workflow: Workflow
): boolean {
  if (!workflow.declarative) return false;
  const prod = envs.production.workflows.find((candidate) => candidate.name === workflow.name);
  if (!prod) return true;
  const devSteps = JSON.stringify(storedSteps(envs.development.store, workflow.name));
  const prodSteps = JSON.stringify(storedSteps(envs.production.store, workflow.name));
  if (devSteps !== prodSteps) return true;
  return JSON.stringify(metaSnapshot(workflow)) !== JSON.stringify(metaSnapshot(prod));
}
