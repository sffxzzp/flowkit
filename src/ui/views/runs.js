import { api, loadEnvironments, state } from "../lib/api.js";
import {
  confirmDialog,
  envBadge,
  fmtDuration,
  fmtTime,
  h,
  shortId,
  statusBadge,
  toast,
  topbar,
  topbarTitle,
  view,
} from "../lib/dom.js";

export function clearRunLive() {
  if (state.runSource) {
    state.runSource.close();
    state.runSource = null;
  }
}

export async function renderRuns() {
  if (state.workflows.length === 0) state.workflows = await api("/api/workflows");
  await loadEnvironments();
  const actions = topbarTitle("Runs", `Workspace · ${state.env}`);
  actions.innerHTML = `<button class="btn" id="runs-refresh">Refresh</button>`;
  const params = new URLSearchParams({
    limit: "50",
    offset: String(state.runs.offset),
  });
  if (state.runs.workflow) params.set("workflow", state.runs.workflow);
  if (state.runs.status) params.set("status", state.runs.status);
  if (state.runs.q) params.set("q", state.runs.q);
  const data = await api(`/api/runs?${params.toString()}`);
  const rows = data.runs
    .map(
      (run) => `<tr class="clickable" data-run="${h(run.id)}">
      <td data-label="Run"><span class="cell-main mono">${h(shortId(run.id))}</span><div class="cell-sub">${h(run.trigger)}</div></td>
      <td data-label="Workflow">${h(run.workflow)}</td>
      <td data-label="Status">${statusBadge(run.status)}</td>
      <td data-label="Started">${h(fmtTime(run.started_at))}</td>
      <td data-label="Duration">${h(fmtDuration(run.duration_ms))}</td>
      <td data-label="Error">${h(run.error || "")}</td>
    </tr>`
    )
    .join("");
  const rangeLabel = data.total
    ? `${state.runs.offset + 1}–${state.runs.offset + data.runs.length} of ${data.total}`
    : "0";
  view.innerHTML = `
    <div class="section">
      <div class="card">
        <div class="card-head">
          <select id="runs-workflow"><option value="">All workflows</option>${state.workflows
            .map((wf) => `<option value="${h(wf.name)}"${state.runs.workflow === wf.name ? " selected" : ""}>${h(wf.name)}</option>`)
            .join("")}</select>
          <select id="runs-status"><option value="">All statuses</option>${["succeeded", "failed", "queued", "running", "exited", "timed_out", "cancelled", "suspended"]
            .map((s) => `<option value="${s}"${state.runs.status === s ? " selected" : ""}>${s}</option>`)
            .join("")}</select>
          <input class="search" id="runs-q" type="search" placeholder="Search id / error" value="${h(state.runs.q)}">
          <span class="spacer"></span>
          <span class="meta-line">${data.total} runs</span>
        </div>
        <div class="table-wrap">
          <table class="rtable">
            <thead><tr><th>Run</th><th>Workflow</th><th>Status</th><th>Started</th><th>Duration</th><th>Error</th></tr></thead>
            <tbody>${rows || `<tr><td colspan="6" class="empty">No runs yet.</td></tr>`}</tbody>
          </table>
        </div>
        <div class="pager">
          <button class="btn sm" id="runs-prev" ${state.runs.offset === 0 ? "disabled" : ""}>← Newer</button>
          <button class="btn sm" id="runs-next" ${state.runs.offset + data.runs.length >= data.total ? "disabled" : ""}>Older →</button>
          <span class="spacer"></span>
          <span class="meta-line">${rangeLabel}</span>
        </div>
      </div>
    </div>`;
  const rerender = () => {
    state.runs.workflow = document.getElementById("runs-workflow").value;
    state.runs.status = document.getElementById("runs-status").value;
    state.runs.q = document.getElementById("runs-q").value.trim();
    state.runs.offset = 0;
    renderRuns();
  };
  document.getElementById("runs-workflow").addEventListener("change", rerender);
  document.getElementById("runs-status").addEventListener("change", rerender);
  document.getElementById("runs-q").addEventListener("change", rerender);
  document.getElementById("runs-refresh").addEventListener("click", () => renderRuns());
  document.getElementById("runs-prev").addEventListener("click", () => {
    state.runs.offset = Math.max(0, state.runs.offset - 50);
    renderRuns();
  });
  document.getElementById("runs-next").addEventListener("click", () => {
    state.runs.offset += 50;
    renderRuns();
  });
  view.querySelectorAll("[data-run]").forEach((row) => {
    row.addEventListener("click", () => {
      location.hash = "#/runs/" + encodeURIComponent(row.dataset.run);
    });
  });
}

export async function renderRun(id) {
  const detail = await api(`/api/runs/${encodeURIComponent(id)}`);
  state.runDetail = detail;
  if (state.runStep == null || !detail.steps.some((step) => step.step === state.runStep)) {
    state.runStep = detail.steps.length ? detail.steps[detail.steps.length - 1].step : null;
  }
  state.runTab = state.runTab || "output";
  const run = detail.run;
  topbar.innerHTML = `
    <div style="min-width:0">
      <div class="crumbs"><a href="#/runs">Runs</a><span class="sep">/</span><span class="mono">${h(shortId(run.id))}</span></div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><h1>${h(run.workflow)}</h1>${statusBadge(run.status)}${envBadge(state.env)}</div>
    </div>
    <div class="spacer"></div>
    <div class="toolbar">
      ${run.status === "running" || run.status === "suspended" || run.status === "queued" ? `<button class="btn danger" id="run-cancel">Cancel</button>` : `<button class="btn" id="run-replay">Replay</button>`}
      <button class="btn" id="run-refresh">Refresh</button>
    </div>`;
  const cancel = document.getElementById("run-cancel");
  if (cancel) {
    cancel.addEventListener("click", async () => {
      if (!(await confirmDialog("Cancel run", "Cancel this run now? Any running child process will be terminated.", "Cancel run"))) return;
      try {
        await api(`/api/runs/${encodeURIComponent(run.id)}/cancel`, "POST", {});
        toast("Cancellation requested");
        setTimeout(() => renderRun(run.id), 300);
      } catch (err) {
        toast(err.message, "err");
      }
    });
  }
  const replay = document.getElementById("run-replay");
  if (replay) {
    replay.addEventListener("click", async () => {
      try {
        const queued = await api(`/api/runs/${encodeURIComponent(run.id)}/replay`, "POST", {});
        toast("Replay started");
        location.hash = "#/runs/" + encodeURIComponent(queued.runId);
      } catch (err) {
        toast(err.message, "err");
      }
    });
  }
  document.getElementById("run-refresh").addEventListener("click", () => renderRun(run.id));

  const stepRows = detail.steps
    .map(
      (step) => `<div class="step-row ${step.step === state.runStep ? "selected" : ""}" data-run-step="${h(step.step)}">
      ${statusBadge(step.status)}<span class="mono">${h(step.step)}</span><span class="spacer"></span><span class="muted mono-sm">${h(fmtDuration(step.duration_ms))}</span>
    </div>`
    )
    .join("");
  view.innerHTML = `
    ${run.status === "suspended" ? `<div class="banner warn" style="margin-bottom:12px"><strong>Suspended.</strong>&nbsp;The run is waiting on a persisted delay and will resume automatically.</div>` : ""}
    <div class="grid-3">
      <div class="card stat"><div class="label">Status</div><div class="value" style="font-size:18px" data-testid="run-status" data-status="${h(run.status)}">${statusBadge(run.status)}</div><div class="sub">trigger ${h(run.trigger)}</div></div>
      <div class="card stat"><div class="label">Duration</div><div class="value">${h(fmtDuration(run.duration_ms))}</div><div class="sub">${h(fmtTime(run.started_at))}</div></div>
      <div class="card stat"><div class="label">Run id</div><div class="value mono" style="font-size:13px;word-break:break-all">${h(run.id)}</div><div class="sub">${detail.steps.length} steps · ${detail.logs.length} logs</div></div>
    </div>
    ${run.error ? `<div class="banner err" style="margin-top:12px"><strong>Error:</strong>&nbsp;${h(run.error)}</div>` : ""}
    <div class="split" style="margin-top:14px">
      <div class="card steps-panel">
        <div class="card-head"><h2>Steps</h2><span class="spacer"></span><span class="meta-line">${detail.steps.length}</span></div>
        ${stepRows || `<div class="empty">No steps recorded yet.</div>`}
      </div>
      <div class="card">
        <div class="tabs">
          <button data-run-tab="output" class="${state.runTab === "output" ? "active" : ""}">Output</button>
          <button data-run-tab="logs" class="${state.runTab === "logs" ? "active" : ""}">Logs</button>
          <button data-run-tab="event" class="${state.runTab === "event" ? "active" : ""}">Event</button>
        </div>
        <div class="results-body" id="run-tab-body"></div>
      </div>
    </div>`;
  paintRunTab();
  view.querySelectorAll("[data-run-step]").forEach((row) => {
    row.addEventListener("click", () => {
      state.runStep = row.dataset.runStep;
      state.runTab = "output";
      view.querySelectorAll("[data-run-step]").forEach((candidate) => candidate.classList.remove("selected"));
      row.classList.add("selected");
      paintRunTab();
    });
  });
  view.querySelectorAll("[data-run-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      state.runTab = button.dataset.runTab;
      view.querySelectorAll("[data-run-tab]").forEach((candidate) => candidate.classList.toggle("active", candidate === button));
      paintRunTab();
    });
  });

  if (run.status === "queued" || run.status === "running" || run.status === "suspended") {
    startRunStream(run.id);
  }
}

function paintRunTab() {
  const box = document.getElementById("run-tab-body");
  if (!box || !state.runDetail) return;
  if (state.runTab === "logs") {
    box.innerHTML = `<div class="log-list" id="run-log-box" data-testid="run-logs">${state.runDetail.logs.map(logLine).join("")}</div>`;
    const logBox = document.getElementById("run-log-box");
    if (logBox) logBox.scrollTop = logBox.scrollHeight;
    return;
  }
  if (state.runTab === "event") {
    let event = null;
    try {
      event = JSON.parse(state.runDetail.run.event || "null");
    } catch {
      event = state.runDetail.run.event;
    }
    box.innerHTML = `<pre class="json">${h(JSON.stringify(event, null, 2))}</pre>`;
    return;
  }
  const step = state.runDetail.steps.find((entry) => entry.step === state.runStep);
  if (step) {
    box.innerHTML = `<div class="meta-line" style="margin-bottom:8px">${statusBadge(step.status)}<span class="mono">${h(step.step)}</span><span>${h(fmtDuration(step.duration_ms))}</span></div>${step.error ? `<div class="result-banner err">${h(step.error)}</div>` : ""}<div class="section-label" style="margin-bottom:6px">Exports</div><pre class="json">${h(JSON.stringify(step.data == null ? null : step.data, null, 2))}</pre>`;
  } else {
    box.innerHTML = `<pre class="json">${h(JSON.stringify({}, null, 2))}</pre>`;
  }
}

function logLine(log) {
  return `<div class="log-line ${h(log.level)}"><span class="ts">${h(fmtTime(log.ts))}</span>${log.step ? `<span class="step">${h(log.step)}</span>` : ""}<span class="msg">${h(log.message)}</span></div>`;
}

function startRunStream(id) {
  clearRunLive();
  if (!window.EventSource) return;
  const after = state.runDetail?.logs?.length
    ? state.runDetail.logs[state.runDetail.logs.length - 1].id ?? 0
    : 0;
  const source = new EventSource(
    `/api/runs/${encodeURIComponent(id)}/stream?env=${encodeURIComponent(state.env)}&after=${after}`
  );
  state.runSource = source;
  source.addEventListener("log", (event) => {
    try {
      const log = JSON.parse(event.data);
      if (state.runDetail) state.runDetail.logs.push(log);
      const box = document.getElementById("run-log-box");
      if (box) {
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
      if (location.hash === "#/runs/" + encodeURIComponent(id)) renderRun(id);
    }, 150);
  });
  source.onerror = () => {
    source.close();
    if (state.runSource === source) state.runSource = null;
  };
}
