/* Inputs variable browser and path insertion. */

import { $, bi, builder, currentStep, formatValueShort, isEditable, parsePayloadOrThrow, stepsOf, workflowName } from "./builder-core.js";
import { updateCurrentDraft } from "./builder-editor.js";
import { h, toast } from "../lib/dom.js";
import { t } from "../lib/i18n.js";

function buildEventPattern() {
  if (builder.ui?.lastRunDetail?.run?.event) {
    try {
      const event = JSON.parse(builder.ui.lastRunDetail.run.event);
      if (event && typeof event === "object") {
        if (event.type === "webhook") {
          const payload = event.payload;
          const bodyObj =
            payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
          return {
            ...bodyObj,
            body: payload,
            headers: event.headers || {},
            method: event.method,
            path: event.path,
            query: event.query || {},
            url: event.url,
          };
        }
        return event.payload;
      }
    } catch {
      /* fall through to template */
    }
  }
  try {
    const payload = parsePayloadOrThrow(workflowName());
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      return Object.keys(payload).length ? payload : { body: { example: "value" }, query: {}, headers: {} };
    }
    return payload;
  } catch {
    return { body: { example: "value" }, query: {}, headers: {} };
  }
}

function templateForStep() {
  return { ok: true, data: "value" };
}

function inputsTabHtml(step) {
  const wf = builder.ui.workflow;
  const stepIndex = stepsOf(wf).findIndex((candidate) => candidate.name === step.name);
  const sections = [];
  const hasRun = Boolean(builder.ui.lastRunDetail);
  sections.push({
    title: `${t("builder.trigger")} · event`,
    path: "steps.trigger.event",
    value: buildEventPattern(),
    template: !hasRun,
  });
  const priorSteps = stepsOf(wf).slice(0, Math.max(0, stepIndex));
  for (const prior of priorSteps) {
    let value = null;
    let template = true;
    if (builder.ui.lastRunDetail?.steps) {
      const entry = builder.ui.lastRunDetail.steps.find((item) => item.step === prior.name);
      if (entry) {
        value = entry.data;
        template = false;
      }
    }
    if (template) value = templateForStep(prior);
    sections.push({
      title: prior.name,
      path: `steps.${prior.name}`,
      value,
      template,
    });
  }
  const editable = isEditable();
  const isDelay = (builder.ui.currentDraft?.kind ?? step.kind) === "delay";
  return `
    <div class="fkb-inputs-head">
      <h3>${h(t("builder.inputsTitle"))}</h3>
      <span class="fkb-spacer"></span>
      <span class="fkb-hint">${h(t("builder.inputsHint"))}</span>
    </div>
    ${
      !hasRun
        ? `<div class="fkb-inputs-note">ⓘ ${h(t("builder.inputsEmpty"))}</div>`
        : ""
    }
    ${sections
      .map(
        (section, index) => `<details class="fkb-tree" ${index === 0 ? "open" : ""}>
          <summary>
            <span>${h(section.title)}</span>
            <code class="fkb-tree-root-path">${h(section.path)}</code>
            ${section.template ? `<span class="fkb-tree-tag">${h(bi("模板", "template"))}</span>` : ""}
            <span class="fkb-tree-actions">
              <button type="button" class="fkb-mini-btn accent" data-insert-path="${h(section.path)}" data-testid="insert-input" ${
                editable && !isDelay ? "" : "disabled"
              } title="${h(t("builder.insert"))}">${h(t("builder.insert"))}</button>
              <button type="button" class="fkb-mini-btn" data-copy-path="${h(section.path)}" data-testid="copy-input" title="${h(
                t("builder.copyPath")
              )}">⧉</button>
            </span>
          </summary>
          <div class="fkb-tree-body">
            ${renderInputTree(section.value, section.path, 1, editable && !isDelay)}
          </div>
        </details>`
      )
      .join("")}`;
}

function renderInputTree(value, path, depth, canInsert) {
  const isObj = value !== null && typeof value === "object";
  if (!isObj) {
    const type = value === null ? "null" : typeof value;
    return `<div class="fkb-tree-leaf" data-path="${h(path)}">
      <span class="fkb-tree-key">${h(path.split(".").pop() || path)}</span>
      <span class="fkb-tree-val is-${h(type)}">${h(formatValueShort(value))}</span>
      <span class="fkb-tree-actions">
        <button type="button" class="fkb-mini-btn accent" data-insert-path="${h(path)}" data-testid="insert-input" ${
          canInsert ? "" : "disabled"
        } title="${h(t("builder.insert"))}">＋</button>
        <button type="button" class="fkb-mini-btn" data-copy-path="${h(path)}" data-testid="copy-input" title="${h(
          t("builder.copyPath")
        )}">⧉</button>
      </span>
    </div>`;
  }
  const isArray = Array.isArray(value);
  let entries = isArray
    ? value.slice(0, 12).map((item, index) => [String(index), item])
    : Object.entries(value).slice(0, 60);
  if (entries.length === 0) {
    return `<div class="fkb-tree-leaf" data-path="${h(path)}">
      <span class="fkb-tree-key">${h(isArray ? "[]" : "{}")}</span>
      <span class="fkb-tree-val">${h(bi("空", "empty"))}</span>
      <span class="fkb-tree-actions">
        <button type="button" class="fkb-mini-btn accent" data-insert-path="${h(path)}" data-testid="insert-input" ${
          canInsert ? "" : "disabled"
        }>＋</button>
        <button type="button" class="fkb-mini-btn" data-copy-path="${h(path)}" data-testid="copy-input">⧉</button>
      </span>
    </div>`;
  }
  const truncated =
    (isArray ? value.length : Object.keys(value).length) - entries.length;
  const childPath = (key) => {
    if (isArray) return `${path}[${key}]`;
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `${path}.${key}`;
    return `${path}[${JSON.stringify(key)}]`;
  };
  const childHtml = entries
    .map(([key, child]) => {
      const cp = childPath(key);
      if (depth >= 3 || child === null || typeof child !== "object") {
        const childIsObj = child !== null && typeof child === "object";
        if (childIsObj) {
          return `<div class="fkb-tree-leaf" data-path="${h(cp)}">
            <span class="fkb-tree-key">${h(key)}</span>
            <span class="fkb-tree-val">${h(formatValueShort(child))}</span>
            <span class="fkb-tree-actions">
              <button type="button" class="fkb-mini-btn accent" data-insert-path="${h(cp)}" data-testid="insert-input" ${
                canInsert ? "" : "disabled"
              }>＋</button>
              <button type="button" class="fkb-mini-btn" data-copy-path="${h(cp)}" data-testid="copy-input">⧉</button>
            </span>
          </div>`;
        }
        const type = child === null ? "null" : typeof child;
        return `<div class="fkb-tree-leaf" data-path="${h(cp)}">
          <span class="fkb-tree-key">${h(key)}</span>
          <span class="fkb-tree-val is-${h(type)}">${h(formatValueShort(child))}</span>
          <span class="fkb-tree-actions">
            <button type="button" class="fkb-mini-btn accent" data-insert-path="${h(cp)}" data-testid="insert-input" ${
              canInsert ? "" : "disabled"
            }>＋</button>
            <button type="button" class="fkb-mini-btn" data-copy-path="${h(cp)}" data-testid="copy-input">⧉</button>
          </span>
        </div>`;
      }
      return `<details class="fkb-tree-branch" ${depth < 2 ? "open" : ""}>
        <summary>
          <span class="fkb-tree-key">${h(key)}</span>
          <span class="fkb-tree-val">${h(Array.isArray(child) ? `Array(${child.length})` : `{${Object.keys(child).length}}`)}</span>
          <span class="fkb-tree-actions">
            <button type="button" class="fkb-mini-btn accent" data-insert-path="${h(cp)}" data-testid="insert-input" ${
              canInsert ? "" : "disabled"
            }>＋</button>
            <button type="button" class="fkb-mini-btn" data-copy-path="${h(cp)}" data-testid="copy-input">⧉</button>
          </span>
        </summary>
        <div class="fkb-tree-body">${renderInputTree(child, cp, depth + 1, canInsert)}</div>
      </details>`;
    })
    .join("");
  return `${childHtml}${
    truncated > 0
      ? `<div class="fkb-tree-leaf"><span class="fkb-tree-key">…</span><span class="fkb-tree-val">+${truncated} more</span></div>`
      : ""
  }`;
}

function insertPath(path) {
  if (!builder.ui) return;
  const step = currentStep();
  if (!step) return;
  if (!isEditable()) return;
  if ((builder.ui.currentDraft?.kind ?? step.kind) === "delay") {
    toast(bi("延迟步骤不支持插入变量", "Delay steps do not use variables"), "err");
    return;
  }
  let inserted = false;
  if (window.FlowkitEditor?.insertText) {
    try {
      inserted = window.FlowkitEditor.insertText(path);
    } catch {
      inserted = false;
    }
  }
  if (!inserted) {
    const textarea = $("#step-code");
    if (textarea) {
      const start = textarea.selectionStart ?? textarea.value.length;
      const end = textarea.selectionEnd ?? start;
      textarea.value = textarea.value.slice(0, start) + path + textarea.value.slice(end);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.focus();
      textarea.selectionStart = textarea.selectionEnd = start + path.length;
      inserted = true;
    }
  }
  if (inserted) {
    const textarea = $("#step-code");
    const value = window.FlowkitEditor?.getValue?.() ?? textarea?.value;
    if (typeof value === "string" && value !== builder.ui.currentDraft?.code) {
      updateCurrentDraft({ code: value });
    }
    toast(bi(`已插入 ${path}`, `Inserted ${path}`), "ok");
  }
}

function refreshInputsTab() {
  if (!builder.ui || builder.ui.mode !== "step" || builder.ui.tab !== "inputs") return;
  const step = currentStep();
  const panel = $("#fkb-inputs-panel");
  if (step && panel) panel.innerHTML = inputsTabHtml(step);
}

/* ------------------------------------------------------------ execution drawer */

export { inputsTabHtml, insertPath, refreshInputsTab };
