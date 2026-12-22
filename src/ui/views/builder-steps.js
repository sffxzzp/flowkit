/* Workflow refresh and step CRUD/move operations. */

import { STEP_TEMPLATES, applyWorkflowView, builder, isCurrentUi, isEditable, stepsOf, syncDirtyFlag } from "./builder-core.js";
import { renderDrawer } from "./builder-drawer.js";
import { renderMainArea } from "./builder-editor.js";
import { renderRail, renderTopbar } from "./builder-shell.js";
import { api, state, deleteDraft as deleteApiDraft } from "../lib/api.js";
import { confirmDialog, toast } from "../lib/dom.js";
import { t } from "../lib/i18n.js";

async function refreshWorkflow(options = {}) {
  if (!builder.ui?.workflow) return false;
  const ui = builder.ui;
  const wfName = ui.workflow.name;
  try {
    const updated = await api(`/api/workflows/${encodeURIComponent(wfName)}`);
    if (!isCurrentUi(ui, wfName)) return false;
    applyWorkflowView(updated);
    syncDirtyFlag();
    if (options.rerenderMain !== false) renderMainArea();
    if (options.rerenderRail !== false) renderRail();
    return true;
  } catch {
    return false;
  }
}

/* --------------------------------------------------------------- step ops */

async function addStep(kind) {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  const used = new Set(stepsOf(wf).map((step) => step.name));
  let index = stepsOf(wf).length + 1;
  let name = `step_${index}`;
  while (used.has(name)) {
    index += 1;
    name = `step_${index}`;
  }
  const isDelay = kind === "delay";
  const isHttp = kind === "http";
  const isFilter = kind === "filter";
  const payload = isDelay
    ? { name, kind: "delay", delayMs: 5000, position: stepsOf(wf).length }
    : isHttp
      ? {
          name,
          kind: "http",
          code: JSON.stringify({ method: "GET", url: "https://httpbin.org/get", headers: {}, body: "" }, null, 2),
          position: stepsOf(wf).length,
        }
      : isFilter
        ? {
            name,
            kind: "filter",
            condition: "steps.trigger.event.allow === true",
            position: stepsOf(wf).length,
          }
        : {
            name,
            kind: "code",
            language: kind,
            code: STEP_TEMPLATES[kind] || STEP_TEMPLATES.node,
            position: stepsOf(wf).length,
          };
  try {
    const updated = await api(`/api/workflows/${encodeURIComponent(wf.name)}/steps`, "POST", payload);
    if (!isCurrentUi(ui, wf.name)) return;
    if (!applyWorkflowView(updated)) {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    ui.mode = "step";
    ui.tab = "code";
    ui.selectedStep = name;
    ui.currentDraft = null;
    ui.currentDraftCode = null;
    state.selectedStep = name;
    syncDirtyFlag();
    toast(t("builder.stepAdded"), "ok");
    renderTopbar();
    renderRail();
    renderMainArea();
    renderDrawer();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

async function deleteStep(step) {
  if (!builder.ui?.workflow || !isEditable()) return;
  if (stepsOf().length <= 1) {
    toast(t("builder.stepNeedsOne"), "err");
    return;
  }
  const ui = builder.ui;
  const wf = ui.workflow;
  const ok = await confirmDialog(
    t("builder.deleteStepTitle"),
    t("builder.deleteStepMessage", { name: step.name }),
    t("common.delete")
  );
  if (!ok || !isCurrentUi(ui, wf.name)) return;
  try {
    const updated = await api(
      `/api/workflows/${encodeURIComponent(wf.name)}/steps/${encodeURIComponent(step.name)}`,
      "DELETE"
    );
    if (!isCurrentUi(ui, wf.name)) return;
    deleteApiDraft(wf.name, step.name);
    if (!applyWorkflowView(updated)) {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    if (!stepsOf().some((s) => s.name === ui.selectedStep)) {
      ui.selectedStep = stepsOf()[0]?.name || null;
      ui.currentDraft = null;
      state.selectedStep = ui.selectedStep;
    }
    syncDirtyFlag();
    toast(t("builder.stepDeleted"), "ok");
    renderTopbar();
    renderRail();
    renderMainArea();
    renderDrawer();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

async function duplicateStep(step) {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  try {
    const before = new Set(stepsOf().map((candidate) => candidate.name));
    const updated = await api(
      `/api/workflows/${encodeURIComponent(wf.name)}/steps/${encodeURIComponent(step.name)}/duplicate`,
      "POST",
      {}
    );
    if (!isCurrentUi(ui, wf.name)) return;
    if (!applyWorkflowView(updated)) {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    const copy = stepsOf().find((candidate) => !before.has(candidate.name));
    if (copy) {
      ui.selectedStep = copy.name;
      ui.mode = "step";
      ui.currentDraft = null;
      state.selectedStep = copy.name;
    }
    syncDirtyFlag();
    toast(t("builder.stepDuplicated"), "ok");
    renderTopbar();
    renderRail();
    renderMainArea();
    renderDrawer();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

async function moveStepTo(name, toIndex) {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  try {
    const updated = await api(
      `/api/workflows/${encodeURIComponent(wf.name)}/steps/${encodeURIComponent(name)}/move`,
      "POST",
      { toIndex }
    );
    if (!isCurrentUi(ui, wf.name)) return;
    if (!applyWorkflowView(updated)) {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    syncDirtyFlag();
    toast(t("builder.stepMoved"), "ok");
    renderRail();
    renderMainArea();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

/* ------------------------------------------------------------ trigger editor */

export { refreshWorkflow, addStep, deleteStep, duplicateStep, moveStepTo };
