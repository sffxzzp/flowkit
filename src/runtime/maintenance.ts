import type { Runtime } from "./runtime.ts";
import { logStructured } from "./log.ts";

export interface RetentionSettings {
  retentionDays: number;
  maxRunsPerWorkflow: number;
  maxVersionsPerWorkflow: number;
}

const DEFAULTS: RetentionSettings = {
  retentionDays: 30,
  maxRunsPerWorkflow: 500,
  maxVersionsPerWorkflow: 50,
};

function storedSetting(runtime: Runtime, key: string, fallback: number, min = 1): number {
  const value = Number(runtime.store.getSetting(key));
  return Number.isInteger(value) && value >= min ? value : fallback;
}

export function retentionFor(runtime: Runtime): RetentionSettings {
  return {
    retentionDays: storedSetting(runtime, "retention_days", DEFAULTS.retentionDays, 0),
    maxRunsPerWorkflow: storedSetting(runtime, "max_runs_per_workflow", DEFAULTS.maxRunsPerWorkflow),
    maxVersionsPerWorkflow: storedSetting(
      runtime,
      "max_versions_per_workflow",
      DEFAULTS.maxVersionsPerWorkflow
    ),
  };
}

export interface PruneSummary {
  runs: number;
  events: number;
  versions: number;
  idempotency: number;
  kv: number;
  dbSizeBytes: number;
}

export function pruneRuntime(runtime: Runtime): PruneSummary {
  const retention = retentionFor(runtime);
  const result = runtime.store.prune(retention);
  return {
    ...result,
    dbSizeBytes: runtime.store.dbSizeBytes(),
  };
}

export interface MaintenanceHandle {
  stop: () => void;
  runNow: () => PruneSummary;
}

/**
 * Periodically apply the runtime's retention settings. The first pass waits a
 * moment so boot time is not spent deleting history.
 */
export function startMaintenance(
  runtime: Runtime,
  options: { intervalMs?: number; log?: (message: string) => void } = {}
): MaintenanceHandle {
  const intervalMs = Math.max(60_000, options.intervalMs ?? 6 * 60 * 60 * 1000);
  const log = options.log ?? ((message: string) => logStructured(message));
  let stopped = false;

  const runNow = (): PruneSummary => {
    let summary: PruneSummary;
    try {
      summary = pruneRuntime(runtime);
      if (summary.runs || summary.events || summary.versions || summary.idempotency || summary.kv) {
        log(
          `[maintenance] pruned ${summary.runs} runs, ${summary.events} events, ` +
            `${summary.versions} versions, ${summary.idempotency} idempotency keys, ` +
            `${summary.kv} expired kv rows`
        );
      }
    } catch (err) {
      log(`[maintenance] ${err instanceof Error ? err.message : String(err)}`);
      summary = {
        runs: 0,
        events: 0,
        versions: 0,
        idempotency: 0,
        kv: 0,
        dbSizeBytes: runtime.store.dbSizeBytes(),
      };
    }
    return summary;
  };

  const kickoff = setTimeout(() => {
    if (!stopped) runNow();
  }, 10_000);
  kickoff.unref?.();
  const timer = setInterval(() => {
    if (!stopped) runNow();
  }, intervalMs);
  timer.unref?.();

  return {
    runNow,
    stop() {
      stopped = true;
      clearTimeout(kickoff);
      clearInterval(timer);
    },
  };
}
