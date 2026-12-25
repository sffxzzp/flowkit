import { api, state } from "../lib/api.js";
import {
  confirmDialog,
  copyText,
  debounce,
  fmtDuration,
  fmtTime,
  h,
  shortId,
  statusBadge,
  statusLabel,
  t,
  toast,
  topbar,
  topbarTitle,
  view,
  workflowDisplayName,
  workflowLabelHtml,
} from "../lib/dom.js";

const STATUS_FILTERS = [
  "all",
  "succeeded",
  "failed",
  "running",
  "queued",
  "suspended",
  "timed_out",
  "cancelled",
  "exited",
];

export function clearRunLive() {
  if (state.runSource) {
    try {
      state.runSource.close();
    } catch {
      /* ignore */
    }
    state.runSource = null;
  }
  if (state.runAutoTimer) {
    clearInterval(state.runAutoTimer);
    state.runAutoTimer = null;
  }
}

function buildRunsQuery() {
  const params = new URLSearchParams({
    limit: "50",
    offset: String(state.runs.offset),
  });
  if (state.runs.workflow) params.set("workflow", state.runs.workflow);
  if (state.runs.status) params.set("status", state.runs.status);
  if (state.runs.q) params.set("q", state.runs.q);
  return params;
}

function runRowsHtml(runs) {
  if (!runs.length) {
    return `<tr><td colspan="7" class="empty">${h(state.runs.q || state.runs.status || state.runs.workflow ? t("runs.noMatch") : t("runs.empty"))}</td></tr>`;
  }
  return runs
    .map(
      (run) => `<tr class="clickable" data-run="${h(run.id)}" data-testid="run-row" data-status="${h(run.status)}">
      <td data-label="${h(t("runs.colRun"))}"><span class="cell-main mono">${h(shortId(run.id))}</span><div class="cell-sub">${h(run.trigger)}</div></td>
      <td data-label="${h(t("runs.colWorkflow"))}"><a class="workflow-link" href="#/workflows/${encodeURIComponent(run.workflow)}" data-run-workflow="${h(run.workflow)}">${workflowLabelHtml(run.workflow)}</a>${
        workflowDisplayName(run.workflow) !== run.workflow
          ? `<div class="cell-sub" data-testid="run-workflow-id">${h(run.workflow)}</div>`
          : ""
      }</td>
      <td data-label="${h(t("runs.colStatus"))}">${statusBadge(run.status)}</td>
      <td data-label="${h(t("runs.colStarted"))}">${h(fmtTime(run.started_at))}</td>
      <td data-label="${h(t("runs.colDuration"))}">${h(fmtDuration(run.duration_ms))}</td>
      <td data-label="${h(t("runs.colError"))}"><span class="muted-sm">${h(run.error || "")}</span></td>
      <td class="actions-cell" style="text-align:right;white-space:nowrap">
        <button type="button" class="btn xs ghost danger" data-delete-run="${h(run.id)}" data-testid="delete-run" ${run.status === "running" ? "disabled" : ""}>${h(t("common.delete"))}</button>
      </td>
    </tr>`
    )
    .join("");
}

function hasActiveRun(runs) {
  return runs.some((run) => run.status === "running" || run.status === "queued");
}

function paintRange(data) {
  const rangeEl = document.getElementById("runs-range");
  if (!rangeEl) return;
  rangeEl.textContent = data.total
    ? t("runs.range", {
        from: state.runs.offset + 1,
        to: state.runs.offset + data.runs.length,
        total: data.total,
      })
    : "0";
  const totalEl = document.getElementById("runs-total");
  if (totalEl) totalEl.textContent = t("runs.totalRuns", { count: data.total ?? 0 });
  const prev = document.getElementById("runs-prev");
  const next = document.getElementById("runs-next");
  if (prev) prev.disabled = state.runs.offset === 0;
  if (next) next.disabled = state.runs.offset + data.runs.length >= data.total;
}

function bindRunRows() {
  const tbody = document.getElementById("runs-body");
  if (!tbody) return;
  tbody.querySelectorAll("[data-run]").forEach((row) => {
    row.addEventListener("click", (event) => {
      if (event.target.closest("a, button")) return;
      location.hash = "#/runs/" + encodeURIComponent(row.dataset.run);
    });
  });
  tbody.querySelectorAll("[data-delete-run]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const id = button.dataset.deleteRun;
      if (!id) return;
      const ok = await confirmDialog(
        t("runs.deleteTitle"),
        t("runs.deleteMessage", { id: shortId(id) }),
        t("common.delete")
      );
      if (!ok) return;
      button.disabled = true;
      try {
        await api(`/api/runs/${encodeURIComponent(id)}`, "DELETE");
        toast(t("runs.deleted"));
        await renderRuns();
      } catch (err) {
        toast(err.message, "err");
        button.disabled = false;
      }
    });
  });
}

export async function renderRuns(queryParams) {
  clearRunLive();
  if (queryParams && queryParams.has("workflow")) {
    state.runs.workflow = queryParams.get("workflow") || "";
    state.runs.offset = 0;
  }
  const [workflows, data] = await Promise.all([api("/api/workflows"), api(`/api/runs?${buildRunsQuery().toString()}`)]);
  state.workflows = Array.isArray(workflows) ? workflows : [];
  state.runs.total = data.total ?? 0;
  const focusSearch = Boolean(state.focusSearch);
  state.focusSearch = false;

  const actions = topbarTitle(
    t("runs.title"),
    `<a href="#/workflows">${h(t("runs.crumb"))}</a><span class="sep">/</span><span>${h(t("runs.title"))}</span>`
  );
  actions.innerHTML = `<button type="button" class="btn" id="runs-refresh" data-testid="runs-refresh">${h(t("runs.refresh"))}</button>`;

  const statuses = STATUS_FILTERS.filter(
    (status) =>
      status === "all" ||
      status === state.runs.status ||
      (data.runs || []).some((run) => run.status === status)
  );
  if (state.runs.status && !statuses.includes(state.runs.status)) statuses.push(state.runs.status);
  const extraStatuses = ["succeeded", "failed", "running", "queued", "suspended", "timed_out", "cancelled"];
  for (const status of extraStatuses) {
    if (!statuses.includes(status)) statuses.push(status);
  }

  view.innerHTML = `
    <div class="section">
      <div class="view-tabs" role="tablist">
        <a class="filter-pill active" href="#/runs" role="tab" aria-selected="true" data-testid="runs-tab-runs">${h(t("runs.tabRuns"))}</a>
        <a class="filter-pill" href="#/events" role="tab" aria-selected="false" data-testid="runs-tab-events">${h(t("runs.tabEvents"))}</a>
      </div>
      <div class="card">
        <div class="card-head">
          <select id="runs-workflow" data-testid="runs-workflow-filter" aria-label="${h(t("runs.workflowFilter"))}">
            <option value="">${h(t("runs.allWorkflows"))}</option>
            ${state.workflows
              .map(
                (wf) =>
                  `<option value="${h(wf.name)}" title="${h(wf.name)}"${state.runs.workflow === wf.name ? " selected" : ""}>${h(workflowDisplayName(wf.name))}</option>`
              )
              .join("")}
          </select>
          <input class="search" id="runs-q" data-testid="runs-search" type="search" placeholder="${h(t("runs.searchPlaceholder"))}" value="${h(state.runs.q)}" autocomplete="off">
          <span class="spacer"></span>
          <span class="meta-line" id="runs-total">${h(t("runs.totalRuns", { count: data.total ?? 0 }))}</span>
        </div>
        <div class="card-head" style="border-top:0;padding-top:10px">
          <div class="filter-bar" role="group" aria-label="${h(t("runs.colStatus"))}">
            ${statuses
              .map(
                (status) => `<button type="button" class="filter-pill${(state.runs.status || "all") === status ? " active" : ""}" data-status-filter="${status}" data-testid="runs-filter-${status}" aria-pressed="${(state.runs.status || "all") === status}">${h(status === "all" ? t("common.all") : statusLabel(status))}</button>`
              )
              .join("")}
          </div>
        </div>
        <div class="table-wrap">
          <table class="rtable runs-table">
            <thead><tr>
              <th>${h(t("runs.colRun"))}</th>
              <th>${h(t("runs.colWorkflow"))}</th>
              <th>${h(t("runs.colStatus"))}</th>
              <th>${h(t("runs.colStarted"))}</th>
              <th>${h(t("runs.colDuration"))}</th>
              <th>${h(t("runs.colError"))}</th>
              <th></th>
            </tr></thead>
            <tbody id="runs-body">${runRowsHtml(data.runs || [])}</tbody>
          </table>
        </div>
        <div class="pager">
          <button type="button" class="btn sm" id="runs-prev" data-testid="runs-prev" ${state.runs.offset === 0 ? "disabled" : ""}>← ${h(t("runs.newer"))}</button>
          <button type="button" class="btn sm" id="runs-next" data-testid="runs-next" ${state.runs.offset + (data.runs || []).length >= data.total ? "disabled" : ""}>${h(t("runs.older"))} →</button>
          <span class="spacer"></span>
          <span class="meta-line" id="runs-range"></span>
        </div>
      </div>
    </div>`;

  paintRange(data);
  bindRunRows();

  const reload = (options = {}) => {
    if (options.focusSearch) state.focusSearch = true;
    return renderRuns();
  };
  const debouncedSearch = debounce(() => {
    state.runs.offset = 0;
    state.focusSearch = true;
    void renderRuns();
  }, 250);

  document.getElementById("runs-workflow")?.addEventListener("change", (event) => {
    state.runs.workflow = event.target.value;
    state.runs.offset = 0;
    void renderRuns();
  });
  const searchInput = document.getElementById("runs-q");
  searchInput?.addEventListener("input", () => {
    state.runs.q = searchInput.value.trim();
    debouncedSearch();
  });
  document.querySelectorAll("[data-status-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.runs.status = button.dataset.statusFilter === "all" ? "" : button.dataset.statusFilter;
      state.runs.offset = 0;
      void renderRuns();
    });
  });
  document.getElementById("runs-refresh")?.addEventListener("click", () => void renderRuns());
  document.getElementById("runs-prev")?.addEventListener("click", () => {
    state.runs.offset = Math.max(0, state.runs.offset - 50);
    void renderRuns();
  });
  document.getElementById("runs-next")?.addEventListener("click", () => {
    state.runs.offset += 50;
    void renderRuns();
  });

  if (focusSearch) {
    queueMicrotask(() => {
      const input = document.getElementById("runs-q");
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });
  }

  if (hasActiveRun(data.runs || []) || Number(state.health?.running ?? 0) > 0) {
    startRunsAutoRefresh();
  }
}

function startRunsAutoRefresh() {
  if (state.runAutoTimer) clearInterval(state.runAutoTimer);
  state.runAutoTimer = setInterval(async () => {
    const searchInput = document.getElementById("runs-q");
    if (searchInput && document.activeElement === searchInput) return;
    try {
      const data = await api(`/api/runs?${buildRunsQuery().toString()}`);
      state.runs.total = data.total ?? 0;
      const tbody = document.getElementById("runs-body");
      if (tbody) tbody.innerHTML = runRowsHtml(data.runs || []);
      bindRunRows();
      paintRange(data);
      if (!hasActiveRun(data.runs || [])) {
        clearInterval(state.runAutoTimer);
        state.runAutoTimer = null;
      }
    } catch {
      /* keep the last table on transient refresh errors */
    }
  }, 3000);
}

export async function renderRun(id) {
  clearRunLive();
  const previousRunId = state.runDetail?.run?.id ?? null;
  const [detail, workflows] = await Promise.all([
    api(`/api/runs/${encodeURIComponent(id)}`),
    api("/api/workflows").catch(() => state.workflows || []),
  ]);
  state.workflows = Array.isArray(workflows) ? workflows : [];
  state.runDetail = detail;
  const run = detail.run;
  const steps = detail.steps || [];
  const logs = detail.logs || [];
  const parentRun = detail.parentRun || null;
  const childRuns = Array.isArray(detail.childRuns) ? detail.childRuns : [];
  if (previousRunId !== run.id) {
    state.runStep = null;
    state.runLogStep = null;
    state.runTab = "output";
  }
  if (state.runStep == null || !steps.some((step) => step.step === state.runStep)) {
    state.runStep = steps.length ? steps[steps.length - 1].step : null;
    state.runLogStep = null;
  }
  if (state.runTab !== "output" && state.runTab !== "logs" && state.runTab !== "event") {
    state.runTab = "output";
  }
  const active = run.status === "running" || run.status === "queued" || run.status === "suspended";
  const workflowHref = "#/workflows/" + encodeURIComponent(run.workflow);
  const workflowLabel = workflowDisplayName(run.workflow);
  const showWorkflowId = workflowLabel !== run.workflow;

  topbar.innerHTML = `
    <div class="topbar-title">
      <div class="crumbs"><a href="#/runs">${h(t("runs.backToRuns"))}</a><span class="sep">/</span><span class="mono">${h(shortId(run.id))}</span></div>
      <div style="display:flex;align-items:center;gap:8px;min-width:0">
        <h1><a class="workflow-link" href="${workflowHref}" data-testid="run-workflow-link" title="${h(run.workflow)}">${h(workflowLabel)}</a></h1>
        ${showWorkflowId ? `<span class="mono-sm" data-testid="run-workflow-id" title="${h(run.workflow)}">${h(run.workflow)}</span>` : ""}
        ${statusBadge(run.status)}
      </div>
    </div>
    <div class="spacer"></div>
    <div class="toolbar">
      ${run.status === "suspended" ? `<button type="button" class="btn" id="run-resume" data-testid="run-resume">${h(t("runs.resume"))}</button>` : ""}
      ${active ? `<button type="button" class="btn danger" id="run-cancel" data-testid="run-cancel">${h(t("runs.cancel"))}</button>` : `<button type="button" class="btn" id="run-replay" data-testid="run-replay">${h(t("runs.replay"))}</button>`}
      ${run.status !== "running" ? `<button type="button" class="btn danger" id="run-delete" data-testid="run-delete">${h(t("common.delete"))}</button>` : ""}
      <button type="button" class="btn" id="run-refresh" data-testid="run-refresh">${h(t("common.refresh"))}</button>
    </div>`;

  document.getElementById("run-refresh")?.addEventListener("click", () => void renderRun(run.id));
  document.getElementById("run-delete")?.addEventListener("click", async () => {
    const ok = await confirmDialog(
      t("runs.deleteTitle"),
      t("runs.deleteMessage", { id: shortId(run.id) }),
      t("common.delete")
    );
    if (!ok) return;
    try {
      await api(`/api/runs/${encodeURIComponent(run.id)}`, "DELETE");
      toast(t("runs.deleted"));
      location.hash = "#/runs";
    } catch (err) {
      toast(err.message, "err");
    }
  });
  document.getElementById("run-cancel")?.addEventListener("click", async () => {
    const ok = await confirmDialog(
      t("runs.cancelTitle"),
      t("runs.cancelMessage"),
      t("runs.cancelConfirm")
    );
    if (!ok) return;
    try {
      await api(`/api/runs/${encodeURIComponent(run.id)}/cancel`, "POST", {});
      toast(t("runs.cancelRequested"));
      setTimeout(() => void renderRun(run.id), 300);
    } catch (err) {
      toast(err.message, "err");
    }
  });
  document.getElementById("run-replay")?.addEventListener("click", async () => {
    try {
      const queued = await api(`/api/runs/${encodeURIComponent(run.id)}/replay`, "POST", {});
      toast(t("runs.replayStarted"));
      location.hash = "#/runs/" + encodeURIComponent(queued.runId);
    } catch (err) {
      toast(err.message, "err");
    }
  });
  document.getElementById("run-resume")?.addEventListener("click", async () => {
    try {
      await api(`/api/runs/${encodeURIComponent(run.id)}/resume`, "POST", {});
      toast(t("runs.resumeRequested"));
      setTimeout(() => void renderRun(run.id), 300);
    } catch (err) {
      toast(err.message, "err");
    }
  });

  const stepRows = steps
    .map(
      (step) => `<button type="button" class="run-step${step.step === state.runStep ? " selected" : ""}" data-run-step="${h(step.step)}" data-testid="run-step" data-step-status="${h(step.status)}">
        <span class="timeline-step-dot ${h(step.status)}"></span>
        <span class="run-step-main">
          <span class="run-step-name">${h(step.step)}</span>
          <span class="run-step-sub">${h(statusLabel(step.status))}</span>
        </span>
        <span class="run-step-duration">${h(fmtDuration(step.duration_ms))}</span>
      </button>`
    )
    .join("");

  view.innerHTML = `
    ${run.status === "suspended" ? `<div class="banner warn" style="margin-bottom:12px"><strong>${h(t("runs.suspendedTitle"))}</strong>&nbsp;${h(t("runs.suspendedMessage"))}</div>` : ""}
    <div class="grid-3">
      <div class="stat-card">
        <div class="stat-label">${h(t("runs.status"))}</div>
        <div class="stat-value" style="font-size:18px" data-testid="run-status" data-status="${h(run.status)}">${statusBadge(run.status)}</div>
        <div class="stat-sub">${h(t("runs.trigger"))} ${h(run.trigger)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">${h(t("common.duration"))}</div>
        <div class="stat-value">${h(fmtDuration(run.duration_ms))}</div>
        <div class="stat-sub">${h(fmtTime(run.started_at))}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">${h(t("runs.runId"))}</div>
        <div class="stat-value mono" style="font-size:12.5px;word-break:break-all">${h(run.id)}</div>
        <div class="stat-sub">${h(t("runs.stepCount", { count: steps.length, logs: logs.length }))}</div>
      </div>
    </div>
    ${
      parentRun || childRuns.length
        ? `<div class="card" style="margin-top:12px" data-testid="run-relations"><div class="card-body" style="display:flex;flex-direction:column;gap:10px">
            ${
              parentRun
                ? `<div class="meta-line" data-testid="run-parent">
                    <span class="section-label">${h(t("runs.parentRun"))}</span>
                    <a href="#/runs/${encodeURIComponent(parentRun.id)}" data-testid="run-parent-link" style="display:inline-flex;align-items:center;gap:6px;text-decoration:none">
                      ${statusBadge(parentRun.status)}
                      <span class="workflow-label">${h(parentRun.displayName || workflowDisplayName(parentRun.workflow))}</span>
                      <span class="muted-sm mono">${h(shortId(parentRun.id))}</span>
                    </a>
                  </div>`
                : ""
            }
            ${
              childRuns.length
                ? `<div data-testid="run-children">
                    <div class="section-label" style="margin-bottom:6px">${h(t("runs.childRuns"))} · ${childRuns.length}</div>
                    <div style="display:flex;flex-wrap:wrap;gap:10px">
                      ${childRuns
                        .map(
                          (child) =>
                            `<a href="#/runs/${encodeURIComponent(child.id)}" data-testid="run-child-link" data-child-run="${h(child.id)}" style="display:inline-flex;align-items:center;gap:6px;text-decoration:none">
                              ${statusBadge(child.status)}
                              <span class="workflow-label">${h(child.displayName || workflowDisplayName(child.workflow))}</span>
                              <span class="muted-sm">${h(fmtDuration(child.durationMs))}</span>
                            </a>`
                        )
                        .join("")}
                    </div>
                  </div>`
                : ""
            }
          </div></div>`
        : ""
    }
    ${run.error ? `<div class="banner err" style="margin-top:12px"><strong>${h(t("common.error"))}:</strong>&nbsp;${h(run.error)}</div>` : ""}
    <div class="split" style="margin-top:14px">
      <div class="card steps-panel">
        <div class="card-head"><h2>${h(t("runs.steps"))}</h2><span class="spacer"></span><span class="meta-line">${steps.length}</span></div>
        ${stepRows ? `<div class="run-timeline" data-testid="run-step-timeline">${stepRows}</div>` : `<div class="empty">${h(t("runs.noSteps"))}</div>`}
      </div>
      <div class="card" style="overflow:hidden">
        <div class="tabs">
          <button type="button" data-run-tab="output" class="${state.runTab === "output" ? "active" : ""}">${h(t("runs.output"))}</button>
          <button type="button" data-run-tab="logs" class="${state.runTab === "logs" ? "active" : ""}">${h(t("runs.logs"))}<span class="badge gray" style="padding:0 5px;font-size:10px">${logs.length}</span></button>
          <button type="button" data-run-tab="event" class="${state.runTab === "event" ? "active" : ""}">${h(t("runs.event"))}</button>
        </div>
        <div class="results-body" id="run-tab-body"></div>
      </div>
    </div>`;

  view.querySelectorAll("[data-run-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      state.runTab = button.dataset.runTab;
      view.querySelectorAll("[data-run-tab]").forEach((candidate) => candidate.classList.toggle("active", candidate === button));
      paintRunTab();
    });
  });
  view.querySelectorAll("[data-run-step]").forEach((row) => {
    row.addEventListener("click", () => {
      state.runStep = row.dataset.runStep;
      state.runLogStep = row.dataset.runStep;
      state.runTab = "logs";
      view.querySelectorAll("[data-run-step]").forEach((candidate) => candidate.classList.toggle("selected", candidate === row));
      view.querySelectorAll("[data-run-tab]").forEach((candidate) => candidate.classList.toggle("active", candidate.dataset.runTab === "logs"));
      paintRunTab();
    });
  });
  paintRunTab();

  if (run.status === "queued" || run.status === "running" || run.status === "suspended") {
    startRunStream(run.id);
  }
}

function selectedStep() {
  if (!state.runDetail) return null;
  return (state.runDetail.steps || []).find((entry) => entry.step === state.runStep) || null;
}

function filteredLogs() {
  const all = state.runDetail?.logs || [];
  if (!state.runLogStep) return all;
  return all.filter((log) => log.step === state.runLogStep);
}

function logLine(log) {
  return `<div class="log-line ${h(log.level)}"><span class="ts">${h(fmtTime(log.ts))}</span>${log.step ? `<span class="step">${h(log.step)}</span>` : ""}<span class="msg">${h(log.message)}</span></div>`;
}

function logsText(logs) {
  return logs
    .map((log) => `[${log.ts}]${log.step ? ` [${log.step}]` : ""} ${String(log.level || "info").toUpperCase()} ${log.message}`)
    .join("\n");
}

function paintRunTab() {
  const box = document.getElementById("run-tab-body");
  if (!box || !state.runDetail) return;

  if (state.runTab === "logs") {
    const logs = filteredLogs();
    const filter = state.runLogStep
      ? `<div class="log-filter-bar">
          <span>${h(t("runs.logsFiltered", { step: state.runLogStep }))}</span>
          <span class="spacer"></span>
          <button type="button" class="btn xs" id="run-logs-all" data-testid="run-logs-all">${h(t("runs.showAllLogs"))}</button>
        </div>`
      : "";
    box.innerHTML = `
      <div class="results-toolbar">
        <span class="section-label">${h(t("runs.logs"))}</span>
        <span class="spacer"></span>
        <button type="button" class="btn xs" id="run-copy-logs" data-testid="copy-logs">${h(t("runs.copyLogs"))}</button>
      </div>
      ${filter}
      <div class="log-list" id="run-log-box" data-testid="run-logs">${logs.length ? logs.map(logLine).join("") : `<div class="log-empty">${h(t("runs.noLogs"))}</div>`}</div>`;
    const logBox = document.getElementById("run-log-box");
    if (logBox) logBox.scrollTop = logBox.scrollHeight;
    document.getElementById("run-logs-all")?.addEventListener("click", () => {
      state.runLogStep = null;
      paintRunTab();
    });
    document.getElementById("run-copy-logs")?.addEventListener("click", () => {
      copyText(logsText(logs), t("runs.copiedLogs"));
    });
    return;
  }

  if (state.runTab === "event") {
    let event = null;
    try {
      event = JSON.parse(state.runDetail.run.event || "null");
    } catch {
      event = state.runDetail.run.event;
    }
    const text = JSON.stringify(event, null, 2);
    box.innerHTML = `
      <div class="results-toolbar">
        <span class="section-label">${h(t("runs.eventPayload"))}</span>
        <span class="spacer"></span>
        <button type="button" class="btn xs" id="run-copy-event" data-testid="copy-event">${h(t("runs.copyEvent"))}</button>
      </div>
      <pre class="json" data-testid="run-event">${h(text)}</pre>`;
    document.getElementById("run-copy-event")?.addEventListener("click", () => {
      copyText(text, t("runs.copiedEvent"));
    });
    return;
  }

  const step = selectedStep();
  if (!step) {
    box.innerHTML = `<div class="empty">${h(t("runs.noSteps"))}</div>`;
    return;
  }
  const data = step.data == null ? null : step.data;
  const text = JSON.stringify(data, null, 2);
  box.innerHTML = `
    <div class="results-toolbar">
      <span class="mono" style="font-weight:600">${h(step.step)}</span>
      ${statusBadge(step.status)}
      <span class="muted-sm">${h(fmtDuration(step.duration_ms))}</span>
      <span class="spacer"></span>
      <button type="button" class="btn xs" id="run-copy-output" data-testid="copy-output">${h(t("runs.copyOutput"))}</button>
    </div>
    ${step.error ? `<div class="result-banner err">${h(step.error)}</div>` : ""}
    <div class="section-label" style="margin-bottom:6px">${h(t("runs.exports"))}</div>
    <pre class="json" data-testid="run-output">${h(text)}</pre>`;
  document.getElementById("run-copy-output")?.addEventListener("click", () => {
    copyText(text, t("runs.copiedOutput"));
  });
}

function startRunStream(id) {
  if (!window.EventSource) return;
  const after = state.runDetail?.logs?.length
    ? state.runDetail.logs[state.runDetail.logs.length - 1].id ?? 0
    : 0;
  const source = new EventSource(
    `/api/runs/${encodeURIComponent(id)}/stream?after=${after}`
  );
  state.runSource = source;
  source.addEventListener("log", (event) => {
    try {
      const log = JSON.parse(event.data);
      if (state.runDetail) state.runDetail.logs.push(log);
      if (state.runTab !== "logs") return;
      if (state.runLogStep && log.step !== state.runLogStep) return;
      const box = document.getElementById("run-log-box");
      if (box) {
        const empty = box.querySelector(".log-empty");
        if (empty) empty.remove();
        box.insertAdjacentHTML("beforeend", logLine(log));
        box.scrollTop = box.scrollHeight;
      }
    } catch {
      /* ignore malformed frames */
    }
  });
  source.addEventListener("end", () => {
    source.close();
    if (state.runSource === source) state.runSource = null;
    setTimeout(() => {
      if (location.hash === "#/runs/" + encodeURIComponent(id)) void renderRun(id);
    }, 150);
  });
  source.onerror = () => {
    source.close();
    if (state.runSource === source) state.runSource = null;
  };
}
