/* Workflow runs, single-step tests and SSE stream handling. */

import { $, TERMINAL, builder, currentStep, getSavedPayloadRaw, getStepDraft, isCurrentUi, isDeclarative, isEditable, normalizeStep, parsePayloadOrThrow, runIndicatorHtml, savePayloadRaw, statusMapForRun, stepsOf } from "./builder-core.js";
import { ensureDrawerOpen, renderDrawer } from "./builder-drawer.js";
import { refreshInputsTab } from "./builder-inputs.js";
import { refreshWorkflow } from "./builder-steps.js";
import { renderMainArea } from "./builder-editor.js";
import { renderRail, renderTopbar } from "./builder-shell.js";
import { api, state } from "../lib/api.js";
import { h, openDialog, toast } from "../lib/dom.js";
import { t } from "../lib/i18n.js";

async function runWithSavedPayload() {
  if (!builder.ui?.workflow) return;
  let payload;
  try {
    payload = parsePayloadOrThrow(builder.ui.workflow.name);
  } catch (err) {
    toast(err?.message || t("builder.payloadInvalid"), "err");
    ensureDrawerOpen("payload");
    return;
  }
  await startRun(payload);
}

function openRunPayloadDialog() {
  if (!builder.ui?.workflow) return;
  const raw = getSavedPayloadRaw(builder.ui.workflow.name);
  void openDialog(
    t("builder.runTitle"),
    `<div class="fkb-dialog-form">
      <div class="field"><label for="fkb-run-payload">${h(t("builder.payloadLabel"))}</label>
        <textarea id="fkb-run-payload" class="fkb-textarea" data-testid="run-payload-input" rows="9" spellcheck="false" wrap="off">${h(
          raw
        )}</textarea></div>
      <div class="fkb-dialog-hint">${h(t("builder.runHint"))}</div>
    </div>`,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("builder.run"),
        value: "run",
        variant: "primary",
        testid: "run-payload-confirm",
        onClick: async () => {
          if (!builder.ui?.workflow) return false;
          const input = $("#fkb-run-payload");
          const text = input?.value ?? "";
          let payload;
          try {
            payload = text.trim() ? JSON.parse(text) : {};
          } catch {
            toast(t("builder.payloadInvalid"), "err");
            return false;
          }
          savePayloadRaw(builder.ui.workflow.name, text);
          await startRun(payload);
          return true;
        },
      },
    ],
    { testid: "run-payload-dialog" }
  );
}

async function startRun(payload) {
  if (!builder.ui?.workflow) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  try {
    const queued = await api(`/api/workflows/${encodeURIComponent(wf.name)}/run`, "POST", { payload });
    if (!isCurrentUi(ui, wf.name)) return;
    ui.run = {
      id: queued?.runId,
      status: queued?.status || "queued",
      steps: [],
      logs: [],
      error: null,
      durationMs: null,
    };
    ui.drawerOpen = true;
    ui.drawerTab = "run";
    toast(t("builder.runStarted"), "ok");
    renderDrawer();
    renderRail();
    connectRunStream(ui.run.id);
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

function closeRunStream() {
  if (builder.ui?.eventSource) {
    try {
      builder.ui.eventSource.close();
    } catch {
      /* ignore */
    }
    builder.ui.eventSource = null;
  }
}

function connectRunStream(runId) {
  if (!builder.ui || !runId) return;
  closeRunStream();
  if (typeof EventSource === "undefined") {
    void refreshRunDetail(runId, true);
    return;
  }
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`);
  builder.ui.eventSource = es;
  es.addEventListener("log", (event) => {
    if (!builder.ui || builder.ui.run?.id !== runId) return;
    try {
      const log = JSON.parse(event.data);
      builder.ui.run.logs = Array.isArray(builder.ui.run.logs) ? builder.ui.run.logs : [];
      if (!log.id || !builder.ui.run.logs.some((entry) => entry.id === log.id)) builder.ui.run.logs.push(log);
      renderDrawer();
    } catch {
      /* ignore malformed event */
    }
    scheduleRunDetail(runId);
  });
  es.addEventListener("end", (event) => {
    if (!builder.ui || builder.ui.run?.id !== runId) return;
    try {
      const data = JSON.parse(event.data);
      if (data?.status) builder.ui.run.status = data.status;
    } catch {
      /* ignore */
    }
    closeRunStream();
    void refreshRunDetail(runId, true);
  });
  es.onerror = () => {
    if (!builder.ui || builder.ui.run?.id !== runId) return;
    scheduleRunDetail(runId);
  };
  scheduleRunDetail(runId);
}

function scheduleRunDetail(runId) {
  if (!builder.ui) return;
  if (builder.ui.runDetailTimer) clearTimeout(builder.ui.runDetailTimer);
  builder.ui.runDetailTimer = setTimeout(() => {
    builder.ui && (builder.ui.runDetailTimer = null);
    void refreshRunDetail(runId, false);
  }, 280);
}

async function refreshRunDetail(runId, final = false) {
  const ui = builder.ui;
  const wfName = ui?.workflow?.name;
  if (!ui || !wfName || ui.run?.id !== runId) return;
  if (ui.runDetailFetching && !final) return;
  ui.runDetailFetching = true;
  try {
    const detail = await api(`/api/runs/${encodeURIComponent(runId)}`);
    if (!isCurrentUi(ui, wfName) || ui.run?.id !== runId) return;
    const run = detail?.run || {};
    ui.run.status = run.status || ui.run.status;
    ui.run.durationMs = run.duration_ms ?? ui.run.durationMs;
    ui.run.error = run.error ?? null;
    ui.run.steps = Array.isArray(detail?.steps) ? detail.steps : ui.run.steps || [];
    if (Array.isArray(detail?.logs) && detail.logs.length >= (ui.run.logs?.length || 0)) {
      ui.run.logs = detail.logs;
    }
    if (TERMINAL.has(ui.run.status)) {
      closeRunStream();
      ui.lastRunDetail = detail;
      updateRunDotsOnly();
      if (final) {
        ui.runDetailFetching = false;
        renderDrawer();
        renderRail();
        refreshInputsTab();
        void refreshWorkflow({ rerenderMain: false, rerenderRail: false }).then((ok) => {
          if (!isCurrentUi(ui, wfName)) return;
          renderTopbar();
          if (!isDeclarative() && ok) {
            const steps = stepsOf();
            if (steps.length && !steps.some((step) => step.name === ui.selectedStep)) {
              ui.selectedStep = steps[0].name;
              state.selectedStep = ui.selectedStep;
            }
            renderRail();
            if (ui.mode === "step") renderMainArea();
          }
        });
        return;
      }
    }
  } catch {
    /* keep last known state */
  } finally {
    if (builder.ui === ui) ui.runDetailFetching = false;
  }
  if (isCurrentUi(ui, wfName) && ui.run?.id === runId) {
    renderDrawer();
    updateRunDotsOnly();
  }
}

function updateRunDotsOnly() {
  if (!builder.ui) return;
  const map = statusMapForRun();
  document.querySelectorAll("[data-step-run]").forEach((el) => {
    const stepName = el.dataset.stepRun;
    const temp = document.createElement("span");
    temp.innerHTML = runIndicatorHtml(stepName, map[stepName]);
    el.replaceWith(temp.firstElementChild);
  });
}

async function loadLastRunDetail(lastRun) {
  if (!builder.ui) return;
  if (!lastRun?.id) {
    builder.ui.lastRunDetail = null;
    refreshInputsTab();
    return;
  }
  const current = builder.ui;
  try {
    const detail = await api(`/api/runs/${encodeURIComponent(lastRun.id)}`);
    if (!builder.ui || builder.ui !== current) return;
    current.lastRunDetail = detail;
    updateRunDotsOnly();
    refreshInputsTab();
  } catch {
    /* last run detail is optional */
  }
}

async function testCurrentStep() {
  if (!builder.ui?.workflow) return;
  if (!isEditable()) return;
  const ui = builder.ui;
  const workflow = ui.workflow;
  const step = currentStep();
  if (!step) {
    toast(t("builder.stepTestNoStep"), "err");
    return;
  }
  if (!ui.currentDraft) ui.currentDraft = getStepDraft(step);
  let payload;
  try {
    payload = parsePayloadOrThrow(workflow.name);
  } catch (err) {
    toast(err?.message || t("builder.payloadInvalid"), "err");
    ensureDrawerOpen("payload");
    return;
  }
  const draft = normalizeStep(ui.currentDraft);
  const seed = {};
  if (ui.lastRunDetail?.steps) {
    for (const entry of ui.lastRunDetail.steps) {
      if (entry.step !== step.name && entry.status !== "failed") seed[entry.step] = entry.data;
    }
  }
  const body = {
    event: payload,
    steps: seed,
    kind: draft.kind,
    code: draft.code,
    language: draft.language || "node",
    delayMs: draft.delayMs == null ? null : Number(draft.delayMs),
    retries: draft.retries === "" ? null : Number(draft.retries),
    timeoutMs: draft.timeoutMs === "" ? null : Number(draft.timeoutMs),
    condition: draft.condition ? draft.condition : null,
    continueOnError: Boolean(draft.continueOnError),
  };
  if (draft.kind === "code") {
    body.packages = draft.packages?.length ? draft.packages : null;
    body.env = Object.keys(draft.env || {}).length ? draft.env : null;
  }
  ui.stepTest = { running: true, step: step.name };
  ui.drawerOpen = true;
  ui.drawerTab = "test";
  renderDrawer();
  try {
    const result = await api(
      `/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}/test`,
      "POST",
      body
    );
    if (!isCurrentUi(ui, workflow.name)) return;
    ui.stepTest = {
      running: false,
      step: step.name,
      runId: result?.runId,
      status: result?.status || "succeeded",
      error: result?.error ?? null,
      durationMs: result?.durationMs ?? null,
      exports: result?.exports,
      logs: Array.isArray(result?.logs) ? result.logs : [],
    };
    toast(
      ui.stepTest.status === "succeeded" ? t("builder.stepTestSucceeded") : t("builder.stepTestFailed"),
      ui.stepTest.status === "succeeded" ? "ok" : "err"
    );
  } catch (err) {
    if (!isCurrentUi(ui, workflow.name)) return;
    ui.stepTest = {
      running: false,
      step: step.name,
      status: "failed",
      error: err?.message || String(err),
      durationMs: null,
      exports: null,
      logs: [],
    };
    toast(err?.message || String(err), "err");
  }
  renderDrawer();
}

/* ---------------------------------------------------------------- versions */

export { runWithSavedPayload, openRunPayloadDialog, closeRunStream, connectRunStream, loadLastRunDetail, testCurrentStep };
