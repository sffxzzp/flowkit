/* Snapshot dialog, version history and visual diff drawer. */

import { $, META_FIELD_KEYS, activeVersionOf, applyWorkflowView, bi, builder, clearWorkflowDrafts, formatValueShort, isCurrentUi, isDeclarative, stepsOf, syncDirtyFlag } from "./builder-core.js";
import { refreshWorkflow } from "./builder-steps.js";
import { renderDrawer } from "./builder-drawer.js";
import { renderMainArea } from "./builder-editor.js";
import { renderRail, renderTopbar } from "./builder-shell.js";
import { api, state } from "../lib/api.js";
import { confirmDialog, h, langClass, langShort, openDialog, toast } from "../lib/dom.js";
import { fmtRelative, fmtTime, t } from "../lib/i18n.js";

async function openSnapshotDialog() {
  if (!builder.ui?.workflow || !isDeclarative(builder.ui.workflow)) return;
  const ui = builder.ui;
  const workflow = ui.workflow;
  let savedVersion = null;
  let savedView = null;
  const result = await openDialog(
    t("builder.snapshotTitle"),
    `<div class="fkb-dialog-form">
      <div class="field"><label for="fkb-snapshot-note">${h(t("builder.snapshotNote"))}</label>
        <input id="fkb-snapshot-note" class="fkb-input" data-testid="snapshot-note" type="text" placeholder="${h(
          t("builder.snapshotPlaceholder")
        )}" /></div>
      <div class="fkb-dialog-hint">${h(t("builder.snapshotHint"))}</div>
    </div>`,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("builder.saveSnapshot"),
        value: "save",
        variant: "primary",
        testid: "save-snapshot-confirm",
        onClick: async () => {
          if (!isCurrentUi(ui, workflow.name)) return false;
          const note = $("#fkb-snapshot-note")?.value?.trim() || "";
          const res = await api(`/api/workflows/${encodeURIComponent(workflow.name)}/versions`, "POST", {
            note,
          });
          if (!isCurrentUi(ui, workflow.name)) return false;
          savedVersion = res?.version ?? null;
          savedView = res?.view ?? null;
          return true;
        },
      },
    ],
    { testid: "snapshot-dialog" }
  );
  if (result !== "save" || !isCurrentUi(ui, workflow.name)) return;
  if (savedView) applyWorkflowView(savedView);
  else {
    await refreshWorkflow({ rerenderMain: false });
    if (!isCurrentUi(ui, workflow.name)) return;
  }
  syncDirtyFlag();
  if (savedVersion != null) toast(t("builder.snapshotSaved", { version: savedVersion }), "ok");
  renderTopbar();
  renderRail();
  if (ui.versionsOpen) await reloadVersionsData();
}

async function openVersionsDrawer() {
  if (!builder.ui?.workflow || !isDeclarative(builder.ui.workflow)) return;
  builder.ui.versionsOpen = true;
  builder.ui.diffVersion = null;
  builder.ui.versionsLoading = true;
  builder.ui.versionsError = null;
  builder.ui.versionsData = null;
  builder.ui.diffData = null;
  renderVersionsDrawer();
  await reloadVersionsData();
}

function closeVersionsDrawer() {
  if (!builder.ui) return;
  builder.ui.versionsOpen = false;
  $("#fkb-backdrop")?.classList.remove("open");
  $("#fkb-versions")?.classList.remove("open");
}

async function reloadVersionsData() {
  if (!builder.ui?.workflow) return;
  const ui = builder.ui;
  const wfName = ui.workflow.name;
  ui.versionsLoading = true;
  ui.versionsError = null;
  renderVersionsDrawer();
  try {
    const diffPath =
      ui.diffVersion != null
        ? `/api/workflows/${encodeURIComponent(wfName)}/diff?version=${encodeURIComponent(ui.diffVersion)}`
        : `/api/workflows/${encodeURIComponent(wfName)}/diff`;
    const [versionsRes, diffRes] = await Promise.all([
      api(`/api/workflows/${encodeURIComponent(wfName)}/versions`),
      api(diffPath).catch((err) => ({ __error: err?.message || String(err) })),
    ]);
    if (!isCurrentUi(ui, wfName)) return;
    ui.versionsData = versionsRes;
    if (diffRes && diffRes.__error) {
      ui.diffData = null;
      ui.versionsError = diffRes.__error;
    } else {
      ui.diffData = diffRes;
    }
    ui.versionsLoading = false;
    renderVersionsDrawer();
  } catch (err) {
    if (!isCurrentUi(ui, wfName)) return;
    ui.versionsLoading = false;
    ui.versionsError = err?.message || String(err);
    renderVersionsDrawer();
  }
}

function renderVersionsDrawer() {
  const drawer = $("#fkb-versions");
  const backdrop = $("#fkb-backdrop");
  if (!drawer || !builder.ui) return;
  drawer.classList.toggle("open", Boolean(builder.ui.versionsOpen));
  backdrop?.classList.toggle("open", Boolean(builder.ui.versionsOpen));
  if (!builder.ui.versionsOpen) return;

  const wf = builder.ui.workflow;
  const data = builder.ui.versionsData;
  const diff = builder.ui.diffData;
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  const activeVersion = data?.activeVersion ?? activeVersionOf(wf);
  const baseVersion = diff?.baseVersion ?? null;

  let bodyHtml = "";
  if (builder.ui.versionsLoading && !data) {
    bodyHtml = `<div class="fkb-empty-mini">${h(t("versions.loading"))}</div>`;
  } else {
    bodyHtml = `
      <div class="fkb-vsection-head">
        <span class="fkb-vsection-title">${h(t("versions.currentChanges"))}</span>
        <span class="fkb-vsection-actions">
          ${
            builder.ui.diffVersion != null
              ? `<button type="button" class="fkb-btn xs ghost" data-diff-version="active" data-testid="diff-active-version">${h(
                  t("versions.active")
                )}</button>`
              : ""
          }
        </span>
      </div>
      <div class="fkb-diff-box" data-testid="version-diff">${renderDiffHtml(diff, baseVersion, activeVersion)}</div>
      <div class="fkb-vsection-head">
        <span class="fkb-vsection-title">${h(t("versions.snapshots"))}</span>
        <span class="fkb-vsection-actions"><span class="fkb-badge">${h(
          bi(
            `${versions.length} 个快照`,
            `${versions.length} snapshot${versions.length === 1 ? "" : "s"}`
          )
        )}</span></span>
      </div>
      <div id="fkb-version-list" data-testid="version-list">
        ${
          versions.length
            ? versions.map((version) => versionRowHtml(version)).join("")
            : `<div class="fkb-empty-mini">${h(t("versions.noVersions"))}</div>`
        }
      </div>`;
  }

  drawer.innerHTML = `
    <div class="fkb-versions-head">
      <div style="min-width:0;flex:1">
        <h2>${h(t("versions.title"))}</h2>
        <div class="fkb-versions-wf">${h(wf.name)}</div>
      </div>
      <button type="button" class="fkb-icon-btn sm" data-testid="close-versions" aria-label="${h(
        t("versions.close")
      )}">×</button>
    </div>
    <div class="fkb-versions-body">
      ${builder.ui.versionsError ? `<div class="fkb-test-error">${h(builder.ui.versionsError)}</div>` : ""}
      ${bodyHtml}
      <div class="fkb-dialog-hint" style="margin-top:12px">${h(t("builder.snapshotHint"))}</div>
    </div>`;

  $("[data-testid='close-versions']", drawer)?.addEventListener("click", () => closeVersionsDrawer());
  $("[data-testid='diff-active-version']", drawer)?.addEventListener("click", () => void compareVersion(null));
  drawer.querySelectorAll("[data-diff-version]").forEach((button) => {
    button.addEventListener("click", () => {
      const value = button.dataset.diffVersion;
      if (value === "active") void compareVersion(null);
      else void compareVersion(Number(value));
    });
  });
  drawer.querySelectorAll("[data-rollback-version]").forEach((button) => {
    button.addEventListener("click", () => void rollbackTo(Number(button.dataset.rollbackVersion)));
  });
  drawer.querySelectorAll("[data-delete-version]").forEach((button) => {
    button.addEventListener("click", () => void deleteVersion(Number(button.dataset.deleteVersion)));
  });
}

function versionStatusLabel(status) {
  const key = `versions.${status}`;
  const label = t(key);
  return label === key ? status : label;
}

function renderDiffHtml(diff, baseVersion, activeVersion) {
  if (!diff) {
    return `<div class="fkb-empty-mini">${h(builder.ui?.versionsError || t("versions.noChanges", { version: activeVersion ?? "—" }))}</div>`;
  }
  const stepDiffs = Array.isArray(diff.steps) ? diff.steps.filter((step) => step.status !== "same") : [];
  const metaDiffs = Array.isArray(diff.meta) ? diff.meta : [];
  const changed = Boolean(diff.changed) || stepDiffs.length > 0 || metaDiffs.length > 0;
  const baseLabel =
    baseVersion == null
      ? t("versions.diffBaseNone")
      : t("versions.diffBase", { version: baseVersion });

  if (!changed) {
    return activeVersion == null
      ? `<div class="fkb-empty-mini">${h(t("versions.noSnapshot"))}</div>`
      : `<div class="fkb-empty-mini">${h(t("versions.noChanges", { version: baseVersion ?? activeVersion }))}</div>`;
  }

  const stepHtml = stepDiffs
    .map((stepDiff) => {
      const before = stepDiff.before;
      const after = stepDiff.after;
      const status = stepDiff.status || "changed";
      const changedStep = before || after;
      const lang = changedStep?.kind === "delay" ? "WAIT" : langShort(changedStep?.language, changedStep?.kind);
      const oldCode = before == null ? "" : stepDiffSummary(before);
      const newCode = after == null ? "" : stepDiffSummary(after);
      const expandable = oldCode || newCode;
      return `<div class="fkb-diff-row" data-diff-step="${h(stepDiff.name)}" data-diff-status="${h(status)}">
        <div class="fkb-diff-row-head">
          <span class="fkb-lang-badge lang-${h(langClass(changedStep?.language, changedStep?.kind))}">${h(lang)}</span>
          <span class="fkb-diff-name">${h(stepDiff.name)}</span>
          <span class="fkb-spacer"></span>
          ${
            stepDiff.reordered || diff.reordered
              ? `<span class="fkb-badge amber">${h(t("versions.reordered"))}</span>`
              : ""
          }
          <span class="fkb-diff-status ${h(status)}">${h(versionStatusLabel(status))}</span>
        </div>
        ${
          expandable
            ? `<details class="fkb-diff-details"><summary>${h(t("versions.diff"))}</summary>
                <div class="fkb-diff-code">
                  <div><span class="fkb-diff-label">${h(t("versions.before"))}</span><pre>${h(oldCode || "—")}</pre></div>
                  <div><span class="fkb-diff-label">${h(t("versions.after"))}</span><pre>${h(newCode || "—")}</pre></div>
                </div>
              </details>`
            : ""
        }
      </div>`;
    })
    .join("");

  const metaHtml = metaDiffs.length
    ? `<div class="fkb-diff-meta">
        <div class="fkb-vsection-title" style="margin-bottom:5px">${h(t("versions.metaChanges"))}</div>
        ${metaDiffs
          .map(
            (entry) => `<div class="fkb-diff-meta-row">
              <div class="fkb-diff-meta-field">${h(
                META_FIELD_KEYS[entry.field] ? t(META_FIELD_KEYS[entry.field]) : entry.field
              )}</div>
              <div class="fkb-diff-meta-vals"><span class="before">${h(formatValueShort(entry.before, 120))}</span><span class="arrow">→</span><span class="after">${h(
                formatValueShort(entry.after, 120)
              )}</span></div>
            </div>`
          )
          .join("")}
      </div>`
    : "";

  return `
    <div class="fkb-diff-base">${h(baseLabel)}${diff.reordered ? ` · ${h(t("versions.reordered"))}` : ""}</div>
    ${stepHtml || (metaDiffs.length ? "" : `<div class="fkb-empty-mini">${h(t("versions.noMetaChanges"))}</div>`)}
    ${metaHtml}`;
}

function stepDiffSummary(step) {
  if (step.kind === "delay") {
    return `delayMs: ${step.delayMs ?? 0}${step.condition ? `\ncondition: ${step.condition}` : ""}`;
  }
  if (step.kind === "filter") {
    return `condition: ${step.condition ?? ""}`;
  }
  if (step.kind === "http") {
    let cfg = {};
    try {
      cfg = JSON.parse(step.code || "{}");
    } catch {
      cfg = {};
    }
    const lines = [`${String(cfg.method || "GET").toUpperCase()} ${cfg.url || ""}`];
    if (cfg.query && Object.keys(cfg.query).length) lines.push(`query: ${JSON.stringify(cfg.query)}`);
    if (cfg.headers && Object.keys(cfg.headers).length) lines.push(`headers: ${JSON.stringify(cfg.headers)}`);
    if (cfg.body) lines.push(`body: ${cfg.body}`);
    if (cfg.failOnError === false) lines.push("failOnError: false");
    if (step.condition) lines.push(`condition: ${step.condition}`);
    if (step.retries != null) lines.push(`retries: ${step.retries}`);
    if (step.timeoutMs != null) lines.push(`timeoutMs: ${step.timeoutMs}`);
    if (step.continueOnError) lines.push("continueOnError: true");
    return lines.join("\n");
  }
  return step.code || "";
}

function versionRowHtml(version) {
  const isActive = Boolean(version.active);
  return `<div class="fkb-version-row ${isActive ? "current" : ""}" data-version="${version.version}" data-testid="version-row">
    <div class="fkb-version-node"><span class="fkb-version-dot"></span></div>
    <div class="fkb-version-info">
      <div class="fkb-version-title">
        <span class="fkb-version-num">v${h(version.version)}</span>
        ${isActive ? `<span class="fkb-badge active">${h(t("versions.active"))}</span>` : ""}
      </div>
      ${version.note ? `<div class="fkb-version-note">${h(version.note)}</div>` : ""}
      <div class="fkb-version-meta">${h(fmtTime(version.createdAt))} · ${h(
        fmtRelative(version.createdAt)
      )} · ${h(t("versions.stepCount", { count: version.stepCount ?? 0 }))}${
        version.actor ? ` · ${h(version.actor)}` : ""
      }</div>
      <div class="fkb-version-actions">
        <button type="button" class="fkb-btn xs" data-diff-version="${version.version}" data-testid="diff-version-${version.version}">${h(
          t("versions.compare")
        )}</button>
        <button type="button" class="fkb-btn xs" data-rollback-version="${version.version}" data-testid="rollback-version-${version.version}">${h(
          t("versions.rollback")
        )}</button>
        <button type="button" class="fkb-btn xs danger" data-delete-version="${version.version}" data-testid="delete-version-${version.version}" ${
          isActive ? `disabled title="${h(t("versions.cannotDeleteActive"))}"` : ""
        }>${h(t("versions.delete"))}</button>
      </div>
    </div>
  </div>`;
}

async function compareVersion(version) {
  if (!builder.ui) return;
  builder.ui.diffVersion = version;
  await reloadVersionsData();
}

async function rollbackTo(version) {
  if (!builder.ui?.workflow) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  const ok = await confirmDialog(
    t("versions.rollbackTitle", { version }),
    t("versions.rollbackMessage", { name: wf.name, version }),
    t("versions.rollbackConfirm"),
    { variant: "primary" }
  );
  if (!ok || !isCurrentUi(ui, wf.name)) return;
  try {
    const res = await api(`/api/workflows/${encodeURIComponent(wf.name)}/rollback`, "POST", { version });
    if (!isCurrentUi(ui, wf.name)) return;
    clearWorkflowDrafts(wf.name);
    ui.triggerDraft = null;
    ui.stepTest = null;
    if (res?.view) applyWorkflowView(res.view);
    else {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    if (!stepsOf().some((step) => step.name === ui.selectedStep)) {
      ui.selectedStep = stepsOf()[0]?.name || null;
    }
    state.selectedStep = ui.selectedStep;
    syncDirtyFlag();
    toast(t("versions.rolledBack", { version }), "ok");
    if (res?.backupVersion != null) {
      toast(t("versions.backupCreated", { version: res.backupVersion }), "ok");
    }
    renderTopbar();
    renderRail();
    renderMainArea();
    renderDrawer();
    ui.diffVersion = null;
    await reloadVersionsData();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

async function deleteVersion(version) {
  if (!builder.ui?.workflow) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  const ok = await confirmDialog(
    t("versions.deleteTitle", { version }),
    t("versions.deleteMessage", { name: wf.name, version }),
    t("versions.deleteConfirm"),
    { variant: "danger" }
  );
  if (!ok || !isCurrentUi(ui, wf.name)) return;
  try {
    const res = await api(
      `/api/workflows/${encodeURIComponent(wf.name)}/versions/${encodeURIComponent(version)}`,
      "DELETE"
    );
    if (!isCurrentUi(ui, wf.name)) return;
    if (res?.view) applyWorkflowView(res.view);
    else {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    if (ui.diffVersion === version) ui.diffVersion = null;
    syncDirtyFlag();
    toast(t("versions.deleted", { version }), "ok");
    renderTopbar();
    renderRail();
    await reloadVersionsData();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

/* --------------------------------------------------------- workflow actions */

export { openSnapshotDialog, openVersionsDrawer, closeVersionsDrawer, renderVersionsDrawer };
