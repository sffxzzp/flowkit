import { api, loadEnvironments, refreshHealth, state } from "../lib/api.js";
import { envBadge, h, openDialog, statusBadge, topbarTitle, triggerBadge, view } from "../lib/dom.js";

export async function renderWorkflows() {
  state.workflow = null;
  state.dirty = false;
  state.draft = null;
  state.workflows = await api("/api/workflows");
  await loadEnvironments();
  const actions = topbarTitle("Workflows", `Workspace · ${state.env}`);
  const newBtn =
    state.env === "development"
      ? `<button class="btn primary" id="wf-new" data-testid="new-workflow">+ New workflow</button>`
      : "";
  actions.innerHTML = `<input class="search" id="wf-query" type="search" placeholder="Search workflows" value="${h(state.wfQuery)}">${newBtn}`;
  view.innerHTML = `
    <div class="section">
      ${state.env === "production" ? `<div class="banner info">Production only lists workflows that have been deployed. Open a workflow in development and press <strong>Deploy</strong> to publish it here.</div>` : ""}
      <div class="meta-line">
        <span>${state.workflows.length} workflows</span>
        <span>${state.workflows.filter((w) => w.editable).length} editable</span>
        <span>${state.workflows.filter((w) => w.deployedVersion).length} deployed</span>
        ${envBadge(state.env)}
      </div>
      <div class="grid-2" id="wf-grid"></div>
    </div>`;
  paintWorkflowGrid();
  document.getElementById("wf-query").addEventListener("input", (event) => {
    state.wfQuery = event.target.value;
    paintWorkflowGrid();
  });
  const newButton = document.getElementById("wf-new");
  if (newButton) newButton.addEventListener("click", openNewWorkflow);
}

function paintWorkflowGrid() {
  const grid = document.getElementById("wf-grid");
  if (!grid) return;
  const query = state.wfQuery.trim().toLowerCase();
  const workflows = state.workflows.filter(
    (w) =>
      !query ||
      w.name.toLowerCase().includes(query) ||
      String(w.description || "").toLowerCase().includes(query)
  );
  if (workflows.length === 0) {
    grid.innerHTML = `<div class="card empty" style="grid-column:1/-1"><h3>No workflows</h3><div>Create one in development, or add a <code>.ts</code> file into <code>workflows/</code>.</div></div>`;
    return;
  }
  grid.innerHTML = workflows
    .map(
      (wf) => `
    <div class="card pad" style="cursor:pointer" data-open-workflow="${h(wf.name)}" data-testid="workflow-card" data-workflow="${h(wf.name)}">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <div style="font-weight:650;font-size:14px">${h(wf.name)}</div>
        <span class="badge ${wf.editable ? "blue" : wf.declarative ? "gray" : "amber"}">${wf.editable ? "editable" : wf.declarative ? "read-only" : "code-first · dev only"}</span>
        ${wf.deployedVersion ? `<span class="badge green">v${wf.deployedVersion}</span>` : ""}
        <span class="spacer"></span>
        ${wf.lastRun ? statusBadge(wf.lastRun.status) : `<span class="badge gray">never run</span>`}
      </div>
      <div class="muted" style="margin-top:5px;min-height:19px">${h(wf.description || "No description")}</div>
      <div class="pill-row" style="margin-top:10px">${wf.triggers.map(triggerBadge).join("")}</div>
      <div class="meta-line" style="margin-top:10px">
        <span>${wf.steps.length} steps</span>
        <span>concurrency ${wf.concurrency}</span>
        ${wf.queue && (wf.queue.active || wf.queue.pending)
          ? `<span class="badge blue" title="${h(wf.queue.rejected || 0)} rejected">queue ${wf.queue.active}/${wf.concurrency}${wf.queue.pending ? ` · ${wf.queue.pending} waiting` : ""}</span>`
          : ""}
        ${wf.pendingChanges ? `<span class="badge amber">undeployed changes</span>` : ""}
      </div>
    </div>`
    )
    .join("");
  grid.querySelectorAll("[data-open-workflow]").forEach((card) => {
    card.addEventListener("click", () => {
      location.hash = "#/workflows/" + encodeURIComponent(card.dataset.openWorkflow);
    });
  });
}

async function openNewWorkflow() {
  let created = "";
  const body = `
    <div class="field"><label>Name</label><input id="nw-name" data-testid="new-workflow-name" type="text" placeholder="my-workflow" autocomplete="off"></div>
    <div class="field"><label>Description</label><input id="nw-description" type="text" placeholder="What does it do?"></div>
    <div class="field"><label>Template</label>
      <select id="nw-template" data-testid="new-workflow-template">
        <option value="blank">Blank · manual trigger, one Node step</option>
        <option value="webhook">HTTP webhook · POST /hooks/&lt;name&gt;</option>
        <option value="cron">Schedule · every day at 08:00</option>
      </select>
    </div>
    <div class="banner info">Persists directly in SQLite (development environment). Edit and test here before deploying to production.</div>`;
  const result = await openDialog("New workflow", body, [
    { label: "Cancel", value: "cancel" },
    {
      label: "Create",
      value: "ok",
      variant: "primary",
      onClick: async () => {
        const name = document.getElementById("nw-name").value.trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
          throw new Error("name must be letters, digits, dashes or underscores");
        }
        await api("/api/workflows", "POST", {
          name,
          description: document.getElementById("nw-description").value.trim(),
          template: document.getElementById("nw-template").value,
        });
        created = name;
      },
    },
  ]);
  if (result === "ok" && created) {
    await refreshHealth();
    location.hash = "#/workflows/" + encodeURIComponent(created);
  }
}
