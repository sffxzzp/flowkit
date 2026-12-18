import { api, refreshHealth, state } from "../lib/api.js";
import {
  confirmDialog,
  copyText,
  dlg,
  envBadge,
  fmtDuration,
  fmtTime,
  gutterFor,
  h,
  langClass,
  langShort,
  lineCount,
  openDialog,
  parseJsonField,
  toast,
  topbar,
  triggerSummary,
  view,
} from "../lib/dom.js";

export async function renderBuilder(name) {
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
    window.open(
      `/api/workflows/${encodeURIComponent(workflow.name)}/export?env=${encodeURIComponent(state.env)}`,
      "_blank"
    );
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
    if (workflow.editable) {
      html += `<div class="connector ${show ? "show" : ""}"><button class="add" data-add-position="${index}" title="Add step">+</button></div>`;
    } else if (index < steps.length) {
      html += `<div class="connector"></div>`;
    }
    if (index < steps.length) html += stepNode(workflow, steps[index], index);
  }
  if (workflow.editable) {
    html += `<div class="drop-end" id="drop-end"></div>`;
    html += `<div class="canvas-foot"><button class="btn sm" id="add-last" data-add-position="${steps.length}">+ Add step</button></div>`;
  }
  body.innerHTML = html;
}

function triggerCard(workflow) {
  const rows = workflow.triggers
    .map((trigger) => `<div class="sub">${h(triggerSummary(trigger))}</div>`)
    .join("");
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
  const isDelay = step.kind === "delay";
  const badges = [];
  if (step.condition) badges.push('<span class="badge amber">if</span>');
  if (step.continueOnError) badges.push('<span class="badge purple">continue</span>');
  if (step.retries) badges.push(`<span class="badge gray">retry ${h(step.retries)}</span>`);
  const subtitle = isDelay
    ? `delay · ${fmtDuration(step.delayMs ?? 0)}`
    : `${step.language} · ${lineCount(step.code)} lines`;
  return `<div class="node ${selected ? "selected" : ""}" data-step="${h(step.name)}" draggable="${workflow.editable}">
    ${workflow.editable ? '<span class="drag" title="Drag to reorder">⋮⋮</span>' : ""}
    <div class="icon ${langClass(step.language, step.kind)}">${langShort(step.language, step.kind)}</div>
    <div class="body">
      <div class="name">${h(step.name)}</div>
      <div class="sub">${h(subtitle)}</div>
      ${badges.length ? `<div class="badges">${badges.join("")}</div>` : ""}
    </div>
    ${workflow.editable ? `<div class="node-actions">
      ${index > 0 ? `<button class="icon-btn" data-act="up" title="Move up">↑</button>` : ""}
      ${index < (workflow.steps || []).length - 1 ? `<button class="icon-btn" data-act="down" title="Move down">↓</button>` : ""}
      <button class="icon-btn" data-act="duplicate" title="Duplicate">⧉</button>
      <button class="icon-btn" data-act="delete" title="Delete">×</button>
    </div>` : ""}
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
  const isDelay = step.kind === "delay";
  state.draft = {
    name: step.name,
    kind: isDelay ? "delay" : "code",
    language: step.language || "node",
    delayMs: step.delayMs == null ? 1000 : step.delayMs,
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
      <span class="badge ${isDelay ? "purple" : langClass(step.language) === "node" ? "blue" : "amber"}">${h(isDelay ? "delay" : step.language)}</span>
      <span class="spacer"></span>
      <span class="mono-sm" id="dirty-flag"></span>
      ${workflow.editable ? `<button class="icon-btn" data-inspector="duplicate" title="Duplicate">⧉</button><button class="icon-btn" data-inspector="delete" title="Delete">×</button>` : ""}
    </div>
    <div class="inspector-body">
      <div class="field-row">
        <div class="field"><label>Step name</label><input id="step-name" type="text" value="${h(step.name)}"${disabled}></div>
        <div class="field"><label>Type / Language</label>
          <select id="step-kind-lang"${disabled}>
            ${["node", "python", "bash", "go"].map((lang) => `<option value="code:${lang}"${!isDelay && lang === step.language ? " selected" : ""}>${lang}</option>`).join("")}
            <option value="delay"${isDelay ? " selected" : ""}>delay (durable wait)</option>
          </select>
        </div>
      </div>
      ${isDelay ? `
        <div class="field">
          <label>Delay duration (ms)</label>
          <input id="step-delay" type="number" min="0" value="${h(state.draft.delayMs)}"${disabled}>
          <div class="hint">Delays ≥ 5000ms suspend the run in SQLite and survive server restarts.</div>
        </div>
      ` : `
        <div class="field-row">
          <div class="field"><label>Retries</label><input id="step-retries" type="number" min="0" value="${h(step.retries == null ? "" : step.retries)}"${disabled}></div>
          <div class="field"><label>Timeout (ms)</label><input id="step-timeout" type="number" min="0" value="${h(step.timeoutMs == null ? "" : step.timeoutMs)}"${disabled}></div>
        </div>
      `}
      <div class="field">
        <label>Run condition</label>
        <input id="step-condition" type="text" placeholder='e.g. steps["fetch"].ok === true' value="${h(step.condition || "")}"${disabled}>
        <div class="hint">Evaluated against <code>steps</code>, <code>trigger</code> and <code>$</code>. False skips this step without failing the run.</div>
      </div>
      ${isDelay ? "" : `<label class="check"><input id="step-continue" type="checkbox"${step.continueOnError ? " checked" : ""}${disabled}> Continue on error</label>
      <div class="section-label">Code</div>
      <div class="editor">
        <div class="gutter" id="step-gutter">${h(gutterFor(step.code || ""))}</div>
        <textarea id="step-code" spellcheck="false" wrap="off"${disabled}>${h(step.code || "")}</textarea>
      </div>
      <div class="hint">Node steps use Pipedream's <code>defineComponent({ run({ steps, $ }) })</code>; Python uses <code>handler(pd)</code>.</div>`}
    </div>
    ${workflow.editable ? `<div class="inspector-foot">
      <button class="btn test" id="test-step">Test step</button>
      <button class="btn primary" id="save-step">Save step</button>
    </div>` : ""}`;
  bindInspector(workflow, step);
}

function bindInspector(workflow, step) {
  const name = document.getElementById("step-name");
  const kindLang = document.getElementById("step-kind-lang");
  const delay = document.getElementById("step-delay");
  const retries = document.getElementById("step-retries");
  const timeout = document.getElementById("step-timeout");
  const condition = document.getElementById("step-condition");
  const cont = document.getElementById("step-continue");
  const code = document.getElementById("step-code");
  const gutter = document.getElementById("step-gutter");

  const sync = () => {
    const val = kindLang ? kindLang.value : "code:node";
    const isDelay = val === "delay";
    state.draft = {
      name: name.value.trim(),
      kind: isDelay ? "delay" : "code",
      language: isDelay ? "" : val.slice("code:".length),
      delayMs: delay ? Number(delay.value || 0) : state.draft?.delayMs ?? 1000,
      retries: retries && retries.value !== "" ? Number(retries.value) : "",
      timeoutMs: timeout && timeout.value !== "" ? Number(timeout.value) : "",
      condition: condition.value,
      continueOnError: cont ? cont.checked : false,
      code: code ? code.value : state.draft?.code ?? "",
    };
    state.dirty = true;
    const flag = document.getElementById("dirty-flag");
    if (flag) flag.textContent = "unsaved";
    if (gutter && code) gutter.textContent = gutterFor(code.value);
  };

  [name, delay, retries, timeout, condition, cont, code].forEach((input) => {
    if (!input) return;
    input.addEventListener("input", sync);
    input.addEventListener("change", sync);
  });

  if (kindLang) {
    kindLang.addEventListener("change", () => {
      sync();
      const isDelay = state.draft.kind === "delay";
      if (isDelay !== (step.kind === "delay")) {
        // Re-render inspector smoothly when switching between code and delay.
        const tempStep = {
          ...step,
          name: state.draft.name || step.name,
          kind: state.draft.kind,
          language: state.draft.language || "node",
          delayMs: state.draft.delayMs,
          condition: state.draft.condition,
          code: state.draft.code,
        };
        const prevDirty = state.dirty;
        const prevDraft = state.draft;
        const idx = workflow.steps.findIndex((s) => s.name === step.name);
        if (idx !== -1) workflow.steps[idx] = tempStep;
        paintInspector(workflow);
        state.draft = prevDraft;
        state.dirty = prevDirty;
        const flag = document.getElementById("dirty-flag");
        if (flag && state.dirty) flag.textContent = "unsaved";
        return;
      }
      if (code && window.FlowkitEditor) {
        window.FlowkitEditor.mount(code, state.draft.language);
      }
    });
  }

  if (code) {
    code.addEventListener("scroll", () => {
      if (gutter) gutter.scrollTop = code.scrollTop;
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
      window.FlowkitEditor.mount(code, state.draft.language);
    }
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
    const payload =
      draft.kind === "delay"
        ? {
            name: draft.name,
            kind: "delay",
            delayMs: Number(draft.delayMs),
            condition: draft.condition ? draft.condition : null,
          }
        : {
            name: draft.name,
            kind: "code",
            language: draft.language,
            code: draft.code,
            retries: draft.retries === "" ? null : Number(draft.retries),
            timeoutMs: draft.timeoutMs === "" ? null : Number(draft.timeoutMs),
            condition: draft.condition ? draft.condition : null,
            continueOnError: Boolean(draft.continueOnError),
          };
    const updated = await api(
      `/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}`,
      "PUT",
      payload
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
    await api(`/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}/move`, "POST", {
      direction: direction < 0 ? "up" : "down",
    });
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

function nextUniqueStepName(workflow) {
  const used = new Set((workflow.steps || []).map((s) => s.name));
  let idx = (workflow.steps || []).length + 1;
  while (used.has(`step_${idx}`)) idx += 1;
  return `step_${idx}`;
}

async function openAddStep(workflow, position) {
  if (state.dirty && !confirm("Discard unsaved changes?")) return;
  const stepName = nextUniqueStepName(workflow);
  const templates = {
    node: `export default defineComponent({\n  async run({ steps, $ }) {\n    $.export("ok", true);\n    return { hello: "world" };\n  },\n});\n`,
    python: `def handler(pd: "pipedream"):\n    pd.export("ok", True)\n    return {"hello": "world"}\n`,
    bash: `echo "hello from bash"\necho "ok:json=true" >> "$PIPEDREAM_EXPORTS"\n`,
    go: `package main\n\nimport "github.com/PipedreamHQ/pipedream-go"\n\nfunc main() {\n\tpd.Export("ok", true)\n}\n`,
  };
  const body = `
    <div class="field"><label>Step name</label><input id="as-name" type="text" value="${h(stepName)}"></div>
    <div class="field"><label>Type / Language</label><select id="as-language">
      <option value="node">node</option>
      <option value="python">python</option>
      <option value="bash">bash</option>
      <option value="go">go</option>
      <option value="delay">delay (durable wait)</option>
    </select></div>
    <div class="field" id="as-delay-wrap" style="display:none"><label>Delay duration (ms)</label><input id="as-delay" type="number" min="0" value="5000"></div>
    <div class="field" id="as-code-wrap"><label>Code</label><textarea id="as-code" class="mono" rows="9">${h(templates.node)}</textarea></div>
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
        const choice = document.getElementById("as-language").value;
        const payload =
          choice === "delay"
            ? {
                name,
                kind: "delay",
                delayMs: Number(document.getElementById("as-delay").value),
                position,
              }
            : {
                name,
                kind: "code",
                language: choice,
                code: document.getElementById("as-code").value,
                position,
              };
        const updated = await api(
          `/api/workflows/${encodeURIComponent(workflow.name)}/steps`,
          "POST",
          payload
        );
        state.workflow = updated;
        state.selectedStep = name;
        toast("Step added");
      },
    },
  ]);
  const language = document.getElementById("as-language");
  if (language) {
    language.addEventListener("change", () => {
      const isDelay = language.value === "delay";
      document.getElementById("as-delay-wrap").style.display = isDelay ? "" : "none";
      document.getElementById("as-code-wrap").style.display = isDelay ? "none" : "";
      const code = document.getElementById("as-code");
      if (!isDelay && code) code.value = templates[language.value] || "";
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

async function openRunDialog(workflow) {
  const body = `
    <div class="field"><label>Event payload (JSON)</label><textarea id="run-payload" class="mono" rows="8">{"manual":true}</textarea></div>
    <div class="banner info">Queued as a manual run in <strong>${h(state.env)}</strong>. ${workflow.syncResponse ? "This workflow normally responds synchronously to webhooks; manual runs do not wait." : ""}</div>`;
  await openDialog("Run workflow", body, [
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
            kind: draft.kind || "code",
            code: draft.code,
            language: draft.language,
            delayMs: draft.delayMs === "" || draft.delayMs == null ? null : Number(draft.delayMs),
            retries: draft.retries === "" || draft.retries == null ? null : Number(draft.retries),
            timeoutMs: draft.timeoutMs === "" || draft.timeoutMs == null ? null : Number(draft.timeoutMs),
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
      const original = triggers[index];
      return original && original.type === next.type ? { ...original, ...next } : next;
    });

  const body = `<div id="trigger-rows"></div>
    <div class="search-row">
      <select id="trigger-add-type">${["manual", "webhook", "cron", "poll", "event"].map((t) => `<option value="${t}">${t}</option>`).join("")}</select>
      <button type="button" class="btn sm" id="trigger-add">+ Add trigger</button>
    </div>
    <div class="banner info">Webhook URLs include the environment prefix. Bare <code>/hooks/…</code> paths still resolve to development.</div>`;
  const promise = openDialog(
    "Triggers",
    body,
    [
      { label: "Cancel", value: "cancel" },
      {
        label: "Save triggers",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const next = readRows();
          if (next.length === 0) throw new Error("at least one trigger is required");
          const updated = await api(`/api/workflows/${encodeURIComponent(workflow.name)}`, "PATCH", {
            triggers: next,
          });
          state.workflow = updated;
          toast("Triggers saved");
        },
      },
    ],
    { wide: true }
  );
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
        const deployed = await api(`/api/workflows/${encodeURIComponent(workflow.name)}/deploy`, "POST", {
          note,
        });
        toast(`Deployed v${deployed.version}`);
      },
    },
  ]);
  if (result === "ok") {
    await refreshBuilder(state.selectedStep);
    await refreshHealth();
  }
}

async function triggerNow(workflow) {
  if (!(await confirmDialog("Trigger in production", `Queue ${workflow.name} now in ${state.env}?`, "Trigger"))) return;
  try {
    const queued = await api(`/api/workflows/${encodeURIComponent(workflow.name)}/trigger`, "POST", {
      payload: { manual: true },
    });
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
  const diffRows =
    diff && diff.changed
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
        await refreshBuilder(state.selectedStep);
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
  await promise;
}

async function deleteWorkflow(workflow) {
  if (
    !(await confirmDialog(
      "Delete workflow",
      `Delete ${workflow.name}? Runs and events are kept, but both environments' definitions are removed.`,
      "Delete"
    ))
  ) {
    return;
  }
  try {
    await api(`/api/workflows/${encodeURIComponent(workflow.name)}`, "DELETE");
    toast("Workflow deleted");
    state.workflow = null;
    location.hash = "#/";
  } catch (err) {
    toast(err.message, "err");
  }
}
