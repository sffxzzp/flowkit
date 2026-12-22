import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { CodeRunInput } from "./types.ts";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  cancelled: boolean;
}

export interface RpcRequest {
  op:
    | "kv.get"
    | "kv.set"
    | "kv.delete"
    | "kv.keys"
    | "kv.incr"
    | "kv.setIfAbsent"
    | "kv.mget"
    | "kv.mset"
    | "secret"
    | "emit"
    | "log";
  key?: string;
  keys?: string[];
  entries?: Record<string, unknown>;
  prefix?: string;
  ttlMs?: number | null;
  delta?: number;
  value?: unknown;
  name?: string;
  payload?: unknown;
  message?: string;
  level?: "info" | "warn" | "error";
}

export interface RpcResponse {
  ok: boolean;
  value?: unknown;
  error?: string;
}

const MAX_CAPTURE = 512 * 1024;

function killTree(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

function drainLines(
  buffer: string,
  chunk: string,
  emit?: (line: string) => void
): string {
  const combined = buffer + chunk;
  const parts = combined.split("\n");
  const rest = parts.pop() ?? "";
  if (emit) {
    for (const line of parts) emit(line.replace(/\r$/, ""));
  }
  return rest;
}

/**
 * Runs a child process, killing the whole process group on timeout or
 * cancellation, optionally streaming output lines live and servicing
 * synchronous tagged RPC calls over stderr (child->parent) and stdin (parent->child)
 * using standard 3-descriptor stdio (avoiding extra fd double-close bugs).
 */
export function runProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
    onStderrLine?: (line: string) => void;
    onRpc?: (req: RpcRequest) => RpcResponse;
  }
): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ stdout: "", stderr: "", code: null, timedOut: false, cancelled: true });
  }

  return new Promise((resolve) => {
    const rpcTag = options.onRpc ? `__FK_RPC_${randomBytes(12).toString("hex")}:` : "";
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: rpcTag ? { ...options.env, FLOWKIT_RPC_TAG: rpcTag } : options.env,
      detached: process.platform !== "win32",
      stdio: options.onRpc ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
    });

    child.stdin?.on("error", () => undefined);

    let stdout = "";
    let stderr = "";
    let outPending = "";
    let errPending = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(50, options.timeoutMs));

    const onAbort = (): void => {
      cancelled = true;
      killTree(child);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (stdout.length < MAX_CAPTURE) stdout += text;
      if (options.onStdoutLine) outPending = drainLines(outPending, text, options.onStdoutLine);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (!rpcTag) {
        if (stderr.length < MAX_CAPTURE) stderr += text;
        if (options.onStderrLine) errPending = drainLines(errPending, text, options.onStderrLine);
        return;
      }

      errPending += text;
      const parts = errPending.split("\n");
      errPending = parts.pop() ?? "";
      for (const rawLine of parts) {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith(rpcTag)) {
          const jsonText = line.slice(rpcTag.length).trim();
          let response: RpcResponse;
          try {
            const req = JSON.parse(jsonText) as RpcRequest;
            response = options.onRpc!(req);
          } catch (err) {
            response = { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          try {
            child.stdin?.write(`${JSON.stringify(response)}\n`);
          } catch {
            // child may have exited
          }
          continue;
        }
        if (line.length > 0) {
          if (stderr.length < MAX_CAPTURE) stderr += `${line}\n`;
          options.onStderrLine?.(line);
        }
      }
    });

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (options.onStdoutLine && outPending.trim()) options.onStdoutLine(outPending.replace(/\r$/, ""));
      const tail = errPending.replace(/\r$/, "");
      if (tail.trim() && !(rpcTag && tail.startsWith(rpcTag))) {
        if (rpcTag && stderr.length < MAX_CAPTURE) stderr += `${tail}\n`;
        options.onStderrLine?.(tail);
      }
      resolve({ stdout, stderr, code, timedOut, cancelled });
    };

    child.on("error", (err: Error) => {
      stderr += String(err);
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

export function createRpcHandler(input: CodeRunInput): (req: RpcRequest) => RpcResponse {
  return (req: RpcRequest): RpcResponse => {
    try {
      switch (req.op) {
        case "kv.get":
          return { ok: true, value: req.key ? input.kv.get(req.key) ?? null : null };
        case "kv.set":
          if (!req.key) return { ok: false, error: "key is required" };
          input.kv.set(
            req.key,
            req.value,
            req.ttlMs === undefined ? undefined : { ttlMs: req.ttlMs }
          );
          return { ok: true, value: req.value };
        case "kv.delete":
          if (!req.key) return { ok: false, error: "key is required" };
          input.kv.delete(req.key);
          return { ok: true };
        case "kv.keys":
          return { ok: true, value: input.kv.keys(req.prefix) };
        case "kv.incr":
          if (!req.key) return { ok: false, error: "key is required" };
          return { ok: true, value: input.kv.incr(req.key, req.delta ?? 1) };
        case "kv.setIfAbsent":
          if (!req.key) return { ok: false, error: "key is required" };
          return {
            ok: true,
            value: input.kv.setIfAbsent(
              req.key,
              req.value,
              req.ttlMs === undefined ? undefined : { ttlMs: req.ttlMs }
            ),
          };
        case "kv.mget":
          return { ok: true, value: input.kv.mget(Array.isArray(req.keys) ? req.keys : []) };
        case "kv.mset":
          return {
            ok: true,
            value: input.kv.mset(
              req.entries && typeof req.entries === "object" ? req.entries : {},
              req.ttlMs === undefined ? undefined : { ttlMs: req.ttlMs }
            ),
          };
        case "secret":
          if (!req.name) return { ok: false, error: "secret name is required" };
          return { ok: true, value: input.secretLookup(req.name) };
        case "emit":
          if (!req.name) return { ok: false, error: "event name is required" };
          return { ok: true, value: input.emit(req.name, req.payload) };
        case "log":
          if (req.message !== undefined) {
            input.log(String(req.message), req.level ?? "info");
          }
          return { ok: true };
        default:
          return { ok: false, error: `unknown rpc op ${String((req as { op?: unknown }).op)}` };
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
}
