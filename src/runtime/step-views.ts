import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Workflow, WorkflowStepKind } from "../sdk/types.ts";
import { workflowsDir } from "./paths.ts";
import type { Runtime } from "./runtime.ts";

export interface StepView {
  name: string;
  kind: WorkflowStepKind;
  language: string;
  code: string;
  delayMs: number | null;
  packages: string[] | null;
  env: Record<string, string> | null;
  retries: number | null;
  timeoutMs: number | null;
  condition: string | null;
  continueOnError: boolean;
  editable: boolean;
  file?: string | null;
}

/**
 * Step views shared by the HTTP API and MCP: declarative steps come from the
 * definition, code-first workflows show captured run sources or the module
 * file as a read-only preview.
 */
export function workflowStepViews(runtime: Runtime, workflow: Workflow): StepView[] {
  if (workflow.declarative) {
    return (workflow.steps ?? []).map((step) => ({
      name: step.name,
      kind: step.kind ?? "code",
      language:
        step.kind === "delay" || step.kind === "http" || step.kind === "filter"
          ? ""
          : step.language ?? "node",
      code: step.code ?? "",
      delayMs: step.kind === "delay" ? step.delayMs ?? 0 : null,
      packages: step.packages ?? null,
      env: step.env ?? null,
      retries: step.retries ?? null,
      timeoutMs: step.timeoutMs ?? null,
      condition: step.condition ?? null,
      continueOnError: Boolean(step.continueOnError),
      editable: true,
      file: step.file ?? null,
    }));
  }
  const last = runtime.store.listRuns(workflow.name, 1)[0];
  const detail = last ? runtime.store.getRun(last.id) : undefined;
  const fromRun = (detail?.steps ?? []).map<StepView>((step) => ({
    name: step.step,
    kind: "code",
    language: step.language ?? "node",
    code: step.source ?? "",
    delayMs: null,
    packages: null,
    env: null,
    retries: null,
    timeoutMs: null,
    condition: null,
    continueOnError: false,
    editable: false,
    file: null,
  }));
  if (fromRun.some((step) => step.code.trim().length > 0)) return fromRun;

  // Before the first run (or when a run captured no source), show the
  // workflow module itself as a read-only preview.
  if (!workflow.source) return fromRun;
  try {
    const file = join(workflowsDir(), basename(workflow.source));
    if (!existsSync(file)) return fromRun;
    const code = readFileSync(file, "utf8");
    if (!code) return fromRun;
    return [
      {
        name: workflow.name,
        kind: "code",
        language: workflow.source.endsWith(".py") ? "python" : "node",
        code,
        delayMs: null,
        packages: null,
        env: null,
        retries: null,
        timeoutMs: null,
        condition: null,
        continueOnError: false,
        editable: false,
        file: workflow.source,
      },
    ];
  } catch {
    return fromRun;
  }
}
