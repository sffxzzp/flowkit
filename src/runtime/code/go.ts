import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { HttpResponse } from "../../sdk/types.ts";
import { CancelledError } from "../cancel.ts";
import { dataDir } from "../paths.ts";
import { TimeoutError } from "../runner.ts";
import { runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import { createLineLogger, sanitizedChildEnv, scratchDir, sourceOf, withLock } from "./util.ts";

const SHIM_DIR = resolve(import.meta.dirname, "go", "pdshim");

const GO_MOD = `module flowkitstep

go 1.21

require github.com/PipedreamHQ/pipedream-go v0.0.0

replace github.com/PipedreamHQ/pipedream-go => ./pdshim
`;

/**
 * Runs a Go step with content-addressed compiled binary caching under
 * `${dataDir()}/go-bin/`, avoiding repeated compilation overhead and memory spikes.
 */
export async function runGoCode(input: CodeRunInput): Promise<CodeRunResult> {
  const source = sourceOf(input);
  const usesPd = /github\.com\/PipedreamHQ\/pipedream-go/.test(source);
  const renamed = source.replace(/^func\s+main\s*\(\s*\)/m, "func userMain()");
  if (renamed === source) {
    throw new Error(`go step "${input.stepName}" must define func main()`);
  }

  const tail = usesPd
    ? "\nfunc main() {\n\tuserMain()\n\tpd.Flush()\n}\n"
    : "\nfunc main() {\n\tuserMain()\n}\n";
  const program = renamed + tail;

  const dir = scratchDir(input);
  const stepsPath = join(dir, "steps.json");
  const resultPath = join(dir, "result.json");
  writeFileSync(stepsPath, JSON.stringify(input.steps), "utf8");

  const go = process.env.FLOWKIT_GO ?? "go";
  const shimSource = readFileSync(join(SHIM_DIR, "pd.go"), "utf8");
  const hash = createHash("sha256")
    .update(`${go}\0${shimSource}\0${program}`)
    .digest("hex")
    .slice(0, 32);

  const binDir = join(dataDir(), "go-bin");
  const cachedBin = join(binDir, hash);
  const childEnv: NodeJS.ProcessEnv = {
    ...sanitizedChildEnv(input.secrets, input.env),
    PIPEDREAM_STEPS: stepsPath,
    FLOWKIT_RESULT: resultPath,
  };

  if (!existsSync(cachedBin)) {
    const directHandled = await withLock(`go-build:${hash}`, async () => {
      if (existsSync(cachedBin)) return false;

      const shimDir = join(dir, "pdshim");
      mkdirSync(shimDir, { recursive: true });
      copyFileSync(join(SHIM_DIR, "go.mod"), join(shimDir, "go.mod"));
      copyFileSync(join(SHIM_DIR, "pd.go"), join(shimDir, "pd.go"));
      writeFileSync(join(dir, "go.mod"), GO_MOD, "utf8");
      writeFileSync(join(dir, "main.go"), program, "utf8");

      mkdirSync(binDir, { recursive: true });
      const tmpBin = join(dir, "step.bin");

      const buildResult = await runProcess(go, ["build", "-o", tmpBin, "."], {
        cwd: dir,
        env: {
          ...childEnv,
          GO111MODULE: "on",
          GOFLAGS: "-mod=mod",
        },
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        onStdoutLine: createLineLogger(input, "info"),
        onStderrLine: createLineLogger(input, "error"),
      });

      if (buildResult.cancelled) throw new CancelledError();
      if (buildResult.timedOut) throw new TimeoutError(`go step "${input.stepName}" timed out`);
      if (buildResult.code === null && /ENOENT/.test(buildResult.stderr)) {
        throw new Error(`go step "${input.stepName}" needs a Go toolchain on PATH (or set FLOWKIT_GO)`);
      }
      if (buildResult.code !== 0) {
        throw new Error(`go step "${input.stepName}" exited with code ${buildResult.code ?? "null"}`);
      }

      if (existsSync(tmpBin)) {
        renameSync(tmpBin, cachedBin);
        pruneGoBinCache(binDir, 64);
        return false;
      }
      // Compatibility with stand-in FLOWKIT_GO shims that write FLOWKIT_RESULT directly.
      return existsSync(resultPath);
    });

    if (directHandled) {
      return readGoResult(resultPath, usesPd, input);
    }
  }

  const runResult = await runProcess(cachedBin, [], {
    cwd: dir,
    env: childEnv,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    onStdoutLine: createLineLogger(input, "info"),
    onStderrLine: createLineLogger(input, "error"),
  });

  if (runResult.cancelled) throw new CancelledError();
  if (runResult.timedOut) throw new TimeoutError(`go step "${input.stepName}" timed out`);
  if (runResult.code !== 0) {
    throw new Error(`go step "${input.stepName}" exited with code ${runResult.code ?? "null"}`);
  }

  return readGoResult(resultPath, usesPd, input);
}

function readGoResult(resultPath: string, usesPd: boolean, input: CodeRunInput): CodeRunResult {
  if (!existsSync(resultPath)) {
    if (!usesPd) return { exports: {} };
    throw new Error(`go step "${input.stepName}" produced no result (did it call pd.Flush?)`);
  }

  const payload = JSON.parse(readFileSync(resultPath, "utf8")) as {
    exports?: Record<string, unknown>;
    response?: HttpResponse;
    exit?: string | null;
  };
  if (payload.response) input.responder(payload.response);
  return { exports: payload.exports ?? {}, exit: payload.exit ?? undefined };
}

function pruneGoBinCache(binDir: string, keep: number): void {
  try {
    const files = readdirSync(binDir, { withFileTypes: true }).filter((entry) => entry.isFile());
    if (files.length <= keep) return;
    const byAge = files
      .map((entry) => ({ name: entry.name, mtime: statSync(join(binDir, entry.name)).mtimeMs }))
      .sort((a, b) => a.mtime - b.mtime);
    for (const entry of byAge.slice(0, files.length - keep)) {
      rmSync(join(binDir, entry.name), { force: true });
    }
  } catch {
    // best effort
  }
}
