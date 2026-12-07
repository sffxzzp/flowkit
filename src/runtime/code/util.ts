import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataDir } from "../paths.ts";
import type { CodeRunInput } from "./types.ts";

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
