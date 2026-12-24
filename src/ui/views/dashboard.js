import { api, state } from "../lib/api.js";
import {
  formatBytes,
  fmtDuration,
  fmtTime,
  h,
  statusBadge,
  t,
  toast,
  topbarTitle,
  view,
  workflowDisplayName,
} from "../lib/dom.js";
const WINDOW_OPTIONS = [
  { days: 1, labelKey: "dashboard.days1" },
  { days: 7, labelKey: "dashboard.days7" },
  { days: 14, labelKey: "dashboard.days14" },
];

let countdownTimer = null;

function clearCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function relativeCountdown(ms) {
  if (ms <= 0) return t("dashboard.cronDueNow");
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return t("dashboard.cronIn", { when: t("dashboard.cronSeconds", { count: totalSeconds }) });
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return t("dashboard.cronIn", { when: t("dashboard.cronMinutes", { count: totalMinutes }) });
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    return t("dashboard.cronIn", {
      when: t("dashboard.cronHours", { count: totalHours, minutes: totalMinutes % 60 }),
    });
  }
  const days = Math.floor(totalHours / 24);
  return t("dashboard.cronIn", {
    when: t("dashboard.cronDays", { count: days, hours: totalHours % 24 }),
  });
}

function kpiCardsHtml(summary) {
  const failures = Number(summary.failed ?? 0) + Number(summary.timedOut ?? 0);
  const rate = Number(summary.successRate ?? 100);
  return `
    <div class="dash-kpi" data-testid="dashboard-kpi-workflows">
      <div class="dash-kpi-label">${h(t("dashboard.kpiWorkflows"))}</div>
      <div class="dash-kpi-value">${Number(summary.totalWorkflows ?? 0)}</div>
      <div class="dash-kpi-sub">${h(
        t("dashboard.kpiWorkflowsSub", {
          active: Number(summary.activeWorkflows ?? 0),
          paused: Number(summary.pausedWorkflows ?? 0),
        })
      )}</div>
    </div>
    <div class="dash-kpi" data-testid="dashboard-kpi-runs">
      <div class="dash-kpi-label">${h(t("dashboard.kpiRuns"))}</div>
      <div class="dash-kpi-value"><span data-testid="dashboard-runs-count">${Number(summary.runs ?? 0)}</span> <span class="dash-kpi-rate" data-testid="dashboard-success-rate">${rate}%</span></div>
      <div class="dash-kpi-sub">${h(t("dashboard.kpiRunsSub", { runs: Number(summary.runs ?? 0), rate }))}</div>
    </div>
    <div class="dash-kpi${failures > 0 ? " is-alert" : ""}" data-testid="dashboard-kpi-failures">
      <div class="dash-kpi-label">${h(t("dashboard.kpiFailures"))}</div>
      <div class="dash-kpi-value"><span data-testid="dashboard-failed-count">${Number(summary.failed ?? 0)}</span> <span class="dash-kpi-sep">/</span> <span data-testid="dashboard-timed-out-count">${Number(summary.timedOut ?? 0)}</span></div>
      <div class="dash-kpi-sub">${
        failures > 0
          ? h(
              t("dashboard.kpiFailuresSub", {
                failed: Number(summary.failed ?? 0),
                timedOut: Number(summary.timedOut ?? 0),
                exited: Number(summary.exited ?? 0),
              })
            )
          : h(t("dashboard.kpiFailuresOk"))
      }</div>
    </div>
    <div class="dash-kpi" data-testid="dashboard-kpi-queue">
      <div class="dash-kpi-label">${h(t("dashboard.kpiQueue"))}</div>
      <div class="dash-kpi-value">${Number(summary.running ?? 0)} <span class="dash-kpi-sep">/</span> ${Number(summary.queued ?? 0)}</div>
      <div class="dash-kpi-sub">${h(
        t("dashboard.kpiQueueSub", {
          running: Number(summary.running ?? 0),
          queued: Number(summary.queued ?? 0),
          suspended: Number(summary.suspended ?? 0),
        })
      )} · ${h(t("dashboard.kpiDbSize", { size: formatBytes(summary.dbSizeBytes) }))}</div>
    </div>`;
}

function trendSvg(daily) {
  const W = 720;
  const plotH = 176;
  const padT = 4;
  const padB = 4;
  const innerH = plotH - padT - padB;
  const list = Array.isArray(daily) ? daily : [];
  const total = list.reduce(
    (sum, day) =>
      sum +
      Number(day.succeeded ?? 0) +
      Number(day.failed ?? 0) +
      Number(day.timedOut ?? 0) +
      Number(day.exited ?? 0) +
      Number(day.cancelled ?? 0),
    0
  );
  const max = Math.max(
    1,
    ...list.map(
      (day) =>
        Number(day.succeeded ?? 0) +
        Number(day.failed ?? 0) +
        Number(day.timedOut ?? 0) +
        Number(day.exited ?? 0) +
        Number(day.cancelled ?? 0)
    )
  );
  const count = Math.max(1, list.length);
  const slot = W / count;
  const barW = Math.min(34, Math.max(5, slot * 0.52));
  const grid = [0, 0.5, 1]
    .map((fraction) => {
      const y = padT + innerH * fraction;
      return `<line x1="0" y1="${y.toFixed(1)}" x2="${W}" y2="${y.toFixed(1)}" class="dash-grid-line" />`;
    })
    .join("");
  const labelStep = Math.max(1, Math.ceil(list.length / 7));
  const xLabels = list
    .map((day, index) => {
      const showLabel = index % labelStep === 0 || index === list.length - 1;
      return `<span class="dash-x-label">${showLabel ? h(String(day.date || "").slice(5)) : ""}</span>`;
    })
    .join("");
  const bars = list
    .map((day, index) => {
      const succeeded = Number(day.succeeded ?? 0);
      const exited = Number(day.exited ?? 0);
      const failed = Number(day.failed ?? 0) + Number(day.timedOut ?? 0);
      const cancelled = Number(day.cancelled ?? 0);
      const x = index * slot + (slot - barW) / 2;
      const scale = innerH / max;
      const segments = [
        { key: "succeeded", value: succeeded, cls: "seg-succeeded" },
        { key: "exited", value: exited, cls: "seg-exited" },
        { key: "failed", value: failed, cls: "seg-failed" },
        { key: "cancelled", value: cancelled, cls: "seg-cancelled" },
      ];
      let cursor = padT + innerH;
      const rects = segments
        .map((segment) => {
          if (segment.value <= 0) return "";
          const height = Math.max(1, segment.value * scale);
          cursor -= height;
          return `<rect x="${x.toFixed(1)}" y="${cursor.toFixed(1)}" width="${barW.toFixed(1)}" height="${height.toFixed(1)}" rx="1.5" class="dash-bar ${segment.cls}" />`;
        })
        .join("");
      const tooltip = t("dashboard.tooltip", {
        date: day.date,
        succeeded,
        failed: Number(day.failed ?? 0),
        timedOut: Number(day.timedOut ?? 0),
        exited,
      });
      return `<g class="dash-bar-group" data-testid="dashboard-trend-bar" data-date="${h(day.date)}">
        <title>${h(tooltip)}</title>
        <rect x="${x.toFixed(1)}" y="${padT}" width="${barW.toFixed(1)}" height="${innerH}" rx="2" class="dash-bar-track" />
        ${rects}
        <rect x="${x.toFixed(1)}" y="${padT}" width="${barW.toFixed(1)}" height="${innerH}" fill="transparent" class="dash-bar-hit" />
      </g>`;
    })
    .join("");
  return `<div class="dash-trend-chart">
    <div class="dash-y-axis" aria-hidden="true">
      <span>${max}</span>
      <span>${Math.round(max * 0.5)}</span>
      <span>0</span>
    </div>
    <div class="dash-trend-main">
      <svg viewBox="0 0 ${W} ${plotH}" class="dash-trend-svg" role="img" aria-label="${h(
        t("dashboard.trend")
      )}" data-testid="dashboard-trend-svg" preserveAspectRatio="none">
        ${grid}
        ${bars}
      </svg>
      <div class="dash-x-axis" style="grid-template-columns:repeat(${count},minmax(0,1fr))" aria-hidden="true">${xLabels}</div>
    </div>
  </div>${total === 0 ? `<div class="dash-trend-empty">${h(t("dashboard.trendEmpty"))}</div>` : ""}`;
}

function unhealthyHtml(list) {
  if (!list.length) {
    return `<div class="dash-empty">${h(t("dashboard.unhealthyEmpty"))}</div>`;
  }
  return list
    .map((row) => {
      const label = row.displayName || row.workflow;
      const href = `#/workflows/${encodeURIComponent(row.workflow)}`;
      return `<div class="dash-unhealthy-row" data-testid="dashboard-unhealthy-row" data-workflow="${h(row.workflow)}">
        <div class="dash-unhealthy-main">
          <a class="dash-link" href="${href}">${h(label)}</a>
          ${row.displayName && row.displayName !== row.workflow ? `<span class="dash-muted mono">${h(row.workflow)}</span>` : ""}
          ${row.lastError ? `<div class="dash-row-error" title="${h(row.lastError)}">${h(row.lastError)}</div>` : ""}
        </div>
        <div class="dash-unhealthy-meta">
          <span class="badge red">${h(t("dashboard.unhealthyFailures", { failures: Number(row.failures ?? 0) }))}</span>
          <span class="dash-muted">${h(t("dashboard.unhealthyRuns", { runs: Number(row.runs ?? 0) }))}</span>
        </div>
        <div class="dash-unhealthy-actions">
          <a class="btn xs" href="${href}">${h(t("dashboard.open"))}</a>
          <a class="btn xs" href="#/runs?workflow=${encodeURIComponent(row.workflow)}">${h(t("dashboard.viewRuns"))}</a>
        </div>
      </div>`;
    })
    .join("");
}

function recentFailuresHtml(list) {
  if (!list.length) {
    return `<div class="dash-empty">${h(t("dashboard.recentFailuresEmpty"))}</div>`;
  }
  return list
    .map((run) => {
      const label = run.displayName || run.workflow || workflowDisplayName(run.workflow);
      return `<div class="dash-failure-row" data-testid="dashboard-recent-failure" data-run="${h(run.id)}">
        <div class="dash-failure-head">
          ${statusBadge(run.status)}
          <a class="dash-link" href="#/workflows/${encodeURIComponent(run.workflow)}">${h(label)}</a>
          <span class="dash-muted">${h(fmtTime(run.startedAt))}</span>
          ${run.durationMs != null ? `<span class="dash-muted">${h(fmtDuration(run.durationMs))}</span>` : ""}
          <span class="spacer"></span>
          <a class="btn xs" href="#/runs/${encodeURIComponent(run.id)}" data-testid="dashboard-failure-log">${h(t("dashboard.viewLog"))}</a>
          <button type="button" class="btn xs" data-replay-run="${h(run.id)}" data-testid="dashboard-failure-replay">${h(t("dashboard.replay"))}</button>
          <button type="button" class="btn xs ghost" data-dismiss-run="${h(run.id)}" data-testid="dashboard-failure-dismiss">${h(t("dashboard.dismiss"))}</button>
        </div>
        ${run.error ? `<div class="dash-row-error" title="${h(run.error)}">${h(run.error)}</div>` : ""}
      </div>`;
    })
    .join("");
}

function cronListHtml(list) {
  if (!list.length) {
    return `<div class="dash-empty">${h(t("dashboard.upcomingEmpty"))}</div>`;
  }
  const now = Date.now();
  return list
    .map((entry) => {
      const nextMs = new Date(entry.nextRunAt).getTime();
      const label = entry.displayName || entry.workflow;
      return `<div class="dash-cron-row" data-testid="dashboard-cron-row" data-workflow="${h(entry.workflow)}" data-next="${h(entry.nextRunAt)}">
        <div class="dash-cron-main">
          <a class="dash-link" href="#/workflows/${encodeURIComponent(entry.workflow)}">${h(label)}</a>
          <span class="mono dash-muted">${h(entry.schedule)}</span>
        </div>
        <div class="dash-cron-time">
          <span class="badge blue dash-cron-countdown" data-cron-countdown>${h(relativeCountdown(nextMs - now))}</span>
          <span class="dash-muted">${h(fmtTime(entry.nextRunAt))}${entry.timezone ? ` · ${h(entry.timezone)}` : ""}</span>
        </div>
      </div>`;
    })
    .join("");
}

function paintCountdowns() {
  const now = Date.now();
  document.querySelectorAll("[data-cron-countdown]").forEach((el) => {
    const row = el.closest("[data-next]");
    const nextMs = row ? new Date(row.dataset.next).getTime() : NaN;
    if (Number.isFinite(nextMs)) el.textContent = relativeCountdown(nextMs - now);
  });
}

function startCountdowns() {
  clearCountdown();
  countdownTimer = setInterval(() => {
    if (!document.getElementById("dash-crons-list")) {
      clearCountdown();
      return;
    }
    paintCountdowns();
  }, 15000);
}

function renderDashboardBody(data) {
  const summary = data?.summary || {};
  const daily = Array.isArray(data?.daily) ? data.daily : [];
  const unhealthy = Array.isArray(data?.unhealthy) ? data.unhealthy : [];
  const crons = Array.isArray(data?.upcomingCrons) ? data.upcomingCrons : [];
  const failures = Array.isArray(data?.recentFailures) ? data.recentFailures : [];
  const days = Number(data?.days ?? state.dashboard.days);
  view.innerHTML = `
    <div class="section dashboard" data-testid="dashboard-view" data-days="${days}">
      <div class="dash-toolbar">
        <div class="dash-window" role="group" aria-label="${h(t("dashboard.window"))}">
          ${WINDOW_OPTIONS.map(
            (option) =>
              `<button type="button" class="filter-pill${days === option.days ? " active" : ""}" data-dash-days="${option.days}" data-testid="dashboard-days-${option.days}" aria-pressed="${days === option.days}">${h(
                t(option.labelKey)
              )}</button>`
          ).join("")}
        </div>
        <span class="spacer"></span>
        <button type="button" class="btn" id="dash-refresh" data-testid="dashboard-refresh">${h(t("dashboard.refresh"))}</button>
      </div>
      <div class="dash-kpis" data-testid="dashboard-kpis">${kpiCardsHtml(summary)}</div>
      <div class="card dash-trend-card">
        <div class="dash-card-head">
          <div>
            <div class="dash-card-title">${h(t("dashboard.trend"))}</div>
            <div class="dash-muted">${h(t("dashboard.trendHint"))}</div>
          </div>
          <span class="spacer"></span>
          <div class="dash-legend">
            <span class="dash-legend-item"><span class="dash-swatch seg-succeeded"></span>${h(t("dashboard.legendSucceeded"))}</span>
            <span class="dash-legend-item"><span class="dash-swatch seg-exited"></span>${h(t("dashboard.legendExited"))}</span>
            <span class="dash-legend-item"><span class="dash-swatch seg-failed"></span>${h(t("dashboard.legendFailed"))}</span>
            <span class="dash-legend-item"><span class="dash-swatch seg-cancelled"></span>${h(t("dashboard.legendCancelled"))}</span>
          </div>
        </div>
        <div class="dash-trend" data-testid="dashboard-trend">${trendSvg(daily)}</div>
      </div>
      <div class="dash-columns">
        <div class="dash-col-main">
          <div class="card dash-list-card" data-testid="dashboard-unhealthy">
            <div class="dash-card-head">
              <div class="dash-card-title">${h(t("dashboard.unhealthy"))}</div>
              <span class="spacer"></span>
              <span class="badge ${unhealthy.length ? "red" : "green"}">${unhealthy.length}</span>
            </div>
            <div class="dash-list">${unhealthyHtml(unhealthy)}</div>
          </div>
          <div class="card dash-list-card" data-testid="dashboard-recent-failures">
            <div class="dash-card-head">
              <div class="dash-card-title">${h(t("dashboard.recentFailures"))}</div>
              <span class="spacer"></span>
              <span class="badge ${failures.length ? "red" : "green"}">${failures.length}</span>
            </div>
            <div class="dash-list">${recentFailuresHtml(failures)}</div>
          </div>
        </div>
        <div class="card dash-list-card dash-crons" data-testid="dashboard-upcoming-crons">
          <div class="dash-card-head">
            <div class="dash-card-title">${h(t("dashboard.upcomingCrons"))}</div>
            <span class="spacer"></span>
            <span class="badge gray">${crons.length}</span>
          </div>
          <div class="dash-list" id="dash-crons-list">${cronListHtml(crons)}</div>
        </div>
      </div>
    </div>`;
  startCountdowns();
}

async function loadDashboard() {
  const days = state.dashboard.days;
  const data = await api(`/api/dashboard?days=${encodeURIComponent(String(days))}`);
  renderDashboardBody(data);
  bindDashboard();
}

function bindDashboard() {
  view.querySelectorAll("[data-dash-days]").forEach((button) => {
    button.addEventListener("click", () => {
      const days = Number(button.dataset.dashDays);
      if (!Number.isFinite(days) || days === state.dashboard.days) return;
      state.dashboard.days = days;
      void loadDashboard().catch(showLoadError);
    });
  });
  document.getElementById("dash-refresh")?.addEventListener("click", () => {
    void loadDashboard().catch(showLoadError);
  });
  view.querySelectorAll("[data-replay-run]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.replayRun;
      if (!id) return;
      button.disabled = true;
      try {
        const res = await api(`/api/runs/${encodeURIComponent(id)}/replay`, "POST", {});
        toast(t("dashboard.replayStarted"));
        if (res?.runId) location.hash = "#/runs/" + encodeURIComponent(res.runId);
      } catch (err) {
        toast(err?.message || String(err), "err");
        button.disabled = false;
      }
    });
  });
  view.querySelectorAll("[data-dismiss-run]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.dismissRun;
      if (!id) return;
      button.disabled = true;
      try {
        await api(`/api/runs/${encodeURIComponent(id)}/dismiss`, "POST", {});
        toast(t("dashboard.dismissed"));
        await loadDashboard();
      } catch (err) {
        toast(err?.message || String(err), "err");
        button.disabled = false;
      }
    });
  });
}

function showLoadError(err) {
  clearCountdown();
  view.innerHTML = `<div class="section dashboard"><div class="card pad"><div class="banner err"><strong>${h(
    t("dashboard.errorSummary")
  )}</strong> ${h(err?.message || String(err))}</div><div style="margin-top:12px"><button type="button" class="btn" id="dash-retry">${h(
    t("dashboard.refresh")
  )}</button></div></div></div>`;
  document.getElementById("dash-retry")?.addEventListener("click", () => {
    void renderDashboard();
  });
}

export async function renderDashboard() {
  clearCountdown();
  state.workflow = null;
  state.selectedStep = null;
  const actions = topbarTitle(
    t("dashboard.title"),
    `<a href="#/">${h(t("nav.workspace"))}</a><span class="sep">/</span><span>${h(t("dashboard.title"))}</span>`
  );
  actions.innerHTML = `<span class="dash-topbar-note">${h(t("dashboard.window"))}</span>`;
  try {
    await loadDashboard();
  } catch (err) {
    showLoadError(err);
  }
}

export { relativeCountdown };
