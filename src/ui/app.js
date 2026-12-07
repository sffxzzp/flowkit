(function () {
  "use strict";

  const view = document.getElementById("view");
  const topbar = document.getElementById("topbar");
  const envSelect = document.getElementById("env-select");
  const envNote = document.getElementById("env-note");
  const healthEl = document.getElementById("health");
  const healthDot = document.getElementById("health-dot");
  const toastBox = document.getElementById("toast");
  const dlg = document.getElementById("dlg");
  const dlgTitle = document.getElementById("dlg-title");
  const dlgBody = document.getElementById("dlg-body");
  const dlgFoot = document.getElementById("dlg-foot");

  const state = {
    env: localStorage.getItem("flowkit.env") || "development",
    environments: [],
    workflows: [],
    workflow: null,
    selectedStep: null,
    draft: null,
    dirty: false,
    wfQuery: "",
    runs: { workflow: "", status: "", q: "", offset: 0, total: 0 },
    events: { workflow: "", trigger: "", offset: 0, total: 0 },
    store: { namespace: "", q: "", offset: 0, total: 0 },
    runTab: "output",
    runStep: null,
    runDetail: null,
    runSource: null,
    runRefresh: null,
    healthTimer: null,
  };

  /* ---------------------------------------------------------------- helpers */

  function h(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function fmtDuration(ms) {
    if (ms == null) return "—";
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
    return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
  }

  function shortId(id) {
    return String(id || "").replace(/^run_/, "").slice(0, 10);
  }

  const STATUS_CLASS = {
    succeeded: "green",
    failed: "red",
    running: "blue",
    exited: "gray",
    timed_out: "amber",
    cancelled: "gray",
    suspended: "purple",
    queued: "blue",
    skipped: "gray",
  };

  function statusBadge(status) {
    return `<span class="badge ${STATUS_CLASS[status] || "gray"}"><span class="dot"></span>${h(status)}</span>`;
  }

  function envBadge(env) {
    return `<span class="badge ${env === "production" ? "prod" : "dev"}">${h(env)}</span>`;
  }

  function langShort(language) {
    switch (String(language || "").toLowerCase()) {
      case "python":
      case "py":
        return "PY";
      case "bash":
      case "sh":
      case "shell":
        return "SH";
      case "go":
      case "golang":
        return "GO";
      default:
        return "JS";
    }
  }

  function langClass(language) {
    const l = String(language || "").toLowerCase();
    if (l === "python" || l === "py") return "python";
    if (l === "bash" || l === "sh" || l === "shell") return "bash";
    if (l === "go" || l === "golang") return "go";
    return "node";
  }

  function triggerSummary(trigger) {
    switch (trigger.type) {
      case "manual":
        return "Manual" + (trigger.name ? ` · ${trigger.name}` : "");
      case "webhook":
        return `HTTP ${trigger.method || "ANY"} ${trigger.path}`;
      case "cron":
        return `Cron ${trigger.schedule}${trigger.timezone ? ` · ${trigger.timezone}` : ""}`;
      case "poll":
        return `Poll ${trigger.method || "GET"} ${trigger.url} · ${trigger.interval}s`;
      case "event":
        return `Event ${trigger.name}`;
      default:
        return trigger.type;
    }
  }

  function triggerBadge(trigger) {
    const cls = trigger.type === "cron" ? "blue" : trigger.type === "webhook" ? "purple" : trigger.type === "poll" ? "amber" : "gray";
    return `<span class="badge ${cls}">${h(triggerSummary(trigger))}</span>`;
  }

  function lineCount(code) {
    return Math.max(1, String(code || "").split("\n").length);
  }

  function gutterFor(code) {
    return Array.from({ length: lineCount(code) }, (_, i) => i + 1).join("\n");
  }

  async function api(path, method, body, envOverride) {
    const url = new URL(path, location.origin);
    if (!url.searchParams.has("env")) url.searchParams.set("env", envOverride || state.env);
    const init = { method: method || "GET", headers: {} };
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const message = data && typeof data === "object" ? data.error || data.message : data;
      throw new Error(message || `${res.status} ${res.statusText}`);
    }
    return data;
  }

  function toast(message, kind) {
    const el = document.createElement("div");
    el.className = "toast" + (kind === "err" ? " err" : "");
    el.textContent = message;
    toastBox.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function openDialog(title, body, buttons, opts) {
    dlgTitle.textContent = title;
    dlgBody.innerHTML = body;
    dlgFoot.innerHTML = "";
    dlg.className = opts && opts.wide ? "wide" : "";
    const list = buttons || [{ label: "Close", value: "close" }];
    for (const spec of list) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn " + (spec.variant || "");
      button.textContent = spec.label;
      button.onclick = async () => {
        if (!spec.onClick) {
          dlg.close(spec.value || "close");
          return;
        }
        try {
          const result = await spec.onClick();
          if (result !== false) dlg.close(spec.value || "ok");
        } catch (err) {
          toast(err.message, "err");
        }
      };
      dlgFoot.appendChild(button);
    }
    dlg.returnValue = "";
    dlg.showModal();
    return new Promise((resolve) => {
      const done = () => {
        dlg.removeEventListener("close", done);
        resolve(dlg.returnValue);
      };
      dlg.addEventListener("close", done);
    });
  }

  async function confirmDialog(title, message, label) {
    const result = await openDialog(
      title,
      `<p style="margin:0">${h(message)}</p>`,
      [
        { label: "Cancel", value: "cancel" },
        { label: label || "Confirm", value: "ok", variant: "danger" },
      ]
    );
    return result === "ok";
  }

  function parseJsonField(value, label) {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error(`${label} is not valid JSON`);
    }
  }

  function copyText(text) {
    navigator.clipboard
      .writeText(text)
      .then(() => toast("Copied"))
      .catch(() => toast("Copy failed", "err"));
  }

  function download(filename, text, type) {
    const blob = new Blob([text], { type: type || "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function setNav(hash) {
    const section = hash.split("/")[1] || "workflows";
    document.querySelectorAll(".nav-item").forEach((item) => {
      item.classList.toggle("active", item.dataset.nav === section);
    });
  }

  function topbarTitle(title, crumbs) {
    topbar.innerHTML = `<div style="min-width:0"><div class="crumbs">${crumbs || ""}</div><h1>${h(title)}</h1></div><div class="spacer"></div><div class="toolbar" id="top-actions"></div>`;
    return document.getElementById("top-actions");
  }

  function renderError(err) {
    topbar.innerHTML = `<h1>Error</h1>`;
    view.innerHTML = `<div class="card pad"><div class="banner err"><strong>${h(err.message || err)}</strong></div><div style="margin-top:12px"><a class="btn" href="#/">Back to workflows</a></div></div>`;
    console.error(err);
  }

  async function refreshHealth() {
    try {
      const health = await fetch("/api/health").then((r) => r.json());
      healthDot.classList.remove("bad");
      healthEl.textContent = `connected · ${health.environments.map((e) => `${e.name[0]}:${e.workflows}`).join(" ")}`;
    } catch {
      healthDot.classList.add("bad");
      healthEl.textContent = "API unavailable";
    }
  }

  async function loadEnvironments() {
    const data = await fetch("/api/environments").then((r) => r.json());
    state.environments = data.environments;
    if (!data.environments.some((e) => e.name === state.env)) state.env = data.default;
    envSelect.innerHTML = data.environments
      .map((e) => `<option value="${h(e.name)}"${e.name === state.env ? " selected" : ""}>${h(e.name)}</option>`)
      .join("");
    updateEnvChrome();
  }

  function updateEnvChrome() {
    envSelect.value = state.env;
    const wrap = envSelect.closest(".env-switch");
    if (wrap) wrap.classList.toggle("production", state.env === "production");
    envNote.textContent =
      state.env === "production" ? "production · read-only, run deployed versions" : "development · edit here, deploy to production";
  }

  async function changeEnvironment(next) {
    if (next === state.env) return;
    if (state.dirty && !confirm("You have unsaved step changes. Discard them?")) {
      envSelect.value = state.env;
      return;
    }
    const currentHash = location.hash || "#/";
    state.env = next;
    localStorage.setItem("flowkit.env", next);
    state.dirty = false;
    state.draft = null;
    state.workflow = null;
    updateEnvChrome();
    await loadEnvironments();
    // Only re-render if the user has not navigated while environments loaded.
    if ((location.hash || "#/") === currentHash) await route();
  }

  /* ------------------------------------------------------------------ route */

  async function route() {
    clearRunLive();
    const hash = location.hash.replace(/^#/, "") || "/";
    setNav(hash);
    try {
      if (hash === "/" || hash === "") await renderWorkflows();
      else if (hash === "/runs") await renderRuns();
      else if (hash.startsWith("/runs/")) await renderRun(decodeURIComponent(hash.slice(6)));
      else if (hash === "/events") await renderEvents();
      else if (hash === "/stores") await renderStores();
      else if (hash.startsWith("/stores/")) await renderStoreDetail(decodeURIComponent(hash.slice(8)));
      else if (hash === "/secrets") await renderSecrets();
      else if (hash === "/settings") await renderSettings();
      else if (hash.startsWith("/workflows/")) await renderBuilder(decodeURIComponent(hash.slice(11)));
      else view.innerHTML = `<div class="card empty"><h3>Not found</h3><div><a href="#/">Back to workflows</a></div></div>`;
    } catch (err) {
      renderError(err);
    }
  }

  /* -------------------------------------------------------------- workflows */

  async function renderWorkflows() {
    state.workflow = null;
    state.dirty = false;
    state.draft = null;
    state.workflows = await api("/api/workflows");
    await loadEnvironments();
    const actions = topbarTitle("Workflows", `Workspace · ${state.env}`);
    actions.innerHTML = `<input class="search" id="wf-query" type="search" placeholder="Search workflows" value="${h(state.wfQuery)}"><button class="btn primary" id="wf-new" data-testid="new-workflow">+ New workflow</button>`;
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
    document.getElementById("wf-new").addEventListener("click", openNewWorkflow);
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
      grid.innerHTML = `<div class="card empty" style="grid-column:1/-1"><h3>No workflows</h3><div>Create one, or drop a .ts file into <code>workflows/</code>.</div></div>`;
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
      <div class="banner info">Creates <code>workflows/&lt;name&gt;.ts</code> and seeds its steps in the development environment. Total work is visible in the builder immediately.</div>`;
    const result = await openDialog("New workflow", body, [
      { label: "Cancel", value: "cancel" },
      {
        label: "Create",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const name = document.getElementById("nw-name").value.trim();
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) throw new Error("name must be letters, digits, dashes or underscores");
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

  /* ---------------------------------------------------------------- builder */

  async function renderBuilder(name) {
    const workflow = await api(`/api/workflows/${encodeURIComponent(name)}`);
    state.workflow = workflow;
    state.draft = null;
    state.dirty = false;
    if (!workflow.steps.some((step) => step.name === state.selectedStep)) {
      state.selectedStep = workflow.steps[0] ? workflow.steps[0].name : null;
    }
    renderBuilderTopbar(workflow);
    renderBuilderChrome(workflow);
  }

  function renderBuilderTopbar(workflow) {
    topbar.innerHTML = `
      <div style="min-width:0">
        <div class="crumbs"><a href="#/">Workflows</a><span class="sep">/</span><span>${h(workflow.name)}</span></div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <h1>${h(workflow.name)}</h1>
          ${envBadge(workflow.env)}
          ${workflow.declarative
            ? workflow.deployedVersion
              ? `<span class="badge green">deployed v${workflow.deployedVersion}</span>`
              : `<span class="badge gray">not deployed</span>`
            : `<span class="badge amber">code-first · development only</span>`}
          ${workflow.pendingChanges ? `<span class="badge amber">undeployed changes</span>` : ""}
        </div>
      </div>
      <div class="spacer"></div>
      <div class="toolbar">
        <button class="btn" id="b-run" data-testid="run-workflow">Run</button>
        ${workflow.editable ? `<button class="btn primary" id="b-deploy" data-testid="deploy-workflow">Deploy</button>` : `<button class="btn" id="b-trigger" data-testid="trigger-workflow">Trigger now</button>`}
        <button class="btn" id="b-versions" data-testid="open-versions">Versions</button>
        <button class="btn" id="b-export">Export .ts</button>
        ${workflow.editable ? `<button class="btn" id="b-settings">Settings</button>` : ""}
        ${workflow.editable ? `<button class="btn danger" id="b-delete">Delete</button>` : ""}
      </div>`;

    document.getElementById("b-run").addEventListener("click", () => openRunDialog(workflow));
    const deploy = document.getElementById("b-deploy");
    if (deploy) deploy.addEventListener("click", () => deployWorkflow(workflow));
    const trigger = document.getElementById("b-trigger");
    if (trigger) trigger.addEventListener("click", () => triggerNow(workflow));
    document.getElementById("b-versions").addEventListener("click", () => openVersions(workflow));
    document.getElementById("b-export").addEventListener("click", () => {
      window.open(`/api/workflows/${encodeURIComponent(workflow.name)}/export?env=${encodeURIComponent(state.env)}`, "_blank");
    });
    const settings = document.getElementById("b-settings");
    if (settings) settings.addEventListener("click", () => openWorkflowSettings(workflow));
    const del = document.getElementById("b-delete");
    if (del) del.addEventListener("click", () => deleteWorkflow(workflow));
  }

  function renderBuilderChrome(workflow) {
    if (!workflow.steps.some((step) => step.name === state.selectedStep)) {
      state.selectedStep = workflow.steps[0] ? workflow.steps[0].name : null;
    }
    view.innerHTML = `
      ${workflow.env === "production" ? `<div class="banner warn" style="margin-bottom:12px"><strong>Production is read-only.</strong>&nbsp;Switch to development, deploy, then run the deployed version here.</div>` : ""}
      <div class="builder">
        <section class="canvas"><div class="canvas-scroll" id="canvas-body"></div></section>
        <section class="inspector" id="inspector"></section>
      </div>`;
    paintCanvas(workflow);
    paintInspector(workflow);
    bindBuilder(workflow);
  }

  function paintCanvas(workflow) {
    const body = document.getElementById("canvas-body");
    if (!body) return;
    let html = triggerCard(workflow);
    const steps = workflow.steps || [];
    for (let index = 0; index <= steps.length; index += 1) {
      const show = index === 0 || index === steps.length;
      html += `<div class="connector ${show ? "show" : ""}"><button class="add" data-add-position="${index}" title="Add step">+</button></div>`;
      if (index < steps.length) html += stepNode(workflow, steps[index], index);
    }
    html += `<div class="drop-end" id="drop-end"></div>`;
    if (workflow.editable) {
      html += `<div class="canvas-foot"><button class="btn sm" id="add-last" data-add-position="${steps.length}">+ Add step</button></div>`;
    }
    body.innerHTML = html;
  }

  function triggerCard(workflow) {
    const rows = workflow.triggers.map((trigger) => `<div class="sub">${h(triggerSummary(trigger))}</div>`).join("");
    const urls = (workflow.webhooks || [])
      .map(
        (hook) =>
          `<div class="url-row"><code>${h(hook.method)} ${h(location.origin + hook.url)}</code><button class="btn xs" data-copy="${h(location.origin + hook.url)}">Copy</button></div>`
      )
      .join("");
    return `<div class="node trigger">
      <div class="icon trigger">⚡</div>
      <div class="body">
        <div class="name">Trigger</div>
        ${rows || '<div class="sub">manual</div>'}
        ${urls}
      </div>
      ${workflow.editable ? '<button class="btn xs" id="edit-triggers" data-testid="edit-triggers">Edit</button>' : ""}
    </div>`;
  }

  function stepNode(workflow, step, index) {
    const selected = step.name === state.selectedStep;
    const badges = [];
    if (step.condition) badges.push('<span class="badge amber">if</span>');
    if (step.continueOnError) badges.push('<span class="badge purple">continue</span>');
    if (step.retries) badges.push(`<span class="badge gray">retry ${h(step.retries)}</span>`);
    return `<div class="node ${selected ? "selected" : ""}" data-step="${h(step.name)}" draggable="${workflow.editable}">
      ${workflow.editable ? '<span class="drag" title="Drag to reorder">⋮⋮</span>' : ""}
      <div class="icon ${langClass(step.language)}">${langShort(step.language)}</div>
      <div class="body">
        <div class="name">${h(step.name)}</div>
        <div class="sub">${h(step.language)} · ${lineCount(step.code)} lines</div>
        ${badges.length ? `<div class="badges">${badges.join("")}</div>` : ""}
      </div>
      <div class="node-actions">
        ${index > 0 ? `<button class="icon-btn" data-act="up" title="Move up">↑</button>` : ""}
        ${index < (workflow.steps || []).length - 1 ? `<button class="icon-btn" data-act="down" title="Move down">↓</button>` : ""}
        ${workflow.editable ? `<button class="icon-btn" data-act="duplicate" title="Duplicate">⧉</button><button class="icon-btn" data-act="delete" title="Delete">×</button>` : ""}
      </div>
    </div>`;
  }

  function currentStep() {
    if (!state.workflow) return null;
    return (state.workflow.steps || []).find((step) => step.name === state.selectedStep) || null;
  }

  function paintInspector(workflow) {
    window.FlowkitEditor?.destroy();
    const inspector = document.getElementById("inspector");
    if (!inspector) return;
    const step = currentStep();
    if (!step) {
      inspector.innerHTML = `<div class="empty"><h3>No step selected</h3><div>Add a step on the left to start.</div></div>`;
      return;
    }
    state.draft = {
      name: step.name,
      language: step.language,
      retries: step.retries == null ? "" : step.retries,
      timeoutMs: step.timeoutMs == null ? "" : step.timeoutMs,
      condition: step.condition || "",
      continueOnError: Boolean(step.continueOnError),
      code: step.code || "",
    };
    const disabled = workflow.editable ? "" : " disabled";
    inspector.innerHTML = `
      <div class="inspector-head">
        <span class="stepname">${h(step.name)}</span>
        <span class="badge ${langClass(step.language) === "node" ? "blue" : "amber"}">${h(step.language)}</span>
        <span class="spacer"></span>
        <span class="mono-sm" id="dirty-flag"></span>
        ${workflow.editable ? `<button class="icon-btn" data-inspector="duplicate" title="Duplicate">⧉</button><button class="icon-btn" data-inspector="delete" title="Delete">×</button>` : ""}
      </div>
      <div class="inspector-body">
        <div class="field-row">
          <div class="field"><label>Step name</label><input id="step-name" type="text" value="${h(step.name)}"${disabled}></div>
          <div class="field"><label>Language</label>
            <select id="step-language"${disabled}>
              ${["node", "python", "bash", "go"].map((lang) => `<option value="${lang}"${lang === step.language ? " selected" : ""}>${lang}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="field-row">
          <div class="field"><label>Retries</label><input id="step-retries" type="number" min="0" value="${h(step.retries == null ? "" : step.retries)}"${disabled}></div>
          <div class="field"><label>Timeout (ms)</label><input id="step-timeout" type="number" min="0" value="${h(step.timeoutMs == null ? "" : step.timeoutMs)}"${disabled}></div>
        </div>
        <div class="field">
          <label>Run condition</label>
          <input id="step-condition" type="text" placeholder='e.g. steps["fetch"].ok === true' value="${h(step.condition || "")}"${disabled}>
          <div class="hint">Evaluated against <code>steps</code>, <code>trigger</code> and <code>$</code>. False skips this step without failing the run.</div>
        </div>
        <label class="check"><input id="step-continue" type="checkbox"${step.continueOnError ? " checked" : ""}${disabled}> Continue on error</label>
        <div class="section-label">Code</div>
        <div class="editor">
          <div class="gutter" id="step-gutter">${h(gutterFor(step.code || ""))}</div>
          <textarea id="step-code" spellcheck="false" wrap="off"${disabled}>${h(step.code || "")}</textarea>
        </div>
        <div class="hint">Node steps use Pipedream's <code>defineComponent({ run({ steps, $ }) })</code>; Python uses <code>handler(pd)</code>.</div>
      </div>
      ${workflow.editable ? `<div class="inspector-foot">
        <button class="btn test" id="test-step">Test step</button>
        <button class="btn primary" id="save-step">Save step</button>
      </div>` : ""}`;
    bindInspector(workflow, step);
  }

  function bindInspector(workflow, step) {
    const name = document.getElementById("step-name");
    const language = document.getElementById("step-language");
    const retries = document.getElementById("step-retries");
    const timeout = document.getElementById("step-timeout");
    const condition = document.getElementById("step-condition");
    const cont = document.getElementById("step-continue");
    const code = document.getElementById("step-code");
    const gutter = document.getElementById("step-gutter");
    if (!code) return;
    const sync = () => {
      state.draft = {
        name: name.value.trim(),
        language: language.value,
        retries: retries.value === "" ? "" : Number(retries.value),
        timeoutMs: timeout.value === "" ? "" : Number(timeout.value),
        condition: condition.value,
        continueOnError: cont.checked,
        code: code.value,
      };
      state.dirty = true;
      const flag = document.getElementById("dirty-flag");
      if (flag) flag.textContent = "unsaved";
      gutter.textContent = gutterFor(code.value);
    };
    [name, language, retries, timeout, condition, cont, code].forEach((input) => {
      if (!input) return;
      input.addEventListener("input", sync);
      input.addEventListener("change", sync);
    });
    code.addEventListener("scroll", () => {
      gutter.scrollTop = code.scrollTop;
    });
    code.addEventListener("keydown", (event) => {
      if (event.key !== "Tab") return;
      event.preventDefault();
      const start = code.selectionStart;
      const end = code.selectionEnd;
      code.value = code.value.slice(0, start) + "  " + code.value.slice(end);
      code.selectionStart = code.selectionEnd = start + 2;
      sync();
    });
    if (window.FlowkitEditor) {
      const mountEditor = () => window.FlowkitEditor.mount(code, language.value);
      mountEditor();
      language.addEventListener("change", mountEditor);
    }
    const save = document.getElementById("save-step");
    if (save) save.addEventListener("click", () => saveStep(workflow, step));
    const test = document.getElementById("test-step");
    if (test) test.addEventListener("click", () => openTestDialog(workflow, step));
    document.querySelectorAll("[data-inspector]").forEach((button) => {
      button.addEventListener("click", () => {
        if (button.dataset.inspector === "delete") deleteStep(workflow, step);
        else duplicateStep(workflow, step);
      });
    });
  }

  function bindBuilder(workflow) {
    const canvas = document.getElementById("canvas-body");
    if (!canvas) return;
    canvas.querySelectorAll("[data-copy]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        copyText(button.dataset.copy);
      });
    });
    const edit = document.getElementById("edit-triggers");
    if (edit) edit.addEventListener("click", () => openTriggerEditor(workflow));

    canvas.querySelectorAll("[data-add-position]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        openAddStep(workflow, Number(button.dataset.addPosition));
      });
    });

    canvas.querySelectorAll("[data-step]").forEach((node) => {
      node.addEventListener("click", (event) => {
        if (event.target.closest("button") || event.target.closest(".drag")) return;
        if (node.dataset.step === state.selectedStep) return;
        if (state.dirty && !confirm("Discard unsaved changes?")) return;
        state.selectedStep = node.dataset.step;
        state.draft = null;
        state.dirty = false;
        paintCanvas(workflow);
        paintInspector(workflow);
        bindBuilder(workflow);
      });
    });

    canvas.querySelectorAll("[data-act]").forEach((button) => {
      button.addEventListener("click", async (event) => {
        event.stopPropagation();
        const node = button.closest("[data-step]");
        if (!node) return;
        const step = (workflow.steps || []).find((candidate) => candidate.name === node.dataset.step);
        if (!step) return;
        if (button.dataset.act === "up") return moveStep(workflow, step, -1);
        if (button.dataset.act === "down") return moveStep(workflow, step, 1);
        if (button.dataset.act === "delete") return deleteStep(workflow, step);
        if (button.dataset.act === "duplicate") return duplicateStep(workflow, step);
      });
    });

    let dragName = null;
    canvas.querySelectorAll(".node[draggable=true]").forEach((node) => {
      node.addEventListener("dragstart", (event) => {
        dragName = node.dataset.step;
        node.classList.add("dragging");
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", dragName);
      });
      node.addEventListener("dragend", () => {
        dragName = null;
        canvas.querySelectorAll(".node").forEach((n) => n.classList.remove("dragging", "drop-target"));
      });
      node.addEventListener("dragover", (event) => {
        if (!dragName) return;
        event.preventDefault();
        node.classList.add("drop-target");
      });
      node.addEventListener("dragleave", () => node.classList.remove("drop-target"));
      node.addEventListener("drop", async (event) => {
        event.preventDefault();
        node.classList.remove("drop-target");
        if (!dragName || dragName === node.dataset.step) return;
        const names = (workflow.steps || []).map((step) => step.name);
        const from = names.indexOf(dragName);
        const target = names.indexOf(node.dataset.step);
        let to = target;
        if (from < target) to -= 1;
        if (to === from) return;
        await moveStepTo(workflow, dragName, to);
      });
    });
    const end = document.getElementById("drop-end");
    if (end && workflow.editable) {
      end.addEventListener("dragover", (event) => {
        event.preventDefault();
        end.classList.add("over");
      });
      end.addEventListener("dragleave", () => end.classList.remove("over"));
      end.addEventListener("drop", async (event) => {
        event.preventDefault();
        end.classList.remove("over");
        if (!dragName) return;
        await moveStepTo(workflow, dragName, (workflow.steps || []).length - 1);
      });
    }
  }

  async function saveStep(workflow, step) {
    if (!state.draft) return;
    const draft = { ...state.draft };
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(draft.name)) {
      toast("Step name must be letters, digits, dashes or underscores", "err");
      return;
    }
    try {
      const updated = await api(
        `/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}`,
        "PUT",
        {
          name: draft.name,
          language: draft.language,
          code: draft.code,
          retries: draft.retries === "" ? null : Number(draft.retries),
          timeoutMs: draft.timeoutMs === "" ? null : Number(draft.timeoutMs),
          condition: draft.condition ? draft.condition : null,
          continueOnError: Boolean(draft.continueOnError),
        }
      );
      state.selectedStep = draft.name;
      state.draft = null;
      state.dirty = false;
      state.workflow = updated;
      renderBuilderTopbar(updated);
      renderBuilderChrome(updated);
      toast("Step saved");
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function refreshBuilder(selected) {
    const workflow = await api(`/api/workflows/${encodeURIComponent(state.workflow.name)}`);
    state.workflow = workflow;
    if (selected) state.selectedStep = selected;
    if (!workflow.steps.some((step) => step.name === state.selectedStep)) {
      state.selectedStep = workflow.steps[0] ? workflow.steps[0].name : null;
    }
    state.draft = null;
    state.dirty = false;
    renderBuilderTopbar(workflow);
    renderBuilderChrome(workflow);
  }

  async function moveStepTo(workflow, name, toIndex) {
    if (state.dirty && !confirm("Discard unsaved changes?")) return;
    try {
      await api(`/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(name)}/move`, "POST", { toIndex });
      await refreshBuilder(state.selectedStep);
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function moveStep(workflow, step, direction) {
    if (state.dirty && !confirm("Discard unsaved changes?")) return;
    try {
      await api(`/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}/move`, "POST", { direction: direction < 0 ? "up" : "down" });
      await refreshBuilder(step.name);
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function deleteStep(workflow, step) {
    if (workflow.steps.length <= 1) {
      toast("A workflow needs at least one step", "err");
      return;
    }
    if (!(await confirmDialog("Delete step", `Delete "${step.name}"?`, "Delete"))) return;
    try {
      const updated = await api(
        `/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}`,
        "DELETE"
      );
      state.workflow = updated;
      state.draft = null;
      state.dirty = false;
      state.selectedStep = updated.steps[0] ? updated.steps[0].name : null;
      renderBuilderTopbar(updated);
      renderBuilderChrome(updated);
      toast("Step deleted");
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function duplicateStep(workflow, step) {
    if (state.dirty && !confirm("Discard unsaved changes?")) return;
    try {
      const before = new Set((workflow.steps || []).map((candidate) => candidate.name));
      const updated = await api(
        `/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}/duplicate`,
        "POST",
        {}
      );
      const copy = updated.steps.find((candidate) => !before.has(candidate.name));
      state.workflow = updated;
      state.selectedStep = copy ? copy.name : step.name;
      state.draft = null;
      state.dirty = false;
      renderBuilderTopbar(updated);
      renderBuilderChrome(updated);
      toast("Step duplicated");
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function openAddStep(workflow, position) {
    if (state.dirty && !confirm("Discard unsaved changes?")) return;
    let stepName = `step_${(workflow.steps || []).length + 1}`;
    const templates = {
      node: `export default defineComponent({\n  async run({ steps, $ }) {\n    $.export("ok", true);\n    return { hello: "world" };\n  },\n});\n`,
      python: `def handler(pd: "pipedream"):\n    pd.export("ok", True)\n    return {"hello": "world"}\n`,
      bash: `echo "hello from bash"\necho "ok:json=true" >> "$PIPEDREAM_EXPORTS"\n`,
      go: `package main\n\nimport "github.com/PipedreamHQ/pipedream-go"\n\nfunc main() {\n\tpd.Export("ok", true)\n}\n`,
    };
    const body = `
      <div class="field"><label>Step name</label><input id="as-name" type="text" value="${h(stepName)}"></div>
      <div class="field"><label>Language</label><select id="as-language">
        <option value="node">node</option><option value="python">python</option><option value="bash">bash</option><option value="go">go</option>
      </select></div>
      <div class="field"><label>Code</label><textarea id="as-code" class="mono" rows="9">${h(templates.node)}</textarea></div>
      <div class="banner info">Inserted at position ${position + 1}.</div>`;
    const promise = openDialog("Add step", body, [
      { label: "Cancel", value: "cancel" },
      {
        label: "Add step",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const name = document.getElementById("as-name").value.trim();
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) throw new Error("invalid step name");
          const languageSelect = document.getElementById("as-language");
          const updated = await api(`/api/workflows/${encodeURIComponent(workflow.name)}/steps`, "POST", {
            name,
            language: languageSelect.value,
            code: document.getElementById("as-code").value,
            position,
          });
          state.workflow = updated;
          state.selectedStep = name;
          toast("Step added");
        },
      },
    ]);
    const language = document.getElementById("as-language");
    if (language) {
      language.addEventListener("change", () => {
        const code = document.getElementById("as-code");
        if (code) code.value = templates[language.value] || "";
      });
    }
    const result = await promise;
    if (result === "ok" && state.workflow) {
      state.draft = null;
      state.dirty = false;
      renderBuilderTopbar(state.workflow);
      renderBuilderChrome(state.workflow);
    }
  }

  /* --------------------------------------------------------------- builder dialogs */

  async function openRunDialog(workflow) {
    const body = `
      <div class="field"><label>Event payload (JSON)</label><textarea id="run-payload" class="mono" rows="8">{"manual":true}</textarea></div>
      <div class="banner info">Queued as a manual run in <strong>${h(state.env)}</strong>. ${workflow.syncResponse ? "This workflow normally responds synchronously to webhooks; manual runs do not wait." : ""}</div>`;
    const result = await openDialog("Run workflow", body, [
      { label: "Cancel", value: "cancel" },
      {
        label: "Run",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const payload = parseJsonField(document.getElementById("run-payload").value || "null", "payload");
          const queued = await api(`/api/workflows/${encodeURIComponent(workflow.name)}/run`, "POST", { payload });
          toast("Run started");
          setTimeout(() => {
            location.hash = "#/runs/" + encodeURIComponent(queued.runId);
          }, 120);
        },
      },
    ]);
    void result;
  }

  async function openTestDialog(workflow, step) {
    let eventText = JSON.stringify({ manual: true }, null, 2);
    let stepsText = "{}";
    if (workflow.lastRun) {
      try {
        const detail = await api(`/api/runs/${encodeURIComponent(workflow.lastRun.id)}`);
        eventText = JSON.stringify(JSON.parse(detail.run.event || "null"), null, 2);
        const map = {};
        for (const entry of detail.steps) map[entry.step] = entry.data;
        delete map[step.name];
        stepsText = JSON.stringify(map, null, 2);
      } catch {
        /* last run is only a convenience */
      }
    }
    const draft = state.draft || step;
    const body = `
      <div class="field"><label>Trigger event (JSON)</label><textarea id="test-event" class="mono" rows="6">${h(eventText)}</textarea></div>
      <div class="field"><label>Prior steps (JSON, exposed as <code>steps</code>)</label><textarea id="test-steps" class="mono" rows="5">${h(stepsText)}</textarea></div>
      <div class="banner info">Runs <strong>${h(step.name)}</strong> with the code currently in the editor. No deploy needed.</div>
      <div id="test-result"></div>`;
    await openDialog(`Test ${step.name}`, body, [
      { label: "Close", value: "close" },
      {
        label: "Run test",
        value: "test",
        variant: "primary",
        onClick: async () => {
          const event = parseJsonField(document.getElementById("test-event").value || "null", "event");
          const prior = parseJsonField(document.getElementById("test-steps").value || "{}", "steps");
          const result = await api(
            `/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}/test`,
            "POST",
            {
              event,
              steps: prior,
              code: draft.code,
              language: draft.language,
              retries: draft.retries === "" ? null : Number(draft.retries),
              timeoutMs: draft.timeoutMs === "" ? null : Number(draft.timeoutMs),
              condition: draft.condition ? draft.condition : null,
              continueOnError: Boolean(draft.continueOnError),
            }
          );
          const box = document.getElementById("test-result");
          if (box) {
            box.innerHTML = `<div class="result-banner ${result.status === "succeeded" ? "ok" : "err"}">${h(result.status)} · ${fmtDuration(result.durationMs)}${result.error ? ` · ${h(result.error)}` : ""}</div><pre class="json">${h(JSON.stringify(result.exports, null, 2))}</pre>`;
          }
          return false;
        },
      },
    ]);
  }

  function triggerRow(trigger, index) {
    const fields = [];
    const field = (name, label, value, placeholder) =>
      `<div class="field"><label>${label}</label><input data-f="${name}" type="text" value="${h(value || "")}" placeholder="${h(placeholder || "")}"></div>`;
    if (trigger.type === "manual") {
      fields.push(field("name", "Label (optional)", trigger.name, "manual"));
    } else if (trigger.type === "webhook") {
      fields.push(field("path", "Path", trigger.path, "/hooks/my-workflow"));
      fields.push(
        `<div class="field"><label>Method</label><select data-f="method">${["ANY", "GET", "POST", "PUT", "PATCH", "DELETE"]
          .map((m) => `<option value="${m}"${(trigger.method || "ANY").toUpperCase() === m ? " selected" : ""}>${m}</option>`)
          .join("")}</select></div>`
      );
      fields.push(field("secret", "HMAC secret name (optional)", trigger.secret, "WEBHOOK_SECRET"));
    } else if (trigger.type === "cron") {
      fields.push(field("schedule", "Cron expression", trigger.schedule, "0 8 * * *"));
      fields.push(field("timezone", "Timezone", trigger.timezone, "Asia/Shanghai"));
    } else if (trigger.type === "poll") {
      fields.push(field("url", "URL", trigger.url, "https://example.com/items.json"));
      fields.push(field("interval", "Interval (seconds)", trigger.interval, "60"));
      fields.push(field("path", "Items dot path", trigger.path, "data.items"));
      fields.push(field("idField", "Dedupe field", trigger.idField, "id"));
      fields.push(field("method", "HTTP method", trigger.method || "GET", "GET"));
      fields.push(field("name", "Event name (optional)", trigger.name, "poll"));
    } else if (trigger.type === "event") {
      fields.push(field("name", "Event name", trigger.name, "ping"));
    }
    const cronExtra =
      trigger.type === "cron"
        ? `<label class="check" style="margin-top:8px"><input data-f="catchUp" type="checkbox"${trigger.catchUp ? " checked" : ""}> Catch up once after downtime</label>
           <div class="hint" data-cron-preview="${index}"></div>`
        : "";
    return `<div class="card pad" data-trigger="${index}" style="margin-bottom:8px">
      <div class="search-row">
        <select data-trigger-type>
          ${["manual", "webhook", "cron", "poll", "event"]
            .map((type) => `<option value="${type}"${trigger.type === type ? " selected" : ""}>${type}</option>`)
            .join("")}
        </select>
        <span class="spacer"></span>
        <button type="button" class="btn xs danger" data-remove-trigger="${index}">Remove</button>
      </div>
      <div class="field-row" style="margin-top:8px">${fields.join("")}</div>
      ${cronExtra}
    </div>`;
  }

  async function openTriggerEditor(workflow) {
    let triggers = JSON.parse(JSON.stringify(workflow.triggers));
    const paintRows = () => {
      const rows = document.getElementById("trigger-rows");
      if (rows) rows.innerHTML = triggers.map(triggerRow).join("");
      paintCronPreviews();
    };
    let previewTimer = null;
    function paintCronPreviews() {
      const rows = document.getElementById("trigger-rows");
      if (!rows) return;
      rows.querySelectorAll("[data-cron-preview]").forEach(async (target) => {
        const row = target.closest("[data-trigger]");
        const schedule = row?.querySelector('[data-f="schedule"]')?.value.trim();
        const timezone = row?.querySelector('[data-f="timezone"]')?.value.trim();
        if (!schedule) {
          target.textContent = "";
          return;
        }
        try {
          const data = await api("/api/triggers/preview", "POST", { schedule, timezone, count: 3 });
          target.textContent = `Next: ${data.next.map(fmtTime).join(" · ")}`;
        } catch (err) {
          target.textContent = err.message;
        }
      });
    }
    function schedulePreview() {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(paintCronPreviews, 450);
    }
    const readRows = () =>
      Array.from(document.querySelectorAll("[data-trigger]")).map((row, index) => {
        const type = row.querySelector("[data-trigger-type]").value;
        const get = (name) => {
          const input = row.querySelector(`[data-f="${name}"]`);
          return input ? input.value.trim() : "";
        };
        let next;
        if (type === "manual") next = { type, name: get("name") || undefined };
        else if (type === "webhook")
          next = {
            type,
            path: get("path"),
            method: get("method") === "ANY" ? undefined : get("method"),
            secret: get("secret") || undefined,
          };
        else if (type === "cron")
          next = {
            type,
            schedule: get("schedule"),
            timezone: get("timezone") || undefined,
            catchUp: row.querySelector('[data-f="catchUp"]')?.checked ? true : undefined,
          };
        else if (type === "poll")
          next = {
            type,
            url: get("url"),
            interval: Number(get("interval") || 60),
            path: get("path") || undefined,
            idField: get("idField") || undefined,
            method: get("method").toUpperCase() || undefined,
            name: get("name") || undefined,
          };
        else next = { type: "event", name: get("name") };
        // Keep fields the dialog does not render (poll headers/body, unknown
        // future fields) unless the trigger type itself changed.
        const original = triggers[index];
        return original && original.type === next.type ? { ...original, ...next } : next;
      });

    const body = `<div id="trigger-rows"></div>
      <div class="search-row">
        <select id="trigger-add-type">${["manual", "webhook", "cron", "poll", "event"].map((t) => `<option value="${t}">${t}</option>`).join("")}</select>
        <button type="button" class="btn sm" id="trigger-add">+ Add trigger</button>
      </div>
      <div class="banner info">Webhook URLs include the environment prefix. Bare <code>/hooks/…</code> paths still resolve to development.</div>`;
    const promise = openDialog("Triggers", body, [
      { label: "Cancel", value: "cancel" },
      {
        label: "Save triggers",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const next = readRows();
          if (next.length === 0) throw new Error("at least one trigger is required");
          const updated = await api(`/api/workflows/${encodeURIComponent(workflow.name)}`, "PATCH", { triggers: next });
          state.workflow = updated;
          toast("Triggers saved");
        },
      },
    ], { wide: true });
    paintRows();
    const rows = document.getElementById("trigger-rows");
    if (rows) {
      rows.addEventListener("change", (event) => {
        const select = event.target.closest("[data-trigger-type]");
        if (select) {
          triggers = readRows();
          const index = Number(select.closest("[data-trigger]").dataset.trigger);
          triggers[index] = { type: select.value };
          paintRows();
          return;
        }
        if (event.target.closest('[data-f="schedule"], [data-f="timezone"]')) schedulePreview();
      });
      rows.addEventListener("input", (event) => {
        if (event.target.closest('[data-f="schedule"], [data-f="timezone"]')) schedulePreview();
      });
      rows.addEventListener("click", (event) => {
        const remove = event.target.closest("[data-remove-trigger]");
        if (!remove) return;
        triggers = readRows();
        triggers.splice(Number(remove.dataset.removeTrigger), 1);
        paintRows();
      });
    }
    const add = document.getElementById("trigger-add");
    if (add) {
      add.addEventListener("click", () => {
        triggers = readRows();
        triggers.push({ type: document.getElementById("trigger-add-type").value });
        paintRows();
      });
    }
    const result = await promise;
    if (result === "ok" && state.workflow) {
      renderBuilderTopbar(state.workflow);
      renderBuilderChrome(state.workflow);
      await refreshHealth();
    }
  }

  async function openWorkflowSettings(workflow) {
    const body = `
      <div class="field"><label>Description</label><input id="ws-description" type="text" value="${h(workflow.description || "")}"></div>
      <div class="field-row">
        <div class="field"><label>Timeout (ms)</label><input id="ws-timeout" type="number" min="0" value="${h(workflow.timeoutMs)}"></div>
        <div class="field"><label>Concurrency</label><input id="ws-concurrency" type="number" min="1" value="${h(workflow.concurrency)}"></div>
        <div class="field"><label>Max queue</label><input id="ws-maxqueue" type="number" min="0" value="${h(workflow.maxQueue)}"></div>
      </div>
      <label class="check"><input id="ws-sync" type="checkbox"${workflow.syncResponse ? " checked" : ""}> Wait for HTTP responses (<code>$.respond</code>)</label>
      <div class="banner info">Recovery, retries and "continue on error" are configured per step.</div>`;
    const result = await openDialog("Workflow settings", body, [
      { label: "Cancel", value: "cancel" },
      {
        label: "Save settings",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const updated = await api(`/api/workflows/${encodeURIComponent(workflow.name)}`, "PATCH", {
            description: document.getElementById("ws-description").value,
            timeoutMs: Number(document.getElementById("ws-timeout").value),
            concurrency: Number(document.getElementById("ws-concurrency").value),
            maxQueue: Number(document.getElementById("ws-maxqueue").value),
            syncResponse: document.getElementById("ws-sync").checked,
          });
          state.workflow = updated;
          toast("Settings saved");
        },
      },
    ]);
    if (result === "ok" && state.workflow) {
      renderBuilderTopbar(state.workflow);
      renderBuilderChrome(state.workflow);
    }
  }

  async function deployWorkflow(workflow) {
    const body = `
      <div class="field"><label>Deploy note (optional)</label><input id="deploy-note" type="text" placeholder="What changed?"></div>
      <div class="banner info">Deploy <strong>${h(workflow.name)}</strong> to production as a new immutable version. Roll back from Versions at any time.</div>`;
    const result = await openDialog("Deploy to production", body, [
      { label: "Cancel", value: "cancel" },
      {
        label: "Deploy",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const note = document.getElementById("deploy-note").value.trim();
          const deployed = await api(`/api/workflows/${encodeURIComponent(workflow.name)}/deploy`, "POST", { note });
          toast(`Deployed v${deployed.version}`);
        },
      },
    ]);
    if (result === "ok") {
      await refreshBuilder(workflow.name);
      await refreshHealth();
    }
  }

  async function triggerNow(workflow) {
    if (!(await confirmDialog("Trigger in production", `Queue ${workflow.name} now in ${state.env}?`, "Trigger"))) return;
    try {
      const queued = await api(`/api/workflows/${encodeURIComponent(workflow.name)}/trigger`, "POST", { payload: { manual: true } });
      toast("Trigger queued");
      location.hash = "#/runs/" + encodeURIComponent(queued.runId);
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function openVersions(workflow) {
    let data;
    let diff = null;
    try {
      [data, diff] = await Promise.all([
        api(`/api/workflows/${encodeURIComponent(workflow.name)}/versions`),
        api(`/api/workflows/${encodeURIComponent(workflow.name)}/diff`, "GET", undefined, "development").catch(() => null),
      ]);
    } catch (err) {
      toast(err.message, "err");
      return;
    }
    const targetEnv = "production";
    const rows = data.versions.length
      ? data.versions
          .map(
            (version) => `<div class="version-row ${version.deployed ? "current" : ""}">
          <div><div style="font-weight:650">v${version.version}</div><div class="cell-sub">${h(fmtTime(version.createdAt))} · ${version.stepCount} steps${version.actor ? ` · ${h(version.actor)}` : ""}</div>${version.note ? `<div class="cell-sub">${h(version.note)}</div>` : ""}</div>
          <span class="spacer"></span>
          ${version.deployed ? `<span class="badge green">active</span>` : `<button type="button" class="btn sm" data-rollback="${version.version}">Activate</button>`}
        </div>`
          )
          .join("")
      : `<div class="empty">No deployments yet. Deploy from development to create v1.</div>`;
    const diffRows = diff && diff.changed
      ? [
          ...diff.steps
            .filter((step) => step.status !== "same")
            .map(
              (step) => `<div class="version-row"><div><div style="font-weight:650">${h(step.name)}</div><div class="cell-sub">${h(step.status)}${step.after && step.after.language ? ` · ${h(step.after.language)}` : ""}</div></div><span class="spacer"></span><span class="badge ${step.status === "added" ? "green" : step.status === "removed" ? "red" : "amber"}">${h(step.status)}</span></div>`
            ),
          ...diff.meta.map(
            (entry) => `<div class="version-row"><div><div style="font-weight:650">${h(entry.field)}</div><div class="cell-sub">metadata</div></div><span class="spacer"></span><span class="badge amber">changed</span></div>`
          ),
        ].join("")
      : `<div class="empty">Development matches the active production snapshot.</div>`;
    const promise = openDialog(
      `Versions · ${workflow.name}`,
      `<div class="section-label">Undeployed changes</div><div class="versions" data-testid="version-diff">${diffRows}</div>
       <div class="section-label" style="margin-top:14px">Deployed versions</div><div class="versions" data-testid="version-list">${rows}</div>
       <div class="banner info" style="margin-top:10px">These versions live in <strong>production</strong>. Activating one switches production immediately; development stays as you left it.</div>`,
      [{ label: "Close", value: "close" }],
      { wide: true }
    );
    document.querySelectorAll("[data-rollback]").forEach((button) => {
      button.addEventListener("click", async () => {
        const version = Number(button.dataset.rollback);
        if (!confirm(`Activate v${version} in ${targetEnv}?`)) return;
        try {
          await api(`/api/workflows/${encodeURIComponent(workflow.name)}/rollback`, "POST", { version }, targetEnv);
          toast(`Activated v${version}`);
          dlg.close("rollback");
          await refreshBuilder(workflow.name);
        } catch (err) {
          toast(err.message, "err");
        }
      });
    });
    await promise;
  }

  async function deleteWorkflow(workflow) {
    if (!(await confirmDialog("Delete workflow", `Delete ${workflow.name}? Runs and events are kept, but the file and both environments' definitions are removed.`, "Delete"))) return;
    try {
      await api(`/api/workflows/${encodeURIComponent(workflow.name)}`, "DELETE");
      toast("Workflow deleted");
      state.workflow = null;
      location.hash = "#/";
    } catch (err) {
      toast(err.message, "err");
    }
  }

  /* ------------------------------------------------------------------ runs */

  async function renderRuns() {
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
            <span class="meta-line">${state.runs.offset + 1}–${state.runs.offset + data.runs.length} of ${data.total}</span>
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

  function clearRunLive() {
    if (state.runSource) {
      state.runSource.close();
      state.runSource = null;
    }
    if (state.runRefresh) {
      clearInterval(state.runRefresh);
      state.runRefresh = null;
    }
  }

  async function renderRun(id) {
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
        if (!(await confirmDialog("Cancel run", "Cancel this run? A running child process is not killed; it stops at the next step boundary.", "Cancel run"))) return;
        try {
          await api(`/api/runs/${encodeURIComponent(run.id)}/cancel`, "POST", {});
          toast("Cancellation requested");
          setTimeout(() => renderRun(run.id), 600);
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

    if (run.status === "running" || run.status === "suspended") {
      startRunStream(run.id);
    } else if (run.status === "queued") {
      setTimeout(() => {
        if (location.hash === "#/runs/" + encodeURIComponent(run.id)) renderRun(run.id);
      }, 900);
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
      }, 250);
    });
    source.onerror = () => {
      source.close();
      if (state.runSource === source) state.runSource = null;
    };
  }

  /* ---------------------------------------------------------------- events */

  async function renderEvents() {
    if (state.workflows.length === 0) state.workflows = await api("/api/workflows");
    const actions = topbarTitle("Event History", `Workspace · ${state.env}`);
    actions.innerHTML = `<button class="btn" id="events-refresh">Refresh</button>`;
    const params = new URLSearchParams({ limit: "50", offset: String(state.events.offset) });
    if (state.events.workflow) params.set("workflow", state.events.workflow);
    if (state.events.trigger) params.set("trigger", state.events.trigger);
    const data = await api(`/api/events?${params.toString()}`);
    const rows = data.events
      .map(
        (event) => `<tr class="clickable" data-event="${h(event.id)}">
        <td data-label="Time">${h(fmtTime(event.at))}</td>
        <td data-label="Workflow">${h(event.workflow)}</td>
        <td data-label="Trigger"><span class="badge gray">${h(event.trigger)}</span>${event.name ? ` ${h(event.name)}` : ""}</td>
        <td data-label="Method">${h(event.method || "—")}</td>
        <td data-label="Run">${event.runId ? `<a class="mono" href="#/runs/${encodeURIComponent(event.runId)}">${h(shortId(event.runId))}</a>` : `<span class="muted">dropped</span>`}</td>
      </tr>`
      )
      .join("");
    view.innerHTML = `
      <div class="card">
        <div class="card-head">
          <select id="events-workflow"><option value="">All workflows</option>${state.workflows
            .map((wf) => `<option value="${h(wf.name)}"${state.events.workflow === wf.name ? " selected" : ""}>${h(wf.name)}</option>`)
            .join("")}</select>
          <select id="events-trigger"><option value="">All triggers</option>${["manual", "webhook", "cron", "poll", "event"]
            .map((t) => `<option value="${t}"${state.events.trigger === t ? " selected" : ""}>${t}</option>`)
            .join("")}</select>
          <span class="spacer"></span>
          <span class="meta-line">${data.total} events</span>
        </div>
        <div class="table-wrap"><table class="rtable">
          <thead><tr><th>Time</th><th>Workflow</th><th>Trigger</th><th>Method</th><th>Run</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="5" class="empty">No events yet.</td></tr>`}</tbody>
        </table></div>
        <div class="pager">
          <button class="btn sm" id="events-prev" ${state.events.offset === 0 ? "disabled" : ""}>← Newer</button>
          <button class="btn sm" id="events-next" ${state.events.offset + data.events.length >= data.total ? "disabled" : ""}>Older →</button>
          <span class="spacer"></span><span class="meta-line">${data.total ? `${state.events.offset + 1}–${state.events.offset + data.events.length} of ${data.total}` : "0"}</span>
        </div>
      </div>`;
    const rerender = () => {
      state.events.workflow = document.getElementById("events-workflow").value;
      state.events.trigger = document.getElementById("events-trigger").value;
      state.events.offset = 0;
      renderEvents();
    };
    document.getElementById("events-workflow").addEventListener("change", rerender);
    document.getElementById("events-trigger").addEventListener("change", rerender);
    document.getElementById("events-refresh").addEventListener("click", () => renderEvents());
    document.getElementById("events-prev").addEventListener("click", () => {
      state.events.offset = Math.max(0, state.events.offset - 50);
      renderEvents();
    });
    document.getElementById("events-next").addEventListener("click", () => {
      state.events.offset += 50;
      renderEvents();
    });
    view.querySelectorAll("[data-event]").forEach((row) => {
      row.addEventListener("click", () => openEvent(row.dataset.event));
    });
  }

  async function openEvent(id) {
    try {
      const event = await api(`/api/events/${encodeURIComponent(id)}`);
      const result = await openDialog(
        `Event ${event.id}`,
        `<dl class="dl">
          <dt>Workflow</dt><dd>${h(event.workflow)}</dd>
          <dt>Trigger</dt><dd>${h(event.trigger)}${event.name ? ` · ${h(event.name)}` : ""}</dd>
          <dt>Time</dt><dd>${h(fmtTime(event.at))}</dd>
          <dt>Method</dt><dd>${h(event.method || "—")}</dd>
          <dt>Run</dt><dd>${event.runId ? `<a class="mono" href="#/runs/${encodeURIComponent(event.runId)}">${h(event.runId)}</a>` : "dropped"}</dd>
        </dl>
        <div class="section-label">Headers</div><pre class="json">${h(JSON.stringify(event.headers, null, 2))}</pre>
        <div class="section-label">Query</div><pre class="json">${h(JSON.stringify(event.query, null, 2))}</pre>
        <div class="section-label">Payload</div><pre class="json">${h(JSON.stringify(event.payload, null, 2))}</pre>`,
        [
          { label: "Close", value: "close" },
          {
            label: "Replay",
            value: "replay",
            variant: "primary",
            onClick: async () => {
              const queued = await api(`/api/events/${encodeURIComponent(event.id)}/replay`, "POST", {});
              toast("Replay started");
              setTimeout(() => {
                location.hash = "#/runs/" + encodeURIComponent(queued.runId);
              }, 250);
            },
          },
        ],
        { wide: true }
      );
      void result;
    } catch (err) {
      toast(err.message, "err");
    }
  }

  /* ------------------------------------------------------------ data stores */

  async function renderStores() {
    const stores = await api("/api/data-stores");
    const actions = topbarTitle("Data Stores", `Workspace · ${state.env}`);
    actions.innerHTML = `<button class="btn primary" id="store-new">+ New data store</button>`;
    view.innerHTML = `
      <div class="card">
        <div class="table-wrap"><table class="rtable">
          <thead><tr><th>Name</th><th>Records</th><th>Updated</th><th></th></tr></thead>
          <tbody>${stores.length ? stores
            .map(
              (store) => `<tr class="clickable" data-store="${h(store.name)}">
              <td data-label="Name"><span class="cell-main mono">${h(store.name)}</span></td>
              <td data-label="Records">${store.count}</td>
              <td data-label="Updated">${h(fmtTime(store.updatedAt))}</td>
              <td style="text-align:right"><button class="btn xs" data-store-open="${h(store.name)}">Open</button></td>
            </tr>`
            )
            .join("") : `<tr><td colspan="4" class="empty">No data stores. Create one, or let a workflow write with <code>$.store</code>.</td></tr>`}</tbody>
        </table></div>
      </div>`;
    document.getElementById("store-new").addEventListener("click", async () => {
      let name = "";
      const result = await openDialog(
        "New data store",
        `<div class="field"><label>Name</label><input id="store-name" placeholder="my-store"></div>`,
        [
          { label: "Cancel", value: "cancel" },
          {
            label: "Create",
            value: "ok",
            variant: "primary",
            onClick: async () => {
              name = document.getElementById("store-name").value.trim();
              await api("/api/data-stores", "POST", { name });
            },
          },
        ]
      );
      if (result === "ok" && name) location.hash = "#/stores/" + encodeURIComponent(name);
    });
    view.querySelectorAll("[data-store]").forEach((row) => {
      row.addEventListener("click", (event) => {
        if (event.target.closest("button")) return;
        location.hash = "#/stores/" + encodeURIComponent(row.dataset.store);
      });
    });
    view.querySelectorAll("[data-store-open]").forEach((button) => {
      button.addEventListener("click", () => {
        location.hash = "#/stores/" + encodeURIComponent(button.dataset.storeOpen);
      });
    });
  }

  async function renderStoreDetail(namespace) {
    state.store.namespace = namespace;
    state.store.q = "";
    state.store.offset = 0;
    topbar.innerHTML = `
      <div style="min-width:0"><div class="crumbs"><a href="#/stores">Data Stores</a><span class="sep">/</span><span class="mono">${h(namespace)}</span></div><h1 class="mono">${h(namespace)}</h1></div>
      <div class="spacer"></div>
      <div class="toolbar">
        <button class="btn" id="store-rename">Rename</button>
        <button class="btn danger" id="store-delete">Delete store</button>
      </div>`;
    view.innerHTML = `
      <div class="card">
        <div class="card-head">
          <input class="search" id="store-q" type="search" placeholder="Search key or value">
          <button class="btn" id="store-export">Export JSON</button>
          <button class="btn" id="store-export-csv">Export CSV</button>
          <button class="btn" id="store-import">Import</button>
          <span class="spacer"></span>
          <button class="btn primary" id="store-add">+ Add record</button>
          <input type="file" id="store-file" accept="application/json" hidden>
        </div>
        <div class="table-wrap" id="store-table"></div>
        <div class="pager" id="store-pager"></div>
      </div>`;
    await loadStoreEntries();
    document.getElementById("store-q").addEventListener("input", debounce(() => {
      state.store.q = document.getElementById("store-q").value.trim();
      state.store.offset = 0;
      loadStoreEntries();
    }, 250));
    document.getElementById("store-add").addEventListener("click", () => openKvEditor(namespace, null));
    document.getElementById("store-rename").addEventListener("click", async () => {
      let next = "";
      const result = await openDialog(
        "Rename data store",
        `<div class="field"><label>New name</label><input id="store-rename-name" value="${h(namespace)}"></div>`,
        [
          { label: "Cancel", value: "cancel" },
          {
            label: "Rename",
            value: "ok",
            variant: "primary",
            onClick: async () => {
              next = document.getElementById("store-rename-name").value.trim();
              await api(`/api/data-stores/${encodeURIComponent(namespace)}/rename`, "POST", { name: next });
            },
          },
        ]
      );
      if (result === "ok" && next) location.hash = "#/stores/" + encodeURIComponent(next);
    });
    document.getElementById("store-delete").addEventListener("click", async () => {
      if (!(await confirmDialog("Delete data store", `Delete "${namespace}" and all of its records?`, "Delete"))) return;
      try {
        await api(`/api/data-stores/${encodeURIComponent(namespace)}`, "DELETE");
        toast("Data store deleted");
        location.hash = "#/stores";
      } catch (err) {
        toast(err.message, "err");
      }
    });
    document.getElementById("store-export").addEventListener("click", async () => {
      const all = await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&limit=1000`);
      const object = {};
      for (const entry of all.entries) object[entry.key] = entry.value;
      download(`${namespace}.json`, JSON.stringify(object, null, 2), "application/json");
    });
    document.getElementById("store-export-csv").addEventListener("click", async () => {
      const all = await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&limit=1000`);
      const escape = (value) => `"${String(value == null ? "" : value).replace(/"/g, '""')}"`;
      const lines = ["key,value,updatedAt"].concat(
        all.entries.map((entry) => [escape(entry.key), escape(JSON.stringify(entry.value)), escape(entry.updatedAt)].join(","))
      );
      download(`${namespace}.csv`, lines.join("\n"), "text/csv");
    });
    const fileInput = document.getElementById("store-file");
    document.getElementById("store-import").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        const entries = JSON.parse(await file.text());
        if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("JSON must be an object of key → value");
        const result = await api("/api/kv/import", "POST", { namespace, entries });
        toast(`Imported ${result.count} records`);
        await loadStoreEntries();
      } catch (err) {
        toast(err.message, "err");
      } finally {
        fileInput.value = "";
      }
    });
  }

  async function loadStoreEntries() {
    const namespace = state.store.namespace;
    const params = new URLSearchParams({
      namespace,
      limit: "100",
      offset: String(state.store.offset),
    });
    if (state.store.q) params.set("q", state.store.q);
    const data = await api(`/api/kv?${params.toString()}`);
    state.store.total = data.total;
    const table = document.getElementById("store-table");
    if (!table) return;
    const rows = data.entries
      .map(
        (entry) => `<tr data-key="${h(entry.key)}">
        <td data-label="Key"><span class="mono cell-main">${h(entry.key)}</span></td>
        <td data-label="Value"><span class="kv-value">${h(JSON.stringify(entry.value))}</span></td>
        <td data-label="Updated">${h(fmtTime(entry.updatedAt))}</td>
        <td style="text-align:right;white-space:nowrap">
          <button class="btn xs" data-kv-edit="${h(entry.key)}">Edit</button>
          <button class="btn xs danger" data-kv-delete="${h(entry.key)}">Delete</button>
        </td>
      </tr>`
      )
      .join("");
    table.innerHTML = `<table class="rtable"><thead><tr><th>Key</th><th>Value</th><th>Updated</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="4" class="empty">No records.</td></tr>`}</tbody></table>`;
    const pager = document.getElementById("store-pager");
    if (pager) {
      pager.innerHTML = `<button class="btn sm" id="kv-prev" ${state.store.offset === 0 ? "disabled" : ""}>← Previous</button>
        <button class="btn sm" id="kv-next" ${state.store.offset + data.entries.length >= data.total ? "disabled" : ""}>Next →</button>
        <span class="spacer"></span><span class="meta-line">${data.total ? `${state.store.offset + 1}–${state.store.offset + data.entries.length} of ${data.total}` : "0"}</span>`;
      document.getElementById("kv-prev").addEventListener("click", () => {
        state.store.offset = Math.max(0, state.store.offset - 100);
        loadStoreEntries();
      });
      document.getElementById("kv-next").addEventListener("click", () => {
        state.store.offset += 100;
        loadStoreEntries();
      });
    }
    table.querySelectorAll("[data-kv-edit]").forEach((button) => {
      button.addEventListener("click", () => openKvEditor(namespace, button.dataset.kvEdit));
    });
    table.querySelectorAll("[data-kv-delete]").forEach((button) => {
      button.addEventListener("click", async () => {
        if (!(await confirmDialog("Delete record", `Delete ${button.dataset.kvDelete}?`, "Delete"))) return;
        try {
          await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&key=${encodeURIComponent(button.dataset.kvDelete)}`, "DELETE");
          await loadStoreEntries();
          toast("Record deleted");
        } catch (err) {
          toast(err.message, "err");
        }
      });
    });
  }

  async function openKvEditor(namespace, key) {
    let current = "";
    if (key != null) {
      const data = await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&q=${encodeURIComponent(key)}&limit=1000`);
      const entry = data.entries.find((candidate) => candidate.key === key);
      current = entry ? JSON.stringify(entry.value, null, 2) : "";
    }
    let savedKey = key || "";
    const result = await openDialog(
      key ? `Edit ${key}` : "Add record",
      `<div class="field"><label>Key</label><input id="kv-key" value="${h(key || "")}" ${key ? "readonly" : ""} placeholder="key"></div>
       <div class="field"><label>Value (JSON)</label><textarea id="kv-value" class="mono" rows="10">${h(current || "null")}</textarea></div>
       <div class="hint">Values are stored as JSON. Strings need quotes: <code>"hello"</code>.</div>`,
      [
        { label: "Cancel", value: "cancel" },
        {
          label: "Save",
          value: "ok",
          variant: "primary",
          onClick: async () => {
            savedKey = document.getElementById("kv-key").value.trim();
            if (!savedKey) throw new Error("key is required");
            const value = parseJsonField(document.getElementById("kv-value").value || "null", "value");
            await api("/api/kv", "PUT", { namespace, key: savedKey, value });
          },
        },
      ]
    );
    if (result === "ok") {
      await loadStoreEntries();
      toast("Record saved");
    }
  }

  /* ---------------------------------------------------------------- secrets */

  async function renderSecrets() {
    const secrets = await api("/api/secrets");
    const actions = topbarTitle("Secrets", `Workspace · ${state.env}`);
    const otherEnv = state.env === "development" ? "production" : "development";
    actions.innerHTML = `<button class="btn" id="secret-copy" data-testid="copy-secrets">Copy to ${otherEnv}</button><button class="btn primary" id="secret-add" data-testid="add-secret">+ Add secret</button>`;
    view.innerHTML = `
      <div class="banner info" style="margin-bottom:12px">Secrets are scoped to <strong>${h(state.env)}</strong> and available to code as <code>$.secret("NAME")</code> or <code>process.env.NAME</code>. Values are never returned to the browser.</div>
      <div class="card">
        <div class="table-wrap"><table class="rtable">
          <thead><tr><th>Name</th><th>Updated</th><th></th></tr></thead>
          <tbody>${secrets.length ? secrets
            .map(
              (secret) => `<tr>
              <td data-label="Name"><span class="mono cell-main">${h(secret.name)}</span></td>
              <td data-label="Updated">${h(fmtTime(secret.updatedAt))}</td>
              <td style="text-align:right;white-space:nowrap">
                <button class="btn xs" data-secret-edit="${h(secret.name)}">Replace</button>
                <button class="btn xs danger" data-secret-delete="${h(secret.name)}">Delete</button>
              </td>
            </tr>`
            )
            .join("") : `<tr><td colspan="3" class="empty">No secrets in ${h(state.env)}. Use <code>.env</code> for boot-time values too.</td></tr>`}</tbody>
        </table></div>
      </div>`;
    document.getElementById("secret-add").addEventListener("click", () => openSecretDialog(null));
    document.getElementById("secret-copy").addEventListener("click", async () => {
      if (!(await confirmDialog("Copy secrets", `Copy ${state.env} secrets into ${otherEnv}? Existing values are kept.`, "Copy"))) return;
      try {
        const result = await api("/api/secrets/copy", "POST", { from: state.env, to: otherEnv });
        toast(`Copied ${result.copied} secret(s) to ${otherEnv}`);
        await renderSecrets();
      } catch (err) {
        toast(err.message, "err");
      }
    });
    view.querySelectorAll("[data-secret-edit]").forEach((button) => {
      button.addEventListener("click", () => openSecretDialog(button.dataset.secretEdit));
    });
    view.querySelectorAll("[data-secret-delete]").forEach((button) => {
      button.addEventListener("click", async () => {
        if (!(await confirmDialog("Delete secret", `Delete ${button.dataset.secretDelete}?`, "Delete"))) return;
        try {
          await api(`/api/secrets/${encodeURIComponent(button.dataset.secretDelete)}`, "DELETE");
          await renderSecrets();
          toast("Secret deleted");
        } catch (err) {
          toast(err.message, "err");
        }
      });
    });
  }

  async function openSecretDialog(name) {
    const result = await openDialog(
      name ? `Replace ${name}` : "Add secret",
      `<div class="field"><label>Name</label><input id="secret-name" value="${h(name || "")}" ${name ? "readonly" : ""} placeholder="API_TOKEN"></div>
       <div class="field"><label>Value</label><input id="secret-value" type="password" placeholder="paste value"></div>
       <div class="hint">The value is written to the ${h(state.env)} database and never displayed again.</div>`,
      [
        { label: "Cancel", value: "cancel" },
        {
          label: "Save",
          value: "ok",
          variant: "primary",
          onClick: async () => {
            const secretName = document.getElementById("secret-name").value.trim();
            const value = document.getElementById("secret-value").value;
            if (!secretName || !value) throw new Error("name and value are required");
            await api("/api/secrets", "PUT", { name: secretName, value });
          },
        },
      ]
    );
    if (result === "ok") {
      await renderSecrets();
      toast("Secret saved");
    }
  }

  /* --------------------------------------------------------------- settings */

  async function renderSettings() {
    const [settings, envData] = await Promise.all([api("/api/settings"), fetch("/api/environments").then((r) => r.json())]);
    topbarTitle("Settings", `Workspace · ${state.env}`);
    view.innerHTML = `
      <div class="section">
        <div class="card">
          <div class="card-head"><h2>Environments</h2><span class="spacer"></span><span class="meta-line">Development is editable · production is read-only</span></div>
          <div class="card-body grid-2">
            ${envData.environments
              .map(
                (env) => `<div class="card pad">
                <div style="display:flex;align-items:center;gap:8px">${envBadge(env.name)}<span class="spacer"></span>${env.name === state.env ? `<span class="badge green">current</span>` : `<button class="btn xs" data-switch-env="${env.name}">Switch</button>`}</div>
                <div class="grid-3" style="margin-top:12px">
                  <div><div class="section-label">Workflows</div><div style="font-size:20px;font-weight:700">${env.workflows}</div></div>
                  <div><div class="section-label">Runs</div><div style="font-size:20px;font-weight:700">${env.runs}</div></div>
                  <div><div class="section-label">Stores</div><div style="font-size:20px;font-weight:700">${env.stores}</div></div>
                </div>
              </div>`
              )
              .join("")}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Error handling</h2><span class="spacer"></span><span class="meta-line">${h(state.env)}</span></div>
          <div class="card-body" style="display:flex;flex-direction:column;gap:11px">
            <div class="field"><label>Failure webhook URL</label><input id="set-webhook" type="text" placeholder="https://example.com/flowkit-errors" value="${h(settings.error_webhook || "")}"></div>
            <div class="field-row">
              <div class="field"><label>Error event name</label><input id="set-event" type="text" placeholder="error" value="${h(settings.error_event || "")}"><div class="hint">Emitted to workflows with a matching event trigger.</div></div>
              <div class="field"><label>Alert after N failures</label><input id="set-alert" type="number" min="1" value="${h(settings.alert_after_failures || "1")}"><div class="hint">Consecutive failures before the webhook fires.</div></div>
            </div>
            <div><button class="btn primary" id="set-save" data-testid="save-settings">Save settings</button></div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Retention</h2><span class="spacer"></span><span class="meta-line">database ${h((settings.dbSizeBytes / 1024 / 1024).toFixed(2))} MB</span></div>
          <div class="card-body" style="display:flex;flex-direction:column;gap:11px">
            <div class="field-row">
              <div class="field"><label>Keep runs for (days)</label><input id="set-retention" type="number" min="0" value="${h(settings.retention_days)}"></div>
              <div class="field"><label>Max runs per workflow</label><input id="set-maxruns" type="number" min="1" value="${h(settings.max_runs_per_workflow)}"></div>
              <div class="field"><label>Max versions per workflow</label><input id="set-maxversions" type="number" min="1" value="${h(settings.max_versions_per_workflow)}"></div>
            </div>
            <div class="search-row">
              <button class="btn primary" id="set-retention-save">Save retention</button>
              <button class="btn" id="set-prune">Prune now</button>
              <span class="hint">Running and suspended runs are never removed. The deployed version is always kept.</span>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Runtime</h2></div>
          <div class="card-body" style="display:flex;gap:8px;flex-wrap:wrap">
            <a class="btn" href="/api/openapi.json" target="_blank">OpenAPI JSON</a>
            <a class="btn" href="/metrics" target="_blank">Metrics</a>
            <a class="btn" href="/api/backup?env=${encodeURIComponent(state.env)}">Download SQLite backup</a>
            <a class="btn" href="#/secrets">Secrets</a>
            <a class="btn" href="/auth/logout">Sign out</a>
          </div>
        </div>
        <div class="banner info">Two isolated SQLite files live under <code>.data/</code>: <code>development.db</code> and <code>production.db</code>. Deploy copies steps, triggers and settings from development to production and creates a version you can roll back to.</div>
      </div>`;
    document.getElementById("set-save").addEventListener("click", async () => {
      try {
        await api("/api/settings", "PUT", {
          error_webhook: document.getElementById("set-webhook").value.trim(),
          error_event: document.getElementById("set-event").value.trim(),
          alert_after_failures: Number(document.getElementById("set-alert").value),
        });
        toast("Settings saved");
      } catch (err) {
        toast(err.message, "err");
      }
    });
    document.getElementById("set-retention-save").addEventListener("click", async () => {
      try {
        await api("/api/settings", "PUT", {
          retention_days: Number(document.getElementById("set-retention").value),
          max_runs_per_workflow: Number(document.getElementById("set-maxruns").value),
          max_versions_per_workflow: Number(document.getElementById("set-maxversions").value),
        });
        toast("Retention saved");
        await renderSettings();
      } catch (err) {
        toast(err.message, "err");
      }
    });
    document.getElementById("set-prune").addEventListener("click", async () => {
      try {
        const result = await api("/api/maintenance/prune", "POST", {});
        const total = result.pruned.reduce((sum, entry) => sum + entry.runs, 0);
        toast(`Pruned ${total} run(s)`);
        await renderSettings();
      } catch (err) {
        toast(err.message, "err");
      }
    });
    view.querySelectorAll("[data-switch-env]").forEach((button) => {
      button.addEventListener("click", () => changeEnvironment(button.dataset.switchEnv));
    });
  }

  /* -------------------------------------------------------------------- boot */

  function debounce(fn, ms) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  envSelect.addEventListener("change", () => changeEnvironment(envSelect.value));

  document.addEventListener(
    "click",
    (event) => {
      const link = event.target.closest('a[href^="#"]');
      if (!link || !state.dirty) return;
      if (!confirm("You have unsaved step changes. Discard them?")) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      state.dirty = false;
      state.draft = null;
    },
    true
  );

  window.addEventListener("beforeunload", (event) => {
    if (!state.dirty) return;
    event.preventDefault();
    event.returnValue = "";
  });

  window.addEventListener("hashchange", route);

  (async function boot() {
    try {
      await loadEnvironments();
    } catch (err) {
      renderError(err);
    }
    await refreshHealth();
    state.healthTimer = setInterval(refreshHealth, 30000);
    await route();
  })();
})();
