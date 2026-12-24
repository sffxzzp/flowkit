/* Workflow settings, duplicate, resync, export and delete actions. */

import { $, applyWorkflowView, bi, builder, clearWorkflowDrafts, isCurrentUi, isDeclarative, isEditable, stepsOf, syncDirtyFlag, workflowName } from "./builder-core.js";
import { disposeBuilder, renderRail, renderTopbar } from "./builder-shell.js";
import { refreshWorkflow } from "./builder-steps.js";
import { renderMainArea } from "./builder-editor.js";
import { api, state, clearDrafts } from "../lib/api.js";
import { confirmDialog, h, openDialog, toast } from "../lib/dom.js";
import { t } from "../lib/i18n.js";

function openWorkflowSettingsDialog() {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  let renamedTo = "";
  const dialogPromise = openDialog(
    t("builder.workflowSettingsTitle"),
    `<div class="fkb-dialog-form">
      <div class="field"><label for="fkb-ws-name">${h(t("builder.settingsWorkflowId"))}</label>
        <input id="fkb-ws-name" class="fkb-input" data-testid="settings-workflow-name" type="text" value="${h(wf.name)}" autocomplete="off" spellcheck="false" />
        <div class="fkb-dialog-hint" data-testid="settings-rename-hint">${h(t("builder.settingsRenameHint"))}</div></div>
      <div class="field"><label for="fkb-ws-displayname">${h(t("builder.settingsDisplayName"))}</label>
        <input id="fkb-ws-displayname" class="fkb-input" data-testid="settings-display-name" type="text" value="${h(wf.displayName || "")}" placeholder="${h(wf.name)}" /></div>
      <div class="field"><label for="fkb-ws-category">${h(t("builder.settingsCategory"))}</label>
        <input id="fkb-ws-category" class="fkb-input" data-testid="settings-category" type="text" value="${h(wf.category || "")}" placeholder="${h(t("workflows.categoryPlaceholder"))}" /></div>
      <div class="field"><label for="fkb-ws-description">${h(t("builder.settingsDescription"))}</label>
        <input id="fkb-ws-description" class="fkb-input" type="text" value="${h(wf.description || "")}" /></div>
      <div class="fkb-form-grid">
        <div class="field"><label for="fkb-ws-timeout">${h(t("builder.settingsTimeout"))}</label>
          <input id="fkb-ws-timeout" class="fkb-input" data-testid="settings-timeout" type="number" min="0" value="${h(
            wf.timeoutMs ?? 60000
          )}" /></div>
        <div class="field"><label for="fkb-ws-retries">${h(t("builder.settingsRetries"))}</label>
          <input id="fkb-ws-retries" class="fkb-input" data-testid="settings-retries" type="number" min="0" step="1" value="${h(
            wf.retries ?? 0
          )}" /></div>
        <div class="field"><label for="fkb-ws-concurrency">${h(t("builder.settingsConcurrency"))}</label>
          <input id="fkb-ws-concurrency" class="fkb-input" data-testid="settings-concurrency" type="number" min="1" value="${h(
            wf.concurrency ?? 1
          )}" /></div>
        <div class="field"><label for="fkb-ws-maxqueue">${h(t("builder.settingsMaxQueue"))}</label>
          <input id="fkb-ws-maxqueue" class="fkb-input" data-testid="settings-maxqueue" type="number" min="0" value="${h(
            wf.maxQueue ?? 100
          )}" /></div>
      </div>
      <label class="fkb-check-row"><input id="fkb-ws-sync" type="checkbox" ${
        wf.syncResponse ? "checked" : ""
      } /> <span>${h(t("builder.settingsSync"))}</span></label>
      <div class="fkb-dialog-section-title">${h(t("builder.settingsAlerts"))}</div>
      <label class="fkb-check-row"><input id="fkb-ws-mute" data-testid="workflow-mute-alerts" type="checkbox" ${
        wf.muteAlerts ? "checked" : ""
      } /> <span>${h(t("builder.settingsMuteAlerts"))}</span></label>
      <div class="fkb-dialog-hint">${h(t("builder.settingsMuteHint"))}</div>
      <div class="field"><label for="fkb-ws-error-webhook">${h(t("builder.settingsErrorWebhook"))}</label>
        <div class="fkb-webhook-row">
          <input id="fkb-ws-error-webhook" class="fkb-input" data-testid="workflow-error-webhook" type="url" value="${h(
            wf.errorWebhook || ""
          )}" placeholder="${h(t("builder.settingsErrorWebhookPlaceholder"))}" autocomplete="off" spellcheck="false" />
          <button type="button" class="btn" id="fkb-ws-test-webhook" data-testid="workflow-test-webhook">${h(t("builder.testErrorWebhook"))}</button>
        </div>
        <div class="fkb-dialog-hint">${h(t("builder.settingsErrorWebhookHint"))}</div></div>
    </div>`,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("common.save"),
        value: "save",
        variant: "primary",
        testid: "workflow-settings-save",
        onClick: async () => {
          if (!isCurrentUi(ui, wf.name)) return false;
          const targetName = ($("#fkb-ws-name")?.value ?? "").trim();
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(targetName)) {
            toast(t("builder.invalidWorkflowId"), "err");
            $("#fkb-ws-name")?.focus();
            return false;
          }
          const shouldRename = targetName !== wf.name;
          const updated = await api(`/api/workflows/${encodeURIComponent(wf.name)}`, "PATCH", {
            displayName: ($("#fkb-ws-displayname")?.value ?? "").trim() || null,
            category: ($("#fkb-ws-category")?.value ?? "").trim() || null,
            description: $("#fkb-ws-description")?.value ?? "",
            timeoutMs: Number($("#fkb-ws-timeout")?.value ?? 0),
            retries: Math.max(0, Math.floor(Number($("#fkb-ws-retries")?.value ?? 0) || 0)),
            concurrency: Number($("#fkb-ws-concurrency")?.value ?? 1),
            maxQueue: Number($("#fkb-ws-maxqueue")?.value ?? 100),
            syncResponse: Boolean($("#fkb-ws-sync")?.checked),
            muteAlerts: Boolean($("#fkb-ws-mute")?.checked),
            errorWebhook: ($("#fkb-ws-error-webhook")?.value ?? "").trim() || null,
          });
          if (!isCurrentUi(ui, wf.name)) return false;
          if (shouldRename) {
            try {
              await api(`/api/workflows/${encodeURIComponent(wf.name)}/rename`, "POST", {
                newName: targetName,
              });
            } catch (err) {
              if (isCurrentUi(ui, wf.name) && updated) applyWorkflowView(updated);
              throw err;
            }
            if (!isCurrentUi(ui, wf.name)) return false;
            clearWorkflowDrafts(wf.name);
            renamedTo = targetName;
            return true;
          }
          if (!applyWorkflowView(updated)) {
            await refreshWorkflow({ rerenderMain: false });
            if (!isCurrentUi(ui, wf.name)) return false;
          }
          return true;
        },
      },
    ],
    { testid: "workflow-settings-dialog" }
  );
  document.getElementById("fkb-ws-test-webhook")?.addEventListener("click", async () => {
    const button = document.getElementById("fkb-ws-test-webhook");
    const url = ($("#fkb-ws-error-webhook")?.value ?? "").trim();
    const original = button?.textContent || t("builder.testErrorWebhook");
    if (button) {
      button.disabled = true;
      button.textContent = t("settings.testWebhookSending");
    }
    try {
      const result = await api("/api/settings/test-webhook", "POST", { url });
      if (result?.ok) {
        toast(t("builder.testWebhookSent"), "ok");
      } else if (result?.error === "webhook URL is empty") {
        toast(t("builder.testWebhookNeedUrl"), "err");
      } else {
        toast(
          t("settings.testWebhookFail", {
            status: result?.status ?? 0,
            error: result?.error || "",
          }),
          "err"
        );
      }
    } catch (err) {
      toast(t("settings.testWebhookFail", { status: 0, error: err?.message || String(err) }), "err");
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = original;
      }
    }
  });
  void dialogPromise.then(async (result) => {
    if (result !== "save") return;
    if (renamedTo) {
      toast(t("builder.renamedWorkflow"), "ok");
      location.hash = `#/workflows/${encodeURIComponent(renamedTo)}`;
      return;
    }
    if (!isCurrentUi(ui, wf.name)) return;
    syncDirtyFlag();
    toast(t("builder.settingsSaved"), "ok");
    renderTopbar();
    renderRail();
    if (!stepsOf().some((step) => step.name === ui.selectedStep)) ui.selectedStep = stepsOf()[0]?.name || null;
  });
}

function openDuplicateDialog() {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  let duplicateName = `${wf.name}_copy`;
  let duplicated = false;
  const body = `<div class="fkb-dialog-form">
    <div class="field"><label for="fkb-duplicate-name">${h(t("builder.duplicateName"))}</label>
      <input id="fkb-duplicate-name" class="fkb-input" data-testid="duplicate-name" type="text" value="${h(
        duplicateName
      )}" /></div>
    <div class="fkb-dialog-hint">${h(t("builder.duplicateTitle"))}</div>
  </div>`;
  void openDialog(
    t("builder.duplicateTitle"),
    body,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("common.duplicate"),
        value: "ok",
        variant: "primary",
        testid: "duplicate-confirm",
        onClick: async () => {
          if (!isCurrentUi(ui, wf.name)) return false;
          const name = ($("#fkb-duplicate-name")?.value || "").trim();
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
            toast(t("errors.nameRequired"), "err");
            return false;
          }
          const created = await api(`/api/workflows/${encodeURIComponent(wf.name)}/duplicate`, "POST", {
            name,
          });
          if (!isCurrentUi(ui, wf.name)) return false;
          duplicateName = created?.name || name;
          duplicated = true;
          return true;
        },
      },
    ],
    { testid: "duplicate-dialog" }
  ).then((result) => {
    if (result !== "ok" || !duplicated || !isCurrentUi(ui, wf.name)) return;
    clearDrafts(workflowName());
    location.hash = `#/workflows/${encodeURIComponent(duplicateName)}`;
  });
}

async function resyncWorkflow() {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  const ok = await confirmDialog(
    t("builder.syncFromDisk"),
    `${t("builder.syncFromDisk")}: ${wf.name}?`,
    t("builder.syncFromDisk"),
    { variant: "primary" }
  );
  if (!ok || !isCurrentUi(ui, wf.name)) return;
  try {
    const updated = await api(`/api/workflows/${encodeURIComponent(wf.name)}/sync`, "POST", {});
    if (!isCurrentUi(ui, wf.name)) return;
    if (!applyWorkflowView(updated)) {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    clearWorkflowDrafts(wf.name);
    syncDirtyFlag();
    toast(t("builder.syncDone"), "ok");
    renderTopbar();
    renderRail();
    renderMainArea();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

function exportWorkflow() {
  if (!builder.ui?.workflow || !isDeclarative(builder.ui.workflow)) return;
  window.open(`/api/workflows/${encodeURIComponent(builder.ui.workflow.name)}/export`, "_blank", "noopener");
}

async function deleteWorkflow() {
  if (!builder.ui?.workflow) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  const ok = await confirmDialog(
    t("builder.deleteWorkflow"),
    bi(`删除工作流“${wf.name}”？运行记录和事件会保留。`, `Delete workflow “${wf.name}”? Runs and events are kept.`),
    t("common.delete")
  );
  if (!ok || !isCurrentUi(ui, wf.name)) return;
  try {
    await api(`/api/workflows/${encodeURIComponent(wf.name)}`, "DELETE");
    if (!isCurrentUi(ui, wf.name)) return;
    clearDrafts(wf.name);
    toast(t("builder.deletedWorkflow"), "ok");
    disposeBuilder();
    state.workflow = null;
    state.selectedStep = null;
    location.hash = "#/workflows";
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

export { openWorkflowSettingsDialog, openDuplicateDialog, resyncWorkflow, exportWorkflow, deleteWorkflow };
