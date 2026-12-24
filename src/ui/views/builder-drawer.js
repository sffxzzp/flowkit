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

function hasWebhookTrigger() {
  return (builder.ui?.workflow?.triggers || []).some((trigger) => trigger.type === "webhook");
}

function webhookSimDraft() {
  if (!builder.ui) return { method: "POST", headers: "{}", query: "{}", body: "{}" };
  if (!builder.ui.webhookSimDraft) {
    const trigger = (builder.ui.workflow?.triggers || []).find((entry) => entry.type === "webhook");
    const method =
      trigger?.method && String(trigger.method).toUpperCase() !== "ANY"
        ? String(trigger.method).toUpperCase()
        : "POST";
    builder.ui.webhookSimDraft = {
      method,
      headers: "{}",
      query: "{}",
      body: getSavedPayloadRaw(workflowName()),
    };
  }
  return builder.ui.webhookSimDraft;
}

function parseJsonObjectField(raw, fieldLabel) {
  const text = String(raw ?? "").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(t("builder.webhookInvalidJson", { field: fieldLabel }));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(t("builder.webhookInvalidJson", { field: fieldLabel }));
  }
  return parsed;
}

function parseJsonBodyField(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(t("builder.webhookInvalidJson", { field: t("builder.webhookBody") }));
  }
}

async function sendWebhookSimulation() {
  if (!builder.ui?.workflow) return;
  const ui = builder.ui;
  const wfName = ui.workflow.name;
  const draft = webhookSimDraft();
  let payload;
  try {
    payload = {
      method: draft.method || "POST",
      headers: parseJsonObjectField(draft.headers, t("builder.webhookHeaders")),
      query: parseJsonObjectField(draft.query, t("builder.webhookQuery")),
      body: parseJsonBodyField(draft.body),
    };
  } catch (err) {
    ui.webhookSim = { running: false, result: null, error: err?.message || String(err) };
    renderDrawer();
    revealWebhookResult();
    return;
  }
  ui.webhookSim = { running: true, result: null, error: null };
  renderDrawer();
  try {
    const result = await api(`/api/workflows/${encodeURIComponent(wfName)}/test-webhook`, "POST", payload);
    if (!isCurrentUi(ui, wfName)) return;
    ui.webhookSim = { running: false, result, error: null };
  } catch (err) {
    if (!isCurrentUi(ui, wfName)) return;
    ui.webhookSim = { running: false, result: null, error: err?.message || String(err) };
  }
  renderDrawer();
  revealWebhookResult();
}

function revealWebhookResult() {
  const body = $(".fkb-drawer-body");
  const target = $("[data-testid='webhook-sim-result']");
  if (!body || !target) return;
  const bodyRect = body.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (targetRect.top > bodyRect.bottom - 48) {
    body.scrollTop += targetRect.top - bodyRect.top - 8;
  }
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
  const hasWebhook = hasWebhookTrigger();
  let tab = builder.ui.drawerTab || "test";
  if (tab === "webhook" && !hasWebhook) tab = "test";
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
        ${
          hasWebhook
            ? `<button type="button" class="fkb-drawer-tab ${tab === "webhook" ? "active" : ""}" data-drawer-tab="webhook" data-testid="drawer-tab-webhook">
                ⇄ ${h(t("builder.drawerWebhook"))}
              </button>`
            : ""
        }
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
        ${
          hasWebhook
            ? `<div class="fkb-drawer-panel ${tab === "webhook" ? "active" : ""}" data-drawer-panel="webhook" data-testid="drawer-panel-webhook">
                ${drawerWebhookHtml()}
              </div>`
            : ""
        }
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
  bindDrawerWebhook();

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

function drawerWebhookHtml() {
  const draft = webhookSimDraft();
  const sim = builder.ui?.webhookSim || null;
  const methods = ["POST", "GET", "PUT", "PATCH", "DELETE"];
  if (draft.method && !methods.includes(draft.method)) methods.unshift(draft.method);
  const response = sim?.result?.response ?? null;
  let resultHtml = "";
  if (sim?.running) {
    resultHtml = `<div class="fkb-drawer-empty">${h(t("builder.webhookSending"))}</div>`;
  } else if (sim?.error) {
    resultHtml = `<div class="fkb-test-error" data-testid="webhook-sim-error">${h(sim.error)}</div>`;
  } else if (sim?.result) {
    const result = sim.result;
    const steps = Array.isArray(result.steps) ? result.steps : [];
    const logs = Array.isArray(result.logs) ? result.logs : [];
    const headers = response?.headers && typeof response.headers === "object" ? response.headers : {};
    let bodyText = "";
    if (response) {
      if (typeof response.body === "string") bodyText = response.body;
      else bodyText = formatJson(response.body ?? null);
    }
    resultHtml = `
      <div class="fkb-run-head">
        ${statusPill(result.status || "queued", { duration: result.durationMs })}
        ${result.runId ? `<span class="fkb-run-id" data-testid="webhook-sim-run-id">${h(result.runId)}</span>` : ""}
        <span class="fkb-spacer"></span>
        ${result.runId ? `<a class="fkb-btn xs" href="#/runs/${encodeURIComponent(result.runId)}">${h(t("builder.openFullRun"))} ↗</a>` : ""}
      </div>
      ${result.error ? `<div class="fkb-test-error">${h(result.error)}</div>` : ""}
      <div class="fkb-test-grid">
        <div class="fkb-data-card">
          <div class="fkb-data-card-head"><span>${h(t("builder.webhookResponse"))}</span><span class="fkb-spacer"></span>
            <span class="badge ${response ? "green" : "gray"}" data-testid="webhook-sim-response-status">${response ? h(String(response.status ?? 200)) : "—"}</span>
          </div>
          ${
            response
              ? `<div class="fkb-webhook-resp">
                  <div class="fkb-webhook-resp-label">${h(t("builder.webhookResponseHeaders"))}</div>
                  <pre class="fkb-json" data-testid="webhook-sim-response-headers">${h(formatJson(headers))}</pre>
                  <div class="fkb-webhook-resp-label">${h(t("builder.webhookResponseBody"))}</div>
                  <pre class="fkb-json" data-testid="webhook-sim-response-body">${h(bodyText)}</pre>
                </div>`
              : `<div class="fkb-log-empty">${h(t("builder.webhookNoResponse"))}</div>`
          }
        </div>
        <div class="fkb-data-card">
          <div class="fkb-data-card-head"><span>${h(t("builder.webhookSteps"))}</span><span class="fkb-spacer"></span><span>${steps.length}</span></div>
          <pre class="fkb-json" data-testid="webhook-sim-steps">${h(
            formatJson(
              steps.map((entry) => ({
                step: entry.step,
                status: entry.status,
                durationMs: entry.duration_ms ?? entry.durationMs ?? null,
                data: entry.data ?? null,
                error: entry.error ?? null,
              }))
            )
          )}</pre>
        </div>
        <div class="fkb-data-card fkb-webhook-logs">
          <div class="fkb-data-card-head"><span>${h(t("builder.webhookLogs"))}</span><span class="fkb-spacer"></span><span>${logs.length}</span></div>
          <div data-testid="webhook-sim-logs">${logsHtml(logs)}</div>
        </div>
      </div>`;
  }
  return `
    <div class="fkb-webhook-sim" data-testid="webhook-sim">
      <div class="fkb-payload-toolbar">
        <span class="fkb-hint">${h(t("builder.webhookSimHint"))}</span>
        <span class="fkb-spacer"></span>
        <button type="button" class="fkb-btn primary sm" data-testid="webhook-sim-send" ${
          sim?.running ? "disabled" : ""
        }>${h(sim?.running ? t("builder.webhookSending") : t("builder.webhookSend"))}</button>
      </div>
      <div class="fkb-webhook-sim-form">
        <div class="fkb-field"><label>${h(t("builder.webhookMethod"))}</label>
          <select class="fkb-select fkb-input" data-webhook-sim-field="method" data-testid="webhook-sim-method">
            ${methods
              .map(
                (method) =>
                  `<option value="${method}" ${draft.method === method ? "selected" : ""}>${method}</option>`
              )
              .join("")}
          </select></div>
        <div class="fkb-field"><label>${h(t("builder.webhookHeaders"))}</label>
          <textarea class="fkb-input fkb-textarea" data-webhook-sim-field="headers" data-testid="webhook-sim-headers" spellcheck="false" wrap="off">${h(
            draft.headers
          )}</textarea></div>
        <div class="fkb-field"><label>${h(t("builder.webhookQuery"))}</label>
          <textarea class="fkb-input fkb-textarea" data-webhook-sim-field="query" data-testid="webhook-sim-query" spellcheck="false" wrap="off">${h(
            draft.query
          )}</textarea></div>
        <div class="fkb-field fkb-webhook-body"><label>${h(t("builder.webhookBody"))}</label>
          <textarea class="fkb-input fkb-textarea" data-webhook-sim-field="body" data-testid="webhook-sim-body" spellcheck="false" wrap="off">${h(
            draft.body
          )}</textarea></div>
      </div>
      <div class="fkb-webhook-sim-result">${resultHtml}</div>
    </div>`;
}

function bindDrawerWebhook() {
  const root = $("[data-testid='webhook-sim']");
  if (!root || !builder.ui) return;
  const draft = webhookSimDraft();
  root.querySelectorAll("[data-webhook-sim-field]").forEach((field) => {
    const key = field.dataset.webhookSimField;
    const update = () => {
      if (!builder.ui) return;
      const current = webhookSimDraft();
      current[key] = field.value;
    };
    field.addEventListener("input", update);
    field.addEventListener("change", update);
  });
  root.querySelector("[data-testid='webhook-sim-send']")?.addEventListener("click", () => {
    if (!builder.ui) return;
    root.querySelectorAll("[data-webhook-sim-field]").forEach((field) => {
      const current = webhookSimDraft();
      current[field.dataset.webhookSimField] = field.value;
    });
    void sendWebhookSimulation();
  });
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
