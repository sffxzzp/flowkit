import type { WorkflowStepDef } from "../sdk/types.ts";
import type { McpBackend, UpsertWorkflowInput } from "./tools.ts";

class RemoteApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "RemoteApiError";
    this.status = status;
  }
}

const TERMINAL = new Set(["succeeded", "failed", "exited", "timed_out", "cancelled", "suspended"]);

function toStepDef(step: Record<string, unknown>): WorkflowStepDef {
  const kind = typeof step.kind === "string" ? step.kind : "code";
  const name = String(step.name ?? "");
  if (kind === "delay") {
    return {
      name,
      kind: "delay",
      delayMs: typeof step.delayMs === "number" ? step.delayMs : 0,
      ...(step.condition ? { condition: String(step.condition) } : {}),
    };
  }
  if (kind === "filter") {
    return { name, kind: "filter", condition: String(step.condition ?? "") };
  }
  if (kind === "http") {
    return {
      name,
      kind: "http",
      code: String(step.code ?? ""),
      ...(typeof step.retries === "number" ? { retries: step.retries } : {}),
      ...(typeof step.timeoutMs === "number" ? { timeoutMs: step.timeoutMs } : {}),
      ...(step.condition ? { condition: String(step.condition) } : {}),
      ...(step.continueOnError ? { continueOnError: true } : {}),
    };
  }
  return {
    name,
    kind: "code",
    language: (step.language ? String(step.language) : "node") as WorkflowStepDef["language"],
    code: String(step.code ?? ""),
    ...(Array.isArray(step.packages) ? { packages: step.packages as string[] } : {}),
    ...(step.env && typeof step.env === "object" ? { env: step.env as Record<string, string> } : {}),
    ...(typeof step.retries === "number" ? { retries: step.retries } : {}),
    ...(typeof step.timeoutMs === "number" ? { timeoutMs: step.timeoutMs } : {}),
    ...(step.condition ? { condition: String(step.condition) } : {}),
    ...(step.continueOnError ? { continueOnError: true } : {}),
  };
}

/** MCP backend that proxies every operation to a running flowkit HTTP API. */
export function createRemoteMcpBackend(baseUrl: string, token?: string): McpBackend {
  const root = baseUrl.replace(/\/+$/, "");

  async function request(method: string, path: string, body?: unknown): Promise<any> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await fetch(`${root}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(
        `cannot reach flowkit at ${root}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const raw = await response.text();
    let data: any = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = raw;
    }
    if (!response.ok) {
      const message =
        data && typeof data === "object" && typeof data.error === "string"
          ? data.error
          : `HTTP ${response.status}`;
      throw new RemoteApiError(response.status, message);
    }
    return data;
  }

  const getWorkflow = async (name: string) => {
    const view = await request("GET", `/api/workflows/${encodeURIComponent(name)}`);
    const steps = Array.isArray(view.steps)
      ? view.steps.map((step: Record<string, unknown>) => ({
          name: step.name,
          kind: step.kind ?? "code",
          language: step.language ?? "",
          code: step.code ?? "",
          delayMs: step.delayMs ?? null,
          packages: step.packages ?? null,
          env: step.env ?? null,
          retries: step.retries ?? null,
          timeoutMs: step.timeoutMs ?? null,
          condition: step.condition ?? null,
          continueOnError: Boolean(step.continueOnError),
          editable: Boolean(step.editable),
          file: step.file ?? null,
        }))
      : [];
    return {
      name: view.name,
      displayName: view.displayName ?? null,
      category: view.category ?? null,
      description: view.description ?? null,
      enabled: view.enabled !== false,
      source: view.source ?? null,
      declarative: Boolean(view.declarative),
      triggers: view.triggers ?? [],
      timeoutMs: view.timeoutMs ?? null,
      retries: view.retries ?? null,
      concurrency: view.concurrency ?? null,
      maxQueue: view.maxQueue ?? null,
      syncResponse: view.syncResponse ?? null,
      muteAlerts: view.muteAlerts === true,
      errorWebhookConfigured: Boolean(view.errorWebhook),
      activeVersion: view.activeVersion ?? null,
      versionCount: view.versionCount ?? 0,
      steps,
    };
  };

  const listWorkflows = async () => {
    const views = await request("GET", "/api/workflows");
    if (!Array.isArray(views)) return [];
    return views.map((view: Record<string, any>) => ({
      name: view.name,
      displayName: view.displayName ?? null,
      category: view.category ?? null,
      description: view.description ?? null,
      enabled: view.enabled !== false,
      triggers: view.triggers ?? [],
      health7d: {
        runs: Number(view.health7d?.runs ?? 0),
        failures: Number(view.health7d?.failures ?? 0),
      },
    }));
  };

  const upsertWorkflow = async (input: UpsertWorkflowInput) => {
    const name = input.name.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
      throw new Error("invalid workflow name: use letters, digits, dashes or underscores");
    }
    let existing: Record<string, any> | null = null;
    try {
      existing = await request("GET", `/api/workflows/${encodeURIComponent(name)}`);
    } catch (err) {
      if (err instanceof RemoteApiError && err.status === 404) existing = null;
      else throw err;
    }
    if (existing && existing.declarative === false) {
      throw new Error(`workflow "${name}" is code-first and cannot be updated`);
    }
    const steps =
      input.steps !== undefined
        ? input.steps
        : existing
          ? (Array.isArray(existing.steps) ? existing.steps : []).map((step: Record<string, unknown>) =>
              toStepDef(step)
            )
          : undefined;
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new Error(
        input.steps !== undefined
          ? "steps must be a non-empty array"
          : `steps are required to create workflow "${name}"`
      );
    }
    let nextErrorWebhook = input.errorWebhook;
    if (nextErrorWebhook !== undefined) {
      if (nextErrorWebhook === null) {
        // Explicit clear.
      } else if (typeof nextErrorWebhook !== "string") {
        throw new Error("errorWebhook must be a string or null");
      } else {
        const trimmed = nextErrorWebhook.trim();
        if (!trimmed) nextErrorWebhook = null;
        else if (!/^https?:\/\//i.test(trimmed)) {
          throw new Error("errorWebhook must be an http(s) URL");
        } else {
          nextErrorWebhook = trimmed;
        }
      }
    }
    const pick = <T>(value: T | undefined, fallback: T): T => (value === undefined ? fallback : value);
    const bundleWorkflow = {
      name,
      displayName: pick(input.displayName, existing?.displayName ?? null),
      category: pick(input.category, existing?.category ?? null),
      description: pick(input.description, existing?.description ?? null),
      triggers: pick(input.triggers, existing?.triggers ?? [{ type: "manual" }]),
      timeoutMs: pick(input.timeoutMs, existing?.timeoutMs ?? null),
      retries: pick(input.retries, existing?.retries ?? null),
      concurrency: pick(input.concurrency, existing?.concurrency ?? null),
      maxQueue: pick(input.maxQueue, existing?.maxQueue ?? null),
      syncResponse: pick(input.syncResponse, existing?.syncResponse ?? null),
      muteAlerts: pick(input.muteAlerts, existing?.muteAlerts === true),
      enabled: pick(input.enabled, existing ? existing.enabled !== false : true),
      steps,
    };
    await request("POST", "/api/workflows/bundle/import", {
      format: "flowkit-bundle",
      version: 1,
      workflows: [bundleWorkflow],
      onConflict: existing ? "overwrite" : "skip",
    });
    if (nextErrorWebhook !== undefined) {
      const previousErrorWebhook =
        existing && typeof existing.errorWebhook === "string" ? existing.errorWebhook : null;
      try {
        await request("PATCH", `/api/workflows/${encodeURIComponent(name)}`, {
          errorWebhook: nextErrorWebhook,
        });
      } catch (err) {
        // Keep upsert all-or-nothing when the follow-up PATCH fails.
        try {
          if (existing) {
            await request("PATCH", `/api/workflows/${encodeURIComponent(name)}`, {
              errorWebhook: previousErrorWebhook,
            });
          } else {
            await request("DELETE", `/api/workflows/${encodeURIComponent(name)}`);
          }
        } catch {
          // best-effort rollback
        }
        throw err;
      }
    }
    return { ok: true, created: !existing, name, workflow: await getWorkflow(name) };
  };

  const toggleWorkflow = async (name: string, enabled: boolean) => {
    await request("PATCH", `/api/workflows/${encodeURIComponent(name)}`, { enabled });
    return { ok: true, name, enabled };
  };

  const runWorkflow = async (input: { name: string; payload?: unknown; wait?: boolean }) => {
    const started = await request("POST", `/api/workflows/${encodeURIComponent(input.name)}/run`, {
      payload: input.payload === undefined ? {} : input.payload,
    });
    const runId = String(started?.runId ?? "");
    if (!runId) throw new Error("flowkit did not return a runId");
    if (!input.wait) return { runId, waited: false, status: "queued" };
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const detail = await request("GET", `/api/runs/${encodeURIComponent(runId)}`);
      const status = String(detail?.run?.status ?? "");
      if (TERMINAL.has(status)) {
        return {
          runId,
          waited: true,
          status,
          durationMs: detail.run.duration_ms ?? null,
          error: detail.run.error ?? null,
        };
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    return { runId, waited: true, status: "timeout", error: "timed out waiting for the run" };
  };

  const listRuns = async (input: { workflow?: string; status?: string; limit?: number; offset?: number }) => {
    const params = new URLSearchParams();
    if (input.workflow) params.set("workflow", input.workflow);
    if (input.status) params.set("status", input.status);
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.offset !== undefined) params.set("offset", String(input.offset));
    const query = params.toString();
    return request("GET", `/api/runs${query ? `?${query}` : ""}`);
  };

  const getRun = (id: string) => request("GET", `/api/runs/${encodeURIComponent(id)}`);

  const snapshot = async (input: { name: string; note?: string }) => {
    const result = await request("POST", `/api/workflows/${encodeURIComponent(input.name)}/versions`, {
      note: input.note,
    });
    return { ok: true, name: input.name, version: result?.version };
  };

  const rollback = async (input: { name: string; version: number }) => {
    const result = await request("POST", `/api/workflows/${encodeURIComponent(input.name)}/rollback`, {
      version: input.version,
    });
    return {
      ok: true,
      name: input.name,
      version: result?.version ?? input.version,
      backupVersion: result?.backupVersion ?? null,
    };
  };

  const dashboard = (days: number) => request("GET", `/api/dashboard?days=${encodeURIComponent(String(days))}`);

  return {
    listWorkflows,
    getWorkflow,
    upsertWorkflow,
    toggleWorkflow,
    runWorkflow,
    listRuns,
    getRun,
    createSnapshot: snapshot,
    rollbackWorkflow: rollback,
    getDashboard: dashboard,
  };
}
