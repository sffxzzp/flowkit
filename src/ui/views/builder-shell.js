/* Builder lifecycle, watchers, topbar, shell and pipeline rail. */

import { $, DEFAULT_DRAWER_HEIGHT, DEFAULT_TAB, activeVersionOf, applyWorkflowView, bi, builder, currentStep, deepClone, draftDiffers, isActiveRun, isCurrentUi, isDeclarative, isEditable, normalizeStep, runIndicatorHtml, statusMapForRun, stepsOf, syncDirtyFlag, unsnapshottedOf, workflowEnabled } from "./builder-core.js";
import { addStep, deleteStep, duplicateStep, moveStepTo } from "./builder-steps.js";
import { closeRunStream, connectRunStream, loadLastRunDetail, openRunPayloadDialog, runWithSavedPayload, testCurrentStep } from "./builder-runs.js";
import { closeVersionsDrawer, openSnapshotDialog, openVersionsDrawer, renderVersionsDrawer } from "./builder-versions.js";
import { deleteWorkflow, exportWorkflow, openDuplicateDialog, openWorkflowSettingsDialog, resyncWorkflow } from "./builder-actions.js";
import { renderDrawer } from "./builder-drawer.js";
import { renderMainArea, saveCurrentStep } from "./builder-editor.js";
import { api, state, clearDrafts, getDraft } from "../lib/api.js";
import { copyText, fmtDuration, h, langClass, langShort, toast, topbar, triggerSummary, view } from "../lib/dom.js";
import { getLang, onLangChange, t } from "../lib/i18n.js";
import { getTheme, onThemeChange } from "../lib/theme.js";

let renderToken = 0;

async function renderBuilder(name) {
  const token = ++renderToken;
  const previous =
    builder.ui && builder.ui.workflow?.name === name
      ? {
          tab: builder.ui.tab,
          mode: builder.ui.mode,
          selectedStep: builder.ui.selectedStep,
          drawerOpen: builder.ui.drawerOpen,
          drawerTab: builder.ui.drawerTab,
          drawerHeight: builder.ui.drawerHeight,
          stepTest: builder.ui.stepTest,
          run: builder.ui.run ? { ...builder.ui.run, eventSource: null } : null,
          lastRunDetail: builder.ui.lastRunDetail,
          triggerDraft: builder.ui.triggerDraft,
          railExpanded: builder.ui.railExpanded,
        }
      : null;
  const oldName = builder.ui?.workflow?.name;
  disposeBuilder();
  if (oldName && oldName !== name) clearDrafts(oldName);

  const workflow = await api(`/api/workflows/${encodeURIComponent(name)}`);
  if (token !== renderToken) return;
  state.workflow = workflow;
  state.drafts = state.drafts instanceof Map ? state.drafts : new Map();

  const steps = stepsOf(workflow);
  const preservedStep =
    previous?.selectedStep && steps.some((step) => step.name === previous.selectedStep)
      ? previous.selectedStep
      : state.selectedStep && steps.some((step) => step.name === state.selectedStep)
        ? state.selectedStep
        : steps[0]?.name || null;

  builder.ui = {
    workflow,
    selectedStep: preservedStep,
    mode: previous?.mode === "trigger" ? "trigger" : "step",
    tab: previous?.tab || DEFAULT_TAB,
    drawerOpen: previous?.drawerOpen || false,
    drawerTab: previous?.drawerTab || "test",
    drawerHeight: previous?.drawerHeight || DEFAULT_DRAWER_HEIGHT,
    stepTest: previous?.stepTest || null,
    run: previous?.run || null,
    lastRunDetail: previous?.lastRunDetail || null,
    triggerDraft: previous?.triggerDraft || null,
    triggerReadOnly: false,
    versionsOpen: false,
    versionsData: null,
    diffData: null,
    diffVersion: null,
    versionsLoading: false,
    versionsError: null,
    currentDraft: null,
    currentDraftCode: null,
    eventSource: null,
    runDetailTimer: null,
    runDetailFetching: false,
    previewTimers: new Map(),
    cleanups: [],
    mounted: true,
    addMenuOpen: false,
    overflowOpen: false,
    langRerenderScheduled: false,
    lastLang: getLang(),
    railExpanded: previous?.railExpanded ?? false,
  };
  state.selectedStep = builder.ui.selectedStep;
  if (builder.ui.mode === "trigger" && !builder.ui.triggerDraft) builder.ui.triggerDraft = deepClone(workflow.triggers);

  const viewEl = view || document.getElementById("view");
  const topbarEl = topbar || document.getElementById("topbar");
  viewEl?.classList.add("is-builder");
  topbarEl?.classList.add("fkb-topbar-host");
  document.body?.classList.add("fkb-body-lock");

  renderAll();
  syncDirtyFlag();
  bindWatchers();

  if (builder.ui.run && isActiveRun(builder.ui.run)) {
    connectRunStream(builder.ui.run.id);
  }
  void loadLastRunDetail(workflow.lastRun);
}

function destroyBuilder() {
  renderToken += 1;
  const name = builder.ui?.workflow?.name;
  disposeBuilder();
  if (name) clearDrafts(name);
}

function disposeBuilder() {
  if (!builder.ui) return;
  const current = builder.ui;
  current.mounted = false;
  for (const cleanup of current.cleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      /* ignore cleanup errors */
    }
  }
  if (current.runDetailTimer) clearTimeout(current.runDetailTimer);
  for (const timer of current.previewTimers?.values?.() || []) clearTimeout(timer);
  current.previewTimers?.clear?.();
  closeRunStream();
  try {
    window.FlowkitEditor?.destroy?.();
  } catch {
    /* ignore */
  }
  const viewEl = view || document.getElementById("view");
  const topbarEl = topbar || document.getElementById("topbar");
  viewEl?.classList.remove("is-builder");
  topbarEl?.classList.remove("fkb-topbar-host");
  document.body?.classList.remove("fkb-body-lock");
  builder.ui = null;
}

function bindWatchers() {
  if (!builder.ui) return;
  const unLang = onLangChange(() => scheduleLangRerender());
  if (typeof unLang === "function") builder.ui.cleanups.push(unLang);

  const unTheme = onThemeChange(() => {
    if (!builder.ui) return;
    try {
      window.FlowkitEditor?.setTheme?.(getTheme());
    } catch {
      /* ignore */
    }
  });
  if (typeof unTheme === "function") builder.ui.cleanups.push(unTheme);

  const onKey = (event) => {
    if (!builder.ui) return;
    if (event.defaultPrevented) return;
    if (document.querySelector("dialog[open]")) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = String(event.key || "").toLowerCase();
    if (mod && key === "s") {
      event.preventDefault();
      event.stopPropagation();
      void saveCurrentStep();
      return;
    }
    if (mod && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void testCurrentStep();
      return;
    }
    if (event.key === "Escape") {
      let closed = false;
      if (builder.ui.addMenuOpen) {
        builder.ui.addMenuOpen = false;
        closeMenus();
        closed = true;
      }
      if (builder.ui.overflowOpen) {
        builder.ui.overflowOpen = false;
        closeMenus();
        closed = true;
      }
      if (builder.ui.versionsOpen && !closed) closeVersionsDrawer();
    }
  };
  // Capture phase so Mod-S / Mod-Enter work even when CodeMirror's default keymap binds Mod-Enter.
  window.addEventListener("keydown", onKey, true);
  builder.ui.cleanups.push(() => window.removeEventListener("keydown", onKey, true));

  const onDocClick = (event) => {
    if (!builder.ui) return;
    if (!event.target.closest?.(".fkb-rail-add")) {
      if (builder.ui.addMenuOpen) {
        builder.ui.addMenuOpen = false;
        $("#fkb-add-menu")?.classList.remove("open");
        $("#fkb-add-step")?.setAttribute("aria-expanded", "false");
      }
    }
    if (!event.target.closest?.(".fkb-overflow-wrap")) {
      if (builder.ui.overflowOpen) {
        builder.ui.overflowOpen = false;
        $("#fkb-overflow-menu")?.classList.remove("open");
        $("#fkb-overflow-btn")?.setAttribute("aria-expanded", "false");
      }
    }
  };
  document.addEventListener("click", onDocClick);
  builder.ui.cleanups.push(() => document.removeEventListener("click", onDocClick));

  const onHash = () => {
    if (!builder.ui) return;
    const hash = location.hash.replace(/^#/, "") || "/";
    if (!hash.startsWith("/workflows/")) {
      const name = builder.ui.workflow?.name;
      disposeBuilder();
      if (name) clearDrafts(name);
    }
  };
  window.addEventListener("hashchange", onHash);
  builder.ui.cleanups.push(() => window.removeEventListener("hashchange", onHash));
}

function scheduleLangRerender() {
  if (!builder.ui || builder.ui.langRerenderScheduled) return;
  builder.ui.langRerenderScheduled = true;
  queueMicrotask(() => {
    if (!builder.ui) return;
    builder.ui.langRerenderScheduled = false;
    const nextLang = getLang();
    if (nextLang === builder.ui.lastLang) return;
    builder.ui.lastLang = nextLang;
    renderAll();
  });
}

function closeMenus() {
  const add = $("#fkb-add-menu");
  if (add) add.classList.remove("open");
  const addBtn = $("#fkb-add-step");
  if (addBtn) addBtn.setAttribute("aria-expanded", "false");
  const menu = $("#fkb-overflow-menu");
  if (menu) menu.classList.remove("open");
  const btn = $("#fkb-overflow-btn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function renderAll() {
  if (!builder.ui) return;
  closeMenus();
  renderTopbar();
  renderShell();
  renderRail();
  renderMainArea();
  renderDrawer();
  if (builder.ui.versionsOpen) renderVersionsDrawer();
}

/* ----------------------------------------------------------------- topbar */

function renderTopbar() {
  if (!builder.ui?.workflow) return;
  const wf = builder.ui.workflow;
  const enabled = workflowEnabled(wf);
  const activeVersion = activeVersionOf(wf);
  const unsnap = unsnapshottedOf(wf);
  const versionLabel = !isDeclarative(wf)
    ? ""
    : activeVersion == null
      ? t("builder.versionNone")
      : unsnap
        ? t("builder.versionDirty", { version: activeVersion })
        : t("builder.versionBadge", { version: activeVersion });
  const versionPill =
    isDeclarative(wf)
      ? `<button type="button" class="fkb-version-pill ${activeVersion == null ? "" : "is-active"} ${unsnap ? "is-dirty" : ""}" data-testid="open-versions" title="${h(
          t("builder.versionStatus")
        )}">${activeVersion != null ? '<span class="fkb-pill-dot"></span>' : ""}${h(versionLabel)}</button>`
      : `<span class="fkb-codefirst-pill" data-testid="codefirst-badge">${h(t("builder.codeFirstTitle"))}</span>`;

  topbar.innerHTML = `
    <div class="fkb-topbar">
      <div class="fkb-top-left">
        <a class="fkb-crumb" href="#/workflows" data-testid="builder-crumb">← ${h(t("builder.back"))}</a>
        <span class="fkb-crumb-sep">/</span>
        <h1 class="fkb-wf-name" title="${h(wf.displayName ? `${wf.displayName} (${wf.name})` : wf.name)}">${h(wf.displayName || wf.name)}</h1>
        <button type="button" class="fkb-switch ${enabled ? "is-on" : ""}" data-testid="toggle-enabled" role="switch" aria-checked="${enabled}" title="${h(
          enabled ? t("common.active") : t("common.paused")
        )}">
          <span class="fkb-switch-track"><span class="fkb-switch-knob"></span></span>
          <span class="fkb-switch-label">${h(enabled ? t("common.active") : t("common.paused"))}</span>
        </button>
        ${versionPill}
      </div>
      <div class="fkb-top-right">
        <div class="fkb-split">
          <button type="button" class="fkb-btn primary fkb-run-main" data-testid="run-workflow" title="${h(
            t("builder.runHint")
          )}"><span aria-hidden="true">▶</span> ${h(t("builder.run"))}</button>
          <button type="button" class="fkb-btn primary fkb-run-caret" data-testid="run-custom-payload" aria-label="${h(
            t("builder.runCustom")
          )}" title="${h(t("builder.runCustom"))}">▾</button>
        </div>
        ${
          isDeclarative(wf)
            ? `<button type="button" class="fkb-btn" data-testid="save-snapshot">${h(
                t("builder.saveSnapshot")
              )}</button>`
            : ""
        }
        <div class="fkb-overflow-wrap">
          <button type="button" class="fkb-icon-btn" id="fkb-overflow-btn" data-testid="builder-overflow" aria-haspopup="menu" aria-expanded="false" aria-label="${h(
            t("common.more")
          )}" title="${h(t("common.more"))}">⋯</button>
          <div class="fkb-menu" id="fkb-overflow-menu" role="menu">
            ${
              isDeclarative(wf)
                ? `<button type="button" class="fkb-menu-item" role="menuitem" data-testid="workflow-settings" data-fkb-action="settings"><span class="fkb-menu-ico">⚙</span>${h(
                    t("builder.workflowSettings")
                  )}</button>
                  <button type="button" class="fkb-menu-item" role="menuitem" data-testid="duplicate-workflow" data-fkb-action="duplicate"><span class="fkb-menu-ico">⧉</span>${h(
                    t("builder.duplicateWorkflow")
                  )}</button>
                  ${
                    wf.source
                      ? `<button type="button" class="fkb-menu-item" role="menuitem" data-testid="sync-workflow" data-fkb-action="sync"><span class="fkb-menu-ico">⟳</span>${h(
                          t("builder.syncFromDisk")
                        )}</button>`
                      : ""
                  }
                  <button type="button" class="fkb-menu-item" role="menuitem" data-testid="export-workflow" data-fkb-action="export"><span class="fkb-menu-ico">⇩</span>${h(
                    t("builder.exportTs")
                  )}</button>
                  <div class="fkb-menu-sep"></div>`
                : ""
            }
            <button type="button" class="fkb-menu-item danger" role="menuitem" data-testid="delete-workflow" data-fkb-action="delete"><span class="fkb-menu-ico">×</span>${h(
              t("builder.deleteWorkflow")
            )}</button>
          </div>
        </div>
      </div>
    </div>`;

  const enabledBtn = $("[data-testid='toggle-enabled']");
  enabledBtn?.addEventListener("click", () => void toggleEnabled());

  $("[data-testid='run-workflow']")?.addEventListener("click", () => void runWithSavedPayload());
  $("[data-testid='run-custom-payload']")?.addEventListener("click", () => openRunPayloadDialog());
  $("[data-testid='save-snapshot']")?.addEventListener("click", () => void openSnapshotDialog());
  $("[data-testid='open-versions']")?.addEventListener("click", () => void openVersionsDrawer());

  const overflowBtn = $("#fkb-overflow-btn");
  const overflowMenu = $("#fkb-overflow-menu");
  overflowBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!builder.ui) return;
    builder.ui.overflowOpen = !builder.ui.overflowOpen;
    overflowMenu?.classList.toggle("open", builder.ui.overflowOpen);
    overflowBtn.setAttribute("aria-expanded", String(builder.ui.overflowOpen));
  });
  overflowMenu?.addEventListener("click", (event) => {
    const item = event.target.closest("[data-fkb-action]");
    if (!item) return;
    const action = item.dataset.fkbAction;
    if (!builder.ui) return;
    builder.ui.overflowOpen = false;
    overflowMenu.classList.remove("open");
    overflowBtn?.setAttribute("aria-expanded", "false");
    if (action === "settings") openWorkflowSettingsDialog();
    else if (action === "duplicate") openDuplicateDialog();
    else if (action === "sync") void resyncWorkflow();
    else if (action === "export") exportWorkflow();
    else if (action === "delete") void deleteWorkflow();
  });
}

async function toggleEnabled() {
  if (!builder.ui?.workflow) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  const next = !workflowEnabled(wf);
  const btn = $("[data-testid='toggle-enabled']");
  if (btn) btn.disabled = true;
  try {
    const updated = await api(`/api/workflows/${encodeURIComponent(wf.name)}`, "PATCH", {
      enabled: next,
    });
    if (!isCurrentUi(ui, wf.name)) return;
    if (!applyWorkflowView(updated)) {
      ui.workflow.enabled = next;
      state.workflow = ui.workflow;
    }
    toast(next ? t("common.enabled") : t("common.paused"), "ok");
    renderTopbar();
    renderRail();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
    if (btn) btn.disabled = false;
  }
}

/* ------------------------------------------------------------------- shell */

function renderShell() {
  const viewEl = view || document.getElementById("view");
  if (!viewEl || !builder.ui) return;
  viewEl.innerHTML = `
    <div class="fkb-shell" data-testid="builder">
      <aside class="fkb-rail" id="fkb-rail" data-testid="pipeline-rail"></aside>
      <section class="fkb-workbench" id="fkb-workbench">
        <div class="fkb-main-area" id="fkb-main-area"></div>
        <div id="fkb-drawer-slot"></div>
      </section>
      <div class="fkb-backdrop" id="fkb-backdrop" data-testid="versions-backdrop"></div>
      <aside class="fkb-versions" id="fkb-versions" data-testid="versions-drawer" aria-label="${h(
        t("versions.title")
      )}"></aside>
    </div>`;

  $("#fkb-backdrop")?.addEventListener("click", () => closeVersionsDrawer());
}

/* -------------------------------------------------------------------- rail */

function hookUrl(hook) {
  if (!hook?.url) return "";
  if (/^https?:\/\//i.test(hook.url)) return hook.url;
  return location.origin + (hook.url.startsWith("/") ? hook.url : `/${hook.url}`);
}

function renderRail() {
  const rail = $("#fkb-rail");
  if (!rail || !builder.ui?.workflow) return;
  const wf = builder.ui.workflow;
  const editable = isEditable();
  const steps = stepsOf(wf);
  const runMap = statusMapForRun();
  const triggerSelected = builder.ui.mode === "trigger";
  const railExpanded = Boolean(builder.ui.railExpanded);
  const activeStepLabel = triggerSelected
    ? t("builder.trigger")
    : currentStep()?.name || "—";
  const railSummary = t("builder.mobileStepsSummary", {
    count: steps.length,
    step: activeStepLabel,
  });
  rail.classList.toggle("expanded", railExpanded);

  const triggerSums = (wf.triggers || [])
    .map((trigger) => `<div class="fkb-trigger-sum ${trigger.type === "webhook" ? "mono" : ""}">${h(triggerSummary(trigger))}</div>`)
    .join("");
  const hooks = (wf.webhooks || [])
    .map(
      (hook) => `<div class="fkb-hook-row" title="${h(t("builder.copyUrl"))}">
        <code>${h(`${hook.method || "ANY"} ${hook.url || hook.path}`)}</code>
        <button type="button" class="fkb-hook-copy" data-copy-hook="${h(hookUrl(hook))}" data-testid="copy-webhook-url" title="${h(
          t("builder.copyUrl")
        )}" aria-label="${h(t("builder.copyUrl"))}">⧉</button>
      </div>`
    )
    .join("");

  const stepNodes = steps
    .map((step, index) => {
      const selected = builder.ui.mode === "step" && step.name === builder.ui.selectedStep;
      const draft = getDraft(wf.name, step.name);
      const dirty = Boolean(draft && draftDiffers(normalizeStep({ ...step, ...draft }), step));
      const isDelay = step.kind === "delay";
      const isFilter = step.kind === "filter";
      const isHttp = step.kind === "http";
      let httpSummary = "";
      if (isHttp) {
        try {
          const cfg = JSON.parse(step.code || "{}");
          const method = String(cfg.method || "GET").trim().toUpperCase();
          const url = String(cfg.url || "").trim();
          httpSummary = url ? `${method} ${url}` : method;
        } catch {
          httpSummary = t("steps.lines", {
            count: Math.max(1, String(step.code || "").split("\n").length),
          });
        }
      }
      const subtitle = isDelay
        ? `${t("steps.delay")} · ${fmtDuration(step.delayMs ?? 0)}`
        : isFilter
          ? `${t("builder.filterTitle")} · ${String(step.condition || "—").slice(0, 36)}`
          : isHttp
            ? `HTTP · ${httpSummary.slice(0, 36)}`
            : `${step.language || "node"} · ${t("steps.lines", { count: Math.max(1, String(step.code || "").split("\n").length) })}`;
      return `<div class="fkb-rail-step-wrap">
        <div class="fkb-rail-step ${selected ? "selected" : ""} ${dirty ? "has-draft" : ""}" data-step="${h(
          step.name
        )}" data-testid="step-node" data-selected="${selected ? "true" : "false"}" draggable="${editable ? "true" : "false"}" tabindex="0" role="button" aria-label="${h(
          step.name
        )}">
          <span class="fkb-step-num" ${editable ? `title="${h(t("builder.dragHandle"))}"` : ""}>${index + 1}</span>
          <span class="fkb-lang-badge lang-${h(langClass(step.language, step.kind))}">${h(
            langShort(step.language, step.kind)
          )}</span>
          <div class="fkb-step-info">
            <div class="fkb-step-title-row">
              <span class="fkb-step-name">${h(step.name)}</span>
              ${runIndicatorHtml(step.name, runMap[step.name])}
              <span class="fkb-draft-dot" data-draft-dot="${h(step.name)}" title="${h(t("builder.unsaved"))}" ${
                dirty ? "" : "hidden"
              }></span>
            </div>
            <div class="fkb-step-sub">${h(subtitle)}</div>
          </div>
          ${
            editable
              ? `<span class="fkb-step-actions">
                  <button type="button" class="fkb-icon-btn sm" data-step-act="duplicate" data-testid="step-duplicate" title="${h(
                    t("common.duplicate")
                  )}" aria-label="${h(t("common.duplicate"))}">⧉</button>
                  <button type="button" class="fkb-icon-btn sm" data-step-act="delete" data-testid="step-delete" title="${h(
                    t("common.delete")
                  )}" aria-label="${h(t("common.delete"))}">×</button>
                </span>`
              : ""
          }
        </div>
        ${index < steps.length - 1 ? '<div class="fkb-rail-link"></div>' : ""}
      </div>`;
    })
    .join("");

  rail.innerHTML = `
    <button type="button" class="fkb-rail-toggle" data-testid="rail-toggle" aria-expanded="${railExpanded}" aria-controls="fkb-rail-scroll">
      <span class="fkb-rail-toggle-label" data-testid="rail-toggle-summary">${h(railSummary)}</span>
      <span class="fkb-rail-toggle-chevron" aria-hidden="true">▾</span>
    </button>
    <div class="fkb-rail-scroll" id="fkb-rail-scroll">
      <div class="fkb-rail-label"><span>${h(bi("流水线", "Pipeline"))}</span><span>${steps.length}</span></div>
      <div class="fkb-trigger-node ${triggerSelected ? "selected" : ""}" data-testid="trigger-card" tabindex="0" role="button" aria-label="${h(
        t("builder.editTriggers")
      )}">
        <div class="fkb-trigger-ico" aria-hidden="true">⚡</div>
        <div class="fkb-trigger-body">
          <div class="fkb-trigger-title">
            <span>${h(t("builder.trigger"))}</span>
            <button type="button" class="fkb-trigger-edit" data-testid="edit-triggers">${h(
              isEditable() ? t("builder.editTriggers") : t("common.open")
            )}</button>
          </div>
          ${triggerSums || `<div class="fkb-trigger-sum">${h(t("triggers.manual"))}</div>`}
          ${hooks}
        </div>
      </div>
      ${steps.length ? '<div class="fkb-rail-link"></div>' : ""}
      <div class="fkb-rail-steps" id="fkb-rail-steps">
        ${stepNodes || `<div class="fkb-tree-empty">${h(t("builder.noStepsDesc"))}</div>`}
      </div>
      ${
        editable
          ? `<div class="fkb-rail-add">
              <button type="button" class="fkb-btn fkb-add-btn" id="fkb-add-step" data-testid="add-step" aria-haspopup="menu" aria-expanded="false">＋ ${h(
                t("builder.addStep")
              )}</button>
              <div class="fkb-menu fkb-add-menu" id="fkb-add-menu" role="menu">
                ${addStepMenuItem("node", "TS", "steps.node")}
                ${addStepMenuItem("python", "PY", "steps.python")}
                ${addStepMenuItem("bash", "SH", "steps.bash")}
                ${addStepMenuItem("go", "GO", "steps.go")}
                ${addStepMenuItem("http", "HTTP", "steps.httpOption")}
                ${addStepMenuItem("filter", "IF", "steps.filterOption")}
                ${addStepMenuItem("delay", "WAIT", "steps.delayOption")}
              </div>
            </div>`
          : ""
      }
    </div>
    <div class="fkb-rail-foot">
      <span class="fkb-live-dot"></span>
      <span>${h(workflowEnabled() ? t("common.active") : t("common.paused"))} · ${h(
        t("versions.stepCount", { count: steps.length })
      )}</span>
    </div>`;

  bindRail();
}

function addStepMenuItem(kind, short, labelKey) {
  return `<button type="button" class="fkb-menu-item fkb-add-item" role="menuitem" data-add-kind="${kind}" data-testid="add-step-${kind}">
    <span class="fkb-lang-badge lang-${kind === "node" ? "node" : kind}">${short}</span>
    <span>${h(t(labelKey))}</span>
  </button>`;
}

function bindRail() {
  const rail = $("#fkb-rail");
  if (!rail || !builder.ui) return;
  const wf = builder.ui.workflow;

  rail.querySelectorAll("[data-copy-hook]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      copyText(button.dataset.copyHook || "", t("builder.copiedUrl"));
    });
  });

  $(".fkb-rail-toggle", rail)?.addEventListener("click", () => {
    if (!builder.ui) return;
    builder.ui.railExpanded = !builder.ui.railExpanded;
    rail.classList.toggle("expanded", builder.ui.railExpanded);
    $(".fkb-rail-toggle", rail)?.setAttribute("aria-expanded", String(builder.ui.railExpanded));
  });

  const triggerCard = $("[data-testid='trigger-card']", rail);
  const openTriggers = () => {
    if (!builder.ui) return;
    builder.ui.mode = "trigger";
    if (!builder.ui.triggerDraft) builder.ui.triggerDraft = deepClone(builder.ui.workflow.triggers || []);
    renderRail();
    renderMainArea();
  };
  triggerCard?.addEventListener("click", (event) => {
    if (event.target.closest("[data-copy-hook]")) return;
    openTriggers();
  });
  triggerCard?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openTriggers();
    }
  });

  const addBtn = $("#fkb-add-step", rail);
  const addMenu = $("#fkb-add-menu", rail);
  addBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!builder.ui) return;
    builder.ui.addMenuOpen = !builder.ui.addMenuOpen;
    addMenu?.classList.toggle("open", builder.ui.addMenuOpen);
    addBtn.setAttribute("aria-expanded", String(builder.ui.addMenuOpen));
    if (builder.ui.addMenuOpen) {
      const scroller = addMenu?.closest(".fkb-rail-scroll");
      const reveal = () => {
        if (!builder.ui?.addMenuOpen || !addMenu || !scroller) return;
        const menuRect = addMenu.getBoundingClientRect();
        const scrollRect = scroller.getBoundingClientRect();
        const margin = 8;
        if (menuRect.bottom > scrollRect.bottom - margin) {
          scroller.scrollTop += menuRect.bottom - (scrollRect.bottom - margin);
        }
        if (menuRect.top < scrollRect.top + margin) {
          scroller.scrollTop -= scrollRect.top + margin - menuRect.top;
        }
      };
      reveal();
      requestAnimationFrame(reveal);
    }
  });
  addMenu?.addEventListener("click", (event) => {
    const item = event.target.closest("[data-add-kind]");
    if (!item || !builder.ui) return;
    builder.ui.addMenuOpen = false;
    addMenu.classList.remove("open");
    addBtn?.setAttribute("aria-expanded", "false");
    void addStep(item.dataset.addKind);
  });

  rail.querySelectorAll(".fkb-rail-step").forEach((node) => {
    const stepName = node.dataset.step;
    node.addEventListener("click", (event) => {
      if (event.target.closest("[data-step-act]")) return;
      selectStep(stepName);
    });
    node.addEventListener("keydown", (event) => {
      if (event.target.closest("[data-step-act]")) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectStep(stepName);
      }
    });
  });

  rail.querySelectorAll("[data-step-act]").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      const node = button.closest("[data-step]");
      const step = stepsOf(wf).find((candidate) => candidate.name === node?.dataset.step);
      if (!step) return;
      if (button.dataset.stepAct === "delete") void deleteStep(step);
      else if (button.dataset.stepAct === "duplicate") void duplicateStep(step);
    });
  });

  if (!isEditable()) return;

  let dragName = null;
  const railStepsRoot = $("#fkb-rail-steps", rail);
  railStepsRoot?.querySelectorAll(".fkb-rail-step[draggable='true']").forEach((node) => {
    node.addEventListener("dragstart", (event) => {
      dragName = node.dataset.step;
      node.classList.add("dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", dragName);
      }
    });
    node.addEventListener("dragend", () => {
      dragName = null;
      railStepsRoot
        .querySelectorAll(".fkb-rail-step")
        .forEach((n) => n.classList.remove("dragging", "drop-target"));
    });
    node.addEventListener("dragover", (event) => {
      if (!dragName || dragName === node.dataset.step) return;
      event.preventDefault();
      node.classList.add("drop-target");
    });
    node.addEventListener("dragleave", () => node.classList.remove("drop-target"));
    node.addEventListener("drop", (event) => {
      event.preventDefault();
      node.classList.remove("drop-target");
      if (!dragName || dragName === node.dataset.step) return;
      const names = stepsOf().map((step) => step.name);
      const from = names.indexOf(dragName);
      const target = names.indexOf(node.dataset.step);
      if (from < 0 || target < 0) return;
      let to = target;
      if (from < target) to -= 1;
      if (to === from) return;
      void moveStepTo(dragName, to);
    });
  });
}

function selectStep(name) {
  if (!builder.ui?.workflow) return;
  if (!stepsOf().some((step) => step.name === name)) return;
  const same = builder.ui.mode === "step" && builder.ui.selectedStep === name;
  if (same) return;
  // Drafts are persisted live in state.drafts, so switching never blocks or discards edits.
  builder.ui.mode = "step";
  builder.ui.selectedStep = name;
  builder.ui.currentDraft = null;
  builder.ui.currentDraftCode = null;
  state.selectedStep = name;
  renderRail();
  renderMainArea();
  syncDirtyFlag();
}

function updateDirtyIndicators() {
  if (!builder.ui?.workflow) return;
  const wf = builder.ui.workflow;
  for (const step of stepsOf(wf)) {
    const draft = getDraft(wf.name, step.name);
    const dirty = Boolean(draft && draftDiffers(normalizeStep({ ...step, ...draft }), step));
    const dot = $(`[data-draft-dot="${cssEscape(step.name)}"]`);
    if (dot) dot.hidden = !dirty;
    const node = $(`.fkb-rail-step[data-step="${cssEscape(step.name)}"]`);
    node?.classList.toggle("has-draft", dirty);
  }
  const dirty = builder.ui.currentDraft && currentStep() ? draftDiffers(builder.ui.currentDraft, currentStep()) : false;
  const pill = $("[data-testid='step-dirty']");
  if (pill) pill.hidden = !dirty;
  const restore = $("[data-testid='restore-step']");
  if (restore) restore.hidden = !dirty;
}

function cssEscape(value) {
  if (typeof CSS !== "undefined" && CSS.escape) return CSS.escape(String(value));
  return String(value).replace(/["\\]/g, "\\$&");
}

/* ------------------------------------------------------------- main area */

export { renderBuilder, destroyBuilder, disposeBuilder, renderTopbar, renderRail, updateDirtyIndicators };
