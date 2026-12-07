import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataDir } from "../paths.ts";
import { runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import { declaredPackages, logOutput, scratchDir, sourceOf } from "./util.ts";

const MODULE_DIR = resolve(import.meta.dirname, "python");

/** Imports whose PyPI package name differs from the module name. */
const PACKAGE_ALIASES: Record<string, string> = {
  bs4: "beautifulsoup4",
  cv2: "opencv-python",
  Crypto: "pycryptodome",
  dateutil: "python-dateutil",
  dotenv: "python-dotenv",
  jwt: "pyjwt",
  MySQLdb: "mysqlclient",
  OpenSSL: "pyopenssl",
  PIL: "pillow",
  psycopg2: "psycopg2-binary",
  serial: "pyserial",
  sklearn: "scikit-learn",
  telegram: "python-telegram-bot",
  yaml: "pyyaml",
};

let stdlibCache: Set<string> | undefined;

export async function runPythonCode(input: CodeRunInput): Promise<CodeRunResult> {
  const source = sourceOf(input);
  const dir = scratchDir(input);
  const codePath = join(dir, "step.py");
  const stepsPath = join(dir, "steps.json");
  const resultPath = join(dir, "result.json");

  writeFileSync(codePath, source, "utf8");
  writeFileSync(stepsPath, JSON.stringify(input.steps), "utf8");

  const python = await pythonInterpreter(source, input);

  const result = await runProcess(python, [join(MODULE_DIR, "runner.py")], {
    cwd: dir,
    env: {
      ...process.env,
      ...input.env,
      PIPEDREAM_STEPS: stepsPath,
      FLOWKIT_CODE: codePath,
      FLOWKIT_RESULT: resultPath,
      FLOWKIT_DB: input.env?.FLOWKIT_DB ?? "",
      FLOWKIT_KV_NAMESPACE: input.dollar.workflow,
    },
    timeoutMs: input.timeoutMs,
  });

  if (result.stdout.trim()) logOutput(input, result.stdout);
  if (result.stderr.trim()) logOutput(input, result.stderr, "error");

  if (result.timedOut) throw new Error(`python step "${input.stepName}" timed out`);
  if (result.code !== 0) {
    throw new Error(`python step "${input.stepName}" exited with code ${result.code ?? "null"}`);
  }
  if (!existsSync(resultPath)) {
    throw new Error(`python step "${input.stepName}" produced no result`);
  }

  const payload = JSON.parse(readFileSync(resultPath, "utf8")) as {
    status: string;
    exports?: Record<string, unknown>;
    exit?: string | null;
  };

  if (payload.status === "error") {
    throw new Error(`python step "${input.stepName}" failed (see logs above)`);
  }

  return { exports: payload.exports ?? {}, exit: payload.exit ?? undefined };
}

/**
 * Pipedream installs whatever a Python step imports. We approximate that by
 * scanning imports, dropping the standard library, and keeping a cached venv
 * under .data/pyenv. Dependencies declared with `packages` or
 * `# pipedream add-package` are installed too.
 */
async function pythonInterpreter(source: string, input: CodeRunInput): Promise<string> {
  const system = process.env.FLOWKIT_PYTHON ?? "python3";
  const stdlib = await stdlibModules(system);
  const declared = declaredPackages(source, input.packages);
  const detected = detectImports(source)
    .filter((name) => !stdlib.has(name))
    .map((name) => PACKAGE_ALIASES[name] ?? name);

  const packages = [...new Set([...declared, ...detected])].filter(Boolean);
  if (packages.length === 0) return system;

  const venv = join(dataDir(), "pyenv");
  const python = join(venv, "bin", "python");
  const marker = join(venv, ".flowkit-packages");

  if (!existsSync(python)) {
    mkdirSync(dataDir(), { recursive: true });
    input.log(`creating python venv at ${venv}`);
    const created = await runProcess(system, ["-m", "venv", "--system-site-packages", venv], {
      cwd: dataDir(),
      env: process.env,
      timeoutMs: 120_000,
    });
    if (created.code !== 0) {
      input.log(`venv creation failed, using ${system}: ${created.stderr.trim()}`, "warn");
      return system;
    }
  }

  const installed = existsSync(marker) ? new Set(readFileSync(marker, "utf8").split("\n").filter(Boolean)) : new Set<string>();
  const missing = packages.filter((name) => !installed.has(name));
  if (missing.length === 0) return python;

  input.log(`installing PyPI packages: ${missing.join(", ")}`);
  const install = await runProcess(python, ["-m", "pip", "install", "--quiet", ...missing], {
    cwd: dataDir(),
    env: process.env,
    timeoutMs: 240_000,
  });
  if (install.code !== 0) {
    input.log(`pip install failed: ${install.stderr.trim().slice(0, 800)}`, "error");
    return python;
  }
  if (install.stderr.trim()) input.log(install.stderr.trim().slice(0, 800), "warn");

  writeFileSync(marker, [...packages, ...installed].join("\n"), "utf8");
  return python;
}

function detectImports(code: string): string[] {
  const names = new Set<string>();
  for (const line of code.split("\n")) {
    const from = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\s/.exec(line);
    if (from?.[1]) {
      names.add(from[1].split(".")[0]);
      continue;
    }
    const plain = /^\s*import\s+(.+)$/.exec(line);
    if (!plain?.[1]) continue;
    for (const part of plain[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0]?.split(".")[0];
      if (name && /^[A-Za-z_]\w*$/.test(name)) names.add(name);
    }
  }
  return [...names];
}

async function stdlibModules(python: string): Promise<Set<string>> {
  if (stdlibCache) return stdlibCache;
  const probe = await runProcess(
    python,
    ["-c", "import json,sys;print(json.dumps(sorted(sys.stdlib_module_names)))"],
    { cwd: process.cwd(), env: process.env, timeoutMs: 15_000 }
  );
  if (probe.code === 0) {
    try {
      stdlibCache = new Set(JSON.parse(probe.stdout) as string[]);
      return stdlibCache;
    } catch {
      // fall through to the conservative default
    }
  }
  stdlibCache = new Set([
    "os",
    "sys",
    "json",
    "time",
    "datetime",
    "re",
    "math",
    "random",
    "base64",
    "hashlib",
    "hmac",
    "csv",
    "io",
    "pathlib",
    "urllib",
    "http",
    "subprocess",
    "typing",
    "collections",
    "itertools",
    "logging",
  ]);
  return stdlibCache;
}
