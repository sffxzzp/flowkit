export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

const NAME_SCHEMA = {
  type: "string",
  description: "Workflow ID (letters, digits, dashes or underscores).",
};

const STEPS_SCHEMA = {
  type: "array",
  items: { type: "object" },
  description: "Declarative step definitions (same shape as workflow steps[]).",
};

const TRIGGERS_SCHEMA = {
  type: "array",
  items: { type: "object" },
  description: "Trigger definitions (manual, webhook, cron, poll, event).",
};

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "list_workflows",
    description: "List all workflows with name, display name, category, enabled state, triggers and 7-day health.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_workflow",
    description: "Get one workflow's full configuration, step code and active snapshot version.",
    inputSchema: {
      type: "object",
      properties: { name: NAME_SCHEMA },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "upsert_workflow",
    description:
      "Create or update a declarative workflow (validates triggers/steps, stores it and reloads the runtime).",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME_SCHEMA,
        displayName: { type: ["string", "null"] },
        category: { type: ["string", "null"] },
        description: { type: ["string", "null"] },
        triggers: TRIGGERS_SCHEMA,
        steps: STEPS_SCHEMA,
        enabled: { type: "boolean" },
        timeoutMs: { type: ["number", "null"] },
        retries: { type: ["number", "null"] },
        concurrency: { type: ["number", "null"] },
        maxQueue: { type: ["number", "null"] },
        syncResponse: { type: ["boolean", "null"] },
        muteAlerts: { type: "boolean" },
        errorWebhook: { type: ["string", "null"], description: "Workflow-level failure webhook URL." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "toggle_workflow",
    description: "Enable or pause a workflow's automatic triggers.",
    inputSchema: {
      type: "object",
      properties: { name: NAME_SCHEMA, enabled: { type: "boolean" } },
      required: ["name", "enabled"],
      additionalProperties: false,
    },
  },
  {
    name: "run_workflow",
    description: "Manually run a workflow. Set wait=true to wait for completion and return its status.",
    inputSchema: {
      type: "object",
      properties: {
        name: NAME_SCHEMA,
        payload: { description: "Optional JSON payload for the manual event." },
        wait: { type: "boolean", description: "Wait for the run to finish (default false)." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "list_runs",
    description: "List recent runs, optionally filtered by workflow and/or status.",
    inputSchema: {
      type: "object",
      properties: {
        workflow: { type: "string" },
        status: { type: "string" },
        limit: { type: "number", description: "Max rows (1-500, default 50)." },
        offset: { type: "number", description: "Row offset (default 0)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_run",
    description: "Get one run's status, step outputs, logs, parent run and child runs.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Run ID." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "create_snapshot",
    description: "Create a version snapshot of a declarative workflow with an optional note.",
    inputSchema: {
      type: "object",
      properties: { name: NAME_SCHEMA, note: { type: "string" } },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "rollback_workflow",
    description: "Roll back a declarative workflow to a snapshot version (backs up the current state first).",
    inputSchema: {
      type: "object",
      properties: { name: NAME_SCHEMA, version: { type: "number", description: "Snapshot version (>= 1)." } },
      required: ["name", "version"],
      additionalProperties: false,
    },
  },
  {
    name: "get_dashboard",
    description: "Get global health KPIs, daily run trend, unhealthy workflows, upcoming cron runs and recent failures.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", enum: [1, 7, 14, 30], description: "Time window in days (default 7)." },
      },
      additionalProperties: false,
    },
  },
];

export interface UpsertWorkflowInput {
  name: string;
  displayName?: string | null;
  category?: string | null;
  description?: string | null;
  triggers?: unknown;
  steps?: unknown;
  enabled?: boolean;
  timeoutMs?: number | null;
  retries?: number | null;
  concurrency?: number | null;
  maxQueue?: number | null;
  syncResponse?: boolean | null;
  muteAlerts?: boolean;
  errorWebhook?: string | null;
}

export interface RunWorkflowInput {
  name: string;
  payload?: unknown;
  wait?: boolean;
}

export interface ListRunsInput {
  workflow?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

/** Transport-independent operations behind the MCP tools. */
export interface McpBackend {
  listWorkflows(): Promise<unknown> | unknown;
  getWorkflow(name: string): Promise<unknown> | unknown;
  upsertWorkflow(input: UpsertWorkflowInput): Promise<unknown> | unknown;
  toggleWorkflow(name: string, enabled: boolean): Promise<unknown> | unknown;
  runWorkflow(input: RunWorkflowInput): Promise<unknown> | unknown;
  listRuns(input: ListRunsInput): Promise<unknown> | unknown;
  getRun(id: string): Promise<unknown> | unknown;
  createSnapshot(input: { name: string; note?: string }): Promise<unknown> | unknown;
  rollbackWorkflow(input: { name: string; version: number }): Promise<unknown> | unknown;
  getDashboard(days: number): Promise<unknown> | unknown;
}
