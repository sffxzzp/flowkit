import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HttpResponse } from "../../sdk/types.ts";
import { runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import { logOutput, scratchDir, sourceOf } from "./util.ts";

const SHIM_DIR = resolve(import.meta.dirname, "go", "pdshim");

const GO_MOD = `module flowkitstep

go 1.21

require github.com/PipedreamHQ/pipedream-go v0.0.0

replace github.com/PipedreamHQ/pipedream-go => ./pdshim
`;

/**
 * Runs a Go step written the Pipedream way:
 *
 *   package main
 *   import "github.com/PipedreamHQ/pipedream-go"
 *   func main() { pd.Export("x", pd.Steps["trigger"]) }
 *
 * The step's `main` is renamed and wrapped so exports can be flushed after it
 * returns. A tiny local module stands in for pipedream-go, exposing Steps,
 * Export, Respond, Log and Flush.
 */
export async function runGoCode(input: CodeRunInput): Promise<CodeRunResult> {
  const source = sourceOf(input);
  const dir = scratchDir(input);
  const shimDir = join(dir, "pdshim");
  mkdirSync(shimDir, { recursive: true });
  copyFileSync(join(SHIM_DIR, "go.mod"), join(shimDir, "go.mod"));
  copyFileSync(join(SHIM_DIR, "pd.go"), join(shimDir, "pd.go"));

  const usesPd = /github\.com\/PipedreamHQ\/pipedream-go/.test(source);
  const renamed = source.replace(/^func\s+main\s*\(\s*\)/m, "func userMain()");
  if (renamed === source) {
    throw new Error(`go step "${input.stepName}" must define func main()`);
  }

  const tail = usesPd
    ? "\nfunc main() {\n\tuserMain()\n\tpd.Flush()\n}\n"
    : "\nfunc main() {\n\tuserMain()\n}\n";

  writeFileSync(join(dir, "go.mod"), GO_MOD, "utf8");
  writeFileSync(join(dir, "main.go"), renamed + tail, "utf8");

  const stepsPath = join(dir, "steps.json");
  const resultPath = join(dir, "result.json");
  writeFileSync(stepsPath, JSON.stringify(input.steps), "utf8");

  const go = process.env.FLOWKIT_GO ?? "go";
  const result = await runProcess(go, ["run", "."], {
    cwd: dir,
    env: {
      ...process.env,
      ...input.env,
      GO111MODULE: "on",
      GOFLAGS: "-mod=mod",
      PIPEDREAM_STEPS: stepsPath,
      FLOWKIT_RESULT: resultPath,
    },
    timeoutMs: input.timeoutMs,
  });

  if (result.stdout.trim()) logOutput(input, result.stdout);
  if (result.stderr.trim()) logOutput(input, result.stderr, "error");

  if (result.timedOut) throw new Error(`go step "${input.stepName}" timed out`);
  if (result.code === null && /ENOENT/.test(result.stderr)) {
    throw new Error(`go step "${input.stepName}" needs a Go toolchain on PATH (or set FLOWKIT_GO)`);
  }
  if (result.code !== 0) {
    throw new Error(`go step "${input.stepName}" exited with code ${result.code ?? "null"}`);
  }
  if (!existsSync(resultPath)) {
    throw new Error(`go step "${input.stepName}" produced no result (did it call pd.Flush?)`);
  }

  const payload = JSON.parse(readFileSync(resultPath, "utf8")) as {
    exports?: Record<string, unknown>;
    response?: HttpResponse;
    exit?: string | null;
  };
  // pd.Respond writes the response into the result file; forward it the same
  // way the Node and Python runners call the responder directly.
  if (payload.response) input.responder(payload.response);
  return { exports: payload.exports ?? {}, exit: payload.exit ?? undefined };
}
