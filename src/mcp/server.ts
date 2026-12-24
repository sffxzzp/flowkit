import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { DASHBOARD_DAYS } from "../runtime/insights.ts";
import { MCP_TOOLS, type ListRunsInput, type McpBackend, type UpsertWorkflowInput } from "./tools.ts";

export const MCP_PROTOCOL_VERSION = "2024-11-05";

let pkgVersion = "0.3.0";
try {
  const pkg = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "..", "..", "package.json"), "utf8")
  ) as { version?: string };
  if (pkg.version) pkgVersion = pkg.version;
} catch {
  // fallback
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

class InvalidParamsError extends Error {}

function rpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new InvalidParamsError(`${key} is required and must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new InvalidParamsError(`${key} must be a string`);
  return value;
}

function optionalNullableString(
  args: Record<string, unknown>,
  key: string
): string | null | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new InvalidParamsError(`${key} must be a string or null`);
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new InvalidParamsError(`${key} must be a boolean`);
  return value;
}

function optionalNullableNumber(
  args: Record<string, unknown>,
  key: string
): number | null | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new InvalidParamsError(`${key} must be a non-negative number or null`);
  }
  return value;
}

function optionalInteger(
  args: Record<string, unknown>,
  key: string
): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new InvalidParamsError(`${key} must be a non-negative integer`);
  }
  return value;
}

function buildUpsertInput(args: Record<string, unknown>): UpsertWorkflowInput {
  const input: UpsertWorkflowInput = { name: requireString(args, "name") };
  const displayName = optionalNullableString(args, "displayName");
  if (displayName !== undefined) input.displayName = displayName;
  const category = optionalNullableString(args, "category");
  if (category !== undefined) input.category = category;
  const description = optionalNullableString(args, "description");
  if (description !== undefined) input.description = description;
  if (args.triggers !== undefined) {
    if (!Array.isArray(args.triggers)) throw new InvalidParamsError("triggers must be an array");
    input.triggers = args.triggers;
  }
  if (args.steps !== undefined) {
    if (!Array.isArray(args.steps) || args.steps.length === 0) {
      throw new InvalidParamsError("steps must be a non-empty array");
    }
    input.steps = args.steps;
  }
  const enabled = optionalBoolean(args, "enabled");
  if (enabled !== undefined) input.enabled = enabled;
  for (const key of ["timeoutMs", "retries", "concurrency", "maxQueue"] as const) {
    const value = optionalNullableNumber(args, key);
    if (value !== undefined) input[key] = value;
  }
  if (args.syncResponse !== undefined) {
    const value = args.syncResponse;
    if (value !== null && typeof value !== "boolean") {
      throw new InvalidParamsError("syncResponse must be a boolean or null");
    }
    input.syncResponse = value as boolean | null;
  }
  const muteAlerts = optionalBoolean(args, "muteAlerts");
  if (muteAlerts !== undefined) input.muteAlerts = muteAlerts;
  const errorWebhook = optionalNullableString(args, "errorWebhook");
  if (errorWebhook !== undefined) input.errorWebhook = errorWebhook;
  return input;
}

async function dispatchTool(
  backend: McpBackend,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  switch (name) {
    case "list_workflows":
      return backend.listWorkflows();
    case "get_workflow":
      return backend.getWorkflow(requireString(args, "name"));
    case "upsert_workflow":
      return backend.upsertWorkflow(buildUpsertInput(args));
    case "toggle_workflow": {
      const workflow = requireString(args, "name");
      if (typeof args.enabled !== "boolean") {
        throw new InvalidParamsError("enabled is required and must be a boolean");
      }
      return backend.toggleWorkflow(workflow, args.enabled);
    }
    case "run_workflow": {
      const workflow = requireString(args, "name");
      const wait = optionalBoolean(args, "wait");
      return backend.runWorkflow({ name: workflow, payload: args.payload, wait: wait ?? false });
    }
    case "list_runs": {
      const input: ListRunsInput = {};
      const workflow = optionalString(args, "workflow");
      if (workflow !== undefined) input.workflow = workflow;
      const status = optionalString(args, "status");
      if (status !== undefined) input.status = status;
      const limit = optionalInteger(args, "limit");
      if (limit !== undefined) input.limit = limit;
      const offset = optionalInteger(args, "offset");
      if (offset !== undefined) input.offset = offset;
      return backend.listRuns(input);
    }
    case "get_run":
      return backend.getRun(requireString(args, "id"));
    case "create_snapshot": {
      const workflow = requireString(args, "name");
      const note = optionalString(args, "note");
      return backend.createSnapshot({ name: workflow, note });
    }
    case "rollback_workflow": {
      const workflow = requireString(args, "name");
      const version = args.version;
      if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
        throw new InvalidParamsError("version is required and must be a positive integer");
      }
      return backend.rollbackWorkflow({ name: workflow, version });
    }
    case "get_dashboard": {
      let days = 7;
      if (args.days !== undefined) {
        if (
          typeof args.days !== "number" ||
          !Number.isInteger(args.days) ||
          !(DASHBOARD_DAYS as readonly number[]).includes(args.days)
        ) {
          throw new InvalidParamsError("days must be one of 1, 7, 14 or 30");
        }
        days = args.days;
      }
      return backend.getDashboard(days);
    }
    default:
      throw new InvalidParamsError(`Unknown tool: ${name}`);
  }
}

async function handleToolsCall(
  backend: McpBackend,
  id: string | number | null,
  rawParams: unknown
): Promise<JsonRpcResponse> {
  if (rawParams !== undefined && (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams))) {
    return rpcError(id, -32602, "params must be an object");
  }
  const params = (rawParams as Record<string, unknown> | undefined) ?? {};
  const name = typeof params.name === "string" ? params.name : "";
  if (
    params.arguments !== undefined &&
    (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))
  ) {
    return rpcError(id, -32602, "arguments must be an object");
  }
  const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
  if (!MCP_TOOLS.some((tool) => tool.name === name)) {
    return rpcError(id, -32602, `Unknown tool: ${name || "(missing)"}`);
  }
  try {
    const data = await dispatchTool(backend, name, args);
    return rpcResult(id, {
      content: [{ type: "text", text: JSON.stringify(data ?? null, null, 2) }],
    });
  } catch (err) {
    if (err instanceof InvalidParamsError) return rpcError(id, -32602, err.message);
    return rpcResult(id, {
      content: [{ type: "text", text: errorMessage(err) }],
      isError: true,
    });
  }
}

/**
 * Handle one JSON-RPC 2.0 message. Returns null for notifications (no id),
 * which MCP clients send for `notifications/initialized`.
 */
export async function handleMcpMessage(
  backend: McpBackend,
  raw: unknown
): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return rpcError(null, -32600, "Invalid Request");
  }
  const message = raw as Record<string, unknown>;
  if (message.jsonrpc !== "2.0") return rpcError(null, -32600, "Invalid Request");
  const hasIdField = Object.prototype.hasOwnProperty.call(message, "id");
  let id: string | number | null = null;
  if (hasIdField) {
    const idValue = message.id;
    if (idValue !== null && typeof idValue !== "string" && typeof idValue !== "number") {
      return rpcError(null, -32600, "Invalid Request");
    }
    id = idValue === null ? null : (idValue as string | number);
  }
  if (typeof message.method !== "string" || !message.method) {
    return hasIdField ? rpcError(id, -32600, "Invalid Request") : null;
  }
  if (!hasIdField) return null;
  try {
    switch (message.method) {
      case "initialize":
        return rpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "flowkit", version: pkgVersion },
        });
      case "notifications/initialized":
        return rpcResult(id, {});
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: MCP_TOOLS });
      case "tools/call":
        return await handleToolsCall(backend, id, message.params);
      default:
        return rpcError(id, -32601, `Method not found: ${message.method}`);
    }
  } catch (err) {
    return rpcError(id, -32603, errorMessage(err));
  }
}

export interface McpStreams {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/**
 * Line-delimited JSON-RPC over stdio. Responses go to `output`; callers must
 * keep logs on stderr so stdout carries protocol frames only.
 */
export function serveMcpStdio(backend: McpBackend, streams: McpStreams = {}): Promise<void> {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  return new Promise((resolveDone) => {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let chain: Promise<void> = Promise.resolve();
    let finished = false;
    const write = (payload: unknown): void => {
      output.write(`${JSON.stringify(payload)}\n`);
    };
    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      chain = chain
        .then(async () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
            return;
          }
          if (Array.isArray(parsed)) {
            if (parsed.length === 0) {
              write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
              return;
            }
            const responses: JsonRpcResponse[] = [];
            for (const item of parsed) {
              const res = await handleMcpMessage(backend, item);
              if (res) responses.push(res);
            }
            if (responses.length > 0) write(responses);
            return;
          }
          const res = await handleMcpMessage(backend, parsed);
          if (res) write(res);
        })
        .catch((err: unknown) => {
          write({ jsonrpc: "2.0", id: null, error: { code: -32603, message: errorMessage(err) } });
        });
    };
    input.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        handleLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
      }
    });
    const finish = (): void => {
      if (finished) return;
      finished = true;
      buffer += decoder.end();
      if (buffer.trim()) {
        handleLine(buffer);
        buffer = "";
      }
      chain.finally(() => resolveDone());
    };
    input.on("end", finish);
    input.on("close", finish);
  });
}
