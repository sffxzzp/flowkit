import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Workflow } from "../sdk/types.ts";
import { dataDir, workflowsDir } from "./paths.ts";
import { loadWorkflows } from "./registry.ts";
import { applyMeta, applySteps, readSteps, syncWorkflowSteps } from "./steps.ts";
import { Store } from "./store.ts";

export const ENVIRONMENTS = ["development", "production"] as const;
export type EnvName = (typeof ENVIRONMENTS)[number];
export const DEFAULT_ENV: EnvName = "development";

export interface RuntimeEnv {
  name: EnvName;
  store: Store;
  workflows: Workflow[];
}

export function isEnvName(value: string): value is EnvName {
  return (ENVIRONMENTS as readonly string[]).includes(value);
}

export function envStorePath(name: EnvName): string {
  return join(dataDir(), `${name}.db`);
}

/**
 * Before environments existed there was a single .data/flowkit.db. Move it to
 * the development slot the first time the two-environment build starts.
 */
export function migrateLegacyData(): void {
  const legacy = join(dataDir(), "flowkit.db");
  const target = envStorePath("development");
  if (!existsSync(legacy) || existsSync(target)) return;
  for (const suffix of ["", "-wal", "-shm"]) {
    const from = `${legacy}${suffix}`;
    if (existsSync(from)) renameSync(from, `${target}${suffix}`);
  }
}

export function openEnvironment(name: EnvName): RuntimeEnv {
  return { name, store: new Store(envStorePath(name)), workflows: [] };
}

/**
 * Load workflow modules for one environment, seed declarative steps on first
 * run, then apply the environment's stored steps and metadata.
 */
export async function loadEnvironmentWorkflows(env: RuntimeEnv): Promise<Workflow[]> {
  const loaded = await loadWorkflows(workflowsDir());
  const workflows: Workflow[] = [];
  const seen = new Set<string>();

  for (const workflow of loaded) {
    if (seen.has(workflow.name)) {
      throw new Error(`duplicate workflow name "${workflow.name}" after applying stored definitions`);
    }
    seen.add(workflow.name);

    const meta = env.store.getWorkflowMeta(workflow.name);
    if (env.name === "production") {
      // Production never seeds from files. It only runs the step snapshot that
      // deploy/rollback wrote, so an undeployed draft cannot leak in.
      if (meta?.deployedVersion == null) continue;
      if (workflow.declarative) applySteps(workflow, readSteps(env.store, workflow.name));
    } else {
      // Development seeds a declarative workflow from its file exactly once;
      // later edits live in SQLite and survive restarts.
      syncWorkflowSteps(env.store, workflow);
    }
    applyMeta(workflow, meta);
    workflows.push(workflow);
  }

  env.workflows = workflows;
  return workflows;
}
