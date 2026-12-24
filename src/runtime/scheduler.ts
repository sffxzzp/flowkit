import { createHash } from "node:crypto";
import { Cron } from "croner";
import type { Event, PollTrigger, Workflow } from "../sdk/types.ts";
import { dispatch, newEventId } from "./dispatch.ts";
import { logStructured } from "./log.ts";
import {
  extractTextContent,
  hashText,
  parsePollResponse,
  type ParsedPollItem,
} from "./poll-parse.ts";
import type { Store } from "./store.ts";

export interface SchedulerOptions {
  store: Store;
  workflows: Workflow[];
  emit?: (name: string, payload: unknown, meta?: { parentRunId?: string }) => string[];
  log?: (message: string) => void;
}

export interface SchedulerHandle {
  stop: () => void;
  reload: (workflows: Workflow[]) => void;
}

const POLL_STATE_NAMESPACE = "_sources";

/** Future fire times for the builder's cron preview. Throws on bad input. */
export function cronNextRuns(schedule: string, timezone?: string, count = 5): Date[] {
  const calculator = new Cron(schedule, { paused: true, timezone });
  try {
    return calculator.nextRuns(Math.max(1, Math.min(20, count)));
  } finally {
    calculator.stop();
  }
}

function cronStateHash(schedule: string, timezone?: string): string {
  return createHash("sha1").update(`${schedule}|${timezone ?? ""}`).digest("hex").slice(0, 12);
}

function cronStateKey(workflow: string, schedule: string, timezone?: string): string {
  return `_cron:${workflow}:${cronStateHash(schedule, timezone)}`;
}

function legacyCronStateKey(workflow: string, schedule: string, timezone?: string): string {
  return `_cron:production:${workflow}:${cronStateHash(schedule, timezone)}`;
}

/**
 * Runs cron triggers, HTTP poll sources and due suspensions. Paused workflows
 * are skipped for cron, poll and event triggers; manual runs and due
 * suspensions continue to work so paused workflows can still be debugged.
 */
export function startScheduler(options: SchedulerOptions): SchedulerHandle {
  const log = options.log ?? ((message: string) => console.log(message));
  const dropped = (workflow: Workflow, event: string): void => {
    logStructured("queue full, event dropped", {
      level: "warn",
      workflow: workflow.name,
      event,
    });
  };
  let workflows = options.workflows;
  const jobs: Cron[] = [];
  const triggerTimers: NodeJS.Timeout[] = [];
  const pollInFlight = new Set<string>();
  const pollLastRun = new Map<string, number>();
  const resuming = new Set<string>();
  let stopped = false;

  function stopJobs(): void {
    for (const job of jobs.splice(0)) job.stop();
    for (const timer of triggerTimers.splice(0)) clearInterval(timer);
  }

  function build(): void {
    stopJobs();
    const activePolls = new Set<string>();
    for (const workflow of workflows) {
      if (workflow.enabled === false) continue;
      for (const trigger of workflow.triggers) {
        if (trigger.type === "cron") {
          let job: Cron | undefined;
          try {
            const stateKey = cronStateKey(workflow.name, trigger.schedule, trigger.timezone);
            const fire = (payload: Record<string, unknown>): void => {
              const event: Event = {
                id: newEventId(),
                type: "cron",
                at: new Date().toISOString(),
                payload,
                headers: {},
                query: {},
              };
              const run = dispatch(options.store, workflow, event, {
                emit: options.emit,
              });
              if (!run) {
                dropped(workflow, "cron");
                return;
              }
              options.store.setSetting(stateKey, new Date().toISOString());
              logStructured(`started ${run.runId}`, {
                workflow: workflow.name,
                runId: run.runId,
                event: "cron",
              });
              run.done
                .then((result) =>
                  logStructured(`${result.id} ${result.status} (${result.durationMs}ms)`, {
                    workflow: workflow.name,
                    runId: result.id,
                    event: "cron",
                  })
                )
                .catch((err: unknown) =>
                  logStructured(String(err), {
                    level: "error",
                    workflow: workflow.name,
                    event: "cron",
                  })
                );
            };

            job = new Cron(
              trigger.schedule,
              { timezone: trigger.timezone, protect: true },
              () => fire({ schedule: trigger.schedule })
            );

            if (trigger.catchUp) {
              // Fall back to the legacy production-scoped key once so old catch-up
              // state survives the single-environment upgrade.
              const last =
                options.store.getSetting(stateKey) ??
                options.store.getSetting(
                  legacyCronStateKey(workflow.name, trigger.schedule, trigger.timezone)
                );
              const lastAt = last ? Date.parse(last) : NaN;
              if (Number.isFinite(lastAt)) {
                const calculator = new Cron(trigger.schedule, {
                  paused: true,
                  timezone: trigger.timezone,
                });
                const missed = calculator.nextRun(new Date(lastAt));
                calculator.stop();
                if (missed && missed.getTime() <= Date.now() + 50) {
                  logStructured(`missed ${missed.toISOString()}, catching up once`, {
                    level: "warn",
                    workflow: workflow.name,
                    event: "cron",
                  });
                  fire({
                    schedule: trigger.schedule,
                    catchUp: true,
                    missedSince: last,
                  });
                }
              }
            }

            jobs.push(job);
            const next = job.nextRun();
            logStructured(
              `"${trigger.schedule}"${trigger.timezone ? ` (${trigger.timezone})` : ""}, next ${
                next ? next.toISOString() : "never"
              }`,
              { workflow: workflow.name, event: "cron" }
            );
          } catch (err) {
            job?.stop();
            logStructured(
              `invalid cron trigger: ${err instanceof Error ? err.message : String(err)}`,
              { level: "error", workflow: workflow.name, event: "cron" }
            );
            continue;
          }
        } else if (trigger.type === "poll") {
          const interval = Math.max(10, trigger.interval || 60) * 1000;
          const key = pollKey(workflow, trigger);
          activePolls.add(key);
          const runPoll = (): void => {
            pollLastRun.set(key, Date.now());
            void pollOnce(workflow, trigger).catch((err: unknown) =>
              log(`[poll] ${workflow.name}: ${err instanceof Error ? err.message : String(err)}`)
            );
          };
          const last = pollLastRun.get(key);
          const now = Date.now();
          if (last === undefined || now - last >= interval) {
            pollLastRun.set(key, now);
            void pollOnce(workflow, trigger).catch(() => undefined);
            const timer = setInterval(runPoll, interval);
            timer.unref?.();
            triggerTimers.push(timer);
          } else {
            // reload() must not re-poll immediately: wait out the remainder.
            const remaining = Math.max(0, interval - (now - last));
            const kickoff = setTimeout(() => {
              if (stopped) return;
              runPoll();
              const timer = setInterval(runPoll, interval);
              timer.unref?.();
              triggerTimers.push(timer);
            }, remaining);
            kickoff.unref?.();
            triggerTimers.push(kickoff);
          }
          log(
            `[poll] ${workflow.name}: ${trigger.method ?? "GET"} ${trigger.url} every ${interval / 1000}s`
          );
        }
      }
    }
    for (const key of [...pollLastRun.keys()]) {
      if (!activePolls.has(key)) pollLastRun.delete(key);
    }
  }

  async function pollOnce(workflow: Workflow, trigger: PollTrigger): Promise<void> {
    if (stopped || workflow.enabled === false) return;
    const key = pollKey(workflow, trigger);
    if (pollInFlight.has(key)) return;
    pollInFlight.add(key);
    try {
      const url = trigger.url;
      if (!/^https?:\/\//.test(url)) {
        log(`[poll] ${workflow.name}: invalid url ${url}`);
        return;
      }
      const format = trigger.format ?? "json";
      const accept =
        format === "rss"
          ? "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8"
          : format === "text"
            ? "text/plain, text/html;q=0.9, */*;q=0.8"
            : "application/json";
      const response = await fetch(url, {
        method: trigger.method ?? "GET",
        headers: { accept, ...(trigger.headers ?? {}) },
        body: trigger.body === undefined ? undefined : JSON.stringify(trigger.body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        log(`[poll] ${workflow.name}: ${url} returned ${response.status}`);
        return;
      }
      const text = await response.text();
      const state =
        (options.store.getKV(POLL_STATE_NAMESPACE, key) as
          | { primed?: boolean; seen?: string[]; hash?: string }
          | undefined) ?? {};

      if (format === "text") {
        let content: string;
        try {
          content = extractTextContent(text, trigger.path);
        } catch (err) {
          log(
            `[poll] ${workflow.name}: invalid extract regex: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          return;
        }
        const hash = hashText(content);
        if (!state.primed) {
          options.store.setKV(POLL_STATE_NAMESPACE, key, { primed: true, hash });
          log(`[poll] ${workflow.name}: primed text snapshot`);
          return;
        }
        if (state.hash === hash) return;
        const previousHash = state.hash ?? null;
        options.store.setKV(POLL_STATE_NAMESPACE, key, { primed: true, hash });
        const changedAt = new Date().toISOString();
        const event: Event = {
          id: newEventId(),
          type: "poll",
          at: changedAt,
          payload: { url, hash, previousHash, content, changedAt },
          headers: {},
          query: {},
          name: trigger.name,
        };
        const run = dispatch(options.store, workflow, event, { emit: options.emit });
        if (!run) {
          dropped(workflow, "poll");
          return;
        }
        logStructured(`text changed → ${run.runId}`, {
          workflow: workflow.name,
          runId: run.runId,
          event: "poll",
        });
        return;
      }

      let items: ParsedPollItem[];
      try {
        items = parsePollResponse(format, text, trigger);
      } catch (err) {
        log(
          `[poll] ${workflow.name}: invalid ${format} response: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return;
      }
      const ids = items.map((item) => item.id);
      const seen = new Set<string>(state.seen ?? []);
      const fresh = items.filter((item) => !seen.has(item.id));

      if (!state.primed) {
        options.store.setKV(POLL_STATE_NAMESPACE, key, {
          primed: true,
          seen: ids.slice(-1000),
        });
        log(`[poll] ${workflow.name}: primed with ${ids.length} existing item(s)`);
        return;
      }

      for (const id of ids) seen.add(id);
      options.store.setKV(POLL_STATE_NAMESPACE, key, {
        primed: true,
        seen: [...seen].slice(-1000),
      });

      const capped = fresh.slice(0, 50);
      if (fresh.length > capped.length) {
        log(`[poll] ${workflow.name}: ${fresh.length - capped.length} item(s) over the 50/run cap`);
      }
      for (const item of capped) {
        const event: Event = {
          id: newEventId(),
          type: "poll",
          at: new Date().toISOString(),
          payload: item.value,
          headers: {},
          query: {},
          name: trigger.name,
        };
        const run = dispatch(options.store, workflow, event, {
          emit: options.emit,
        });
        if (!run) {
          dropped(workflow, "poll");
          return;
        }
        logStructured(`new item → ${run.runId}`, {
          workflow: workflow.name,
          runId: run.runId,
          event: "poll",
        });
      }
    } finally {
      pollInFlight.delete(key);
    }
  }

  function resumeDue(): void {
    if (stopped) return;
    for (const suspension of options.store.dueSuspensions()) {
      if (resuming.has(suspension.runId)) continue;
      if (options.store.getRunStatus(suspension.runId) !== "suspended") continue;
      const workflow = workflows.find((candidate) => candidate.name === suspension.workflow);
      if (!workflow) continue;
      const detail = options.store.getRun(suspension.runId);
      if (!detail) continue;
      let event: Event;
      try {
        event = JSON.parse(detail.run.event ?? "null") as Event;
      } catch {
        continue;
      }
      if (!event) continue;
      resuming.add(suspension.runId);
      const run = dispatch(options.store, workflow, event, {
        runId: suspension.runId,
        resume: true,
        emit: options.emit,
      });
      if (!run) {
        resuming.delete(suspension.runId);
        continue;
      }
      void run.done.catch(() => undefined).finally(() => resuming.delete(suspension.runId));
      log(`[resume] ${suspension.runId} (${workflow.name}) after delay`);
    }
  }

  build();
  // Kept independent of triggerTimers so reload() never stops suspension recovery.
  const resumeTimer = setInterval(resumeDue, 2_000);
  resumeTimer.unref?.();

  return {
    stop() {
      stopped = true;
      clearInterval(resumeTimer);
      stopJobs();
    },
    reload(next: Workflow[]) {
      workflows = next;
      if (!stopped) build();
    },
  };
}

function pollKey(workflow: Workflow, trigger: PollTrigger): string {
  const format = trigger.format && trigger.format !== "json" ? `|${trigger.format}` : "";
  const hash = createHash("sha1")
    .update(
      `${workflow.name}|${trigger.url}|${trigger.method ?? "GET"}|${trigger.path ?? ""}${format}`
    )
    .digest("hex")
    .slice(0, 16);
  return `poll:${workflow.name}:${hash}`;
}
