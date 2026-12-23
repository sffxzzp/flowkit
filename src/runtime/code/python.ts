import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HttpResponse } from "../../sdk/types.ts";
import { CancelledError } from "../cancel.ts";
import { dataDir } from "../paths.ts";
import { TimeoutError } from "../runner.ts";
import { createRpcHandler, runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import {
  createLineLogger,
  declaredPackages,
  sanitizedChildEnv,
  scratchDir,
  sourceOf,
  withLock,
} from "./util.ts";

const MODULE_DIR = resolve(import.meta.dirname, "python");

/** Imports whose PyPI package name differs from the module name. */
const PACKAGE_ALIASES: Record<string, string> = {
  bs4: "beautifulsoup4",
  cv2: "opencv-python",
  Crypto: "pycryptodome",
  Cryptodome: "pycryptodomex",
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

  const python = await pythonInterpreter(source, codePath, input);

  const result = await runProcess(python, [join(MODULE_DIR, "runner.py")], {
    cwd: dir,
    env: {
      ...sanitizedChildEnv(input.secrets, input.env),
      PYTHONUNBUFFERED: "1",
      PIPEDREAM_STEPS: stepsPath,
      FLOWKIT_CODE: codePath,
      FLOWKIT_RESULT: resultPath,
    },
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    onStdoutLine: createLineLogger(input, "info"),
    onStderrLine: createLineLogger(input, "error"),
    onRpc: createRpcHandler(input),
  });

  if (result.cancelled) throw new CancelledError();
  if (result.timedOut) throw new TimeoutError(`python step "${input.stepName}" timed out`);
  if (result.code !== 0) {
    throw new Error(`python step "${input.stepName}" exited with code ${result.code ?? "null"}`);
  }
  if (!existsSync(resultPath)) {
    throw new Error(`python step "${input.stepName}" produced no result`);
  }

  const payload = JSON.parse(readFileSync(resultPath, "utf8")) as {
    status: string;
    exports?: Record<string, unknown>;
    response?: HttpResponse | null;
    exit?: string | null;
  };

  if (payload.response) input.responder(payload.response);
  if (payload.status === "error") {
    throw new Error(`python step "${input.stepName}" failed (see logs above)`);
  }

  return { exports: payload.exports ?? {}, exit: payload.exit ?? undefined };
}

async function pythonInterpreter(
  source: string,
  codePath: string,
  input: CodeRunInput
): Promise<string> {
  const system = process.env.FLOWKIT_PYTHON ?? "python3";
  const stdlib = await stdlibModules(system);
  const declared = declaredPackages(source, input.packages);
  const imports = await detectImportsAst(system, codePath, source);
  const origins = new Map<string, string[]>();
  const addOrigin = (pkg: string, origin: string): void => {
    if (!pkg) return;
    const list = origins.get(pkg) ?? [];
    if (!list.includes(origin)) list.push(origin);
    origins.set(pkg, list);
  };
  for (const name of declared) addOrigin(name, "declared");
  for (const raw of imports) {
    if (stdlib.has(raw)) continue;
    const pkg = PACKAGE_ALIASES[raw] ?? raw;
    addOrigin(pkg, raw === pkg ? `import ${raw}` : `import ${raw} -> ${pkg}`);
  }
  const describePackage = (pkg: string): string => {
    const origin = origins.get(pkg);
    return origin?.length ? `${pkg} (${origin.join(", ")})` : pkg;
  };

  const packages = [...origins.keys()].filter(Boolean);
  if (packages.length === 0) return system;

  return withLock("python-venv", async () => {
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
        signal: input.signal,
      });
      if (created.code !== 0) {
        input.log(`venv creation failed, using ${system}: ${created.stderr.trim()}`, "warn");
        return system;
      }
    }

    return withLock("python-pip", async () => {
      // Re-check inside the lock so concurrent runs install each package once.
      const installed = existsSync(marker)
        ? new Set(readFileSync(marker, "utf8").split("\n").filter(Boolean))
        : new Set<string>();
      const missing = packages.filter((name) => !installed.has(name));
      if (missing.length === 0) return python;

      input.log(`installing PyPI packages: ${missing.map(describePackage).join(", ")}`);
      const install = await runProcess(python, ["-m", "pip", "install", "--quiet", ...missing], {
        cwd: dataDir(),
        env: process.env,
        timeoutMs: 240_000,
        signal: input.signal,
      });
      if (install.code !== 0) {
        input.log(
          `pip install failed for ${missing.map(describePackage).join(", ")}: ${install.stderr.trim().slice(0, 800)}`,
          "error"
        );
        return python;
      }
      if (install.stderr.trim()) input.log(install.stderr.trim().slice(0, 800), "warn");

      writeFileSync(marker, [...new Set([...packages, ...installed])].join("\n"), "utf8");
      return python;
    });
  });
}

async function detectImportsAst(python: string, codePath: string, source: string): Promise<string[]> {
  const probe = await runProcess(
    python,
    [
      "-c",
      "import ast,json,sys;t=ast.parse(open(sys.argv[1]).read());m=set();\n" +
        "for n in ast.walk(t):\n" +
        " if isinstance(n,ast.Import): m.update(a.name.split('.')[0] for a in n.names)\n" +
        " elif isinstance(n,ast.ImportFrom) and n.level==0 and n.module: m.add(n.module.split('.')[0])\n" +
        "print(json.dumps(sorted(m)))",
      codePath,
    ],
    { cwd: process.cwd(), env: process.env, timeoutMs: 10_000 }
  );
  if (probe.code === 0) {
    try {
      return JSON.parse(probe.stdout) as string[];
    } catch {
      // fall through
    }
  }
  return detectImportsRegex(source);
}

function detectImportsRegex(code: string): string[] {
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
      // fall through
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
