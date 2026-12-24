import type { Runtime } from "./runtime.ts";
import { cronNextRuns } from "./scheduler.ts";
import type { DailyRunSummary, RunLog, RunRecord, StepRecord, Store, WorkflowHealthSummary } from "./store.ts";

export const DASHBOARD_DAYS = [1, 7, 14, 30] as const;

export interface DashboardSummary {
  totalWorkflows: number;
  activeWorkflows: number;
  pausedWorkflows: number;
  runs: number;
  succeeded: number;
  failed: number;
  exited: number;
  timedOut: number;
  successRate: number;
  running: number;
  queued: number;
  suspended: number;
  dbSizeBytes: number;
}

export interface DashboardUnhealthyWorkflow {
  workflow: string;
  displayName: string | null;
  runs: number;
  failures: number;
  lastError: string | null;
  lastFailedAt: string | null;
}

export interface DashboardUpcomingCron {
  workflow: string;
  displayName: string | null;
  schedule: string;
  timezone: string | null;
  nextRunAt: string;
}

export interface DashboardRecentFailure {
  id: string;
  workflow: string;
  displayName: string | null;
  status: string;
  error: string | null;
  startedAt: string;
  durationMs: number | null;
}

export interface DashboardPayload {
  days: number;
  summary: DashboardSummary;
  daily: DailyRunSummary[];
  unhealthy: DashboardUnhealthyWorkflow[];
  upcomingCrons: DashboardUpcomingCron[];
  recentFailures: DashboardRecentFailure[];
}

export function isDashboardDays(value: number): boolean {
  return (DASHBOARD_DAYS as readonly number[]).includes(value);
}

function displayNameFor(runtime: Runtime, workflow: string): string | null {
  const live = runtime.workflows.find((candidate) => candidate.name === workflow);
  return live?.displayName ?? runtime.store.getWorkflowMeta(workflow)?.displayName ?? null;
}

/**
 * Aggregate operational health for the Dashboard: KPI totals, per-day stacked
 * counts, failing workflows, upcoming cron fires and recent failures.
 */
export function buildDashboard(runtime: Runtime, days = 7): DashboardPayload {
  const { store, workflows } = runtime;
  const daily = store.runDailySummary(days);
  const totals = daily.reduce(
    (acc, day) => {
      acc.succeeded += day.succeeded;
      acc.failed += day.failed;
      acc.exited += day.exited;
      acc.timedOut += day.timedOut;
      acc.cancelled += day.cancelled;
      return acc;
    },
    { succeeded: 0, failed: 0, exited: 0, timedOut: 0, cancelled: 0 }
  );
  const stats = store.stats();
  const activeWorkflows = workflows.filter((workflow) => workflow.enabled !== false).length;
  const failureDenominator = totals.succeeded + totals.failed + totals.timedOut;

  const health = store.workflowHealthSummary(days);
  const unhealthy: DashboardUnhealthyWorkflow[] = health
    .filter((row: WorkflowHealthSummary) => row.failures > 0)
    .sort(
      (a, b) =>
        b.failures - a.failures ||
        a.successRate - b.successRate ||
        b.runs - a.runs ||
        a.workflow.localeCompare(b.workflow)
    )
    .slice(0, 10)
    .map((row) => ({
      workflow: row.workflow,
      displayName: displayNameFor(runtime, row.workflow),
      runs: row.runs,
      failures: row.failures,
      lastError: row.lastError,
      lastFailedAt: row.lastFailedAt,
    }));

  const upcoming: DashboardUpcomingCron[] = [];
  for (const workflow of workflows) {
    if (workflow.enabled === false) continue;
    for (const trigger of workflow.triggers) {
      if (trigger.type !== "cron") continue;
      let next: Date | undefined;
      try {
        next = cronNextRuns(trigger.schedule, trigger.timezone, 1)[0];
      } catch {
        continue;
      }
      if (!next) continue;
      upcoming.push({
        workflow: workflow.name,
        displayName: workflow.displayName ?? null,
        schedule: trigger.schedule,
        timezone: trigger.timezone ?? null,
        nextRunAt: next.toISOString(),
      });
    }
  }
  upcoming.sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt));

  const recentFailures: DashboardRecentFailure[] = store
    .recentFailures(days, 5)
    .map((run) => ({
      id: run.id,
      workflow: run.workflow,
      displayName: displayNameFor(runtime, run.workflow),
      status: run.status,
      error: run.error,
      startedAt: run.started_at,
      durationMs: run.duration_ms,
    }));

  return {
    days,
    summary: {
      totalWorkflows: workflows.length,
      activeWorkflows,
      pausedWorkflows: workflows.length - activeWorkflows,
      runs:
        totals.succeeded +
        totals.failed +
        totals.exited +
        totals.timedOut +
        totals.cancelled,
      succeeded: totals.succeeded,
      failed: totals.failed,
      exited: totals.exited,
      timedOut: totals.timedOut,
      successRate:
        failureDenominator > 0
          ? Math.round((totals.succeeded / failureDenominator) * 1000) / 10
          : 100,
      running: stats.running,
      queued: stats.queued,
      suspended: stats.suspended,
      dbSizeBytes: store.dbSizeBytes(),
    },
    daily,
    unhealthy,
    upcomingCrons: upcoming.slice(0, 8),
    recentFailures,
  };
}

export interface RunDetailPayload {
  run: RunRecord;
  steps: Array<Omit<StepRecord, "data"> & { data: unknown }>;
  logs: RunLog[];
  exports: Record<string, unknown>;
  parentRun: {
    id: string;
    workflow: string;
    displayName: string | null;
    status: string;
    startedAt: string;
  } | null;
  childRuns: Array<{
    id: string;
    workflow: string;
    displayName: string | null;
    status: string;
    startedAt: string;
    durationMs: number | null;
  }>;
}

function parseMaybe(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Run detail with parsed step data and parent/child links. */
export function runDetail(store: Store, id: string): RunDetailPayload | undefined {
  const detail = store.getRun(id);
  if (!detail) return undefined;
  const displayNameFor = (workflow: string): string | null =>
    store.getWorkflowMeta(workflow)?.displayName ?? null;
  const parentId = detail.run.parent_run_id ?? null;
  const parentDetail = parentId ? store.getRun(parentId) : undefined;
  const parentRun = parentDetail
    ? {
        id: parentDetail.run.id,
        workflow: parentDetail.run.workflow,
        displayName: displayNameFor(parentDetail.run.workflow),
        status: parentDetail.run.status,
        startedAt: parentDetail.run.started_at,
      }
    : null;
  const childRuns = store.listChildRuns(id).map((child) => ({
    id: child.id,
    workflow: child.workflow,
    displayName: displayNameFor(child.workflow),
    status: child.status,
    startedAt: child.started_at,
    durationMs: child.duration_ms,
  }));
  // Rebuild the step-name exports map from persisted step outputs, then layer
  // any workflow-level custom exports on top (covers quoted overrides too).
  const exports: Record<string, unknown> = {};
  for (const step of detail.steps) {
    if (step.status === "succeeded") exports[step.step] = parseMaybe(step.data);
  }
  if (detail.customExports) Object.assign(exports, detail.customExports);
  return {
    run: detail.run,
    steps: detail.steps.map((step) => ({ ...step, data: parseMaybe(step.data) })),
    logs: detail.logs,
    exports,
    parentRun,
    childRuns,
  };
}
