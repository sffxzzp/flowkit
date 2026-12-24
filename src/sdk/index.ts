import type { StepContext, Trigger, Workflow, WorkflowConfig, WorkflowStepDef } from "./types.ts";

export function defineWorkflow(config: WorkflowConfig): Workflow {
  if (!config.name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(config.name)) {
    throw new Error(
      `invalid workflow name ${JSON.stringify(config.name)}: use letters, digits, dashes or underscores`
    );
  }
  if (typeof config.run !== "function" && !Array.isArray(config.steps)) {
    throw new Error(`workflow "${config.name}": run() or steps[] is required`);
  }
  if (!Array.isArray(config.triggers) || config.triggers.length === 0) {
    config.triggers = [{ type: "manual" }];
  }
  const seen = new Set<string>();
  for (const trigger of config.triggers) {
    const key = triggerKey(trigger);
    if (seen.has(key)) {
      throw new Error(`workflow "${config.name}": duplicate trigger ${key}`);
    }
    seen.add(key);
  }

  if (Array.isArray(config.steps)) {
    const names = new Set<string>();
    for (const step of config.steps) {
      if (!step.name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(step.name)) {
        throw new Error(
          `workflow "${config.name}": invalid step name ${JSON.stringify(step.name)}`
        );
      }
      if (names.has(step.name)) {
        throw new Error(`workflow "${config.name}": duplicate step "${step.name}"`);
      }
      names.add(step.name);
      if (step.kind === "delay") {
        if (typeof step.delayMs !== "number" || !Number.isFinite(step.delayMs) || step.delayMs < 0) {
          throw new Error(`workflow "${config.name}": delay step "${step.name}" needs delayMs >= 0`);
        }
      } else if (step.kind === "http") {
        if (!step.code) {
          throw new Error(`workflow "${config.name}": http step "${step.name}" needs config`);
        }
      } else if (step.kind === "filter") {
        if (typeof step.condition !== "string" || !step.condition.trim()) {
          throw new Error(`workflow "${config.name}": filter step "${step.name}" needs condition`);
        }
      } else {
        if (!step.language) {
          throw new Error(`workflow "${config.name}": step "${step.name}" needs language`);
        }
        if (!step.code && !step.file) {
          throw new Error(`workflow "${config.name}": step "${step.name}" needs code or file`);
        }
      }
    }
  }

  const run = config.run ?? stepsRunner(config.steps ?? []);
  return {
    ...config,
    run,
    declarative: Array.isArray(config.steps),
    declaredSteps: config.steps ? [...config.steps] : undefined,
  };
}

/** The body a declarative workflow gets: run every step in order. */
function stepsRunner(steps: WorkflowStepDef[]) {
  return async ({ step }: StepContext): Promise<void> => {
    for (const def of steps) {
      if (def.kind === "delay") {
        await step.delay(def.name, def.delayMs ?? 0, { condition: def.condition });
      } else if (def.kind === "http") {
        await step.http(def.name, def.code ?? "", {
          retries: def.retries,
          timeoutMs: def.timeoutMs,
          condition: def.condition,
          continueOnError: def.continueOnError,
        });
      } else if (def.kind === "filter") {
        await step.filter(def.name, def.condition ?? "");
      } else {
        await step.code({ ...def, language: def.language ?? "node" });
      }
    }
  };
}

function triggerKey(trigger: Trigger): string {
  switch (trigger.type) {
    case "webhook":
      return `webhook:${trigger.method ?? "ANY"} ${trigger.path}`;
    case "cron":
      return `cron:${trigger.schedule}`;
    case "manual":
      return "manual";
    case "poll":
      return `poll:${trigger.url}`;
    case "event":
      return `event:${trigger.name}`;
  }
}

export type {
  CodeLanguage,
  CodeStepOptions,
  CronTrigger,
  Dollar,
  Event,
  EventTrigger,
  EventType,
  HttpResponse,
  KVStore,
  ManualTrigger,
  PollFormat,
  PollTrigger,
  StepApi,
  StepContext,
  StepOptions,
  Trigger,
  WebhookTrigger,
  Workflow,
  WorkflowConfig,
  WorkflowStepDef,
  WorkflowStepKind,
} from "./types.ts";
