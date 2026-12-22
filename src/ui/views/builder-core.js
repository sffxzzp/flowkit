/* Shared Builder state, constants, drafts, payload and formatting helpers. */

import { state, clearDrafts, getDraft, setDraft as setApiDraft, deleteDraft as deleteApiDraft } from "../lib/api.js";
import { fmtDuration, h } from "../lib/dom.js";
import { fmtTime, getLang, statusLabel, t } from "../lib/i18n.js";

/* ---------------------------------------------------------------- constants */

const STEP_TEMPLATES = {
  node: `export default defineComponent({
  async run({ steps, $ }) {
    $.export("ok", true);
    return { hello: "world" };
  },
});
`,
  python: `def handler(pd: "pipedream"):
    pd.export("ok", True)
    return {"hello": "world"}
`,
  bash: `echo "hello from bash"
echo "ok:json=true" >> "$PIPEDREAM_EXPORTS"
`,
  go: `package main

import "github.com/PipedreamHQ/pipedream-go"

func main() {
\tpd.Export("ok", true)
}
`,
};

const LANG_OPTIONS = [
  { value: "node", key: "steps.node" },
  { value: "python", key: "steps.python" },
  { value: "bash", key: "steps.bash" },
  { value: "go", key: "steps.go" },
];

const DELAY_PRESETS = [
  { ms: 5000, key: "builder.delayPreset5s" },
  { ms: 30_000, key: "builder.delayPreset30s" },
  { ms: 60_000, key: "builder.delayPreset1m" },
  { ms: 300_000, key: "builder.delayPreset5m" },
  { ms: 3_600_000, key: "builder.delayPreset1h" },
];

const TRIGGER_TYPES = ["manual", "webhook", "cron", "poll", "event"];
const HTTP_METHODS = ["ANY", "GET", "POST", "PUT", "PATCH", "DELETE"];
const TERMINAL = new Set(["succeeded", "failed", "timed_out", "cancelled", "exited"]);
const STATUS_TONE = {
  succeeded: "green",
  failed: "red",
  running: "blue",
  queued: "blue",
  suspended: "purple",
  timed_out: "amber",
  cancelled: "gray",
  exited: "gray",
  skipped: "gray",
};
const META_FIELD_KEYS = {
  description: "versions.description",
  triggers: "versions.triggers",
  timeoutMs: "versions.timeoutMs",
  retries: "versions.retries",
  concurrency: "versions.concurrency",
  maxQueue: "versions.maxQueue",
  syncResponse: "versions.syncResponse",
  enabled: "versions.enabled",
};

const DEFAULT_TAB = "code";
const DEFAULT_DRAWER_HEIGHT = 240;

/* ------------------------------------------------------------- module state */

const builder = { ui: null };

/* ------------------------------------------------------------------ helpers */

function bi(zh, en) {
  try {
    return getLang() === "zh" ? zh : en;
  } catch {
    return en;
  }
}

function $(selector, root = document) {
  return root ? root.querySelector(selector) : null;
}

function $all(selector, root = document) {
  return root ? [...root.querySelectorAll(selector)] : [];
}

function deepClone(value) {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return value;
  }
}

function workflowName() {
  return builder.ui?.workflow?.name || "";
}

function workflowEnabled(wf = builder.ui?.workflow) {
  return Boolean(wf) && wf.enabled !== false;
}

function activeVersionOf(wf = builder.ui?.workflow) {
  return wf?.activeVersion ?? null;
}

function unsnapshottedOf(wf = builder.ui?.workflow) {
  return Boolean(wf?.unsnapshottedChanges);
}

function isDeclarative(wf = builder.ui?.workflow) {
  return Boolean(wf?.declarative);
}

function isEditable() {
  return isDeclarative(builder.ui?.workflow) && builder.ui?.workflow?.editable !== false;
}

function stepsOf(wf = builder.ui?.workflow) {
  return Array.isArray(wf?.steps) ? wf.steps : [];
}

function currentStep() {
  if (!builder.ui?.workflow) return null;
  return stepsOf().find((step) => step.name === builder.ui.selectedStep) || null;
}

function normalizeStep(step) {
  const kind =
    step.kind === "delay" || step.kind === "http" || step.kind === "filter" ? step.kind : "code";
  return {
    name: step.name,
    kind,
    language: kind === "delay" || kind === "http" || kind === "filter" ? "" : step.language || "node",
    code: kind === "delay" || kind === "filter" ? "" : step.code || "",
    delayMs: kind === "delay" ? Number.isFinite(Number(step.delayMs)) ? Number(step.delayMs) : 0 : null,
    packages: Array.isArray(step.packages) ? step.packages.filter(Boolean).map(String) : [],
    env: step.env && typeof step.env === "object" && !Array.isArray(step.env) ? { ...step.env } : {},
    retries: step.retries == null || step.retries === "" ? "" : String(step.retries),
    timeoutMs: step.timeoutMs == null || step.timeoutMs === "" ? "" : String(step.timeoutMs),
    condition: step.condition || "",
    continueOnError: Boolean(step.continueOnError),
  };
}

function getStepDraft(step) {
  const cached = getDraft(workflowName(), step.name);
  return cached ? normalizeStep({ ...step, ...cached }) : normalizeStep(step);
}

function draftDiffers(draft, step) {
  return JSON.stringify(normalizeStep(draft)) !== JSON.stringify(normalizeStep(step));
}

function persistDraft(stepName, draft, step) {
  const normalized = normalizeStep(draft);
  if (draftDiffers(normalized, step)) {
    setApiDraft(workflowName(), stepName, normalized);
  } else {
    deleteApiDraft(workflowName(), stepName);
  }
  syncDirtyFlag();
}

function clearWorkflowDrafts(name = workflowName()) {
  if (name) clearDrafts(name);
  if (builder.ui) {
    builder.ui.currentDraft = null;
    builder.ui.currentDraftCode = null;
  }
  syncDirtyFlag();
}

function syncDirtyFlag() {
  if (!builder.ui?.workflow) {
    state.dirty = false;
    return false;
  }
  const wf = builder.ui.workflow;
  let dirty = false;
  for (const step of stepsOf(wf)) {
    const cached = getDraft(wf.name, step.name);
    if (cached && draftDiffers(normalizeStep({ ...step, ...cached }), step)) {
      dirty = true;
      break;
    }
  }
  // Remove stale keys for steps that no longer exist.
  const validPrefix = `${wf.name}:`;
  const names = new Set(stepsOf(wf).map((step) => step.name));
  for (const key of [...state.drafts.keys()]) {
    if (!key.startsWith(validPrefix)) continue;
    const stepName = key.slice(validPrefix.length);
    if (!names.has(stepName)) state.drafts.delete(key);
  }
  state.dirty = dirty;
  return dirty;
}

function applyWorkflowView(next) {
  if (!next || typeof next !== "object" || !next.name) return false;
  builder.ui.workflow = next;
  state.workflow = next;
  if (!stepsOf(next).some((step) => step.name === builder.ui.selectedStep)) {
    builder.ui.selectedStep = stepsOf(next)[0]?.name || null;
    builder.ui.currentDraft = null;
    state.selectedStep = builder.ui.selectedStep;
  }
  return true;
}

function isActiveRun(run) {
  return Boolean(run && run.id && !TERMINAL.has(run.status));
}

function isCurrentUi(ui, name) {
  return builder.ui === ui && builder.ui.workflow?.name === name;
}

function getSavedPayloadRaw(name) {
  try {
    const raw = localStorage.getItem(`flowkit.testPayload.${name}`);
    if (raw !== null && raw !== undefined && raw !== "") return raw;
  } catch {
    /* storage unavailable */
  }
  return JSON.stringify({ manual: true }, null, 2);
}

function savePayloadRaw(name, raw) {
  try {
    localStorage.setItem(`flowkit.testPayload.${name}`, raw);
  } catch {
    /* storage unavailable */
  }
}

function parsePayloadOrThrow(name) {
  const raw = getSavedPayloadRaw(name);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(t("builder.payloadInvalid"));
  }
}

function delayUnitFor(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n > 0 && n % 3_600_000 === 0) return { value: n / 3_600_000, unit: "h" };
  if (n > 0 && n % 60_000 === 0) return { value: n / 60_000, unit: "m" };
  if (n > 0 && n % 1000 === 0) return { value: n / 1000, unit: "s" };
  return { value: n, unit: "ms" };
}

function unitMultiplier(unit) {
  if (unit === "h") return 3_600_000;
  if (unit === "m") return 60_000;
  if (unit === "s") return 1000;
  return 1;
}

function formatValueShort(value, max = 52) {
  let text;
  if (typeof value === "string") text = `"${value}"`;
  else if (value === undefined) text = "undefined";
  else if (value === null) text = "null";
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function formatJson(value) {
  if (value === undefined) return "null";
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function statusPill(status, opts = {}) {
  const s = String(status || "unknown");
  const tone = STATUS_TONE[s] || "gray";
  const label = statusLabel(s);
  return `<span class="fkb-status-pill ${tone}" data-status="${h(s)}">${h(label)}${
    opts.duration != null ? ` · ${h(fmtDuration(opts.duration))}` : ""
  }</span>`;
}

function statusMapForRun() {
  const map = {};
  if (!builder.ui) return map;
  if (builder.ui.run?.steps?.length) {
    for (const step of builder.ui.run.steps) {
      map[step.step] = { status: step.status, durationMs: step.duration_ms ?? step.durationMs ?? null };
    }
  }
  if (Object.keys(map).length === 0 && builder.ui.lastRunDetail?.steps?.length) {
    for (const step of builder.ui.lastRunDetail.steps) {
      map[step.step] = { status: step.status, durationMs: step.duration_ms ?? step.durationMs ?? null };
    }
  }
  return map;
}

function runIndicatorHtml(stepName, info) {
  if (!info || !info.status) {
    return `<span class="fkb-step-run" data-step-run="${h(stepName)}"><span class="fkb-status-dot" title="${h(t("common.neverRun"))}"></span></span>`;
  }
  const title = `${statusLabel(info.status)}${
    info.durationMs != null ? ` · ${fmtDuration(info.durationMs)}` : ""
  }`;
  return `<span class="fkb-step-run" data-step-run="${h(stepName)}" title="${h(title)}"><span class="fkb-status-dot status-${h(
    info.status
  )}" data-run-status="${h(info.status)}"></span>${
    info.durationMs != null ? `<span class="fkb-run-time">${h(fmtDuration(info.durationMs))}</span>` : ""
  }</span>`;
}

function logLineHtml(log) {
  const ts = log.ts ? fmtTime(log.ts) : "";
  const level = String(log.level || "info").toLowerCase();
  return `<div class="fkb-log-line level-${h(level)}"><span class="fkb-log-ts">${h(ts)}</span>${
    log.step ? `<span class="fkb-log-step">${h(log.step)}</span>` : ""
  }<span class="fkb-log-msg">${h(log.message ?? "")}</span></div>`;
}

function logsHtml(logs) {
  const list = Array.isArray(logs) ? logs : [];
  if (list.length === 0) return `<div class="fkb-log-empty">${h(t("builder.testNoLogs"))}</div>`;
  return `<div class="fkb-logs">${list.map(logLineHtml).join("")}</div>`;
}

/* ------------------------------------------------------------ initial mount */

export { STEP_TEMPLATES, LANG_OPTIONS, DELAY_PRESETS, TRIGGER_TYPES, HTTP_METHODS, TERMINAL, STATUS_TONE, META_FIELD_KEYS, DEFAULT_TAB, DEFAULT_DRAWER_HEIGHT, builder, bi, $, $all, deepClone, workflowName, workflowEnabled, activeVersionOf, unsnapshottedOf, isDeclarative, isEditable, stepsOf, currentStep, normalizeStep, getStepDraft, draftDiffers, persistDraft, clearWorkflowDrafts, syncDirtyFlag, applyWorkflowView, isActiveRun, isCurrentUi, getSavedPayloadRaw, savePayloadRaw, parsePayloadOrThrow, delayUnitFor, unitMultiplier, formatValueShort, formatJson, statusPill, statusMapForRun, runIndicatorHtml, logsHtml };
