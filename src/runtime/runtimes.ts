import { spawnSync } from "node:child_process";

export interface RuntimeAvailability {
  available: boolean;
  version: string | null;
}

export type RuntimeAvailabilityMap = Record<"node" | "python" | "bash" | "go", RuntimeAvailability>;

const CACHE_TTL_MS = 60_000;
let cached: { at: number; value: RuntimeAvailabilityMap } | null = null;

function probe(command: string, args: string[]): RuntimeAvailability {
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0) {
      return { available: false, version: null };
    }
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    const firstLine = output.split(/\r?\n/)[0]?.trim() || null;
    return { available: true, version: firstLine };
  } catch {
    return { available: false, version: null };
  }
}

/** Detect which step language runtimes are installed on this host. Cached briefly. */
export function detectRuntimes(force = false): RuntimeAvailabilityMap {
  const now = Date.now();
  if (!force && cached && now - cached.at < CACHE_TTL_MS) return cached.value;

  const bunVersion = process.versions.bun;
  const node: RuntimeAvailability = {
    available: true,
    version: bunVersion ? `bun ${bunVersion}` : process.version,
  };
  const value: RuntimeAvailabilityMap = {
    node,
    python: probe(process.env.FLOWKIT_PYTHON ?? "python3", ["--version"]),
    bash: probe(process.env.FLOWKIT_BASH ?? "bash", ["--version"]),
    go: probe(process.env.FLOWKIT_GO ?? "go", ["version"]),
  };
  cached = { at: now, value };
  return value;
}
