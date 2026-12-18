import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataDir } from "../paths.ts";
import type { CodeRunInput } from "./types.ts";

const locks = new Map<string, Promise<unknown>>();

/** Serializes async operations sharing a key (e.g. package installs, Go builds). */
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const tail = prev.then(() => next);
  locks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

/**
 * Child process environment: inherits host env without FLOWKIT_* control vars
 * (such as FLOWKIT_TOKEN), then overlays environment secrets and step env.
 */
export function sanitizedChildEnv(
  secrets: Record<string, string>,
  stepEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("FLOWKIT_")) continue;
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(secrets)) {
    if (key.startsWith("FLOWKIT_")) continue;
    env[key] = value;
  }
  if (stepEnv) {
    for (const [key, value] of Object.entries(stepEnv)) {
      if (key.startsWith("FLOWKIT_")) continue;
      env[key] = value;
    }
  }
  return env;
}

export function sourceOf(input: CodeRunInput): string {
  if (input.code && input.code.trim()) return input.code;
  if (input.file) return readFileSync(resolve(input.cwd, input.file), "utf8");
  throw new Error(`code step "${input.stepName}" needs either \`code\` or \`file\``);
}

export function scratchDir(input: CodeRunInput): string {
  const base = join(dataDir(), "code");
  const dir = join(base, input.runId, input.stepName);
  mkdirSync(dir, { recursive: true });
  prune(base, 100);
  return dir;
}

/** Keeps the generated-script directory from growing without bound. */
function prune(base: string, keep: number): void {
  try {
    const entries = readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    if (entries.length <= keep) return;
    const byAge = entries
      .map((entry) => ({ name: entry.name, mtime: statSync(join(base, entry.name)).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime);
    for (const entry of byAge.slice(0, entries.length - keep)) {
      rmSync(join(base, entry.name), { recursive: true, force: true });
    }
  } catch {
    // pruning is best-effort
  }
}

export function createLineLogger(
  input: CodeRunInput,
  level: "info" | "error" = "info",
  maxLines = 200
): (line: string) => void {
  let count = 0;
  let truncatedNotified = false;
  return (line: string) => {
    if (!line.trim()) return;
    if (count < maxLines) {
      count += 1;
      input.log(line, level);
    } else if (!truncatedNotified) {
      truncatedNotified = true;
      input.log("... additional output lines truncated", "warn");
    }
  };
}

export function logOutput(input: CodeRunInput, stdout: string, level: "info" | "error" = "info"): void {
  const lines = stdout.split("\n").filter((line) => line.trim().length > 0);
  for (const line of lines.slice(0, 200)) input.log(line, level);
  if (lines.length > 200) input.log(`... ${lines.length - 200} more lines truncated`, "warn");
}

/** Scans Pipedream's `# pipedream add-package x` magic comments. */
export function declaredPackages(code: string, explicit?: string[]): string[] {
  const found = new Set(explicit ?? []);
  const pattern = /#\s*pipedream\s+add-package\s+(\S+)/g;
  for (const match of code.matchAll(pattern)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found];
}
