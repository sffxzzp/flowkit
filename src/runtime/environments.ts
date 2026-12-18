import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Workflow } from "../sdk/types.ts";
import { dataDir, workflowsDir } from "./paths.ts";
import { loadWorkflows } from "./registry.ts";
import { applyMeta, toSeedStepInputs, workflowFromStore } from "./steps.ts";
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
 * SQLite-first environment loader:
 * - `production` loads ONLY deployed workflows from production.db (never relies on disk files).
 * - `development` seeds declarative workflows from `workflows/` once on first discovery, then
 *   loads all declarative workflows directly from development.db + any active disk code-first modules.
 */
export async function loadEnvironmentWorkflows(env: RuntimeEnv): Promise<Workflow[]> {
  if (env.name === "production") {
    const workflows: Workflow[] = [];
    for (const meta of env.store.listWorkflows()) {
      if (meta.deployedVersion == null) continue;
      workflows.push(workflowFromStore(env.store, meta));
    }
    env.workflows = workflows;
    return workflows;
  }

  const disk = await loadWorkflows(workflowsDir());
  const codeFirst: Workflow[] = [];

  for (const workflow of disk) {
    if (!workflow.declarative) {
      if (!env.store.isWorkflowDismissed(workflow.name)) {
        codeFirst.push(workflow);
      }
      continue;
    }

    if (!env.store.isWorkflowSeeded(workflow.name) && !env.store.getWorkflowMeta(workflow.name)) {
      env.store.seedWorkflowDefinition(
        {
          workflow: workflow.name,
          description: workflow.description ?? null,
          triggers: workflow.triggers,
          timeoutMs: workflow.timeoutMs ?? null,
          concurrency: workflow.concurrency ?? null,
          maxQueue: workflow.maxQueue ?? null,
          syncResponse: workflow.syncResponse ?? null,
          source: workflow.source ?? null,
        },
        toSeedStepInputs(workflow.steps ?? [])
      );
    }
  }

  const workflows: Workflow[] = [];
  const seen = new Set<string>();

  for (const meta of env.store.listWorkflows()) {
    if (seen.has(meta.workflow)) {
      throw new Error(`duplicate workflow name "${meta.workflow}" in SQLite`);
    }
    seen.add(meta.workflow);
    workflows.push(workflowFromStore(env.store, meta));
  }

  for (const workflow of codeFirst) {
    if (seen.has(workflow.name)) {
      throw new Error(`duplicate workflow name "${workflow.name}" (${workflow.source})`);
    }
    seen.add(workflow.name);
    applyMeta(workflow, env.store.getWorkflowMeta(workflow.name));
    workflows.push(workflow);
  }

  env.workflows = workflows;
  return workflows;
}
