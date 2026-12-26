import {
  api,
  clearDrafts,
  refreshHealth,
  state,
} from "../lib/api.js";
import {
  buildTemplatePayload,
  templateDescription,
  templateList,
} from "../lib/templates.js";
import {
  confirmDialog,
  copyText,
  download,
  fmtDuration,
  h,
  openDialog,
  statusBadge,
  t,
  toast,
  topbarTitle,
  triggerBadge,
  view,
} from "../lib/dom.js";

const FILTERS = ["all", "active", "paused", "webhook", "cron"];

function isEnabled(wf) {
  return wf.enabled !== false;
}

function activeVersionOf(wf) {
  return wf.activeVersion ?? null;
}

function hasLiveDiff(wf) {
  return Boolean(wf.unsnapshottedChanges);
}

function matchesFilter(wf, filter) {
  if (filter === "active") return isEnabled(wf);
  if (filter === "paused") return !isEnabled(wf);
  if (filter === "webhook") return (wf.triggers || []).some((tr) => tr.type === "webhook");
  if (filter === "cron") return (wf.triggers || []).some((tr) => tr.type === "cron");
  return true;
}

export async function renderWorkflows() {
  clearDrafts();
  state.workflow = null;
  state.selectedStep = null;
  state.dirty = false;

  const [workflows, failedData] = await Promise.all([
    api("/api/workflows"),
    api("/api/runs?limit=1&status=failed").catch(() => ({ total: 0 })),
  ]);
  state.workflows = Array.isArray(workflows) ? workflows : [];
  state.workflowStats.failed = Number(failedData?.total ?? 0);
  await refreshHealth();

  const actions = topbarTitle(
    t("workflows.title"),
    `<a href="#/workflows">${h(t("workflows.crumb"))}</a><span class="sep">/</span><span>${h(t("workflows.title"))}</span>`
  );
  actions.innerHTML = `
    <input class="search" id="wf-query" data-testid="workflow-search" type="search" placeholder="${h(t("workflows.searchPlaceholder"))}" value="${h(state.wfQuery)}" autocomplete="off">
    <button type="button" class="btn" id="wf-export-bundle" data-testid="export-bundle" title="${h(t("workflows.bundleExportHint"))}">${h(t("workflows.exportBundle"))}</button>
    <button type="button" class="btn" id="wf-import" data-testid="import-workflow" title="${h(t("workflows.importHint"))}">${h(t("workflows.import"))}</button>
    <button type="button" class="btn primary" id="wf-new" data-testid="new-workflow">+ ${h(t("workflows.new"))}</button>
  `;

  view.innerHTML = `
    <div class="section">
      <div class="bento-grid" id="wf-stats"></div>
      <div class="filter-bar" id="wf-filters" role="group" aria-label="${h(t("workflows.title"))}"></div>
      <div class="wf-grid" id="wf-grid"></div>
      <input type="file" id="wf-import-file" accept=".ts,.json,application/json,text/typescript" hidden>
    </div>`;

  paintStats();
  paintFilters();
  paintWorkflowGrid();

  const queryInput = document.getElementById("wf-query");
  queryInput?.addEventListener("input", () => {
    state.wfQuery = queryInput.value;
    paintWorkflowGrid();
  });
  document.getElementById("wf-new")?.addEventListener("click", () => void openNewWorkflow());
  document.getElementById("wf-export-bundle")?.addEventListener("click", () => void openExportBundleDialog());
  document.getElementById("wf-import")?.addEventListener("click", () => {
    document.getElementById("wf-import-file")?.click();
  });
  document.getElementById("wf-import-file")?.addEventListener("change", (event) => {
    const input = event.target;
    const file = input.files && input.files[0];
    if (file) void importWorkflowFile(file);
    input.value = "";
  });
  document.getElementById("wf-filters")?.addEventListener("click", (event) => {
    const viewBtn = event.target.closest("[data-view-mode]");
    if (viewBtn) {
      const mode = viewBtn.dataset.viewMode === "list" ? "list" : "grid";
      state.wfView = mode;
      try {
        localStorage.setItem("flowkit.wfView", mode);
      } catch {
        /* storage unavailable */
      }
      paintFilters();
      paintWorkflowGrid();
      return;
    }
    const failedToggle = event.target.closest("[data-only-failed]");
    if (failedToggle) {
      state.wfOnlyFailed = !state.wfOnlyFailed;
      paintFilters();
      paintWorkflowGrid();
      return;
    }
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    state.wfFilter = button.dataset.filter || "all";
    paintFilters();
    paintWorkflowGrid();
  });
  document.getElementById("wf-filters")?.addEventListener("change", (event) => {
    const select = event.target.closest("#wf-category");
    if (!select) return;
    state.wfCategory = select.value || "";
    paintWorkflowGrid();
  });
  document.getElementById("wf-grid")?.addEventListener("click", (event) => {
    void handleGridClick(event);
  });
}

function counts() {
  const list = state.workflows || [];
  return {
    all: list.length,
    active: list.filter((wf) => isEnabled(wf)).length,
    paused: list.filter((wf) => !isEnabled(wf)).length,
    webhook: list.filter((wf) => matchesFilter(wf, "webhook")).length,
    cron: list.filter((wf) => matchesFilter(wf, "cron")).length,
  };
}

function paintStats() {
  const box = document.getElementById("wf-stats");
  if (!box) return;
  const list = state.workflows || [];
  const c = counts();
  const health = state.health || {};
  const running =
    Number.isFinite(health.running)
      ? health.running
      : list.reduce((sum, wf) => sum + Number(wf.queue?.active ?? 0), 0);
  const totalRuns = Number.isFinite(health.runs) ? health.runs : 0;
  const failed = state.workflowStats?.failed ?? 0;
  const editableCount = list.filter((wf) => wf.declarative !== false).length;
  const enabledSub =
    c.active === 0
      ? t("workflows.statAllPaused")
      : c.paused > 0
        ? t("workflows.statPausedCount", { count: c.paused })
        : t("workflows.statAllActive");
  box.innerHTML = `
    <div class="stat-card" data-testid="wf-stat-total">
      <div class="stat-label">${h(t("workflows.statTotal"))}</div>
      <div class="stat-value" data-stat="total">${list.length}</div>
      <div class="stat-sub">${h(t("workflows.editableCount", { count: editableCount }))}</div>
    </div>
    <div class="stat-card" data-testid="wf-stat-enabled">
      <div class="stat-label">${h(t("workflows.statEnabled"))}</div>
      <div class="stat-value" data-stat="enabled">${c.active}</div>
      <div class="stat-sub">${h(enabledSub)}</div>
    </div>
    <div class="stat-card" data-testid="wf-stat-running">
      <div class="stat-label">${h(t("workflows.statRunning"))}</div>
      <div class="stat-value" data-stat="running">${running}</div>
      <div class="stat-sub">${running ? h(t("status.running")) : h(t("common.idle"))}</div>
    </div>
    <div class="stat-card" data-testid="wf-stat-runs">
      <div class="stat-label">${h(t("workflows.statRuns"))}</div>
      <div class="stat-value" data-stat="runs">${totalRuns}</div>
      <div class="stat-sub">${failed ? h(t("workflows.statFailed", { count: failed })) : h(t("workflows.statNoFailures"))}</div>
    </div>`;
}

function existingCategories() {
  const set = new Set();
  for (const wf of state.workflows || []) {
    if (wf.category && String(wf.category).trim()) set.add(String(wf.category).trim());
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function paintFilters() {
  const box = document.getElementById("wf-filters");
  if (!box) return;
  const c = counts();
  const labels = {
    all: t("workflows.filterAll"),
    active: t("workflows.filterActive"),
    paused: t("workflows.filterPaused"),
    webhook: t("workflows.filterWebhook"),
    cron: t("workflows.filterCron"),
  };
  const categories = existingCategories();
  if (state.wfCategory && !categories.includes(state.wfCategory)) state.wfCategory = "";
  const categorySelect = categories.length
    ? `<select id="wf-category" class="wf-category-select" data-testid="workflow-category-filter" aria-label="${h(t("workflows.categoryLabel"))}">
        <option value="">${h(t("workflows.allCategories"))}</option>
        ${categories.map((cat) => `<option value="${h(cat)}"${state.wfCategory === cat ? " selected" : ""}>${h(cat)}</option>`).join("")}
      </select>`
    : "";
  const mode = state.wfView === "list" ? "list" : "grid";
  const failedWorkflowCount = (state.workflows || []).filter(
    (wf) => Number(wf.health7d?.failures ?? 0) > 0
  ).length;
  box.innerHTML =
    FILTERS.map(
      (filter) => `<button type="button" class="filter-pill${state.wfFilter === filter ? " active" : ""}" data-filter="${filter}" data-testid="filter-${filter}" aria-pressed="${state.wfFilter === filter}">
        ${h(labels[filter])}<span class="count">${c[filter] ?? 0}</span>
      </button>`
    ).join("") +
    `<button type="button" class="filter-pill filter-failed${state.wfOnlyFailed ? " active" : ""}" data-only-failed data-testid="filter-failed-workflows" aria-pressed="${state.wfOnlyFailed}">
      ${h(t("workflows.onlyFailed"))}<span class="count">${failedWorkflowCount}</span>
    </button>` +
    `<span class="spacer"></span>
    ${categorySelect}
    <div class="view-toggle" role="group" aria-label="${h(t("workflows.title"))}">
      <button type="button" class="view-toggle-btn${mode === "grid" ? " active" : ""}" data-view-mode="grid" data-testid="view-grid" title="${h(t("workflows.viewGrid"))}" aria-label="${h(t("workflows.viewGrid"))}" aria-pressed="${mode === "grid"}">
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1"/><rect x="9" y="1.5" width="5.5" height="5.5" rx="1"/><rect x="1.5" y="9" width="5.5" height="5.5" rx="1"/><rect x="9" y="9" width="5.5" height="5.5" rx="1"/></svg>
      </button>
      <button type="button" class="view-toggle-btn${mode === "list" ? " active" : ""}" data-view-mode="list" data-testid="view-list" title="${h(t("workflows.viewList"))}" aria-label="${h(t("workflows.viewList"))}" aria-pressed="${mode === "list"}">
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="2" rx="1"/><rect x="1.5" y="7" width="13" height="2" rx="1"/><rect x="1.5" y="11.5" width="13" height="2" rx="1"/></svg>
      </button>
    </div>`;
}

function primaryTrigger(wf) {
  const list = wf.triggers || [];
  return list[0] || { type: "manual" };
}

function webhookCopyValue(wf) {
  const hook = (wf.webhooks || [])[0];
  const raw = hook?.url || hook?.path;
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  return new URL(raw, location.origin).href;
}

function paintWorkflowGrid() {
  const grid = document.getElementById("wf-grid");
  if (!grid) return;
  const query = state.wfQuery.trim().toLowerCase();
  const filter = state.wfFilter || "all";
  const category = state.wfCategory || "";
  const workflows = (state.workflows || []).filter((wf) => {
    if (!matchesFilter(wf, filter)) return false;
    if (state.wfOnlyFailed && !(Number(wf.health7d?.failures ?? 0) > 0)) return false;
    if (category && (wf.category || "") !== category) return false;
    if (!query) return true;
    return (
      wf.name.toLowerCase().includes(query) ||
      String(wf.displayName || "").toLowerCase().includes(query) ||
      String(wf.category || "").toLowerCase().includes(query) ||
      String(wf.description || "").toLowerCase().includes(query) ||
      (wf.triggers || []).some((tr) => JSON.stringify(tr).toLowerCase().includes(query))
    );
  });

  if (workflows.length === 0) {
    const noneAtAll = (state.workflows || []).length === 0;
    grid.innerHTML = `<div class="card empty-state" style="grid-column:1/-1">
      <h3>${h(noneAtAll ? t("workflows.emptyTitle") : t("workflows.noMatchTitle"))}</h3>
      <div style="margin-bottom:12px">${h(noneAtAll ? t("workflows.emptyDesc") : t("workflows.noMatchDesc"))}</div>
      ${noneAtAll ? `<button type="button" class="btn primary" id="wf-empty-new" data-testid="empty-new-workflow">+ ${h(t("workflows.new"))}</button>` : ""}
    </div>`;
    document.getElementById("wf-empty-new")?.addEventListener("click", () => void openNewWorkflow());
    return;
  }

  const mode = state.wfView === "list" ? "list" : "grid";
  grid.classList.toggle("is-list", mode === "list");

  const activeWorkflows = workflows.filter((wf) => isEnabled(wf));
  const pausedWorkflows = workflows.filter((wf) => !isEnabled(wf));
  const shouldSplit =
    filter !== "active" && filter !== "paused" && activeWorkflows.length > 0 && pausedWorkflows.length > 0;

  const renderCard = (wf) => {
    const enabled = isEnabled(wf);
    const version = activeVersionOf(wf);
    const lastRun = wf.lastRun;
    const steps = wf.steps || [];
    const primary = primaryTrigger(wf);
    const extraTriggers = Math.max(0, (wf.triggers || []).length - 1);
    const queue = wf.queue || {};
    const queueActive = Number(queue.active ?? 0);
    const queuePending = Number(queue.pending ?? 0);
    const running = queueActive > 0 || lastRun?.status === "running";
    const title = wf.displayName || wf.name;
    return `
      <article class="wf-card${enabled ? "" : " is-paused"}" data-testid="workflow-card" data-workflow="${h(wf.name)}" data-enabled="${enabled}" data-status="${h(lastRun?.status || "idle")}">
        <div class="wf-card-head">
          <div class="wf-card-title">
            <div class="wf-name" title="${h(wf.name)}">${h(title)}</div>
            <div class="wf-card-badges">
              <span class="badge ${enabled ? "green" : "gray"}" data-testid="workflow-state" data-enabled="${enabled}"><span class="dot"></span>${h(enabled ? t("common.active") : t("common.paused"))}</span>
              ${wf.category ? `<span class="badge blue" data-testid="workflow-category">${h(wf.category)}</span>` : ""}
              ${wf.declarative === false ? `<span class="badge amber">${h(t("workflows.codeFirst"))}</span>` : ""}
              ${Number(wf.health7d?.failures ?? 0) > 0 ? `<span class="badge red" data-testid="workflow-failures" title="${h(t("workflows.failed7d"))}">${h(t("workflows.failed7dShort", { count: Number(wf.health7d.failures) }))}</span>` : ""}
              ${version ? `<span class="badge purple" data-testid="workflow-version">v${h(version)}</span>` : ""}
              ${hasLiveDiff(wf) ? `<span class="badge amber">${h(t("workflows.unsnapshotted"))}</span>` : ""}
            </div>
          </div>
          <button type="button" class="switch" role="switch" aria-checked="${enabled}" data-testid="workflow-toggle" data-workflow="${h(wf.name)}" title="${h(enabled ? t("common.disable") : t("common.enable"))} · ${h(t("workflows.pausedHint"))}"></button>
        </div>
        <div class="wf-card-desc">${h(wf.description || (wf.displayName ? wf.name : t("workflows.noDescription")))}</div>
        <div class="pill-row">
          ${triggerBadge(primary)}
          ${extraTriggers > 0 ? `<span class="badge gray">+${extraTriggers}</span>` : ""}
          <span class="spacer"></span>
          ${lastRun ? `<span class="wf-last-run" data-status="${h(lastRun.status)}">${statusBadge(lastRun.status)}${lastRun.duration_ms != null ? `<span>${h(fmtDuration(lastRun.duration_ms))}</span>` : ""}</span>` : `<span class="wf-last-run muted">${h(t("common.neverRun"))}</span>`}
        </div>
        <div class="wf-card-foot">
          <span class="meta-line">
            <span>${h(steps.length === 1 ? t("workflows.stepsOne") : t("workflows.stepsCount", { count: steps.length }))}</span>
            ${queueActive || queuePending ? `<span class="badge blue">${h(t("workflows.queue", { active: queueActive, concurrency: wf.concurrency ?? 1 }))}${queuePending ? ` ${h(t("workflows.queueWaiting", { count: queuePending }))}` : ""}</span>` : ""}
            ${running ? `<span class="run-dot running" title="${h(t("status.running"))}"></span>` : ""}
          </span>
          <span class="spacer"></span>
          <div class="wf-card-actions">
            <button type="button" class="btn xs" data-card-action="run" data-testid="run-workflow-card" title="${h(t("workflows.runNow"))}">▶ ${h(t("workflows.runNow"))}</button>
            <button type="button" class="btn xs" data-card-action="runs" data-testid="workflow-runs-card" title="${h(t("workflows.history"))}">${h(t("workflows.history"))}</button>
            <button type="button" class="btn xs" data-card-action="open" title="${h(t("workflows.open"))}">${h(t("workflows.open"))}</button>
            <button type="button" class="btn xs" data-card-action="copy" title="${h(t("workflows.copyLink"))}" aria-label="${h(t("workflows.copyLink"))}">⧉</button>
            <button type="button" class="btn xs danger" data-card-action="delete" data-testid="delete-workflow-card" title="${h(t("workflows.deleteConfirm"))}" aria-label="${h(t("workflows.deleteConfirm"))}">×</button>
          </div>
        </div>
      </article>`;
  };

  const renderRow = (wf) => {
    const enabled = isEnabled(wf);
    const version = activeVersionOf(wf);
    const lastRun = wf.lastRun;
    const steps = wf.steps || [];
    const primary = primaryTrigger(wf);
    const extraTriggers = Math.max(0, (wf.triggers || []).length - 1);
    const title = wf.displayName || wf.name;
    return `
      <tr class="clickable wf-row${enabled ? "" : " is-paused"}" data-testid="workflow-row" data-workflow="${h(wf.name)}" data-enabled="${enabled}" data-status="${h(lastRun?.status || "idle")}">
        <td data-label="${h(t("workflows.colWorkflow"))}">
          <div class="wf-row-title">
            <span class="wf-row-heading">
              <span class="wf-name" title="${h(wf.name)}">${h(title)}</span>
              ${version ? `<span class="badge purple" data-testid="workflow-version">v${h(version)}</span>` : ""}
            </span>
            ${wf.category ? `<span class="badge blue" data-testid="workflow-category">${h(wf.category)}</span>` : ""}
            ${wf.declarative === false ? `<span class="badge amber">${h(t("workflows.codeFirst"))}</span>` : ""}
            ${Number(wf.health7d?.failures ?? 0) > 0 ? `<span class="badge red" data-testid="workflow-failures" title="${h(t("workflows.failed7d"))}">${h(t("workflows.failed7dShort", { count: Number(wf.health7d.failures) }))}</span>` : ""}
            ${hasLiveDiff(wf) ? `<span class="badge amber">${h(t("workflows.unsnapshotted"))}</span>` : ""}
          </div>
          <div class="cell-sub">${h(wf.description || (wf.displayName ? wf.name : t("workflows.noDescription")))}</div>
        </td>
        <td data-label="${h(t("workflows.colStatus"))}">
          <div class="wf-row-status">
            <button type="button" class="switch" role="switch" aria-checked="${enabled}" data-testid="workflow-toggle" data-workflow="${h(wf.name)}" title="${h(enabled ? t("common.disable") : t("common.enable"))} · ${h(t("workflows.pausedHint"))}"></button>
            <span class="badge ${enabled ? "green" : "gray"}" data-testid="workflow-state" data-enabled="${enabled}"><span class="dot"></span>${h(enabled ? t("common.active") : t("common.paused"))}</span>
          </div>
        </td>
        <td data-label="${h(t("workflows.colTrigger"))}">
          <div class="pill-row">${triggerBadge(primary)}${extraTriggers > 0 ? `<span class="badge gray">+${extraTriggers}</span>` : ""}</div>
        </td>
        <td data-label="${h(t("workflows.colLastRun"))}">
          ${lastRun ? `<span class="wf-last-run" data-status="${h(lastRun.status)}">${statusBadge(lastRun.status)}${lastRun.duration_ms != null ? `<span>${h(fmtDuration(lastRun.duration_ms))}</span>` : ""}</span>` : `<span class="wf-last-run muted">${h(t("common.neverRun"))}</span>`}
        </td>
        <td data-label="${h(t("workflows.colSteps"))}">
          <span class="meta-line">${h(steps.length)}</span>
        </td>
        <td data-label="${h(t("workflows.colActions"))}">
          <div class="wf-table-actions">
            <button type="button" class="btn xs" data-card-action="run" data-testid="run-workflow-card" title="${h(t("workflows.runNow"))}">▶</button>
            <button type="button" class="btn xs" data-card-action="runs" data-testid="workflow-runs-card" title="${h(t("workflows.history"))}">${h(t("workflows.history"))}</button>
            <button type="button" class="btn xs" data-card-action="open" title="${h(t("workflows.open"))}">${h(t("workflows.open"))}</button>
            <button type="button" class="btn xs" data-card-action="copy" title="${h(t("workflows.copyLink"))}" aria-label="${h(t("workflows.copyLink"))}">⧉</button>
            <button type="button" class="btn xs danger" data-card-action="delete" data-testid="delete-workflow-card" title="${h(t("workflows.deleteConfirm"))}" aria-label="${h(t("workflows.deleteConfirm"))}">×</button>
          </div>
        </td>
      </tr>`;
  };

  const renderTable = (items) => `
    <div class="card" style="grid-column:1/-1">
      <div class="table-wrap">
        <table class="rtable wf-table" data-testid="workflow-table">
          <thead><tr>
            <th>${h(t("workflows.colWorkflow"))}</th>
            <th>${h(t("workflows.colStatus"))}</th>
            <th>${h(t("workflows.colTrigger"))}</th>
            <th>${h(t("workflows.colLastRun"))}</th>
            <th>${h(t("workflows.colSteps"))}</th>
            <th style="text-align:right">${h(t("workflows.colActions"))}</th>
          </tr></thead>
          <tbody>${items.map(renderRow).join("")}</tbody>
        </table>
      </div>
    </div>`;

  const sectionHead = (kind, label, count) =>
    `<div class="wf-section-head is-${kind}" data-testid="workflow-section-${kind}">
      <span class="badge ${kind === "active" ? "green" : "gray"}"><span class="dot"></span>${h(label)}</span>
      <span class="wf-section-count">${count}</span>
      <span class="wf-section-line"></span>
    </div>`;

  if (mode === "list") {
    if (!shouldSplit) {
      grid.innerHTML = renderTable(workflows);
      return;
    }
    grid.innerHTML =
      sectionHead("active", t("common.active"), activeWorkflows.length) +
      renderTable(activeWorkflows) +
      sectionHead("paused", t("common.paused"), pausedWorkflows.length) +
      renderTable(pausedWorkflows);
    return;
  }

  if (!shouldSplit) {
    grid.innerHTML = workflows.map(renderCard).join("");
    return;
  }
  grid.innerHTML =
    sectionHead("active", t("common.active"), activeWorkflows.length) +
    activeWorkflows.map(renderCard).join("") +
    sectionHead("paused", t("common.paused"), pausedWorkflows.length) +
    pausedWorkflows.map(renderCard).join("");
}

async function handleGridClick(event) {
  const card = event.target.closest("[data-workflow]");
  if (!card) return;
  const button = event.target.closest("button");
  const name = card.dataset.workflow;
  const wf = state.workflows.find((candidate) => candidate.name === name);
  if (!wf) return;

  if (button?.dataset.cardAction === "runs") {
    event.stopPropagation();
    state.runs.workflow = wf.name;
    state.runs.offset = 0;
    location.hash = "#/runs?workflow=" + encodeURIComponent(wf.name);
    return;
  }
  if (button?.dataset.cardAction === "delete") {
    event.stopPropagation();
    const ok = await confirmDialog(
      t("workflows.deleteTitle"),
      t("workflows.deleteMessage", { name: wf.name }),
      t("workflows.deleteConfirm")
    );
    if (!ok) return;
    button.disabled = true;
    try {
      await api(`/api/workflows/${encodeURIComponent(wf.name)}`, "DELETE");
      state.workflows = state.workflows.filter((candidate) => candidate.name !== wf.name);
      paintStats();
      paintFilters();
      paintWorkflowGrid();
      toast(t("workflows.deleted"));
      await refreshHealth();
    } catch (err) {
      button.disabled = false;
      toast(err.message, "err");
    }
    return;
  }
  if (button?.dataset.cardAction === "copy") {
    event.stopPropagation();
    const url = webhookCopyValue(wf);
    if (url) copyText(url, t("builder.copiedUrl"));
    else copyText(wf.name, t("workflows.copiedNoWebhook"));
    return;
  }
  if (button?.dataset.cardAction === "run") {
    event.stopPropagation();
    button.disabled = true;
    try {
      const queued = await api(`/api/workflows/${encodeURIComponent(wf.name)}/run`, "POST", {
        payload: { manual: true },
      });
      toast(t("workflows.runStarted"));
      await refreshHealth();
      if (queued?.runId) location.hash = "#/runs/" + encodeURIComponent(queued.runId);
    } catch (err) {
      toast(err.message, "err");
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button?.dataset.cardAction === "open") {
    event.stopPropagation();
    location.hash = "#/workflows/" + encodeURIComponent(wf.name);
    return;
  }
  if (button?.matches('[data-testid="workflow-toggle"]')) {
    event.stopPropagation();
    const next = !isEnabled(wf);
    button.disabled = true;
    try {
      const updated = await api(`/api/workflows/${encodeURIComponent(wf.name)}`, "PATCH", {
        enabled: next,
      });
      const index = state.workflows.findIndex((candidate) => candidate.name === wf.name);
      if (index !== -1) {
        state.workflows[index] = updated && typeof updated === "object" ? updated : { ...wf, enabled: next };
      }
      paintStats();
      paintFilters();
      paintWorkflowGrid();
      toast(t(next ? "workflows.enabledToast" : "workflows.pausedToast", { name: wf.name }));
      await refreshHealth();
    } catch (err) {
      button.disabled = false;
      toast(err.message, "err");
    }
    return;
  }
  if (button) return;
  location.hash = "#/workflows/" + encodeURIComponent(wf.name);
}

async function openNewWorkflow() {
  if (document.getElementById("dlg")?.open && document.getElementById("nw-name")) return;
  let created = "";
  const categories = existingCategories();
  const templateOptions = templateList()
    .map((tpl) => `<option value="${h(tpl.id)}">${h(tpl.name)}</option>`)
    .join("");
  const body = `
    <div class="field">
      <label for="nw-template">${h(t("workflows.templateLabel"))}</label>
      <select id="nw-template" data-testid="new-wf-template">${templateOptions}</select>
      <div class="hint" id="nw-template-desc">${h(templateDescription("blank"))}</div>
    </div>
    <div class="field">
      <label for="nw-name">${h(t("workflows.nameLabel"))}</label>
      <input id="nw-name" data-testid="new-workflow-name" type="text" placeholder="${h(t("workflows.namePlaceholder"))}" autocomplete="off">
    </div>
    <div class="field">
      <label for="nw-slug">${h(t("workflows.slugLabel"))}</label>
      <input id="nw-slug" data-testid="new-workflow-slug" type="text" placeholder="${h(t("workflows.slugPlaceholder"))}" autocomplete="off" spellcheck="false">
    </div>
    <div class="field">
      <label for="nw-category">${h(t("workflows.categoryLabel"))}</label>
      <input id="nw-category" data-testid="new-workflow-category" type="text" list="nw-category-list" placeholder="${h(t("workflows.categoryPlaceholder"))}" autocomplete="off">
      <datalist id="nw-category-list">${categories.map((cat) => `<option value="${h(cat)}"></option>`).join("")}</datalist>
    </div>
    <div class="field">
      <label for="nw-description">${h(t("workflows.descriptionLabel"))}</label>
      <input id="nw-description" type="text" placeholder="${h(t("workflows.descriptionPlaceholder"))}">
    </div>
    <div class="banner info">${h(t("workflows.createHint"))}</div>`;
  const dialogPromise = openDialog(
    t("workflows.createTitle"),
    body,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("common.create"),
        value: "ok",
        variant: "primary",
        testid: "create-workflow-submit",
        onClick: async () => {
          const inputName = document.getElementById("nw-name").value.trim();
          const slug = document.getElementById("nw-slug").value.trim();
          if (!inputName) {
            throw new Error(t("workflows.invalidName"));
          }
          const category = document.getElementById("nw-category").value.trim();
          const description = document.getElementById("nw-description").value.trim();
          const templateId = document.getElementById("nw-template").value;
          const isAsciiSlug = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(inputName);
          if (templateId === "blank") {
            const payload = {
              name: slug || inputName,
              displayName: slug || !isAsciiSlug ? inputName : undefined,
              category: category || undefined,
              description,
              template: templateId,
            };
            const res = await api("/api/workflows", "POST", payload);
            created = res?.name || payload.name;
            return;
          }
          let name = slug || inputName;
          let displayName = slug || !isAsciiSlug ? inputName : undefined;
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
            if (!displayName) displayName = name;
            const slugBase = name
              .toLowerCase()
              .replace(/[^a-z0-9_-]+/g, "-")
              .replace(/^-+|-+$/g, "")
              .slice(0, 32);
            name = slugBase && /^[a-z0-9]/.test(slugBase)
              ? slugBase
              : `wf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          }
          const payload = buildTemplatePayload(templateId, {
            name,
            displayName,
            category: category || undefined,
            description: description || undefined,
          });
          const res = await api("/api/workflows/import", "POST", payload);
          created = res?.name || name;
        },
      },
    ],
    { testid: "new-workflow-dialog" }
  );
  const templateSelect = document.getElementById("nw-template");
  templateSelect?.addEventListener("change", () => {
    const hint = document.getElementById("nw-template-desc");
    if (hint) hint.textContent = templateDescription(templateSelect.value);
  });
  const result = await dialogPromise;
  if (result === "ok" && created) {
    toast(t("workflows.created"));
    await refreshHealth();
    location.hash = "#/workflows/" + encodeURIComponent(created);
  }
}

async function openExportBundleDialog() {
  const choices = (state.workflows || []).filter((wf) => wf.declarative !== false);
  if (choices.length === 0) {
    toast(t("workflows.bundleNoWorkflows"), "err");
    return;
  }
  let exported = null;
  const body = `
    <div class="hint" style="margin-bottom:10px">${h(t("workflows.bundleExportHint"))}</div>
    <div class="field">
      <div style="display:flex;flex-direction:column;gap:8px;max-height:260px;overflow:auto">
        ${choices
          .map(
            (wf) => `<label style="display:flex;align-items:center;gap:8px;cursor:pointer">
              <input type="checkbox" data-export-workflow value="${h(wf.name)}" checked>
              <span>${h(wf.displayName || wf.name)}${wf.displayName ? ` <span class="mono" style="opacity:.65">${h(wf.name)}</span>` : ""}</span>
            </label>`
          )
          .join("")}
      </div>
    </div>
    <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
      <input type="checkbox" id="bundle-include-stores" data-testid="bundle-include-stores" checked>
      <span>${h(t("workflows.bundleIncludeStores"))}</span>
    </label>`;
  const result = await openDialog(
    t("workflows.bundleExportTitle"),
    body,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("common.export"),
        value: "ok",
        variant: "primary",
        testid: "bundle-export-confirm",
        onClick: async () => {
          const names = [...document.querySelectorAll("[data-export-workflow]:checked")].map(
            (input) => input.value
          );
          if (names.length === 0) throw new Error(t("workflows.bundleNoWorkflows"));
          const params = new URLSearchParams({ names: names.join(",") });
          if (document.getElementById("bundle-include-stores")?.checked) {
            params.set("includeStores", "1");
          }
          exported = await api(`/api/workflows/bundle?${params.toString()}`);
        },
      },
    ],
    { testid: "bundle-export-dialog" }
  );
  if (result === "ok" && exported) {
    download("flowkit-bundle.json", JSON.stringify(exported, null, 2), "application/json");
    toast(t("workflows.bundleExported"), "ok");
  }
}

async function importBundleFile(bundle) {
  let onConflict = "skip";
  const result = await openDialog(
    t("workflows.bundleImportTitle"),
    `<div class="hint" style="margin-bottom:10px">${h(t("workflows.bundleImportHint"))}</div>
     <div class="field">
       <label for="bundle-conflict">${h(t("workflows.bundleConflict"))}</label>
       <select id="bundle-conflict" data-testid="bundle-conflict">
         <option value="skip">${h(t("workflows.bundleConflictSkip"))}</option>
         <option value="overwrite">${h(t("workflows.bundleConflictOverwrite"))}</option>
         <option value="error">${h(t("workflows.bundleConflictError"))}</option>
       </select>
     </div>`,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("workflows.bundleImportConfirm"),
        value: "ok",
        variant: "primary",
        testid: "bundle-import-confirm",
        onClick: async () => {
          onConflict = document.getElementById("bundle-conflict")?.value || "skip";
        },
      },
    ],
    { testid: "bundle-import-dialog" }
  );
  if (result !== "ok") return;
  const res = await api("/api/workflows/bundle/import", "POST", { ...bundle, onConflict });
  toast(
    t("workflows.bundleImported", {
      imported: res?.imported ?? 0,
      skipped: res?.skipped ?? 0,
      overwritten: res?.overwritten ?? 0,
    }),
    "ok"
  );
  await renderWorkflows();
}

async function importWorkflowFile(file) {
  try {
    const content = await file.text();
    const isJson = file.name.toLowerCase().endsWith(".json");
    let payload;
    if (isJson) {
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new Error(t("builder.invalidJson"));
      }
      if (parsed && typeof parsed === "object" && parsed.format === "flowkit-bundle") {
        await importBundleFile(parsed);
        return;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        (Array.isArray(parsed.steps) ||
          (typeof parsed.schema === "string" && parsed.schema.startsWith("workflow")))
      ) {
        payload = { ...parsed, filename: file.name };
      } else if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.filename === "string" &&
        typeof parsed.content === "string"
      ) {
        payload = parsed;
      } else {
        throw new Error(t("workflows.importHint"));
      }
    } else {
      payload = { filename: file.name, content };
    }
    const res = await api("/api/workflows/import", "POST", payload);
    toast(t("workflows.importSuccess"));
    await renderWorkflows();
    if (Array.isArray(res?.warnings) && res.warnings.length > 0) {
      const items = res.warnings.map((w) => `<li style="margin:4px 0">${h(w)}</li>`).join("");
      const action = await openDialog(
        t("workflows.pipedreamImportedTitle", { name: res.name || "" }),
        `<div class="hint" style="margin-bottom:10px">${h(t("workflows.pipedreamImportedHint"))}</div>
         <ul style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.5">${items}</ul>`,
        [
          { label: t("common.close"), value: "close" },
          ...(res.name
            ? [{ label: t("workflows.pipedreamOpenBuilder"), value: "open", variant: "primary" }]
            : []),
        ],
        { wide: true, testid: "pipedream-import-warnings" }
      );
      if (action === "open" && res.name) {
        location.hash = "#/workflows/" + encodeURIComponent(res.name);
      }
    }
  } catch (err) {
    toast(t("workflows.importFailed", { error: err.message }), "err");
  }
}

window.addEventListener("flowkit:new-workflow", () => {
  void openNewWorkflow();
});
