import { readdirSync } from "node:fs";
import { extname, join } from "node:path";
import type { Workflow } from "../sdk/types.ts";

const LOADABLE = new Set([".ts", ".mts", ".js", ".mjs"]);

/**
 * Imports every module in `dir` and collects default exports that look like a
 * workflow. Files starting with "_" are skipped, so helpers can live alongside
 * workflows.
 */
export async function loadWorkflows(dir: string): Promise<Workflow[]> {
  const files = readdirSync(dir)
    .filter((file) => !file.startsWith("_") && LOADABLE.has(extname(file)))
    .sort();

  const workflows: Workflow[] = [];
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  for (const file of files) {
    // A fresh query string busts the module cache, so creating, deleting or
    // editing a workflow file is picked up without a restart. Bun ignores the
    // query on file:// URLs, so use a plain path.
    const module = (await import(`${join(dir, file)}?v=${stamp}`)) as {
      default?: Workflow;
    };
    const workflow = module.default;
    if (!workflow || typeof workflow.run !== "function" || typeof workflow.name !== "string") {
      console.warn(`[registry] ${file}: no default workflow export, skipped`);
      continue;
    }
    if (workflows.some((existing) => existing.name === workflow.name)) {
      throw new Error(`duplicate workflow name "${workflow.name}" (${file})`);
    }
    workflow.source = file;
    workflows.push(workflow);
  }
  return workflows;
}
