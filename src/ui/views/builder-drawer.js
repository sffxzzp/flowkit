/* Collapsible execution drawer rendering and payload bindings. */

import { $, DEFAULT_DRAWER_HEIGHT, STATUS_TONE, TERMINAL, builder, formatJson, getSavedPayloadRaw, isCurrentUi, logsHtml, savePayloadRaw, statusPill, workflowName } from "./builder-core.js";
import { api } from "../lib/api.js";
import { copyText, fmtDuration, fmtTime, h, shortId, toast } from "../lib/dom.js";
import { statusLabel, t } from "../lib/i18n.js";

function ensureDrawerOpen(tab) {
  if (!builder.ui) return;
  builder.ui.drawerOpen = true;
  if (tab) builder.ui.drawerTab = tab;
  if (tab === "history") {
    void loadWorkflowHistory();
    return;
  }
  renderDrawer();
}

async function loadWorkflowHistory() {
  const ui = builder.ui;
  const wfName = ui?.workflow?.name;
  if (!ui || !wfName) return;
  ui.historyLoading = true;
  ui.historyError = null;
  renderDrawer();
  try {
    const data = await api(`/api/runs?workflow=${encodeURIComponent(wfName)}&limit=20`);
    if (!isCurrentUi(ui, wfName)) return;
    ui.history = Array.isArray(data?.runs) ? data.runs : [];
    ui.historyLoading = false;
  } catch (err) {
    if (!isCurrentUi(ui, wfName)) return;
    ui.historyError = err?.message || String(err);
    ui.historyLoading = false;
  }
  renderDrawer();
}

function renderDrawer() {
  const slot = $("#fkb-drawer-slot");
  if (!slot || !builder.ui) return;
  const previousBody = $(".fkb-drawer-body", slot);
  const scrollTop = previousBody?.scrollTop ?? 0;
  const open = builder.ui.drawerOpen;
  const tab = builder.ui.drawerTab || "test";
  const run = builder.ui.run;
  const test = builder.ui.stepTest;
  const testTone = test?.running ? "blue" : STATUS_TONE[test?.status] || "gray";
  const runTone = run?.status ? STATUS_TONE[run.status] || "gray" : "gray";

  slot.innerHTML = `
    <section class="fkb-drawer ${open ? "open" : ""}" data-testid="execution-drawer" style="--fkb-drawer-h:${Number(
      builder.ui.drawerHeight || DEFAULT_DRAWER_HEIGHT
    )}px">
      <div class="fkb-drawer-resizer" data-testid="drawer-resizer" title="Resize"></div>
      <div class="fkb-drawer-bar">
        <button type="button" class="fkb-drawer-tab ${tab === "test" ? "active" : ""}" data-drawer-tab="test" data-testid="drawer-tab-test">
          ${test?.status || test?.running ? `<span class="fkb-status-dot status-${h(test.running ? "running" : test.status)}"></span>` : ""}
          ${h(t("builder.drawerStepTest"))}
        </button>
        <button type="button" class="fkb-drawer-tab ${tab === "run" ? "active" : ""}" data-drawer-tab="run" data-testid="drawer-tab-run">
          ${run?.status ? `<span class="fkb-status-dot status-${h(run.status)}"></span>` : ""}
          ${h(t("builder.drawerWorkflowRun"))}
        </button>
        <button type="button" class="fkb-drawer-tab ${tab === "history" ? "active" : ""}" data-drawer-tab="history" data-testid="drawer-tab-history">
          ${h(t("builder.drawerHistory"))}
        </button>
        <button type="button" class="fkb-drawer-tab ${tab === "payload" ? "active" : ""}" data-drawer-tab="payload" data-testid="drawer-tab-payload">
          { } ${h(t("builder.testData"))}
        </button>
        <span class="fkb-drawer-bar-summary">
          ${
            test?.running
              ? `<span class="fkb-status-pill ${testTone}">${h(t("builder.testing"))}</span>`
              : test?.status
                ? statusPill(test.status, { duration: test.durationMs })
                : run?.status
                  ? statusPill(run.status, { duration: run.durationMs })
                  : `<span>${h(t("builder.testDataHint"))}</span>`
          }
        </span>
        <button type="button" class="fkb-icon-btn sm fkb-drawer-toggle" data-testid="toggle-drawer" title="${h(
          open ? t("builder.collapse") : t("builder.expand")
        )}" aria-expanded="${open}"><span class="fkb-chevron">▴</span></button>
      </div>
      <div class="fkb-drawer-body">
        <div class="fkb-drawer-panel ${tab === "test" ? "active" : ""}" data-drawer-panel="test" data-testid="drawer-panel-test">
          ${drawerTestHtml(test)}
        </div>
        <div class="fkb-drawer-panel ${tab === "run" ? "active" : ""}" data-drawer-panel="run" data-testid="drawer-panel-run">
          ${drawerRunHtml(run)}
        </div>
        <div class="fkb-drawer-panel ${tab === "history" ? "active" : ""}" data-drawer-panel="history" data-testid="drawer-panel-history">
          ${drawerHistoryHtml()}
        </div>
        <div class="fkb-drawer-panel ${tab === "payload" ? "active" : ""}" data-drawer-panel="payload" data-testid="drawer-panel-payload">
          ${drawerPayloadHtml()}
        </div>
      </div>
    </section>`;

  const drawer = $(".fkb-drawer", slot);
  const body = $(".fkb-drawer-body", slot);
  if (body) body.scrollTop = scrollTop;

  slot.querySelectorAll("[data-drawer-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!builder.ui) return;
      const nextTab = button.dataset.drawerTab;
      builder.ui.drawerTab = nextTab;
      builder.ui.drawerOpen = true;
      if (nextTab === "history") {
        void loadWorkflowHistory();
        return;
      }
      renderDrawer();
    });
  });
  $("[data-testid='history-refresh']", slot)?.addEventListener("click", () => {
    void loadWorkflowHistory();
  });
  $("[data-testid='toggle-drawer']", slot)?.addEventListener("click", () => {
    if (!builder.ui) return;
    builder.ui.drawerOpen = !builder.ui.drawerOpen;
    renderDrawer();
  });

  bindDrawerPayload();
  bindDrawerCopy();

  // Resizer
  const resizer = $(".fkb-drawer-resizer", slot);
  resizer?.addEventListener("pointerdown", (event) => {
    if (!builder.ui || !drawer) return;
    event.preventDefault();
    const shell = $(".fkb-shell");
    if (!shell) return;
    const shellRect = shell.getBoundingClientRect();
    resizer.classList.add("dragging");
    resizer.setPointerCapture?.(event.pointerId);
    const onMove = (moveEvent) => {
      const mobile = window.matchMedia?.("(max-width: 900px)")?.matches ?? false;
      const maxHeight = mobile
        ? Math.max(120, window.innerHeight * 0.65)
        : Math.max(160, shellRect.height * 0.68);
      const height = Math.min(Math.max(120, shellRect.bottom - moveEvent.clientY), maxHeight);
      builder.ui.drawerHeight = Math.round(height);
      drawer.style.setProperty("--fkb-drawer-h", `${builder.ui.drawerHeight}px`);
    };
    const onUp = () => {
      resizer.classList.remove("dragging");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

function drawerTestHtml(test) {
  if (!test || (!test.running && !test.status)) {
    return `<div class="fkb-drawer-empty"><strong>${h(t("builder.drawerStepTest"))}</strong>${h(
      t("builder.saveFirst")
    )}</div>`;
  }
  if (test.running) {
    return `<div class="fkb-drawer-empty"><strong>${h(t("builder.testing"))}</strong>${h(
      test.step ? t("builder.testTitle", { name: test.step }) : ""
    )}</div>`;
  }
  const logs = Array.isArray(test.logs) ? test.logs : [];
  return `
    <div class="fkb-run-head">
      ${statusPill(test.status, { duration: test.durationMs })}
      ${test.step ? `<span class="fkb-run-id">${h(test.step)}</span>` : ""}
      ${test.runId ? `<span class="fkb-run-id">${h(test.runId)}</span>` : ""}
      <span class="fkb-spacer"></span>
      <button type="button" class="fkb-btn xs" data-copy-test-exports data-testid="copy-test-exports">${h(
        t("builder.testCopyJson")
      )}</button>
    </div>
    ${test.error ? `<div class="fkb-test-error">${h(test.error)}</div>` : ""}
    <div class="fkb-test-grid">
      <div class="fkb-data-card">
        <div class="fkb-data-card-head"><span>${h(t("builder.testOutput"))}</span><span class="fkb-spacer"></span><span>${h(
          statusLabel(test.status)
        )}${test.durationMs != null ? ` · ${h(fmtDuration(test.durationMs))}` : ""}</span></div>
        ${
          test.exports === undefined || test.exports === null
            ? `<div class="fkb-log-empty">${h(t("builder.testNoOutput"))}</div>`
            : `<pre class="fkb-json" data-testid="test-exports">${h(formatJson(test.exports))}</pre>`
        }
      </div>
      <div class="fkb-data-card">
        <div class="fkb-data-card-head"><span>${h(t("builder.testLogs"))}</span><span class="fkb-spacer"></span><span>${logs.length}</span></div>
        ${logsHtml(logs)}
      </div>
    </div>`;
}

function drawerRunHtml(run) {
  if (!run || !run.id) {
    return `<div class="fkb-drawer-empty"><strong>${h(t("builder.drawerWorkflowRun"))}</strong>${h(
      t("builder.drawerNoRun")
    )}</div>`;
  }
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const logs = Array.isArray(run.logs) ? run.logs : [];
  const active = !TERMINAL.has(run.status);
  return `
    <div class="fkb-run-head">
      ${statusPill(run.status || "queued", { duration: run.durationMs })}
      <span class="fkb-run-id" data-testid="run-id">${h(run.id)}</span>
      <span class="fkb-spacer"></span>
      ${
        active
          ? `<span class="fkb-hint">${h(t("builder.runInProgress"))}</span>`
          : ""
      }
      <a class="fkb-btn xs" href="#/runs/${encodeURIComponent(run.id)}" data-testid="open-run-detail">${h(
        t("builder.openFullRun")
      )} ↗</a>
    </div>
    ${run.error ? `<div class="fkb-test-error">${h(run.error)}</div>` : ""}
    ${
      steps.length
        ? `<div class="fkb-run-steps" data-testid="run-steps">
            ${steps
              .map(
                (entry) => `<div class="fkb-run-step" data-step="${h(entry.step)}" data-status="${h(entry.status)}">
                  <span class="fkb-status-dot status-${h(entry.status)}"></span>
                  <span class="fkb-step-name">${h(entry.step)}</span>
                  <span class="fkb-badge">${h(statusLabel(entry.status))}</span>
                  ${
                    entry.duration_ms != null || entry.durationMs != null
                      ? `<span class="fkb-run-time">${h(fmtDuration(entry.duration_ms ?? entry.durationMs))}</span>`
                      : ""
                  }
                  <span class="fkb-spacer"></span>
                  ${entry.error ? `<span class="fkb-run-step-err">${h(entry.error)}</span>` : ""}
                </div>`
              )
              .join("")}
          </div>`
        : ""
    }
    <div class="fkb-test-grid">
      <div class="fkb-data-card">
        <div class="fkb-data-card-head"><span>${h(t("builder.logs"))}</span><span class="fkb-spacer"></span><span>${logs.length}</span></div>
        <div data-testid="run-sse-logs">${logsHtml(logs)}</div>
      </div>
      <div class="fkb-data-card">
        <div class="fkb-data-card-head"><span>${h(t("builder.exports"))}</span><span class="fkb-spacer"></span><span>${steps.length}</span></div>
        ${
          steps.length
            ? `<div class="fkb-json" data-testid="run-steps-output">${h(
                formatJson(
                  Object.fromEntries(
                    steps.map((entry) => [entry.step, { status: entry.status, data: entry.data ?? null }])
                  )
                )
              )}</div>`
            : `<div class="fkb-log-empty">${h(t("builder.noExports"))}</div>`
        }
      </div>
    </div>`;
}

function drawerHistoryHtml() {
  const ui = builder.ui;
  const wfName = ui?.workflow?.name || "";
  const allLink = `#/runs?workflow=${encodeURIComponent(wfName)}`;
  const head = `<div class="fkb-run-head">
    <strong class="fkb-history-title">${h(t("builder.drawerHistory"))}</strong>
    <span class="fkb-spacer"></span>
    <button type="button" class="fkb-btn xs" data-testid="history-refresh">${h(t("common.refresh"))}</button>
    <a class="fkb-btn xs" href="${allLink}" data-testid="history-view-all">${h(t("builder.historyViewAll"))} ↗</a>
  </div>`;
  if (ui?.historyLoading && !ui?.history) {
    return `${head}<div class="fkb-drawer-empty">${h(t("builder.historyLoading"))}</div>`;
  }
  if (ui?.historyError) {
    return `${head}<div class="fkb-test-error">${h(ui.historyError)}</div>`;
  }
  const runs = Array.isArray(ui?.history) ? ui.history : [];
  if (!runs.length) {
    return `${head}<div class="fkb-drawer-empty"><strong>${h(t("builder.drawerHistory"))}</strong>${h(
      t("builder.historyEmpty")
    )}</div>`;
  }
  return `${head}
    <div class="fkb-history-list" data-testid="builder-history-list">
      ${runs
        .map(
          (entry) => `<a class="fkb-history-row" href="#/runs/${encodeURIComponent(entry.id)}" data-testid="builder-history-row" data-status="${h(entry.status)}">
            ${statusPill(entry.status)}
            <span class="fkb-history-id mono">${h(shortId(entry.id))}</span>
            <span class="fkb-history-trigger">${h(entry.trigger || "")}</span>
            <span class="fkb-spacer"></span>
            <span class="fkb-history-time">${h(fmtTime(entry.started_at))}</span>
            <span class="fkb-history-dur">${h(fmtDuration(entry.duration_ms))}</span>
          </a>`
        )
        .join("")}
    </div>`;
}

function drawerPayloadHtml() {
  const raw = getSavedPayloadRaw(workflowName());
  return `
    <div class="fkb-payload-wrap">
      <div class="fkb-payload-toolbar">
        <span class="fkb-hint">${h(t("builder.testDataHint"))}</span>
        <span class="fkb-spacer"></span>
        <span class="fkb-payload-ok" data-payload-status data-testid="payload-valid"></span>
        <button type="button" class="fkb-btn xs" data-testid="format-payload">${h(t("builder.formatJson"))}</button>
      </div>
      <textarea class="fkb-input fkb-textarea fkb-payload-editor" id="fkb-payload-editor" data-testid="test-payload" spellcheck="false" wrap="off">${h(
        raw
      )}</textarea>
      <div class="fkb-payload-error" data-payload-error data-testid="payload-error" hidden></div>
    </div>`;
}

function validatePayloadInput(textarea) {
  if (!textarea) return false;
  const errorEl = $("[data-payload-error]");
  const statusEl = $("[data-payload-status]");
  const raw = textarea.value;
  if (!raw.trim()) {
    if (errorEl) errorEl.hidden = true;
    if (statusEl) statusEl.textContent = "";
    return true;
  }
  try {
    JSON.parse(raw);
    if (errorEl) errorEl.hidden = true;
    if (statusEl) statusEl.textContent = "✓ valid";
    return true;
  } catch (err) {
    if (errorEl) {
      errorEl.hidden = false;
      errorEl.textContent = `${t("builder.invalidJson")}: ${err?.message || ""}`;
    }
    if (statusEl) statusEl.textContent = "";
    return false;
  }
}

function bindDrawerPayload() {
  const textarea = $("#fkb-payload-editor");
  if (!textarea || !builder.ui) return;
  const save = () => {
    savePayloadRaw(workflowName(), textarea.value);
  };
  textarea.addEventListener("input", () => {
    save();
    validatePayloadInput(textarea);
  });
  const formatBtn = $("[data-testid='format-payload']");
  formatBtn?.addEventListener("click", () => {
    try {
      const value = JSON.parse(textarea.value || "{}");
      textarea.value = JSON.stringify(value, null, 2);
      save();
      validatePayloadInput(textarea);
    } catch (err) {
      toast(`${t("builder.invalidJson")}: ${err?.message || ""}`, "err");
    }
  });
  validatePayloadInput(textarea);
}

function bindDrawerCopy() {
  $("[data-copy-test-exports]")?.addEventListener("click", () => {
    if (!builder.ui?.stepTest) return;
    copyText(formatJson(builder.ui.stepTest.exports ?? null));
  });
}

/* ------------------------------------------------------------- run + test */

export { ensureDrawerOpen, renderDrawer };
