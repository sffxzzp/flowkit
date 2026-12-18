import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HttpResponse } from "../../sdk/types.ts";
import { CancelledError } from "../cancel.ts";
import { dataDir } from "../paths.ts";
import { TimeoutError } from "../runner.ts";
import { createRpcHandler, runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import { createLineLogger, sanitizedChildEnv, scratchDir, sourceOf, withLock } from "./util.ts";

const RUNNER_PATH = resolve(import.meta.dirname, "node", "runner.ts");
const transpiler = new Bun.Transpiler({ loader: "ts" });

/**
 * Runs a Pipedream-style Node.js/TypeScript code step in an isolated Bun
 * subprocess, preventing ESM module cache leaks and allowing real timeouts
 * and cancellation.
 */
export async function runNodeCode(input: CodeRunInput): Promise<CodeRunResult> {
  const source = sourceOf(input);
  await ensureNodeDependencies(source, input);

  const dir = scratchDir(input);
  const codePath = join(dir, "step.ts");
  const stepsPath = join(dir, "steps.json");
  const resultPath = join(dir, "result.json");

  writeFileSync(codePath, source, "utf8");
  writeFileSync(stepsPath, JSON.stringify(input.steps), "utf8");

  const bunBin = process.env.FLOWKIT_BUN ?? process.execPath;
  const result = await runProcess(bunBin, [RUNNER_PATH], {
    cwd: dir,
    env: {
      ...sanitizedChildEnv(input.secrets, input.env),
      PIPEDREAM_STEPS: stepsPath,
      FLOWKIT_CODE: codePath,
      FLOWKIT_RESULT: resultPath,
      FLOWKIT_RUN_ID: input.runId,
      FLOWKIT_WORKFLOW: input.dollar.workflow,
      FLOWKIT_STEP_NAME: input.stepName,
    },
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    onStdoutLine: createLineLogger(input, "info"),
    onStderrLine: createLineLogger(input, "error"),
    onRpc: createRpcHandler(input),
  });

  if (result.cancelled) throw new CancelledError();
  if (result.timedOut) throw new TimeoutError(`step "${input.stepName}" timed out after ${input.timeoutMs}ms`);
  if (result.code !== 0) {
    throw new Error(`node step "${input.stepName}" exited with code ${result.code ?? "null"}`);
  }
  if (!existsSync(resultPath)) {
    throw new Error(`node step "${input.stepName}" produced no result`);
  }

  const payload = JSON.parse(readFileSync(resultPath, "utf8")) as {
    status: "ok" | "exit" | "error";
    exports?: Record<string, unknown>;
    response?: HttpResponse | null;
    exit?: string | null;
    error?: string | null;
  };

  if (payload.response) input.responder(payload.response);
  if (payload.status === "error") {
    throw new Error(payload.error || `node step "${input.stepName}" failed`);
  }
  return { exports: payload.exports ?? {}, exit: payload.exit ?? undefined };
}

async function ensureNodeDependencies(source: string, input: CodeRunInput): Promise<void> {
  const specs = detectBareImports(source);
  if (specs.length === 0) return;

  await withLock("node-deps", async () => {
    const depsRoot = dataDir();
    const pkgDir = join(depsRoot, "node_modules");
    const missing: string[] = [];

    for (const spec of specs) {
      if (existsSync(join(pkgDir, spec))) continue;
      try {
        import.meta.resolve(spec);
      } catch {
        missing.push(spec);
      }
    }
    if (missing.length === 0) return;

    mkdirSync(depsRoot, { recursive: true });
    const pkgJson = join(depsRoot, "package.json");
    if (!existsSync(pkgJson)) {
      writeFileSync(pkgJson, JSON.stringify({ name: "flowkit-step-deps", private: true }) + "\n", "utf8");
    }

    input.log(`installing packages: ${missing.join(", ")}`);
    const result = await runProcess(
      process.env.FLOWKIT_BUN ?? process.execPath,
      ["add", "--no-save", "--omit=dev", ...missing],
      { cwd: depsRoot, env: process.env, timeoutMs: 180_000, signal: input.signal }
    );
    if (result.code !== 0) {
      input.log(`bun add failed: ${result.stderr.trim().slice(0, 800)}`, "error");
    }
  });
}

function detectBareImports(source: string): string[] {
  const specs = new Set<string>();
  let scanned: Array<{ kind: string; path: string }>;
  try {
    scanned = transpiler.scanImports(source);
  } catch {
    return [];
  }
  for (const item of scanned) {
    const spec = item.path;
    if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:") || spec.startsWith("bun:")) {
      continue;
    }
    specs.add(packageName(spec));
  }
  return [...specs];
}

function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : parts[0];
}
