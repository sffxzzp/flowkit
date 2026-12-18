import {
  api,
  clearDrafts,
  refreshHealth,
  state,
} from "../lib/api.js";
import {
  copyText,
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
    `<a href="#/">${h(t("workflows.crumb"))}</a><span class="sep">/</span><span>${h(t("workflows.title"))}</span>`
  );
  actions.innerHTML = `
    <input class="search" id="wf-query" data-testid="workflow-search" type="search" placeholder="${h(t("workflows.searchPlaceholder"))}" value="${h(state.wfQuery)}" autocomplete="off">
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
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    state.wfFilter = button.dataset.filter || "all";
    paintFilters();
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
  box.innerHTML = FILTERS.map(
    (filter) => `<button type="button" class="filter-pill${state.wfFilter === filter ? " active" : ""}" data-filter="${filter}" data-testid="filter-${filter}" aria-pressed="${state.wfFilter === filter}">
      ${h(labels[filter])}<span class="count">${c[filter] ?? 0}</span>
    </button>`
  ).join("");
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
  const workflows = (state.workflows || []).filter((wf) => {
    if (!matchesFilter(wf, filter)) return false;
    if (!query) return true;
    return (
      wf.name.toLowerCase().includes(query) ||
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

  grid.innerHTML = workflows
    .map((wf) => {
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
      return `
        <article class="wf-card${enabled ? "" : " is-paused"}" data-testid="workflow-card" data-workflow="${h(wf.name)}" data-enabled="${enabled}" data-status="${h(lastRun?.status || "idle")}">
          <div class="wf-card-head">
            <div class="wf-card-title">
              <div class="wf-name">${h(wf.name)}</div>
              <div class="wf-card-badges">
                <span class="badge ${enabled ? "green" : "gray"}" data-testid="workflow-state" data-enabled="${enabled}"><span class="dot"></span>${h(enabled ? t("common.active") : t("common.paused"))}</span>
                ${wf.declarative === false ? `<span class="badge amber">${h(t("workflows.codeFirst"))}</span>` : ""}
                ${version ? `<span class="badge purple" data-testid="workflow-version">v${h(version)}</span>` : ""}
                ${hasLiveDiff(wf) ? `<span class="badge amber">${h(t("workflows.unsnapshotted"))}</span>` : ""}
              </div>
            </div>
            <button type="button" class="switch" role="switch" aria-checked="${enabled}" data-testid="workflow-toggle" data-workflow="${h(wf.name)}" title="${h(enabled ? t("common.disable") : t("common.enable"))} · ${h(t("workflows.pausedHint"))}"></button>
          </div>
          <div class="wf-card-desc">${h(wf.description || t("workflows.noDescription"))}</div>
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
              <button type="button" class="btn xs" data-card-action="open" title="${h(t("workflows.open"))}">${h(t("workflows.open"))}</button>
              <button type="button" class="btn xs" data-card-action="copy" title="${h(t("workflows.copyLink"))}" aria-label="${h(t("workflows.copyLink"))}">⧉</button>
            </div>
          </div>
        </article>`;
    })
    .join("");
}

async function handleGridClick(event) {
  const card = event.target.closest("[data-workflow]");
  if (!card) return;
  const button = event.target.closest("button");
  const name = card.dataset.workflow;
  const wf = state.workflows.find((candidate) => candidate.name === name);
  if (!wf) return;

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
  if (document.getElementById("nw-name")) return;
  let created = "";
  const body = `
    <div class="field">
      <label for="nw-name">${h(t("workflows.nameLabel"))}</label>
      <input id="nw-name" data-testid="new-workflow-name" type="text" placeholder="${h(t("workflows.namePlaceholder"))}" autocomplete="off" spellcheck="false">
    </div>
    <div class="field">
      <label for="nw-description">${h(t("workflows.descriptionLabel"))}</label>
      <input id="nw-description" type="text" placeholder="${h(t("workflows.descriptionPlaceholder"))}">
    </div>
    <div class="field">
      <label for="nw-template">${h(t("workflows.templateLabel"))}</label>
      <select id="nw-template" data-testid="new-workflow-template">
        <option value="blank">${h(t("workflows.templateBlank"))}</option>
        <option value="webhook">${h(t("workflows.templateWebhook"))}</option>
        <option value="cron">${h(t("workflows.templateCron"))}</option>
      </select>
    </div>
    <div class="banner info">${h(t("workflows.createHint"))}</div>`;
  const result = await openDialog(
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
          const name = document.getElementById("nw-name").value.trim();
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
            throw new Error(t("workflows.invalidName"));
          }
          await api("/api/workflows", "POST", {
            name,
            description: document.getElementById("nw-description").value.trim(),
            template: document.getElementById("nw-template").value,
          });
          created = name;
        },
      },
    ],
    { testid: "new-workflow-dialog" }
  );
  if (result === "ok" && created) {
    toast(t("workflows.created"));
    await refreshHealth();
    location.hash = "#/workflows/" + encodeURIComponent(created);
  }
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
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.steps)) {
        payload = parsed;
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
    await api("/api/workflows/import", "POST", payload);
    toast(t("workflows.importSuccess"));
    await renderWorkflows();
  } catch (err) {
    toast(t("workflows.importFailed", { error: err.message }), "err");
  }
}

window.addEventListener("flowkit:new-workflow", () => {
  void openNewWorkflow();
});
