/* Step workbench: main area, CodeMirror editor, config and delay tabs. */

import { $, DEFAULT_TAB, DELAY_PRESETS, LANG_OPTIONS, STEP_TEMPLATES, applyWorkflowView, bi, builder, currentStep, deepClone, delayUnitFor, draftDiffers, getStepDraft, isCurrentUi, isDeclarative, isEditable, normalizeStep, persistDraft, stepsOf, syncDirtyFlag, unitMultiplier } from "./builder-core.js";
import { addStep, refreshWorkflow } from "./builder-steps.js";
import { inputsTabHtml, insertPath } from "./builder-inputs.js";
import { renderDrawer } from "./builder-drawer.js";
import { renderRail, renderTopbar, updateDirtyIndicators } from "./builder-shell.js";
import { renderTriggerEditor } from "./builder-triggers.js";
import { testCurrentStep } from "./builder-runs.js";
import { api, state, deleteDraft as deleteApiDraft } from "../lib/api.js";
import { confirmDialog, copyText, fmtDuration, h, langClass, langShort, toast } from "../lib/dom.js";
import { t } from "../lib/i18n.js";
import { getTheme } from "../lib/theme.js";

function renderMainArea() {
  const host = $("#fkb-main-area");
  if (!host || !builder.ui?.workflow) return;
  try {
    window.FlowkitEditor?.destroy?.();
  } catch {
    /* ignore */
  }
  if (builder.ui.mode === "trigger") {
    renderTriggerEditor(host);
    return;
  }
  const wf = builder.ui.workflow;
  const step = currentStep();
  if (!step) {
    if (isDeclarative(wf)) {
      host.innerHTML = `
        <div class="fkb-empty-state" data-testid="builder-empty">
          <div>
            <h3>${h(t("builder.noSteps"))}</h3>
            <p>${h(t("builder.noStepsDesc"))}</p>
            ${
              isEditable()
                ? `<button type="button" class="fkb-btn primary" data-testid="empty-add-step">＋ ${h(t("builder.addStep"))}</button>`
                : ""
            }
          </div>
        </div>`;
      $("[data-testid='empty-add-step']", host)?.addEventListener("click", () => void addStep("node"));
    } else {
      host.innerHTML = `
        <div class="fkb-empty-state" data-testid="builder-empty">
          <div>
            <h3>${h(t("builder.codeFirstTitle"))}</h3>
            <p>${h(t("builder.codeFirstBanner"))}</p>
            <button type="button" class="fkb-btn" data-testid="codefirst-trigger">${h(t("builder.editTriggers"))}</button>
          </div>
        </div>`;
      $("[data-testid='codefirst-trigger']", host)?.addEventListener("click", () => {
        if (!builder.ui) return;
        builder.ui.mode = "trigger";
        builder.ui.triggerDraft = deepClone(builder.ui.workflow.triggers || []);
        renderRail();
        renderMainArea();
      });
    }
    return;
  }

  renderStepWorkbench(host, step);
}

function renderStepWorkbench(host, step) {
  const wf = builder.ui.workflow;
  const editable = isEditable();
  const draft = getStepDraft(step);
  builder.ui.currentDraft = normalizeStep(draft);
  builder.ui.currentDraftCode = builder.ui.currentDraft.code;
  state.selectedStep = step.name;
  const isDelay = builder.ui.currentDraft.kind === "delay";
  const isHttp = builder.ui.currentDraft.kind === "http";
  const isFilter = builder.ui.currentDraft.kind === "filter";
  const dirty = draftDiffers(builder.ui.currentDraft, step);
  const tab = builder.ui.tab || DEFAULT_TAB;

  host.innerHTML = `
    <div class="fkb-step-header" data-testid="step-header">
      <div class="fkb-step-ident">
        <span class="fkb-lang-badge lang-${h(langClass(builder.ui.currentDraft.language, builder.ui.currentDraft.kind))}" data-testid="step-lang-badge">${h(
          langShort(builder.ui.currentDraft.language, builder.ui.currentDraft.kind)
        )}</span>
        <input class="fkb-step-name-input" data-testid="step-name" type="text" value="${h(
          builder.ui.currentDraft.name
        )}" aria-label="${h(t("builder.stepName"))}" ${editable ? "" : "disabled"} autocomplete="off" spellcheck="false" />
      </div>
      ${
        isDelay || isHttp || isFilter
          ? ""
          : `<select class="fkb-select fkb-lang-select" data-testid="step-language-select" aria-label="${h(
              t("builder.stepType")
            )}" ${editable ? "" : "disabled"}>
              ${LANG_OPTIONS.map(
                (opt) =>
                  `<option value="${opt.value}" ${
                    builder.ui.currentDraft.language === opt.value ? "selected" : ""
                  }>${h(t(opt.key))}</option>`
              ).join("")}
            </select>`
      }
      <span class="fkb-dirty-pill" data-testid="step-dirty" ${dirty ? "" : "hidden"}>● ${h(t("builder.unsaved"))}</span>
      <span class="fkb-spacer"></span>
      ${
        editable
          ? `<button type="button" class="fkb-btn ghost sm" data-testid="restore-step" ${dirty ? "" : "hidden"}>${h(
              t("builder.revert")
            )}</button>
            <button type="button" class="fkb-btn sm" data-testid="save-step">${h(t("builder.saveStep"))} <kbd>⌘S</kbd></button>
            <button type="button" class="fkb-btn primary sm" data-testid="test-step">${h(t("builder.testStep"))} <kbd>⌘↵</kbd></button>`
          : ""
      }
    </div>
    ${
      !editable
        ? `<div class="fkb-banner amber" style="margin:10px 16px 0;max-width:none"><strong>${h(
            t("builder.codeFirstTitle")
          )}</strong> ${h(t("builder.codeFirstBanner"))}</div>`
        : ""
    }
    <div class="fkb-tabs" role="tablist">
      <button type="button" class="fkb-tab ${tab === "code" ? "active" : ""}" role="tab" aria-selected="${
        tab === "code"
      }" data-tab="code" data-testid="step-tab-code"><span class="fkb-tab-ico">${isHttp ? "⇄" : isFilter ? "IF" : "▤"}</span>${h(
        isHttp ? t("builder.httpTab") : isFilter ? t("builder.filterTitle") : t("builder.codeTab")
      )}</button>
      <button type="button" class="fkb-tab ${tab === "config" ? "active" : ""}" role="tab" aria-selected="${
        tab === "config"
      }" data-tab="config" data-testid="step-tab-config"><span class="fkb-tab-ico">⚙</span>${h(t("builder.configTab"))}</button>
      <button type="button" class="fkb-tab ${tab === "inputs" ? "active" : ""}" role="tab" aria-selected="${
        tab === "inputs"
      }" data-tab="inputs" data-testid="step-tab-inputs"><span class="fkb-tab-ico">{ }</span>${h(t("builder.inputsTab"))}</button>
      <span class="fkb-spacer"></span>
      <span class="fkb-hint" style="font-size:10.5px;padding-right:2px">${h(t("builder.delayUnlockHint"))}</span>
    </div>
    <div class="fkb-panels">
      <div class="fkb-panel fkb-panel-code ${tab === "code" ? "active" : ""}" data-panel="code" role="tabpanel">
        ${
          isDelay
            ? delayEditorHtml(builder.ui.currentDraft, editable)
            : isHttp
              ? httpEditorHtml(builder.ui.currentDraft, editable)
              : isFilter
                ? filterEditorHtml(builder.ui.currentDraft, editable)
                : `<div class="fkb-editor-stage"><div class="editor fkb-editor"><textarea id="step-code" data-testid="step-code" spellcheck="false" wrap="off" placeholder="${h(
                  t("builder.codePlaceholder")
                )}" ${editable ? "" : "disabled"}>${h(builder.ui.currentDraft.code)}</textarea></div></div>`
        }
      </div>
      <div class="fkb-panel ${tab === "config" ? "active" : ""}" data-panel="config" role="tabpanel">
        ${configTabHtml(step, builder.ui.currentDraft, editable)}
      </div>
      <div class="fkb-panel ${tab === "inputs" ? "active" : ""}" data-panel="inputs" role="tabpanel">
        <div class="fkb-inputs-panel" id="fkb-inputs-panel">${inputsTabHtml(step)}</div>
      </div>
    </div>`;

  bindStepWorkbench(host, step);

  if (!isDelay && !isHttp && !isFilter) {
    const textarea = $("#step-code", host);
    if (textarea) {
      textarea.addEventListener("input", () => {
        if (!builder.ui || !currentStep() || currentStep().name !== step.name) return;
        if (textarea.value !== builder.ui.currentDraft?.code) {
          updateCurrentDraft({ code: textarea.value });
        }
      });
      mountEditor(textarea, builder.ui.currentDraft.language || "node");
    }
  }
}

function mountEditor(textarea, language) {
  const editor = window.FlowkitEditor;
  if (!editor?.mount) return;
  try {
    editor.mount(textarea, {
      language: language || "node",
      theme: getTheme(),
      readOnly: !isEditable(),
      onChange: (value) => {
        if (!builder.ui || !currentStep()) return;
        const code = typeof value === "string" ? value : textarea.value;
        if (code !== builder.ui.currentDraft?.code) updateCurrentDraft({ code });
      },
      onSave: () => void saveCurrentStep(),
      onTest: () => void testCurrentStep(),
    });
  } catch (err) {
    console.error("[builder] editor mount failed", err);
  }
}

function delayEditorHtml(draft, editable) {
  const { value, unit } = delayUnitFor(draft.delayMs);
  const disabled = editable ? "" : "disabled";
  return `
    <div class="fkb-delay-card">
      <div class="fkb-delay-head">
        <div class="fkb-delay-ico" aria-hidden="true">⏱</div>
        <div>
          <div class="fkb-delay-title">${h(t("builder.delayDuration"))}</div>
          <div class="fkb-delay-sub">${h(t("builder.delayHint"))}</div>
        </div>
      </div>
      <div class="fkb-delay-presets" role="group" aria-label="${h(t("builder.delayPreset"))}">
        ${DELAY_PRESETS.map((preset) => {
          const active = Number(draft.delayMs) === preset.ms;
          return `<button type="button" class="fkb-preset-btn ${active ? "active" : ""}" data-delay-ms="${preset.ms}" data-testid="delay-preset-${preset.ms}" ${disabled}>${h(
            t(preset.key)
          )}</button>`;
        }).join("")}
      </div>
      <div class="fkb-delay-inputs">
        <div class="fkb-field" style="flex:1;min-width:130px">
          <label for="fkb-delay-value">${h(t("builder.delayDuration"))}</label>
          <input id="fkb-delay-value" class="fkb-input" data-testid="delay-value" type="number" min="0" step="any" value="${h(
            value
          )}" ${disabled} />
        </div>
        <div class="fkb-field" style="width:92px">
          <label for="fkb-delay-unit">${h(bi("单位", "Unit"))}</label>
          <select id="fkb-delay-unit" class="fkb-select fkb-input" data-testid="delay-unit" ${disabled}>
            ${[
              ["ms", "ms"],
              ["s", "s"],
              ["m", "min"],
              ["h", "h"],
            ]
              .map(([u, label]) => `<option value="${u}" ${unit === u ? "selected" : ""}>${label}</option>`)
              .join("")}
          </select>
        </div>
      </div>
      <div class="fkb-delay-computed" data-testid="delay-computed">
        delayMs = <strong data-delay-ms-display>${h(Number(draft.delayMs) || 0)}</strong> · ${h(
          fmtDuration(Number(draft.delayMs) || 0)
        )}
      </div>
    </div>`;
}

function parseHttpDraft(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return {
      method: String(parsed.method || "GET").toUpperCase(),
      url: String(parsed.url || ""),
      headers:
        parsed.headers && typeof parsed.headers === "object" && !Array.isArray(parsed.headers)
          ? parsed.headers
          : {},
      query:
        parsed.query && typeof parsed.query === "object" && !Array.isArray(parsed.query)
          ? parsed.query
          : {},
      body: typeof parsed.body === "string" ? parsed.body : "",
      failOnError: parsed.failOnError !== false,
    };
  } catch {
    return { method: "GET", url: "", headers: {}, query: {}, body: "", failOnError: true };
  }
}

function filterEditorHtml(draft, editable) {
  const disabled = editable ? "" : "disabled";
  return `
    <div class="fkb-http-card" data-testid="filter-step-editor">
      <div class="fkb-delay-head">
        <div class="fkb-delay-ico" aria-hidden="true">IF</div>
        <div>
          <div class="fkb-delay-title">${h(t("builder.filterTitle"))}</div>
          <div class="fkb-delay-sub">${h(t("builder.filterHint"))}</div>
        </div>
      </div>
      <div class="fkb-field">
        <label for="fkb-filter-condition">${h(t("builder.filterExpression"))}</label>
        <textarea id="fkb-filter-condition" class="fkb-input mono" rows="4" data-filter-field="condition" data-testid="filter-condition" spellcheck="false" placeholder="${h(
          t("builder.conditionPlaceholder")
        )}" ${disabled}>${h(draft.condition)}</textarea>
      </div>
    </div>`;
}

function httpEditorHtml(draft, editable) {
  const cfg = parseHttpDraft(draft.code);
  const disabled = editable ? "" : "disabled";
  const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
  const headersJson = Object.keys(cfg.headers).length ? JSON.stringify(cfg.headers, null, 2) : "{}";
  const queryJson = Object.keys(cfg.query).length ? JSON.stringify(cfg.query, null, 2) : "{}";
  return `
    <div class="fkb-http-card" data-testid="http-step-editor">
      <div class="fkb-delay-head">
        <div class="fkb-delay-ico" aria-hidden="true">⇄</div>
        <div>
          <div class="fkb-delay-title">${h(t("builder.httpTitle"))}</div>
          <div class="fkb-delay-sub">${h(t("builder.httpHint"))}</div>
        </div>
      </div>
      <div class="fkb-http-row">
        <select class="fkb-select fkb-input" style="width:110px;flex:none" data-http-field="method" data-testid="http-method" ${disabled}>
          ${methods.map((m) => `<option value="${m}" ${cfg.method === m ? "selected" : ""}>${m}</option>`).join("")}
        </select>
        <input class="fkb-input" style="flex:1" data-http-field="url" data-testid="http-url" type="text" value="${h(cfg.url)}" placeholder="https://api.example.com/v1/resource" autocomplete="off" spellcheck="false" ${disabled} />
      </div>
      <div class="fkb-field">
        <label for="fkb-http-headers">${h(t("builder.httpHeaders"))}</label>
        <textarea id="fkb-http-headers" class="fkb-input" rows="4" data-http-field="headers" data-testid="http-headers" spellcheck="false" ${disabled}>${h(headersJson)}</textarea>
      </div>
      <div class="fkb-field">
        <label for="fkb-http-query">${h(t("builder.httpQuery"))}</label>
        <textarea id="fkb-http-query" class="fkb-input" rows="3" data-http-field="query" data-testid="http-query" spellcheck="false" ${disabled}>${h(queryJson)}</textarea>
      </div>
      <div class="fkb-field">
        <label for="fkb-http-body">${h(t("builder.httpBody"))}</label>
        <textarea id="fkb-http-body" class="fkb-input" rows="6" data-http-field="body" data-testid="http-body" spellcheck="false" placeholder='{"hello": "world"}' ${disabled}>${h(cfg.body)}</textarea>
      </div>
      <label class="fkb-check-row">
        <input type="checkbox" data-http-field="failOnError" data-testid="http-fail-on-error" ${cfg.failOnError ? "checked" : ""} ${disabled} />
        <span>${h(t("builder.httpFailOnError"))}</span>
      </label>
      <div class="fkb-hint">${h(t("builder.httpFailOnErrorHint"))}</div>
    </div>`;
}

function configTabHtml(step, draft, editable) {
  const disabled = editable ? "" : "disabled";
  const isDelay = draft.kind === "delay";
  const isFilter = draft.kind === "filter";
  const packagesHtml = (draft.packages || [])
    .map(
      (pkg) => `<span class="fkb-tag">${h(pkg)}<button type="button" data-remove-package="${h(pkg)}" aria-label="${h(
        t("builder.remove")
      )}" ${disabled}>×</button></span>`
    )
    .join("");
  const envRows = Object.entries(draft.env || {});
  const envHtml = envRows.length
    ? envRows
        .map(
          ([key, value], index) => `<div class="fkb-kv-row" data-env-row="${index}">
            <input class="fkb-input" data-env-key type="text" value="${h(key)}" placeholder="${h(
              t("builder.envKey")
            )}" aria-label="${h(t("builder.envKey"))}" ${disabled} />
            <input class="fkb-input" data-env-value type="text" value="${h(value)}" placeholder="${h(
              t("builder.envValue")
            )}" aria-label="${h(t("builder.envValue"))}" ${disabled} />
            <button type="button" class="fkb-kv-remove" data-remove-env="${index}" title="${h(
              t("builder.remove")
            )}" aria-label="${h(t("builder.remove"))}" ${disabled}>×</button>
          </div>`
        )
        .join("")
    : `<div class="fkb-kv-empty">${h(t("builder.noEnv"))}</div>`;

  return `
    <div class="fkb-config-section">
      <div class="fkb-config-section-head">
        <span class="fkb-config-section-title">${h(t("builder.condition"))}</span>
      </div>
      <div class="fkb-field">
        <input class="fkb-input" data-testid="config-condition" data-config-field="condition" type="text" value="${h(
          draft.condition
        )}" placeholder="${h(t("builder.conditionPlaceholder"))}" ${disabled} />
        <div class="fkb-hint">${h(isFilter ? t("builder.filterHint") : t("builder.conditionHint"))}</div>
      </div>
      ${
        isDelay
          ? `<div class="fkb-hint" style="margin-top:10px">${h(t("builder.delayHint"))}</div>`
          : ""
      }
    </div>
    ${
      isDelay || isFilter
        ? ""
        : `<div class="fkb-config-section">
            <div class="fkb-config-section-head"><span class="fkb-config-section-title">${h(
              t("builder.configTab")
            )}</span></div>
            <div class="fkb-form-grid">
              <label class="fkb-check-row">
                <input type="checkbox" data-testid="config-continue" data-config-field="continueOnError" ${
                  draft.continueOnError ? "checked" : ""
                } ${disabled} />
                <span>${h(t("builder.continueOnError"))}</span>
              </label>
              <div class="fkb-field">
                <label for="fkb-config-retries">${h(t("builder.retries"))}</label>
                <input id="fkb-config-retries" class="fkb-input" data-testid="config-retries" data-config-field="retries" type="number" min="0" step="1" value="${h(
                  draft.retries
                )}" placeholder="0" ${disabled} />
              </div>
              <div class="fkb-field">
                <label for="fkb-config-timeout">${h(t("builder.timeout"))}</label>
                <input id="fkb-config-timeout" class="fkb-input" data-testid="config-timeout" data-config-field="timeoutMs" type="number" min="0" step="1" value="${h(
                  draft.timeoutMs
                )}" placeholder="60000" ${disabled} />
              </div>
            </div>
          </div>
          <div class="fkb-config-section">
            <div class="fkb-config-section-head"><span class="fkb-config-section-title">${h(
              t("builder.packages")
            )}</span></div>
            <div class="fkb-tags" id="fkb-package-tags">${packagesHtml}</div>
            <div class="fkb-tag-input-row">
              <input class="fkb-input" data-testid="config-packages-input" id="fkb-package-input" type="text" placeholder="${h(
                t("builder.packagesPlaceholder")
              )}" ${disabled} />
              <button type="button" class="fkb-btn sm" data-testid="add-package" ${disabled}>${h(t("common.add"))}</button>
            </div>
            <div class="fkb-hint" style="margin-top:5px">${h(t("builder.packagesHint"))}</div>
          </div>
          <div class="fkb-config-section">
            <div class="fkb-config-section-head">
              <span class="fkb-config-section-title">${h(t("builder.envVars"))}</span>
              <button type="button" class="fkb-btn xs" data-testid="add-env-row" ${disabled}>＋ ${h(
                t("builder.addEnv")
              )}</button>
            </div>
            <div class="fkb-kv-rows" id="fkb-env-rows" data-testid="env-editor">${envHtml}</div>
          </div>`
    }`;
}

function bindStepWorkbench(host, step) {
  const editable = isEditable();
  const nameInput = $("[data-testid='step-name']", host);
  nameInput?.addEventListener("input", () => {
    if (!builder.ui) return;
    updateCurrentDraft({ name: nameInput.value });
    nameInput.classList.toggle("is-invalid", !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(nameInput.value.trim()));
  });

  $("[data-testid='step-language-select']", host)?.addEventListener("change", async (event) => {
    if (!builder.ui) return;
    const select = event.target;
    const language = select.value;
    const prevLang = builder.ui.currentDraft?.language || step.language || "node";
    if (language === prevLang) return;

    const currentCode = String(builder.ui.currentDraftCode ?? builder.ui.currentDraft?.code ?? step.code ?? "");
    const trimmed = currentCode.trim();
    const isDefault =
      trimmed === "" ||
      Object.values(STEP_TEMPLATES).some((tpl) => tpl.trim() === trimmed);

    if (isDefault) {
      const nextCode = STEP_TEMPLATES[language] || STEP_TEMPLATES.node;
      builder.ui.currentDraftCode = nextCode;
      updateCurrentDraft({ language, kind: "code", code: nextCode });
    } else {
      const langOpt = LANG_OPTIONS.find((opt) => opt.value === language);
      const langLabel = langOpt ? t(langOpt.key) : language;
      const ok = await confirmDialog(
        t("builder.switchLangTitle"),
        t("builder.switchLangMessage", { lang: langLabel }),
        t("builder.switchLangConfirm"),
        { variant: "primary" }
      );
      if (!ok || !builder.ui) {
        select.value = prevLang;
        return;
      }
      updateCurrentDraft({ language, kind: "code" });
    }
    // Re-mount the editor so the new language parser is applied. Draft is kept in state.drafts.
    const draft = getStepDraft(step);
    builder.ui.currentDraft = normalizeStep({ ...draft, name: builder.ui.currentDraft?.name ?? draft.name });
    renderMainArea();
  });

  $("[data-testid='restore-step']", host)?.addEventListener("click", () => restoreCurrentStep());
  $("[data-testid='save-step']", host)?.addEventListener("click", () => void saveCurrentStep());
  $("[data-testid='test-step']", host)?.addEventListener("click", () => void testCurrentStep());

  host.querySelectorAll(".fkb-tab").forEach((button) => {
    button.addEventListener("click", () => switchTab(button.dataset.tab));
  });

  // Config fields
  host.querySelectorAll("[data-config-field]").forEach((input) => {
    const field = input.dataset.configField;
    const handler = () => {
      if (!builder.ui) return;
      if (input.type === "checkbox") updateCurrentDraft({ [field]: input.checked });
      else updateCurrentDraft({ [field]: input.value });
    };
    input.addEventListener("input", handler);
    input.addEventListener("change", handler);
  });

  const packageInput = $("#fkb-package-input", host);
  const addPackage = () => {
    if (!packageInput || !builder.ui) return;
    const additions = packageInput.value
      .split(/[,\s]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (additions.length === 0) return;
    const current = builder.ui.currentDraft?.packages || [];
    const merged = [...current];
    for (const pkg of additions) if (!merged.includes(pkg)) merged.push(pkg);
    updateCurrentDraft({ packages: merged });
    packageInput.value = "";
    refreshPackages(host);
    packageInput.focus();
  };
  $("[data-testid='add-package']", host)?.addEventListener("click", addPackage);
  packageInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      addPackage();
    }
  });
  const configPanel = $(".fkb-panel[data-panel='config']", host);
  configPanel?.addEventListener("click", (event) => {
    const removePkg = event.target.closest("[data-remove-package]");
    if (removePkg && builder.ui) {
      const pkg = removePkg.dataset.removePackage;
      updateCurrentDraft({ packages: (builder.ui.currentDraft?.packages || []).filter((item) => item !== pkg) });
      refreshPackages(host);
      return;
    }
    const removeEnv = event.target.closest("[data-remove-env]");
    if (removeEnv && builder.ui) {
      const index = Number(removeEnv.dataset.removeEnv);
      const entries = readEnvRows(host);
      entries.splice(index, 1);
      updateCurrentDraft({ env: Object.fromEntries(entries) });
      refreshEnvRows(host);
    }
  });

  const envRows = $("#fkb-env-rows", host);
  envRows?.addEventListener("input", () => {
    if (!builder.ui) return;
    updateCurrentDraft({ env: Object.fromEntries(readEnvRows(host)) });
  });
  $("[data-testid='add-env-row']", host)?.addEventListener("click", () => {
    if (!builder.ui) return;
    const entries = readEnvRows(host);
    if (Object.keys(builder.ui.currentDraft?.env || {}).length !== entries.length) {
      updateCurrentDraft({ env: Object.fromEntries(entries) });
    }
    refreshEnvRows(host, true, true);
  });

  // Delay controls
  if (step.kind === "delay" || builder.ui.currentDraft?.kind === "delay") bindDelayControls(host);
  if (step.kind === "http" || builder.ui.currentDraft?.kind === "http") bindHttpControls(host);
  if (step.kind === "filter" || builder.ui.currentDraft?.kind === "filter") bindFilterControls(host);

  // Inputs tree actions
  const inputsPanel = $("#fkb-inputs-panel", host);
  inputsPanel?.addEventListener("click", (event) => {
    const insertBtn = event.target.closest("[data-insert-path]");
    if (insertBtn) {
      event.preventDefault();
      event.stopPropagation();
      insertPath(insertBtn.dataset.insertPath || "");
      return;
    }
    const copyBtn = event.target.closest("[data-copy-path]");
    if (copyBtn) {
      event.preventDefault();
      event.stopPropagation();
      copyText(copyBtn.dataset.copyPath || "", t("builder.copiedPath"));
    }
  });
}

function readEnvRows(host) {
  const entries = [];
  host.querySelectorAll("[data-env-row]").forEach((row) => {
    const key = row.querySelector("[data-env-key]")?.value ?? "";
    const value = row.querySelector("[data-env-value]")?.value ?? "";
    if (key.trim() === "") return;
    entries.push([key.trim(), value]);
  });
  return entries;
}

function refreshPackages(host) {
  const draft = builder.ui?.currentDraft;
  if (!draft) return;
  const wrap = $("#fkb-package-tags", host);
  if (!wrap) return;
  wrap.innerHTML = (draft.packages || [])
    .map(
      (pkg) => `<span class="fkb-tag">${h(pkg)}<button type="button" data-remove-package="${h(pkg)}" aria-label="${h(
        t("builder.remove")
      )}">×</button></span>`
    )
    .join("");
}

function refreshEnvRows(host, focusLast = false, addEmpty = false) {
  const rows = $("#fkb-env-rows", host);
  if (!rows || !builder.ui) return;
  const entries = Object.entries(builder.ui.currentDraft?.env || {});
  if (addEmpty) entries.push(["", ""]);
  rows.innerHTML = entries.length
    ? entries
        .map(
          ([key, value], index) => `<div class="fkb-kv-row" data-env-row="${index}">
            <input class="fkb-input" data-env-key type="text" value="${h(key)}" placeholder="${h(
              t("builder.envKey")
            )}" aria-label="${h(t("builder.envKey"))}" />
            <input class="fkb-input" data-env-value type="text" value="${h(value)}" placeholder="${h(
              t("builder.envValue")
            )}" aria-label="${h(t("builder.envValue"))}" />
            <button type="button" class="fkb-kv-remove" data-remove-env="${index}" title="${h(
              t("builder.remove")
            )}" aria-label="${h(t("builder.remove"))}">×</button>
          </div>`
        )
        .join("")
    : `<div class="fkb-kv-empty">${h(t("builder.noEnv"))}</div>`;
  if (focusLast) {
    const inputs = rows.querySelectorAll("[data-env-key]");
    (addEmpty ? inputs[inputs.length - 1] : inputs[0])?.focus();
  }
}

function bindDelayControls(host) {
  const editable = isEditable();
  const valueInput = $("[data-testid='delay-value']", host);
  const unitSelect = $("[data-testid='delay-unit']", host);
  const display = $("[data-delay-ms-display]", host);
  const computed = $("[data-testid='delay-computed']", host);
  const updateDisplay = (ms) => {
    if (display) display.textContent = String(ms);
    if (computed) {
      computed.innerHTML = `delayMs = <strong data-delay-ms-display>${h(ms)}</strong> · ${h(fmtDuration(ms))}`;
    }
    host.querySelectorAll("[data-delay-ms]").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.delayMs) === Number(ms));
    });
  };
  const apply = () => {
    if (!builder.ui || !editable) return;
    const value = Number(valueInput?.value || 0);
    const unit = unitSelect?.value || "ms";
    const ms = Math.max(0, Math.round((Number.isFinite(value) ? value : 0) * unitMultiplier(unit)));
    updateCurrentDraft({ delayMs: ms, kind: "delay" });
    updateDisplay(ms);
  };
  valueInput?.addEventListener("input", apply);
  unitSelect?.addEventListener("change", apply);
  host.querySelectorAll("[data-delay-ms]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!builder.ui || !editable) return;
      const ms = Number(button.dataset.delayMs);
      updateCurrentDraft({ delayMs: ms, kind: "delay" });
      const { value, unit } = delayUnitFor(ms);
      if (valueInput) valueInput.value = String(value);
      if (unitSelect) unitSelect.value = unit;
      updateDisplay(ms);
    });
  });
}

function bindFilterControls(host) {
  const editable = isEditable();
  if (!editable) return;
  host.querySelectorAll("[data-filter-field]").forEach((field) => {
    field.addEventListener("input", () => {
      if (!builder.ui) return;
      updateCurrentDraft({ kind: "filter", condition: field.value, language: "", code: "" });
    });
  });
}

function bindHttpControls(host) {
  const editable = isEditable();
  if (!editable) return;
  const methodEl = $("[data-testid='http-method']", host);
  const urlEl = $("[data-testid='http-url']", host);
  const headersEl = $("[data-testid='http-headers']", host);
  const queryEl = $("[data-testid='http-query']", host);
  const bodyEl = $("[data-testid='http-body']", host);
  const failEl = $("[data-testid='http-fail-on-error']", host);
  const sync = () => {
    if (!builder.ui) return;
    let headers = {};
    const rawHeaders = String(headersEl?.value || "").trim();
    if (rawHeaders) {
      try {
        const parsed = JSON.parse(rawHeaders);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          headers = parsed;
        }
        headersEl?.classList.remove("is-invalid");
      } catch {
        headersEl?.classList.add("is-invalid");
        return;
      }
    } else {
      headersEl?.classList.remove("is-invalid");
    }
    let query = {};
    const rawQuery = String(queryEl?.value || "").trim();
    if (rawQuery) {
      try {
        const parsed = JSON.parse(rawQuery);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          query = parsed;
          queryEl?.classList.remove("is-invalid");
        } else {
          throw new Error("query must be an object");
        }
      } catch {
        queryEl?.classList.add("is-invalid");
        return;
      }
    } else {
      queryEl?.classList.remove("is-invalid");
    }
    const config = {
      method: String(methodEl?.value || "GET").toUpperCase(),
      url: String(urlEl?.value || "").trim(),
      headers,
      query,
      body: String(bodyEl?.value || ""),
    };
    if (failEl && !failEl.checked) config.failOnError = false;
    const nextCode = JSON.stringify(config, null, 2);
    builder.ui.currentDraftCode = nextCode;
    updateCurrentDraft({ kind: "http", language: "", code: nextCode });
  };
  methodEl?.addEventListener("change", sync);
  urlEl?.addEventListener("input", sync);
  headersEl?.addEventListener("input", sync);
  queryEl?.addEventListener("input", sync);
  bodyEl?.addEventListener("input", sync);
  failEl?.addEventListener("change", sync);
}

function switchTab(tab) {
  if (!builder.ui) return;
  if (tab !== "code" && tab !== "config" && tab !== "inputs") return;
  builder.ui.tab = tab;
  const host = $("#fkb-main-area");
  if (!host) return;
  host.querySelectorAll(".fkb-tab").forEach((button) => {
    const active = button.dataset.tab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  host.querySelectorAll(".fkb-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.panel === tab);
  });
  if (tab === "inputs") {
    const step = currentStep();
    const panel = $("#fkb-inputs-panel", host);
    if (step && panel) panel.innerHTML = inputsTabHtml(step);
  }
  if (tab === "code") {
    // CodeMirror keeps its full-size layout while hidden; nudge a re-measure on show.
    try {
      window.FlowkitEditor?.setTheme?.(getTheme());
    } catch {
      /* ignore */
    }
  }
}

function updateCurrentDraft(patch) {
  const step = currentStep();
  if (!builder.ui || !step) return;
  const base = normalizeStep({ ...step, ...(builder.ui.currentDraft || {}) });
  const next = normalizeStep({ ...base, ...patch });
  builder.ui.currentDraft = next;
  if (next.code !== undefined) builder.ui.currentDraftCode = next.code;
  persistDraft(step.name, next, step);
  updateDirtyIndicators();
}

function restoreCurrentStep() {
  const step = currentStep();
  if (!builder.ui || !step) return;
  deleteApiDraft(builder.ui.workflow.name, step.name);
  builder.ui.currentDraft = normalizeStep(step);
  builder.ui.currentDraftCode = builder.ui.currentDraft.code;
  state.selectedStep = step.name;
  syncDirtyFlag();
  renderMainArea();
  renderRail();
  toast(t("builder.revert"), "ok");
}

async function saveCurrentStep() {
  if (!builder.ui?.workflow || !isEditable()) return;
  const ui = builder.ui;
  const workflow = ui.workflow;
  const step = currentStep();
  if (!step) return;
  if (!builder.ui.currentDraft) builder.ui.currentDraft = getStepDraft(step);
  const draft = normalizeStep(builder.ui.currentDraft);
  const newName = String(draft.name || "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(newName)) {
    toast(t("builder.invalidStepName"), "err");
    $("[data-testid='step-name']")?.focus();
    return;
  }
  if (newName !== step.name && stepsOf().some((candidate) => candidate.name === newName)) {
    toast(t("builder.invalidStepName"), "err");
    return;
  }
  const payload =
    draft.kind === "delay"
      ? {
          name: newName,
          kind: "delay",
          delayMs: Number(draft.delayMs) || 0,
          condition: draft.condition ? draft.condition : null,
        }
      : draft.kind === "http"
        ? {
            name: newName,
            kind: "http",
            language: "",
            code: draft.code,
            retries: draft.retries === "" ? null : Number(draft.retries),
            timeoutMs: draft.timeoutMs === "" ? null : Number(draft.timeoutMs),
            condition: draft.condition ? draft.condition : null,
            continueOnError: Boolean(draft.continueOnError),
          }
        : draft.kind === "filter"
          ? {
              name: newName,
              kind: "filter",
              language: "",
              condition: draft.condition ? draft.condition : null,
            }
          : {
            name: newName,
            kind: "code",
            language: draft.language || "node",
            code: draft.code,
            packages: draft.packages?.length ? draft.packages : null,
            env: Object.keys(draft.env || {}).length ? draft.env : null,
            retries: draft.retries === "" ? null : Number(draft.retries),
            timeoutMs: draft.timeoutMs === "" ? null : Number(draft.timeoutMs),
            condition: draft.condition ? draft.condition : null,
            continueOnError: Boolean(draft.continueOnError),
          };
  try {
    const updated = await api(
      `/api/workflows/${encodeURIComponent(workflow.name)}/steps/${encodeURIComponent(step.name)}`,
      "PUT",
      payload
    );
    if (!isCurrentUi(ui, workflow.name)) return;
    deleteApiDraft(workflow.name, step.name);
    deleteApiDraft(workflow.name, newName);
    ui.selectedStep = newName;
    ui.currentDraft = null;
    ui.currentDraftCode = null;
    state.selectedStep = newName;
    if (!applyWorkflowView(updated)) {
      await refreshWorkflow({ rerenderMain: false });
      if (!isCurrentUi(ui, workflow.name)) return;
    }
    syncDirtyFlag();
    toast(t("builder.stepSaved"), "ok");
    renderTopbar();
    renderRail();
    renderMainArea();
    renderDrawer();
  } catch (err) {
    if (!isCurrentUi(ui, workflow.name)) return;
    toast(err?.message || String(err), "err");
  }
}

export { renderMainArea, updateCurrentDraft, saveCurrentStep };
