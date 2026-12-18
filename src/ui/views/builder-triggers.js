/* Inline trigger editor and cron previews. */

import { $, $all, HTTP_METHODS, TRIGGER_TYPES, applyWorkflowView, bi, builder, deepClone, isCurrentUi, isDeclarative, isEditable, syncDirtyFlag } from "./builder-core.js";
import { refreshWorkflow } from "./builder-steps.js";
import { renderMainArea } from "./builder-editor.js";
import { renderRail, renderTopbar } from "./builder-shell.js";
import { api } from "../lib/api.js";
import { h, toast } from "../lib/dom.js";
import { fmtTime, t } from "../lib/i18n.js";

function renderTriggerEditor(host) {
  const wf = builder.ui.workflow;
  const readOnly = !isDeclarative(wf) || wf.editable === false;
  builder.ui.triggerReadOnly = readOnly;
  const triggers = Array.isArray(builder.ui.triggerDraft)
    ? builder.ui.triggerDraft
    : deepClone(wf.triggers?.length ? wf.triggers : [{ type: "manual" }]);
  if (!Array.isArray(builder.ui.triggerDraft)) builder.ui.triggerDraft = deepClone(triggers);

  host.innerHTML = `
    <div class="fkb-trigger-editor" data-testid="trigger-editor">
      <div class="fkb-editor-head">
        <span class="fkb-trigger-ico" aria-hidden="true">⚡</span>
        <div style="min-width:0">
          <h2 class="fkb-editor-title">${h(t("builder.triggerTitle"))}</h2>
          <div class="fkb-hint">${h(
            readOnly
              ? t("builder.codeFirstBanner")
              : bi("保存后立即生效，Webhook 与定时任务会即时重载", "Changes apply immediately on save; webhooks and cron reload instantly")
          )}</div>
        </div>
        <span class="fkb-spacer"></span>
        <button type="button" class="fkb-btn ghost sm" data-testid="trigger-back">← ${h(t("common.back"))}</button>
        ${
          readOnly
            ? ""
            : `<button type="button" class="fkb-btn primary sm" data-testid="trigger-save">${h(t("triggers.save"))}</button>`
        }
      </div>
      <div class="fkb-editor-scroll">
        <div class="fkb-banner">${h(t("triggers.webhookHint"))} ${h(t("triggers.cronHint"))}</div>
        <div class="fkb-trigger-list" id="fkb-trigger-rows" data-testid="trigger-rows">
          ${triggers.map((trigger, index) => triggerCardHtml(trigger, index, readOnly)).join("") ||
          `<div class="fkb-empty-mini">${h(t("builder.triggerRowsEmpty"))}</div>`}
        </div>
        ${
          readOnly
            ? ""
            : `<div class="fkb-trigger-foot">
                <select class="fkb-select" id="fkb-trigger-add-type" data-testid="trigger-add-type">
                  ${TRIGGER_TYPES.map(
                    (type) => `<option value="${type}">${h(t(`triggers.${type}`))}</option>`
                  ).join("")}
                </select>
                <button type="button" class="fkb-btn sm" id="fkb-trigger-add" data-testid="trigger-add">＋ ${h(
                  t("builder.addTrigger")
                )}</button>
              </div>`
        }
      </div>
    </div>`;

  $("[data-testid='trigger-back']", host)?.addEventListener("click", () => {
    if (!builder.ui) return;
    builder.ui.mode = "step";
    builder.ui.triggerDraft = null;
    renderRail();
    renderMainArea();
  });

  const rows = $("#fkb-trigger-rows", host);
  rows?.addEventListener("input", (event) => {
    if (!builder.ui) return;
    builder.ui.triggerDraft = readTriggerRows();
    if (event.target.matches?.("[data-f='schedule'], [data-f='timezone']")) scheduleCronPreview(event.target);
  });
  rows?.addEventListener("change", (event) => {
    if (!builder.ui) return;
    if (event.target.matches?.("[data-trigger-type]")) {
      const row = event.target.closest("[data-trigger-row]");
      const index = Number(row?.dataset.triggerRow);
      const nextType = event.target.value;
      const current = readTriggerRows();
      current[index] = defaultTriggerFor(nextType);
      // Keep same-type extra fields when switching back is not possible; seed with defaults.
      builder.ui.triggerDraft = current;
      renderMainArea();
      return;
    }
    builder.ui.triggerDraft = readTriggerRows();
    if (event.target.matches?.("[data-f='schedule'], [data-f='timezone']")) scheduleCronPreview(event.target);
  });
  rows?.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove-trigger]");
    if (!remove || !builder.ui) return;
    const index = Number(remove.dataset.removeTrigger);
    const next = readTriggerRows();
    next.splice(index, 1);
    builder.ui.triggerDraft = next;
    renderMainArea();
  });

  $("#fkb-trigger-add", host)?.addEventListener("click", () => {
    if (!builder.ui) return;
    const type = $("#fkb-trigger-add-type", host)?.value || "manual";
    const next = readTriggerRows();
    next.push(defaultTriggerFor(type));
    builder.ui.triggerDraft = next;
    renderMainArea();
    const scroller = $(".fkb-editor-scroll", host);
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });

  $("[data-testid='trigger-save']", host)?.addEventListener("click", () => void saveTriggers());

  // Initial previews
  requestAnimationFrame(() => {
    if (!builder.ui || builder.ui.mode !== "trigger") return;
    paintCronPreviews();
  });
}

function defaultTriggerFor(type) {
  const name = builder.ui?.workflow?.name || "workflow";
  if (type === "webhook") return { type: "webhook", path: `/hooks/${name}`, method: "POST" };
  if (type === "cron") return { type: "cron", schedule: "0 8 * * *" };
  if (type === "poll")
    return { type: "poll", url: "https://example.com/items.json", interval: 60, method: "GET" };
  if (type === "event") return { type: "event", name: "my-event" };
  return { type: "manual" };
}

function triggerFieldsHtml(trigger) {
  const field = (name, labelKey, value, placeholder, type = "text", extra = "") => `
    <div class="fkb-field">
      <label>${h(t(labelKey))}</label>
      <input class="fkb-input" data-f="${name}" type="${type}" value="${h(value ?? "")}" placeholder="${h(
        placeholder ?? ""
      )}" ${extra} />
    </div>`;
  switch (trigger.type) {
    case "webhook":
      return `
        ${field("path", "triggers.path", trigger.path, "/hooks/my-workflow")}
        <div class="fkb-field">
          <label>${h(t("triggers.method"))}</label>
          <select class="fkb-select fkb-input" data-f="method">
            ${HTTP_METHODS.map(
              (method) =>
                `<option value="${method}" ${
                  (trigger.method || "ANY").toUpperCase() === method ? "selected" : ""
                }>${method === "ANY" ? h(t("triggers.anyMethod")) : method}</option>`
            ).join("")}
          </select>
        </div>
        ${field("secret", "triggers.secretName", trigger.secret, t("triggers.secretPlaceholder"))}`;
    case "cron":
      return `
        ${field("schedule", "triggers.schedule", trigger.schedule, "0 8 * * *")}
        ${field("timezone", "triggers.timezone", trigger.timezone, "Asia/Shanghai")}
        <label class="fkb-check-row" style="align-self:end;height:32px">
          <input data-f="catchUp" type="checkbox" ${trigger.catchUp ? "checked" : ""} />
          <span>${h(t("triggers.catchUp"))}</span>
        </label>`;
    case "poll":
      return `
        ${field("url", "triggers.url", trigger.url, "https://example.com/items.json")}
        ${field("interval", "triggers.interval", trigger.interval ?? 60, "60", "number", 'min="10"')}
        ${field("path", "triggers.itemsPath", trigger.path, "data.items")}
        ${field("idField", "triggers.idField", trigger.idField, "id")}
        <div class="fkb-field">
          <label>${h(t("triggers.httpMethod"))}</label>
          <select class="fkb-select fkb-input" data-f="method">
            ${["GET", "POST", "PUT", "PATCH", "DELETE"]
              .map(
                (method) =>
                  `<option value="${method}" ${
                    (trigger.method || "GET").toUpperCase() === method ? "selected" : ""
                  }>${method}</option>`
              )
              .join("")}
          </select>
        </div>
        ${field("name", "triggers.optionalEventName", trigger.name, "poll")}`;
    case "event":
      return field("name", "triggers.eventName", trigger.name, "ping");
    case "manual":
    default:
      return field("name", "triggers.label", trigger.name, t("triggers.labelPlaceholder"));
  }
}

function triggerCardHtml(trigger, index, readOnly) {
  const disabled = readOnly ? "disabled" : "";
  const type = TRIGGER_TYPES.includes(trigger.type) ? trigger.type : "manual";
  const preview = type === "cron" ? `<div class="fkb-cron-preview" data-cron-preview="${index}"></div>` : "";
  return `<div class="fkb-trigger-card" data-trigger-row="${index}" data-testid="trigger-row">
    <div class="fkb-trigger-card-head">
      <span class="fkb-lang-badge lang-node" style="width:28px">${h(type.slice(0, 2).toUpperCase())}</span>
      <select class="fkb-select" data-trigger-type aria-label="${h(t("triggers.type"))}" ${disabled}>
        ${TRIGGER_TYPES.map(
          (candidate) =>
            `<option value="${candidate}" ${candidate === type ? "selected" : ""}>${h(t(`triggers.${candidate}`))}</option>`
        ).join("")}
      </select>
      <span class="fkb-spacer"></span>
      ${
        readOnly
          ? ""
          : `<button type="button" class="fkb-btn xs danger" data-remove-trigger="${index}" data-testid="remove-trigger">${h(
              t("builder.remove")
            )}</button>`
      }
    </div>
    <div class="fkb-trigger-grid">
      ${triggerFieldsHtml({ ...trigger, type })
        .replace(/<input /g, readOnly ? "<input disabled " : "<input ")
        .replace(/<select /g, readOnly ? "<select disabled " : "<select ")}
    </div>
    ${preview}
  </div>`;
}

function readTriggerRows() {
  if (!builder.ui?.workflow) return [];
  const base = Array.isArray(builder.ui.triggerDraft)
    ? builder.ui.triggerDraft
    : deepClone(builder.ui.workflow.triggers?.length ? builder.ui.workflow.triggers : []);
  const rows = $all("#fkb-trigger-rows [data-trigger-row]");
  if (rows.length === 0) return base;
  return rows.map((row, index) => {
    const type = row.querySelector("[data-trigger-type]")?.value || "manual";
    const get = (name) => {
      const el = row.querySelector(`[data-f="${name}"]`);
      return el ? String(el.value ?? "").trim() : "";
    };
    const checked = (name) => Boolean(row.querySelector(`[data-f="${name}"]`)?.checked);
    const prev = base[index];
    let next;
    if (type === "webhook") {
      next = {
        type: "webhook",
        path: get("path"),
        method: get("method") === "ANY" || !get("method") ? undefined : get("method"),
        secret: get("secret") || undefined,
      };
    } else if (type === "cron") {
      next = {
        type: "cron",
        schedule: get("schedule"),
        timezone: get("timezone") || undefined,
        catchUp: checked("catchUp") ? true : undefined,
      };
    } else if (type === "poll") {
      next = {
        type: "poll",
        url: get("url"),
        interval: Number(get("interval") || 60),
        path: get("path") || undefined,
        idField: get("idField") || undefined,
        method: get("method") ? get("method").toUpperCase() : undefined,
        name: get("name") || undefined,
      };
    } else if (type === "event") {
      next = { type: "event", name: get("name") };
    } else {
      next = { type: "manual", name: get("name") || undefined };
    }
    return prev && prev.type === type ? { ...prev, ...next } : next;
  });
}

function scheduleCronPreview(target) {
  const row = target.closest("[data-trigger-row]");
  if (!row) return;
  const key = row.dataset.triggerRow;
  const existing = builder.ui?.previewTimers?.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    builder.ui?.previewTimers?.delete(key);
    paintCronPreviewForRow(row);
  }, 300);
  builder.ui?.previewTimers?.set(key, timer);
}

async function paintCronPreviews() {
  const rows = $all("#fkb-trigger-rows [data-trigger-row]");
  for (const row of rows) paintCronPreviewForRow(row);
}

async function paintCronPreviewForRow(row) {
  const target = row.querySelector("[data-cron-preview]");
  if (!target || !builder.ui) return;
  const schedule = row.querySelector("[data-f='schedule']")?.value.trim() || "";
  const timezone = row.querySelector("[data-f='timezone']")?.value.trim() || "";
  if (!schedule) {
    target.textContent = "";
    return;
  }
  target.textContent = t("builder.triggerPreviewLoading");
  try {
    const data = await api("/api/triggers/preview", "POST", {
      schedule,
      timezone: timezone || undefined,
      count: 3,
    });
    if (!target.isConnected || !builder.ui) return;
    const next = Array.isArray(data?.next) ? data.next : [];
    target.textContent =
      next.length > 0
        ? t("triggers.next", { times: next.map((iso) => fmtTime(iso)).join(" · ") })
        : t("triggers.never");
  } catch {
    if (target.isConnected) target.textContent = t("builder.triggerPreviewInvalid");
  }
}

async function saveTriggers() {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const wf = ui.workflow;
  const triggers = readTriggerRows();
  if (triggers.length === 0) {
    toast(t("builder.triggersNeedOne"), "err");
    return;
  }
  try {
    const updated = await api(`/api/workflows/${encodeURIComponent(wf.name)}`, "PATCH", {
      triggers,
    });
    if (!isCurrentUi(ui, wf.name)) return;
    if (!applyWorkflowView(updated)) {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, wf.name)) return;
    }
    ui.triggerDraft = null;
    syncDirtyFlag();
    toast(t("builder.triggerSaved"), "ok");
    renderTopbar();
    renderRail();
    renderMainArea();
  } catch (err) {
    if (!isCurrentUi(ui, wf.name)) return;
    toast(err?.message || String(err), "err");
  }
}

/* --------------------------------------------------------------- inputs tab */

export { renderTriggerEditor };
