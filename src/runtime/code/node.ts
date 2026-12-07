import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Dollar } from "../../sdk/types.ts";
import { runProcess } from "./proc.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";
import { scratchDir, sourceOf } from "./util.ts";

type RunContext = { steps: Record<string, unknown>; $: Dollar };

interface NodeComponent {
  run?: (ctx: RunContext) => unknown;
  handler?: (ctx: RunContext) => unknown;
}

/**
 * Runs a Pipedream-style Node.js code step in-process:
 *
 *   export default defineComponent({
 *     async run({ steps, $ }) { ... }
 *   })
 *
 * `defineComponent` is provided globally, exactly like in Pipedream.
 */
export async function runNodeCode(input: CodeRunInput): Promise<CodeRunResult> {
  const source = sourceOf(input);
  await ensureNodeDependencies(source, input);
  const dir = scratchDir(input);
  const file = join(dir, "step.mjs");
  writeFileSync(file, source, "utf8");

  (globalThis as Record<string, unknown>).defineComponent = (component: unknown) => component;

  const module = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as NodeComponent & {
    default?: NodeComponent;
  };

  const named: Record<string, unknown> = {};

  const scoped: Dollar = {
    ...input.dollar,
    export(key, value) {
      named[key] = value;
    },
    respond(res) {
      input.responder(res);
    },
  };

  const component: NodeComponent = module.default ?? module;
  let returned: unknown;

  if (typeof component?.run === "function") {
    returned = await component.run({ steps: input.steps, $: scoped });
  } else if (typeof module.handler === "function") {
    returned = await module.handler({ steps: input.steps, $: scoped });
  } else {
    throw new Error(
      `node code step "${input.stepName}" must export defineComponent({ run }) or a handler function`
    );
  }

  if (returned !== undefined) named.$return_value = returned;

  return { exports: named };
}

/**
 * Pipedream installs the npm packages a Node step imports. We do the same,
 * installing only what cannot already be resolved from this project.
 */
async function ensureNodeDependencies(source: string, input: CodeRunInput): Promise<void> {
  const specs = detectBareImports(source);
  const missing: string[] = [];

  for (const spec of specs) {
    try {
      import.meta.resolve(spec);
    } catch {
      missing.push(spec);
    }
  }
  if (missing.length === 0) return;

  input.log(`installing npm packages: ${missing.join(", ")}`);
  const result = await runProcess(
    process.env.FLOWKIT_NPM ?? "npm",
    ["install", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", ...missing],
    { cwd: process.cwd(), env: process.env, timeoutMs: 180_000 }
  );
  if (result.code !== 0) {
    input.log(`npm install failed: ${result.stderr.trim().slice(0, 800)}`, "error");
  }
}

function detectBareImports(source: string): string[] {
  const specs = new Set<string>();
  const patterns = [/\bfrom\s+["']([^"']+)["']/g, /\brequire\(\s*["']([^"']+)["']\s*\)/g];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const spec = match[1];
      if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:")) continue;
      specs.add(packageName(spec));
    }
  }
  return [...specs];
}

function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : parts[0];
}
