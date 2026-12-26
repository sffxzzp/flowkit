import type { Trigger, WorkflowStepDef } from "../sdk/types.ts";

export interface PipedreamImportWorkflow {
  name: string;
  displayName: string | null;
  category: string | null;
  description: string | null;
  triggers: Trigger[];
  steps: WorkflowStepDef[];
  timeoutMs: number | null;
  retries: number | null;
  syncResponse: boolean | null;
  muteAlerts?: boolean;
  enabled: boolean;
}

export interface PipedreamImportResult {
  workflow: PipedreamImportWorkflow;
  warnings: string[];
}

const PIPEDREAM_TRIGGER_TYPES = new Set(["http", "timer", "schedule", "source", "email", "form"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Detect whether a parsed JSON object is a Pipedream workflow export
 * (e.g. `workflow.json/2026.01` from Pipedream's Export Workflows ZIP)
 * rather than a native flowkit workflow definition.
 */
export function isPipedreamWorkflow(input: unknown): boolean {
  const obj = asRecord(input);
  if (!obj) return false;
  if (obj.format === "flowkit-bundle") return false;

  const schema = asString(obj.schema).toLowerCase();
  if (schema.startsWith("workflow.json/") || schema.startsWith("workflow/")) return true;

  if (Array.isArray(obj.triggers)) {
    for (const raw of obj.triggers) {
      const trig = asRecord(raw);
      const type = asString(trig?.type).toLowerCase();
      if (type && PIPEDREAM_TRIGGER_TYPES.has(type)) return true;
    }
  }

  if (Array.isArray(obj.steps)) {
    for (const raw of obj.steps) {
      const step = asRecord(raw);
      if (!step) continue;
      if (
        typeof step.runtime === "string" ||
        typeof step.lang === "string" ||
        typeof step.namespace === "string" ||
        typeof step.component === "string" ||
        typeof step.component_key === "string" ||
        asRecord(step.uses) !== null ||
        (step.props && typeof step.props === "object")
      ) {
        return true;
      }
      const stepType = asString(step.type).toLowerCase();
      if (
        stepType === "action" ||
        stepType === "code_step" ||
        stepType === "codecell" ||
        stepType === "component"
      ) {
        return true;
      }
    }
  }

  return false;
}

function slugifyWorkflowName(raw: string, fallback = "pipedream-workflow"): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (cleaned && /^[a-z0-9]/.test(cleaned)) return cleaned;
  return fallback;
}

function sanitizeStepName(raw: string, used: Set<string>, index: number): string {
  let base = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 48);
  if (!base) base = `step_${index + 1}`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

function mapLanguage(raw: string): "node" | "python" | "bash" | "go" | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (
    value === "node" ||
    value.startsWith("nodejs") ||
    value === "javascript" ||
    value === "js" ||
    value === "typescript" ||
    value === "ts"
  ) {
    return "node";
  }
  if (value === "python" || value.startsWith("python") || value === "py") return "python";
  if (value === "bash" || value === "sh" || value === "shell") return "bash";
  if (value === "go" || value.startsWith("golang")) return "go";
  return null;
}

function intervalSecondsToCron(seconds: number): { schedule: string; exact: boolean } {
  if (!Number.isFinite(seconds) || seconds <= 0) return { schedule: "0 * * * *", exact: false };
  const s = Math.round(seconds);
  if (s === 60) return { schedule: "* * * * *", exact: true };
  if (s < 3600 && s % 60 === 0) {
    const mins = s / 60;
    if (60 % mins === 0) return { schedule: `*/${mins} * * * *`, exact: true };
  }
  if (s === 3600) return { schedule: "0 * * * *", exact: true };
  if (s < 86400 && s % 3600 === 0) {
    const hours = s / 3600;
    if (24 % hours === 0) return { schedule: `0 */${hours} * * *`, exact: true };
  }
  if (s === 86400) return { schedule: "0 0 * * *", exact: true };
  return { schedule: "0 * * * *", exact: false };
}

function collectRedactedProps(obj: unknown, prefix = "", out: string[] = []): string[] {
  if (obj === "<redacted>") {
    if (prefix) out.push(prefix);
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => collectRedactedProps(item, `${prefix}[${idx}]`, out));
    return out;
  }
  const rec = asRecord(obj);
  if (rec) {
    for (const [key, value] of Object.entries(rec)) {
      collectRedactedProps(value, prefix ? `${prefix}.${key}` : key, out);
    }
  }
  return out;
}

function convertTriggers(
  rawTriggers: unknown,
  workflowSlug: string,
  warnings: string[]
): { triggers: Trigger[]; syncResponse: boolean | null } {
  const list = Array.isArray(rawTriggers) ? rawTriggers : [];
  const triggers: Trigger[] = [];
  let syncResponse: boolean | null = null;
  let webhookCount = 0;

  for (const raw of list) {
    const trig = asRecord(raw);
    if (!trig) continue;
    const type = asString(trig.type).toLowerCase();
    const props = asRecord(trig.props) ?? asRecord(trig.config) ?? {};
    const redacted = collectRedactedProps(props);
    if (redacted.length > 0) {
      warnings.push(`trigger (${type || "unknown"}): redacted props must be re-entered: ${redacted.join(", ")}`);
    }

    if (type === "http" || type === "webhook") {
      webhookCount += 1;
      const rawMethod = asString(trig.method ?? props.method).toUpperCase();
      const method = (["GET", "POST", "PUT", "PATCH", "DELETE"].includes(rawMethod)
        ? rawMethod
        : undefined) as "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | undefined;
      const path =
        webhookCount === 1 ? `/hooks/${workflowSlug}` : `/hooks/${workflowSlug}-${webhookCount}`;
      triggers.push({ type: "webhook", path, ...(method ? { method } : {}) });
      const respType = asString(trig.response_type ?? props.response_type ?? props.httpInterface).toLowerCase();
      if (respType === "custom" || trig.custom_response === true || props.custom_response === true) {
        syncResponse = true;
      }
      continue;
    }

    if (type === "timer" || type === "schedule" || type === "cron") {
      const cronExpr = asString(trig.cron ?? props.cron ?? trig.schedule ?? props.schedule);
      const timezone = asString(trig.timezone ?? props.timezone) || undefined;
      if (cronExpr) {
        const fields = cronExpr.split(/\s+/).filter(Boolean);
        if (fields.length === 5 || fields.length === 6) {
          triggers.push({
            type: "cron",
            schedule: fields.length === 6 ? fields.slice(1).join(" ") : cronExpr,
            ...(timezone ? { timezone } : {}),
          });
          if (fields.length === 6) {
            warnings.push(`trigger (cron): converted 6-field cron "${cronExpr}" to 5-field schedule`);
          }
          continue;
        }
      }
      const intervalSec = Number(trig.interval_seconds ?? props.interval_seconds ?? props.intervalSeconds);
      if (Number.isFinite(intervalSec) && intervalSec > 0) {
        const mapped = intervalSecondsToCron(intervalSec);
        triggers.push({ type: "cron", schedule: mapped.schedule, ...(timezone ? { timezone } : {}) });
        if (!mapped.exact) {
          warnings.push(
            `trigger (timer): interval ${intervalSec}s approximated as "${mapped.schedule}" — adjust in Builder`
          );
        }
        continue;
      }
      triggers.push({ type: "cron", schedule: "0 * * * *", ...(timezone ? { timezone } : {}) });
      warnings.push("trigger (timer): schedule could not be parsed; defaulted to hourly (0 * * * *)");
      continue;
    }

    if (type === "source") {
      const key = asString(trig.component ?? trig.component_key ?? trig.key ?? props.key).toLowerCase();
      const feedUrl = asString(props.url ?? props.feedUrl ?? props.feed_url);
      if (key.includes("rss") && /^https?:\/\//i.test(feedUrl)) {
        triggers.push({
          type: "poll",
          url: feedUrl,
          interval: 300,
          format: "rss",
        });
        continue;
      }
      warnings.push(
        `trigger (${key || "source"}): Pipedream app source trigger is not supported — converted to manual trigger`
      );
      continue;
    }

    if (type === "manual") {
      triggers.push({ type: "manual" });
      continue;
    }

    warnings.push(`trigger (${type || "unknown"}): unsupported trigger type — converted to manual trigger`);
  }

  if (triggers.length === 0) {
    triggers.push({ type: "manual" });
  }
  return { triggers, syncResponse };
}

function buildPlaceholderStep(
  name: string,
  component: string,
  props: Record<string, unknown>
): WorkflowStepDef {
  const safeProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (v === "<redacted>") safeProps[k] = "<redacted — set in Secrets>";
    else safeProps[k] = v;
  }
  const propSummary =
    Object.keys(safeProps).length > 0
      ? JSON.stringify(safeProps, null, 2)
          .split("\n")
          .slice(0, 24)
          .map((line) => `//   ${line}`)
          .join("\n")
      : "//   (none)";
  const code = [
    `// TODO: Replace Pipedream action "${component || "unknown"}"`,
    "// Original configured props:",
    propSummary,
    "export default defineComponent({",
    "  async run({ steps, $ }) {",
    `    throw new Error(${JSON.stringify(`TODO: implement migrated Pipedream action "${component || name}"`)});`,
    "  },",
    "});",
  ].join("\n");
  return { name, kind: "code", language: "node", code };
}

function tryConvertHttpAction(
  name: string,
  props: Record<string, unknown>,
  warnings: string[]
): WorkflowStepDef | null {
  const reqObj = asRecord(props.httpRequest) ?? props;
  const url = asString(reqObj.url);
  if (!url) return null;
  const method = (asString(reqObj.method) || "GET").toUpperCase();
  const headers: Record<string, string> = {};
  const rawHeaders = reqObj.headers;
  if (Array.isArray(rawHeaders)) {
    for (const entry of rawHeaders) {
      const rec = asRecord(entry);
      if (rec?.disabled === true) continue;
      const k = asString(rec?.name ?? rec?.key);
      if (k) headers[k] = String(rec?.value ?? "").trim();
    }
  } else if (asRecord(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
      if (k.trim()) headers[k.trim()] = String(v ?? "").trim();
    }
  }
  const query: Record<string, string> = {};
  const rawParams = reqObj.params ?? reqObj.query;
  if (Array.isArray(rawParams)) {
    for (const entry of rawParams) {
      const rec = asRecord(entry);
      if (rec?.disabled === true) continue;
      const k = asString(rec?.name ?? rec?.key);
      if (k) query[k] = String(rec?.value ?? "");
    }
  } else if (asRecord(rawParams)) {
    for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
      if (k.trim()) query[k.trim()] = String(v ?? "");
    }
  }
  let body = "";
  const rawBody = reqObj.body;
  if (typeof rawBody === "string") {
    body = rawBody;
  } else if (asRecord(rawBody)) {
    const rec = asRecord(rawBody)!;
    const contentType = asString(rec.contentType).toLowerCase();
    if (contentType === "none") {
      body = "";
    } else if (typeof rec.raw === "string") {
      body = rec.raw;
    } else if (typeof rec.content === "string") {
      body = rec.content;
    } else if (Array.isArray(rec.fields)) {
      const fields: Record<string, string> = {};
      for (const entry of rec.fields) {
        const f = asRecord(entry);
        if (f?.disabled === true) continue;
        const k = asString(f?.name ?? f?.key);
        if (k) fields[k] = String(f?.value ?? "");
      }
      body = Object.keys(fields).length > 0 ? JSON.stringify(fields, null, 2) : "";
    } else if (Object.keys(rec).length > 0) {
      body = JSON.stringify(rec, null, 2);
    }
  }
  if (reqObj.auth === "<redacted>" || props.auth === "<redacted>") {
    warnings.push(`step "${name}": HTTP auth was redacted in export — add Authorization header via {{secrets.*}}`);
  }
  return {
    name,
    kind: "http",
    code: JSON.stringify({ method, url, headers, query, body }, null, 2),
  };
}

function tryConvertDelayAction(name: string, props: Record<string, unknown>): WorkflowStepDef | null {
  const duration = Number(props.duration ?? props.delayMs ?? props.ms);
  if (!Number.isFinite(duration) || duration < 0) return null;
  const unit = asString(props.unit).toLowerCase();
  let delayMs = duration;
  if (unit === "seconds" || unit === "second" || unit === "s") delayMs = duration * 1000;
  else if (unit === "minutes" || unit === "minute" || unit === "m") delayMs = duration * 60_000;
  else if (unit === "hours" || unit === "hour" || unit === "h") delayMs = duration * 3_600_000;
  return { name, kind: "delay", delayMs: Math.round(delayMs) };
}

/**
 * Convert a Pipedream exported workflow JSON into a flowkit declarative workflow
 * plus a list of migration warnings (unsupported OAuth actions, redacted props, etc.).
 */
export function convertPipedreamWorkflow(
  raw: Record<string, unknown>,
  options: { existingNames?: Set<string>; filename?: string } = {}
): PipedreamImportResult {
  const warnings: string[] = [];
  const rawName =
    asString(raw.name) ||
    asString(options.filename?.replace(/\.json$/i, "")) ||
    "pipedream-workflow";
  let slug = slugifyWorkflowName(rawName);
  if (options.existingNames) {
    let candidate = slug;
    let suffix = 2;
    while (options.existingNames.has(candidate)) {
      candidate = `${slug}-${suffix++}`;
    }
    slug = candidate;
  }
  const displayName = rawName !== slug ? rawName : null;
  const description = asString(raw.description) || null;

  const { triggers, syncResponse } = convertTriggers(raw.triggers, slug, warnings);

  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const usedStepNames = new Set<string>();
  const steps: WorkflowStepDef[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const step = asRecord(rawSteps[i]);
    if (!step) continue;
    const stepName = sanitizeStepName(
      asString(step.namespace) || asString(step.name) || `step_${i + 1}`,
      usedStepNames,
      i
    );
    const props = asRecord(step.props) ?? asRecord(step.config) ?? {};
    const uses = asRecord(step.uses);
    const component = asString(
      step.component_key ??
        uses?.key ??
        (typeof step.component === "string" ? step.component : "") ??
        step.key
    );
    const stepType = asString(step.type).toLowerCase();
    const runtimeStr = asString(step.lang ?? step.runtime ?? step.language);
    const code =
      typeof step.code === "string"
        ? step.code
        : typeof uses?.code === "string"
          ? uses.code
          : "";

    const redacted = collectRedactedProps(props);

    const warnOtherRedacted = (ignore?: Set<string>): void => {
      const remaining = ignore ? redacted.filter((p) => !ignore.has(p)) : redacted;
      if (remaining.length > 0) {
        warnings.push(
          `step "${stepName}": redacted props must be re-entered via Secrets: ${remaining.join(", ")}`
        );
      }
    };

    // 1. Code steps (Node, Python, Bash, Go)
    const lang = mapLanguage(runtimeStr) ?? (code ? mapLanguage(stepType) ?? "node" : null);
    if (code && lang) {
      warnOtherRedacted();
      steps.push({ name: stepName, kind: "code", language: lang, code });
      continue;
    }

    // 2. Built-in HTTP Request action
    if (
      stepType === "http" ||
      component.toLowerCase().includes("http-custom-request") ||
      component.toLowerCase().includes("http-send-request") ||
      component.toLowerCase() === "http"
    ) {
      const httpStep = tryConvertHttpAction(stepName, props, warnings);
      if (httpStep) {
        warnOtherRedacted(new Set(["httpRequest.auth", "auth"]));
        steps.push(httpStep);
        continue;
      }
    }

    // 3. Built-in Delay action
    if (stepType === "delay" || component.toLowerCase().startsWith("delay-")) {
      const delayStep = tryConvertDelayAction(stepName, props);
      if (delayStep) {
        warnOtherRedacted();
        steps.push(delayStep);
        continue;
      }
    }

    // 4. Built-in Filter action
    if (stepType === "filter" || component.toLowerCase().startsWith("filter-")) {
      warnOtherRedacted();
      const expr = asString(props.condition ?? step.condition);
      steps.push({
        name: stepName,
        kind: "filter",
        condition: expr || "true",
      });
      if (!expr) {
        warnings.push(`step "${stepName}" (${component || "filter"}): verify filter expression in Builder`);
      }
      continue;
    }

    // 5. Unsupported Pipedream OAuth / prebuilt app action -> placeholder
    warnOtherRedacted();
    steps.push(buildPlaceholderStep(stepName, component || stepType || "action", props));
    warnings.push(
      `step "${stepName}" (${component || stepType || "action"}): unsupported Pipedream app action — replaced with a placeholder step`
    );
  }

  if (steps.length === 0) {
    steps.push({
      name: "step_1",
      kind: "code",
      language: "node",
      code: "export default defineComponent({\n  async run({ steps }) {\n    return { event: steps.trigger.event };\n  },\n});",
    });
    warnings.push("workflow had no convertible steps; added a starter step");
  }

  if (raw.deployments && typeof raw.deployments === "object" && Object.keys(raw.deployments as object).length > 0) {
    warnings.push("workflow uses control-flow branches (deployments); review branch logic and flatten with Filter steps");
  }

  const settings = asRecord(raw.settings) ?? {};
  const rawTimeout = Number(settings.timeout_ms ?? settings.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.round(rawTimeout) : null;
  const retries = settings.auto_retry === true ? 2 : null;
  const muteAlerts = settings.error_notification === false ? true : undefined;
  const inactive = raw.inactive === true || raw.active === false;

  return {
    workflow: {
      name: slug,
      displayName,
      category: "Pipedream",
      description,
      triggers,
      steps,
      timeoutMs,
      retries,
      syncResponse,
      ...(muteAlerts !== undefined ? { muteAlerts } : {}),
      // Pause imported workflows when inactive or when manual follow-up is needed.
      enabled: !inactive && warnings.length === 0,
    },
    warnings,
  };
}
