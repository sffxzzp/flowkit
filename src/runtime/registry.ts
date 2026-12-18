import { existsSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Workflow } from "../sdk/types.ts";

const LOADABLE = new Set([".ts", ".mts", ".js", ".mjs"]);

/**
 * Imports every module in `dir` and collects default exports that look like a
 * workflow. Files starting with "_" are skipped, so helpers can live alongside
 * workflows. Uses file mtime as cache key so unchanged files don't leak modules
 * across reloads while edited files are picked up cleanly.
 */
export async function loadWorkflows(dir: string): Promise<Workflow[]> {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((file) => !file.startsWith("_") && LOADABLE.has(extname(file)))
    .sort();

  const workflows: Workflow[] = [];
  for (const file of files) {
    const fullPath = join(dir, file);
    const mtime = Math.trunc(statSync(fullPath).mtimeMs);
    const module = (await import(`${pathToFileURL(fullPath).href}?m=${mtime}`)) as {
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

/** Import a single workflow module from an arbitrary path (e.g. a temp file during import). */
export async function importWorkflowModule(filePath: string): Promise<Workflow> {
  const module = (await import(pathToFileURL(filePath).href)) as { default?: Workflow };
  const workflow = module.default;
  if (!workflow || typeof workflow.run !== "function" || typeof workflow.name !== "string") {
    throw new Error("module must default-export a defineWorkflow(...) definition");
  }
  return workflow;
}
