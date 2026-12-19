import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CancelledError } from "../cancel.ts";
import { TimeoutError } from "../runner.ts";
import { runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import { createLineLogger, sanitizedChildEnv, scratchDir, sourceOf } from "./util.ts";

/**
 * Runs a Bash step with Pipedream's conventions:
 *   $PIPEDREAM_STEPS    path to a JSON file with all step data
 *   $PIPEDREAM_EXPORTS  path to a file you append `key:json=<json>` lines to
 */
export async function runBashCode(input: CodeRunInput): Promise<CodeRunResult> {
  const source = sourceOf(input);
  const dir = scratchDir(input);
  const scriptPath = join(dir, "step.sh");
  const stepsPath = join(dir, "steps.json");
  const exportsPath = join(dir, "exports.txt");

  writeFileSync(scriptPath, source, "utf8");
  writeFileSync(stepsPath, JSON.stringify(input.steps), "utf8");
  writeFileSync(exportsPath, "", "utf8");

  const shell = process.env.FLOWKIT_BASH ?? "bash";
  const result = await runProcess(shell, [scriptPath], {
    cwd: dir,
    env: {
      ...sanitizedChildEnv(input.secrets, input.env),
      PIPEDREAM_STEPS: stepsPath,
      PIPEDREAM_EXPORTS: exportsPath,
    },
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    onStdoutLine: createLineLogger(input, "info"),
    onStderrLine: createLineLogger(input, "error"),
  });

  if (result.cancelled) throw new CancelledError();
  if (result.timedOut) throw new TimeoutError(`bash step "${input.stepName}" timed out`);
  if (result.code !== 0) {
    throw new Error(`bash step "${input.stepName}" exited with code ${result.code ?? "null"}`);
  }

  return { exports: parseExports(readFileSync(exportsPath, "utf8"), input) };
}

function parseExports(raw: string, input: CodeRunInput): Record<string, unknown> {
  const exports: Record<string, unknown> = {};
  for (const line of raw.split("\n")) {
    const match = /^(.*?):json=(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1].trim();
    try {
      exports[key] = JSON.parse(match[2]);
    } catch {
      input.log(`could not parse export "${key}" as JSON`, "warn");
    }
  }
  return exports;
}
