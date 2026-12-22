import { readFileSync, readSync, writeFileSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";

class FlowExit extends Error {
  reason: string | undefined;
  constructor(reason?: string) {
    super(reason ? `flow.exit: ${reason}` : "flow.exit");
    this.name = "FlowExit";
    this.reason = reason;
  }
}

interface RpcResponse {
  ok: boolean;
  value?: unknown;
  error?: string;
}

let rpcTag = "";
let rpcInBuf: Buffer = Buffer.alloc(0);
const waitBuf = new Int32Array(new SharedArrayBuffer(4));

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    try {
      const written = writeSync(fd, data, offset, data.length - offset);
      offset += written;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EINTR") {
        if (code === "EAGAIN") Atomics.wait(waitBuf, 0, 0, 1);
        continue;
      }
      throw err;
    }
  }
}

function readLine(fd: number): string {
  while (true) {
    const nl = rpcInBuf.indexOf(0x0a);
    if (nl !== -1) {
      const line = rpcInBuf.subarray(0, nl).toString("utf8");
      rpcInBuf = Buffer.from(rpcInBuf.subarray(nl + 1));
      return line;
    }
    const chunk = Buffer.alloc(4096);
    let n: number;
    try {
      n = readSync(fd, chunk, 0, chunk.length, null);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EAGAIN" || code === "EINTR") {
        if (code === "EAGAIN") Atomics.wait(waitBuf, 0, 0, 1);
        continue;
      }
      throw err;
    }
    if (n <= 0) {
      const tail = rpcInBuf.toString("utf8");
      rpcInBuf = Buffer.alloc(0);
      return tail;
    }
    rpcInBuf = Buffer.concat([rpcInBuf, chunk.subarray(0, n)]);
  }
}

function rpc<T = unknown>(req: Record<string, unknown>): T {
  const line = Buffer.from(`\n${rpcTag}${JSON.stringify(req)}\n`, "utf8");
  writeAll(2, line);
  const raw = readLine(0);
  if (!raw) throw new Error("RPC channel closed");
  const res = JSON.parse(raw) as RpcResponse;
  if (!res.ok) throw new Error(res.error ?? "RPC call failed");
  return res.value as T;
}

async function main(): Promise<void> {
  rpcTag = process.env.FLOWKIT_RPC_TAG ?? "";
  const stepsPath = process.env.PIPEDREAM_STEPS!;
  const codePath = process.env.FLOWKIT_CODE!;
  const resultPath = process.env.FLOWKIT_RESULT!;
  const runId = process.env.FLOWKIT_RUN_ID ?? "";
  const workflow = process.env.FLOWKIT_WORKFLOW ?? "";
  const stepName = process.env.FLOWKIT_STEP_NAME ?? "code";
  delete process.env.FLOWKIT_RPC_TAG;
  delete process.env.FLOWKIT_CODE;
  delete process.env.FLOWKIT_RESULT;
  delete process.env.FLOWKIT_RUN_ID;
  delete process.env.FLOWKIT_WORKFLOW;
  delete process.env.FLOWKIT_STEP_NAME;

  const steps = JSON.parse(readFileSync(stepsPath, "utf8")) as Record<string, unknown>;
  const named: Record<string, unknown> = {};
  let response: unknown = undefined;

  (globalThis as Record<string, unknown>).defineComponent = (component: unknown) => component;

  const dollar = {
    runId,
    workflow,
    export(key: string, value: unknown) {
      named[key] = value;
    },
    respond(res: unknown) {
      response = res;
    },
    flow: {
      exit(reason?: string): never {
        throw new FlowExit(reason);
      },
    },
    secret(name: string): string {
      return rpc<string>({ op: "secret", name });
    },
    store: {
      get<T = unknown>(key: string): T | undefined {
        const value = rpc<T | null>({ op: "kv.get", key });
        return value === null ? undefined : value;
      },
      set(key: string, value: unknown, opts?: { ttlMs?: number }): void {
        rpc({ op: "kv.set", key, value, ttlMs: opts?.ttlMs });
      },
      delete(key: string): void {
        rpc({ op: "kv.delete", key });
      },
      keys(prefix?: string): string[] {
        return rpc<string[]>({ op: "kv.keys", prefix });
      },
      incr(key: string, delta = 1): number {
        return rpc<number>({ op: "kv.incr", key, delta });
      },
      setIfAbsent(key: string, value: unknown, opts?: { ttlMs?: number }): boolean {
        return rpc<boolean>({ op: "kv.setIfAbsent", key, value, ttlMs: opts?.ttlMs });
      },
      mget(keys: string[]): Record<string, unknown> {
        return rpc<Record<string, unknown>>({ op: "kv.mget", keys }) ?? {};
      },
      mset(entries: Record<string, unknown>, opts?: { ttlMs?: number }): number {
        return rpc<number>({ op: "kv.mset", entries, ttlMs: opts?.ttlMs });
      },
    },
    emit(name: string, payload?: unknown): string[] {
      return rpc<string[]>({ op: "emit", name, payload });
    },
    log(message: string): void {
      rpc({ op: "log", message: String(message), level: "info" });
    },
    warn(message: string): void {
      rpc({ op: "log", message: String(message), level: "warn" });
    },
    error(message: string): void {
      rpc({ op: "log", message: String(message), level: "error" });
    },
  };

  let status: "ok" | "exit" | "error" = "ok";
  let exitReason: string | undefined;
  let errorMessage: string | undefined;

  try {
    const module = (await import(pathToFileURL(codePath).href)) as {
      default?: { run?: (ctx: unknown) => unknown; handler?: (ctx: unknown) => unknown };
      run?: (ctx: unknown) => unknown;
      handler?: (ctx: unknown) => unknown;
    };
    const component = module.default ?? module;
    let returned: unknown;
    if (typeof component?.run === "function") {
      returned = await component.run({ steps, $: dollar });
    } else if (typeof module.handler === "function") {
      returned = await module.handler({ steps, $: dollar });
    } else {
      throw new Error(
        `node code step "${stepName}" must export defineComponent({ run }) or a handler function`
      );
    }
    if (returned !== undefined) named.$return_value = returned;
  } catch (err) {
    if (err instanceof FlowExit) {
      status = "exit";
      exitReason = err.reason ?? "flow.exit";
    } else {
      status = "error";
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  }

  writeFileSync(
    resultPath,
    JSON.stringify({
      status,
      exports: named,
      response: response ?? null,
      exit: exitReason ?? null,
      error: errorMessage ?? null,
    }),
    "utf8"
  );
  process.exit(0);
}

await main();
