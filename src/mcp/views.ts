import type { Trigger, WorkflowStepKind } from "../sdk/types.ts";

/** Canonical step shape returned by the MCP `get_workflow` tool. */
export interface McpStepView {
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
  file: string | null;
}

export interface StepViewLike {
  name?: unknown;
  kind?: unknown;
  language?: unknown;
  code?: unknown;
  delayMs?: unknown;
  packages?: unknown;
  env?: unknown;
  retries?: unknown;
  timeoutMs?: unknown;
  condition?: unknown;
  continueOnError?: unknown;
  editable?: unknown;
  file?: unknown;
}

/** Canonical workflow shape returned by the MCP `get_workflow` tool. */
export interface McpWorkflowView {
  name: string;
  displayName: string | null;
  category: string | null;
  description: string | null;
  enabled: boolean;
  source: string | null;
  declarative: boolean;
  triggers: Trigger[];
  timeoutMs: number;
  retries: number;
  concurrency: number;
  maxQueue: number;
  syncResponse: boolean;
  muteAlerts: boolean;
  errorWebhookConfigured: boolean;
  activeVersion: number | null;
  versionCount: number;
  steps: McpStepView[];
}

export interface WorkflowViewLike {
  name?: unknown;
  displayName?: unknown;
  category?: unknown;
  description?: unknown;
  enabled?: unknown;
  source?: unknown;
  declarative?: unknown;
  triggers?: unknown;
  timeoutMs?: unknown;
  retries?: unknown;
  concurrency?: unknown;
  maxQueue?: unknown;
  syncResponse?: unknown;
  muteAlerts?: unknown;
  errorWebhookConfigured?: unknown;
  activeVersion?: unknown;
  versionCount?: unknown;
  steps?: unknown;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Normalize API or runtime step views so local and remote MCP return identical steps. */
export function toMcpStepView(step: StepViewLike): McpStepView {
  const kind: WorkflowStepKind =
    step.kind === "delay" || step.kind === "http" || step.kind === "filter" ? step.kind : "code";
  return {
    name: typeof step.name === "string" ? step.name : String(step.name ?? ""),
    kind,
    language: typeof step.language === "string" ? step.language : "",
    code: typeof step.code === "string" ? step.code : "",
    delayMs: typeof step.delayMs === "number" ? step.delayMs : null,
    packages: Array.isArray(step.packages) ? step.packages.map(String) : null,
    env:
      step.env && typeof step.env === "object" && !Array.isArray(step.env)
        ? Object.fromEntries(
            Object.entries(step.env as Record<string, unknown>).map(([key, value]) => [key, String(value)])
          )
        : null,
    retries: typeof step.retries === "number" ? step.retries : null,
    timeoutMs: typeof step.timeoutMs === "number" ? step.timeoutMs : null,
    condition: typeof step.condition === "string" ? step.condition : null,
    continueOnError: Boolean(step.continueOnError),
    editable: Boolean(step.editable),
    file: typeof step.file === "string" ? step.file : null,
  };
}

/** Normalize API or runtime workflow views so local and remote MCP return identical workflows. */
export function toMcpWorkflowView(input: WorkflowViewLike): McpWorkflowView {
  return {
    name: typeof input.name === "string" ? input.name : "",
    displayName: nullableString(input.displayName),
    category: nullableString(input.category),
    description: nullableString(input.description),
    enabled: input.enabled !== false,
    source: nullableString(input.source),
    declarative: Boolean(input.declarative),
    triggers: Array.isArray(input.triggers) ? (input.triggers as Trigger[]) : [],
    timeoutMs: typeof input.timeoutMs === "number" ? input.timeoutMs : 60_000,
    retries: typeof input.retries === "number" ? input.retries : 0,
    concurrency: typeof input.concurrency === "number" ? input.concurrency : 1,
    maxQueue: typeof input.maxQueue === "number" ? input.maxQueue : 100,
    syncResponse: Boolean(input.syncResponse),
    muteAlerts: input.muteAlerts === true,
    errorWebhookConfigured: Boolean(input.errorWebhookConfigured),
    activeVersion: typeof input.activeVersion === "number" ? input.activeVersion : null,
    versionCount: typeof input.versionCount === "number" ? input.versionCount : 0,
    steps: Array.isArray(input.steps) ? input.steps.map((step) => toMcpStepView(step as StepViewLike)) : [],
  };
}
