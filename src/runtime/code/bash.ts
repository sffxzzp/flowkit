import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import { logOutput, scratchDir, sourceOf } from "./util.ts";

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
      ...process.env,
      ...input.env,
      PIPEDREAM_STEPS: stepsPath,
      PIPEDREAM_EXPORTS: exportsPath,
    },
    timeoutMs: input.timeoutMs,
  });

  if (result.stdout.trim()) logOutput(input, result.stdout);
  if (result.stderr.trim()) logOutput(input, result.stderr, "error");

  if (result.timedOut) throw new Error(`bash step "${input.stepName}" timed out`);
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
