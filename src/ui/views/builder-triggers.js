/* Inline trigger editor and cron previews. */

import { $, $all, HTTP_METHODS, TRIGGER_TYPES, applyWorkflowView, bi, builder, deepClone, isCurrentUi, isDeclarative, isEditable, syncDirtyFlag } from "./builder-core.js";
import { refreshWorkflow } from "./builder-steps.js";
import { renderMainArea } from "./builder-editor.js";
import { renderRail, renderTopbar } from "./builder-shell.js";
import { api } from "../lib/api.js";
import { h, toast } from "../lib/dom.js";
import { fmtTime, t } from "../lib/i18n.js";

const CRON_PRESETS = [
  { value: "*/5 * * * *", labelKey: "triggers.presetEvery5m" },
  { value: "*/15 * * * *", labelKey: "triggers.presetEvery15m" },
  { value: "*/30 * * * *", labelKey: "triggers.presetEvery30m" },
  { value: "0 * * * *", labelKey: "triggers.presetHourly" },
  { value: "0 8 * * *", labelKey: "triggers.presetDaily08" },
  { value: "0 9 * * *", labelKey: "triggers.presetDaily09" },
  { value: "0 0 * * *", labelKey: "triggers.presetDaily00" },
  { value: "0 9 * * 1-5", labelKey: "triggers.presetWeekdays09" },
  { value: "0 9 * * 1", labelKey: "triggers.presetWeeklyMon" },
  { value: "0 9 1 * *", labelKey: "triggers.presetMonthly1" },
];

const QUICK_CRON_CHIPS = [
  "*/5 * * * *",
  "0 * * * *",
  "0 8 * * *",
  "0 9 * * 1-5",
];

const COMMON_TIMEZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Singapore",
  "Asia/Kolkata",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Toronto",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Amsterdam",
  "Europe/Zurich",
  "Europe/Moscow",
  "Australia/Sydney",
  "Pacific/Auckland",
];

function localTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

function tzOffsetLabel(tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date());
    const offset = parts.find((p) => p.type === "timeZoneName")?.value || "";
    return offset ? offset.replace(/^GMT/, "UTC") : "";
  } catch {
    return "";
  }
}

function timezoneOptionsHtml(current) {
  const local = localTimezone();
  const list = [...COMMON_TIMEZONES];
  if (local && !list.includes(local)) list.unshift(local);
  if (current && !list.includes(current)) list.unshift(current);
  const options = [
    `<option value=""${!current ? " selected" : ""}>${h(t("triggers.tzDefault"))}</option>`,
  ];
  for (const tz of list) {
    const offset = tzOffsetLabel(tz);
    const localSuffix = local && tz === local ? ` · ${t("triggers.tzLocal")}` : "";
    const label = `${tz}${offset ? ` (${offset})` : ""}${localSuffix}`;
    options.push(`<option value="${h(tz)}"${current === tz ? " selected" : ""}>${h(label)}</option>`);
  }
  options.push(`<option value="__custom__">${h(t("triggers.tzCustom"))}</option>`);
  return options.join("");
}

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
    if (event.target.matches?.("[data-f='schedule']")) {
      const row = event.target.closest("[data-trigger-row]");
      const presetSelect = row?.querySelector("[data-cron-preset]");
      if (presetSelect) {
        const val = event.target.value.trim();
        presetSelect.value = CRON_PRESETS.some((p) => p.value === val) ? val : "__custom__";
      }
      row?.querySelectorAll("[data-cron-chip]").forEach((chip) => {
        chip.classList.toggle("active", chip.dataset.cronChip === event.target.value.trim());
      });
    }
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
      builder.ui.triggerDraft = current;
      renderMainArea();
      return;
    }
    if (event.target.matches?.("select[data-f='format']")) {
      builder.ui.triggerDraft = readTriggerRows();
      renderMainArea();
      return;
    }
    if (event.target.matches?.("[data-cron-preset]")) {
      const preset = event.target.value;
      if (preset && preset !== "__custom__") {
        const row = event.target.closest("[data-trigger-row]");
        const scheduleInput = row?.querySelector("[data-f='schedule']");
        if (scheduleInput) {
          scheduleInput.value = preset;
          row?.querySelectorAll("[data-cron-chip]").forEach((chip) => {
            chip.classList.toggle("active", chip.dataset.cronChip === preset);
          });
          builder.ui.triggerDraft = readTriggerRows();
          scheduleCronPreview(scheduleInput);
        }
      }
      return;
    }
    if (event.target.matches?.("select[data-f='timezone']") && event.target.value === "__custom__") {
      const field = event.target.closest(".fkb-field");
      const prevTz = localTimezone() || "Asia/Shanghai";
      if (field) {
        field.innerHTML = `<label>${h(t("triggers.timezone"))}</label>
          <input class="fkb-input" data-f="timezone" data-testid="cron-timezone-input" type="text" value="${h(prevTz)}" placeholder="${h(t("triggers.timezonePlaceholder"))}" />`;
        const input = field.querySelector("input");
        input?.focus();
        builder.ui.triggerDraft = readTriggerRows();
        if (input) scheduleCronPreview(input);
      }
      return;
    }
    builder.ui.triggerDraft = readTriggerRows();
    if (event.target.matches?.("[data-f='schedule'], [data-f='timezone']")) scheduleCronPreview(event.target);
  });
  rows?.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-cron-chip]");
    if (chip && !readOnly && builder.ui) {
      const row = chip.closest("[data-trigger-row]");
      const scheduleInput = row?.querySelector("[data-f='schedule']");
      const preset = chip.dataset.cronChip || "";
      if (scheduleInput && preset) {
        scheduleInput.value = preset;
        const presetSelect = row?.querySelector("[data-cron-preset]");
        if (presetSelect) presetSelect.value = preset;
        row?.querySelectorAll("[data-cron-chip]").forEach((el) => {
          el.classList.toggle("active", el.dataset.cronChip === preset);
        });
        builder.ui.triggerDraft = readTriggerRows();
        scheduleCronPreview(scheduleInput);
      }
      return;
    }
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
  if (type === "cron") return { type: "cron", schedule: "0 8 * * *", timezone: localTimezone() || undefined };
  if (type === "poll")
    return { type: "poll", url: "https://example.com/items.json", interval: 60, method: "GET", format: "json" };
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
    case "cron": {
      const sched = String(trigger.schedule ?? "").trim();
      const matchedPreset = CRON_PRESETS.some((p) => p.value === sched) ? sched : "__custom__";
      return `
        <div class="fkb-field">
          <label>${h(t("triggers.cronPreset"))}</label>
          <select class="fkb-select fkb-input" data-cron-preset data-testid="cron-preset-select">
            ${CRON_PRESETS.map(
              (preset) =>
                `<option value="${h(preset.value)}"${matchedPreset === preset.value ? " selected" : ""}>${h(t(preset.labelKey))}</option>`
            ).join("")}
            <option value="__custom__"${matchedPreset === "__custom__" ? " selected" : ""}>${h(t("triggers.cronCustom"))}</option>
          </select>
        </div>
        ${field("schedule", "triggers.schedule", trigger.schedule, "0 8 * * *")}
        <div class="fkb-field">
          <label>${h(t("triggers.timezone"))}</label>
          <select class="fkb-select fkb-input" data-f="timezone" data-testid="cron-timezone-select">
            ${timezoneOptionsHtml(trigger.timezone || "")}
          </select>
        </div>
        <label class="fkb-check-row" style="align-self:end;height:32px">
          <input data-f="catchUp" type="checkbox" ${trigger.catchUp ? "checked" : ""} />
          <span>${h(t("triggers.catchUp"))}</span>
        </label>`;
    }
    case "poll": {
      const format = trigger.format === "rss" || trigger.format === "text" ? trigger.format : "json";
      const pathField =
        format === "rss"
          ? field("path", "triggers.pathRss", trigger.path, t("triggers.pathRssPlaceholder"))
          : format === "text"
            ? field("path", "triggers.pathText", trigger.path, t("triggers.pathTextPlaceholder"))
            : field("path", "triggers.itemsPath", trigger.path, "data.items");
      const idFieldHtml =
        format === "text"
          ? ""
          : format === "rss"
            ? field("idField", "triggers.idFieldRss", trigger.idField, t("triggers.idFieldRssPlaceholder"))
            : field("idField", "triggers.idField", trigger.idField, "id");
      const hintKey =
        format === "rss"
          ? "triggers.pollHintRss"
          : format === "text"
            ? "triggers.pollHintText"
            : "triggers.pollHintJson";
      return `
        <div class="fkb-field">
          <label>${h(t("triggers.pollFormat"))}</label>
          <select class="fkb-select fkb-input" data-f="format" data-testid="poll-format-select">
            <option value="json" ${format === "json" ? "selected" : ""}>${h(t("triggers.pollFormatJson"))}</option>
            <option value="rss" ${format === "rss" ? "selected" : ""}>${h(t("triggers.pollFormatRss"))}</option>
            <option value="text" ${format === "text" ? "selected" : ""}>${h(t("triggers.pollFormatText"))}</option>
          </select>
        </div>
        ${field("url", "triggers.url", trigger.url, "https://example.com/items.json")}
        ${field("interval", "triggers.interval", trigger.interval ?? 60, "60", "number", 'min="10"')}
        ${pathField}
        ${idFieldHtml}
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
        ${field("name", "triggers.optionalEventName", trigger.name, "poll")}
        <div class="fkb-hint" style="grid-column:1/-1">${h(t(hintKey))}</div>`;
    }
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
  const sched = String(trigger.schedule ?? "").trim();
  const chips =
    type === "cron" && !readOnly
      ? `<div class="fkb-cron-chips">${QUICK_CRON_CHIPS.map((value) => {
          const preset = CRON_PRESETS.find((p) => p.value === value);
          return `<button type="button" class="fkb-cron-chip${sched === value ? " active" : ""}" data-cron-chip="${h(value)}" data-testid="cron-chip">${h(
            preset ? t(preset.labelKey) : value
          )}</button>`;
        }).join("")}</div>`
      : "";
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
    ${chips}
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
      const formatRaw = get("format");
      const format = formatRaw === "rss" || formatRaw === "text" ? formatRaw : "json";
      next = {
        type: "poll",
        url: get("url"),
        interval: Number(get("interval") || 60),
        format,
        path: get("path") || undefined,
        idField: format === "text" ? undefined : get("idField") || undefined,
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
