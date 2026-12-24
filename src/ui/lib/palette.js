import { loadWorkflows, state } from "./api.js";
import { h } from "./dom.js";
import { getLang, setLang, t } from "./i18n.js";
import { getTheme, toggleTheme } from "./theme.js";

let root = null;
let input = null;
let listEl = null;
let actions = [];
let filtered = [];
let activeIndex = 0;
let installed = false;
let previousFocus = null;

function go(hash, force = false) {
  if (location.hash === hash || (hash === "#/" && (location.hash === "" || location.hash === "#"))) {
    if (force) window.dispatchEvent(new HashChangeEvent("hashchange"));
    return;
  }
  location.hash = hash;
}

function pageActions() {
  return [
    { id: "page-dashboard", group: "pages", icon: "◫", label: t("palette.goDashboard"), action: () => go("#/") },
    { id: "page-workflows", group: "pages", icon: "▦", label: t("palette.goWorkflows"), action: () => go("#/workflows") },
    { id: "page-runs", group: "pages", icon: "▶", label: t("palette.goRuns"), action: () => go("#/runs") },
    { id: "page-events", group: "pages", icon: "◔", label: t("palette.goEvents"), action: () => go("#/events") },
    { id: "page-stores", group: "pages", icon: "◫", label: t("palette.goStores"), action: () => go("#/stores") },
    { id: "page-secrets", group: "pages", icon: "✱", label: t("palette.goSecrets"), action: () => go("#/secrets") },
    { id: "page-settings", group: "pages", icon: "⚙", label: t("palette.goSettings"), action: () => go("#/settings") },
  ];
}

function actionCommands() {
  const cmds = [];
  cmds.push({
    id: "action-new-workflow",
    group: "actions",
    icon: "＋",
    label: t("palette.newWorkflow"),
    hint: t("palette.newWorkflowHint"),
    action: () => {
      if (location.hash === "#/workflows") {
        window.dispatchEvent(new CustomEvent("flowkit:new-workflow"));
      } else {
        location.hash = "#/workflows";
        setTimeout(() => window.dispatchEvent(new CustomEvent("flowkit:new-workflow")), 220);
      }
    },
  });
  cmds.push({
    id: "action-lang-zh",
    group: "actions",
    icon: "中",
    label: t("palette.languageZh"),
    keywords: "chinese zh 中文 language 语言",
    active: getLang() === "zh",
    action: () => setLang("zh"),
  });
  cmds.push({
    id: "action-lang-en",
    group: "actions",
    icon: "EN",
    label: t("palette.languageEn"),
    keywords: "english en language 语言",
    active: getLang() === "en",
    action: () => setLang("en"),
  });
  cmds.push({
    id: "action-theme-dark",
    group: "actions",
    icon: "🌙",
    label: t("palette.themeDark"),
    keywords: "dark obsidian 暗黑 深色 theme 主题",
    active: getTheme() === "dark",
    action: () => {
      if (getTheme() !== "dark") toggleTheme();
    },
  });
  cmds.push({
    id: "action-theme-light",
    group: "actions",
    icon: "☀",
    label: t("palette.themeLight"),
    keywords: "light porcelain 浅色 白色 theme 主题",
    active: getTheme() === "light",
    action: () => {
      if (getTheme() !== "light") toggleTheme();
    },
  });
  return cmds;
}

function workflowActions() {
  return [...state.workflows]
    .sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name))
    .map((wf) => ({
      id: `workflow-${wf.name}`,
      group: "workflows",
      icon: wf.enabled === false ? "⏸" : "⚡",
      label: wf.displayName || wf.name,
      hint: [wf.category, wf.description].filter(Boolean).join(" · ") || t("palette.openWorkflow"),
      keywords: `workflow 工作流 ${wf.name} ${wf.displayName || ""} ${wf.category || ""} ${wf.description || ""}`,
      action: () => {
        location.hash = "#/workflows/" + encodeURIComponent(wf.name);
      },
    }));
}

function scoreAction(action, query) {
  if (!query) return 1;
  const haystack = `${action.label} ${action.hint || ""} ${action.keywords || ""} ${action.group}`.toLowerCase();
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.every((term) => haystack.includes(term))) return 0;
  const label = action.label.toLowerCase();
  if (label === query.toLowerCase()) return 5;
  if (label.startsWith(query.toLowerCase())) return 4;
  if (label.includes(query.toLowerCase())) return 3;
  return 1;
}

function groupLabel(group) {
  if (group === "workflows") return t("palette.groupWorkflows");
  if (group === "pages") return t("palette.groupPages");
  return t("palette.groupActions");
}

function paintList() {
  if (!listEl) return;
  const query = input?.value.trim() || "";
  filtered = actions
    .map((action, index) => ({ action, index, score: scoreAction(action, query) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((item) => item.action);

  if (filtered.length === 0) {
    activeIndex = 0;
    listEl.innerHTML = `<div class="palette-empty">${h(t("palette.noResults"))}</div>`;
    return;
  }
  if (activeIndex >= filtered.length) activeIndex = 0;

  const groups = ["workflows", "pages", "actions"];
  let html = "";
  let flatIndex = 0;
  for (const group of groups) {
    const items = filtered.filter((action) => action.group === group);
    if (items.length === 0) continue;
    html += `<div class="palette-group" data-testid="palette-group" data-group="${group}"><div class="palette-group-label">${h(groupLabel(group))}</div>`;
    for (const action of items) {
      const index = flatIndex;
      flatIndex += 1;
      html += `<button type="button" class="palette-item${index === activeIndex ? " active" : ""}" data-index="${index}" data-testid="palette-item" data-action-id="${h(action.id)}" role="option" aria-selected="${index === activeIndex}">
        <span class="palette-icon">${h(action.icon || "•")}</span>
        <span class="palette-copy"><span class="palette-label">${h(action.label)}</span>${action.hint ? `<span class="palette-hint">${h(action.hint)}</span>` : ""}</span>
        ${action.active ? `<span class="badge green">${h(t("common.active"))}</span>` : `<span class="palette-enter">↵</span>`}
      </button>`;
    }
    html += "</div>";
  }
  listEl.innerHTML = html;
  listEl.querySelectorAll("[data-index]").forEach((el) => {
    el.addEventListener("mousemove", () => {
      const index = Number(el.dataset.index);
      if (index !== activeIndex) {
        activeIndex = index;
        updateActive();
      }
    });
    el.addEventListener("click", () => runIndex(Number(el.dataset.index)));
  });
}

function updateActive() {
  if (!listEl) return;
  listEl.querySelectorAll("[data-index]").forEach((el) => {
    const active = Number(el.dataset.index) === activeIndex;
    el.classList.toggle("active", active);
    el.setAttribute("aria-selected", String(active));
    if (active) el.scrollIntoView({ block: "nearest" });
  });
}

function closePalette() {
  if (!root) return;
  root.classList.remove("open");
  root.setAttribute("aria-hidden", "true");
  if (previousFocus && typeof previousFocus.focus === "function") {
    try {
      previousFocus.focus();
    } catch {
      /* ignore */
    }
  }
  previousFocus = null;
}

function runIndex(index) {
  const action = filtered[index];
  if (!action) return;
  closePalette();
  try {
    action.action();
  } catch (err) {
    console.error("[palette]", err);
  }
}

async function openPalette(initialQuery = "") {
  if (!root) installPalette();
  if (!root) return;
  previousFocus = document.activeElement;
  try {
    if (!state.workflows || state.workflows.length === 0) await loadWorkflows();
  } catch {
    /* palette still offers pages/actions */
  }
  actions = [...workflowActions(), ...pageActions(), ...actionCommands()];
  activeIndex = 0;
  root.classList.add("open");
  root.setAttribute("aria-hidden", "false");
  input.value = initialQuery;
  paintList();
  queueMicrotask(() => {
    input.focus();
    if (initialQuery) input.select();
  });
}

function togglePalette() {
  if (root?.classList.contains("open")) closePalette();
  else void openPalette();
}

function ensureRoot() {
  if (root) return;
  root = document.createElement("div");
  root.id = "palette-root";
  root.className = "palette-backdrop";
  root.setAttribute("aria-hidden", "true");
  root.innerHTML = `<div class="command-palette" role="dialog" aria-modal="true" aria-label="Command palette" data-testid="command-palette">
    <div class="palette-search">
      <span class="palette-search-icon">⌘</span>
      <input id="palette-input" data-testid="palette-input" type="text" autocomplete="off" spellcheck="false" placeholder="${h(t("palette.placeholder"))}" aria-label="${h(t("palette.placeholder"))}">
      <kbd>Esc</kbd>
    </div>
    <div class="palette-list" id="palette-list" role="listbox"></div>
    <div class="palette-foot"><span>${h(t("palette.hint"))}</span></div>
  </div>`;
  document.body.appendChild(root);
  input = root.querySelector("#palette-input");
  listEl = root.querySelector("#palette-list");

  input.addEventListener("input", () => {
    activeIndex = 0;
    paintList();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length) {
        activeIndex = (activeIndex + 1) % filtered.length;
        updateActive();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length) {
        activeIndex = (activeIndex - 1 + filtered.length) % filtered.length;
        updateActive();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      runIndex(activeIndex);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closePalette();
    }
  });
  root.addEventListener("mousedown", (event) => {
    if (event.target === root) closePalette();
  });
}

export function installPalette() {
  if (installed) return;
  installed = true;
  ensureRoot();
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      togglePalette();
    } else if (event.key === "Escape" && root?.classList.contains("open")) {
      closePalette();
    }
  });
  const trigger = document.getElementById("palette-trigger");
  if (trigger) {
    trigger.addEventListener("click", () => void openPalette());
  }
}

