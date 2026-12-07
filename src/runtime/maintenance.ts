import type { EnvName, RuntimeEnv } from "./environments.ts";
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

function storedSetting(env: RuntimeEnv, key: string, fallback: number, min = 1): number {
  const value = Number(env.store.getSetting(key));
  return Number.isInteger(value) && value >= min ? value : fallback;
}

export function retentionFor(env: RuntimeEnv): RetentionSettings {
  return {
    retentionDays: storedSetting(env, "retention_days", DEFAULTS.retentionDays, 0),
    maxRunsPerWorkflow: storedSetting(env, "max_runs_per_workflow", DEFAULTS.maxRunsPerWorkflow),
    maxVersionsPerWorkflow: storedSetting(
      env,
      "max_versions_per_workflow",
      DEFAULTS.maxVersionsPerWorkflow
    ),
  };
}

export interface PruneSummary {
  env: EnvName;
  runs: number;
  events: number;
  versions: number;
  idempotency: number;
  dbSizeBytes: number;
}

export function pruneEnvironment(env: RuntimeEnv): PruneSummary {
  const retention = retentionFor(env);
  const result = env.store.prune(retention);
  return {
    env: env.name,
    ...result,
    dbSizeBytes: env.store.dbSizeBytes(),
  };
}

export interface MaintenanceHandle {
  stop: () => void;
  runNow: () => PruneSummary[];
}

/**
 * Periodically apply each environment's retention settings. The first pass
 * waits a moment so boot time is not spent deleting history.
 */
export function startMaintenance(
  envs: Record<EnvName, RuntimeEnv>,
  options: { intervalMs?: number; log?: (message: string) => void } = {}
): MaintenanceHandle {
  const intervalMs = Math.max(60_000, options.intervalMs ?? 6 * 60 * 60 * 1000);
  const log = options.log ?? ((message: string) => logStructured(message));
  let stopped = false;

  const runNow = (): PruneSummary[] => {
    const summaries: PruneSummary[] = [];
    for (const env of Object.values(envs)) {
      try {
        const summary = pruneEnvironment(env);
        summaries.push(summary);
        if (summary.runs || summary.events || summary.versions || summary.idempotency) {
          log(
            `[maintenance] ${env.name}: pruned ${summary.runs} runs, ${summary.events} events, ` +
              `${summary.versions} versions, ${summary.idempotency} idempotency keys`
          );
        }
      } catch (err) {
        log(`[maintenance] ${env.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return summaries;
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
