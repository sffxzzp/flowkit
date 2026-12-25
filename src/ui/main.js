import {
  clearDrafts,
  hasDraftsFor,
  loadSession,
  logout,
  refreshHealth,
  state,
} from "./lib/api.js";
import {
  confirmDialog,
  renderError,
  setNav,
  t,
  topbarTitle,
  view,
} from "./lib/dom.js";
import { applyI18n, onLangChange, setLang } from "./lib/i18n.js";
import { installPalette } from "./lib/palette.js";
import { initTheme, onThemeChange, toggleTheme } from "./lib/theme.js";
import { renderBuilder } from "./views/builder.js";
import { renderDashboard } from "./views/dashboard.js";
import { renderEvents } from "./views/events.js";
import { clearRunLive, renderRun, renderRuns } from "./views/runs.js";
import { renderSecrets } from "./views/secrets.js";
import { renderSettings } from "./views/settings.js";
import { renderStoreDetail, renderStores } from "./views/stores.js";
import { renderWorkflows } from "./views/workflows.js";

let activeBuilderName = null;
let lastHash = location.hash || "#/";
let suppressLeaveGuard = false;
let routing = false;
let pendingRoute = false;

function normalizeHash(raw) {
  const hash = String(raw || "").replace(/^#/, "") || "/";
  return hash.startsWith("/") ? hash : `/${hash}`;
}

function builderNameFor(hash) {
  if (!hash.startsWith("/workflows/")) return null;
  const rest = hash.slice("/workflows/".length);
  if (!rest || rest.includes("/")) return null;
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

function hasUnsavedBuilderWork() {
  return Boolean(
    (activeBuilderName && hasDraftsFor(activeBuilderName)) ||
      state.dirty
  );
}

function setBuilderChrome(active) {
  view?.classList.toggle("is-builder", active);
  document.body.classList.toggle("is-builder", active);
  if (!active) {
    document.body.classList.remove("is-builder");
  }
}

function syncStaticChrome() {
  const lang = document.documentElement.dataset.lang === "zh" ? "zh" : "en";
  document.querySelectorAll("button[data-lang]").forEach((button) => {
    const active = button.dataset.lang === lang;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  const health = document.getElementById("health");
  if (health) {
    if (state.healthState === "ok" && state.health) {
      const count = Number.isFinite(state.health.activeWorkflows)
        ? state.health.activeWorkflows
        : state.workflows.length;
      health.textContent = t("common.onlineCount", { count });
    } else if (state.healthState === "error") {
      health.textContent = t("common.apiUnavailable");
    } else {
      health.textContent = t("common.connecting");
    }
  }
  const langZh = document.querySelector('button[data-lang="zh"]');
  const langEn = document.querySelector('button[data-lang="en"]');
  langZh?.setAttribute("title", t("palette.languageZh"));
  langEn?.setAttribute("title", t("palette.languageEn"));
  const themeBtn = document.getElementById("theme-toggle");
  if (themeBtn) {
    themeBtn.setAttribute("title", t("common.theme"));
    themeBtn.setAttribute("aria-label", t("common.theme"));
  }
  const logoutBtn = document.getElementById("logout-btn");
  if (logoutBtn) {
    logoutBtn.hidden = !state.session?.authEnabled;
    logoutBtn.setAttribute("title", t("common.logout"));
  }
}

async function performRender(hash) {
  const targetBuilder = builderNameFor(hash);
  // Leaving a builder for another page or another workflow: guard unsaved drafts.
  if (
    !suppressLeaveGuard &&
    activeBuilderName &&
    targetBuilder !== activeBuilderName &&
    hasUnsavedBuilderWork()
  ) {
    // Builder's own hashchange watcher disposes the view and clears drafts
    // synchronously while we wait for the dialog, so keep a snapshot to
    // restore when the user decides to stay.
    const draftSnapshot = new Map(state.drafts);
    const dirtySnapshot = state.dirty;
    const leave = await confirmDialog(
      t("builder.unsavedTitle"),
      t("builder.unsavedMessage"),
      t("builder.unsavedLeave"),
      { cancelLabel: t("builder.unsavedStay") }
    );
    if (!leave) {
      state.drafts = draftSnapshot;
      state.dirty = dirtySnapshot;
      suppressLeaveGuard = true;
      if (lastHash && normalizeHash(lastHash) !== hash) {
        location.hash = lastHash;
      } else {
        // No previous hash to restore; stay on this builder without rerouting.
        suppressLeaveGuard = false;
      }
      return;
    }
    clearDrafts(activeBuilderName);
    state.dirty = false;
  }
  suppressLeaveGuard = false;

  clearRunLive();
  const rawRoute = hash.replace(/^#/, "") || "/";
  const qIndex = rawRoute.indexOf("?");
  const routePath = qIndex === -1 ? rawRoute : rawRoute.slice(0, qIndex);
  const routeQuery = qIndex === -1 ? new URLSearchParams() : new URLSearchParams(rawRoute.slice(qIndex + 1));
  setNav(routePath);
  setBuilderChrome(Boolean(targetBuilder));

  try {
    if (routePath === "/" || routePath === "" || routePath === "/dashboard") {
      activeBuilderName = null;
      await renderDashboard();
    } else if (routePath === "/workflows") {
      activeBuilderName = null;
      await renderWorkflows();
    } else if (routePath === "/runs") {
      activeBuilderName = null;
      await renderRuns(routeQuery);
    } else if (routePath.startsWith("/runs/")) {
      activeBuilderName = null;
      await renderRun(decodeURIComponent(routePath.slice("/runs/".length)));
    } else if (routePath === "/events") {
      activeBuilderName = null;
      await renderEvents();
    } else if (routePath === "/stores") {
      activeBuilderName = null;
      await renderStores();
    } else if (routePath.startsWith("/stores/")) {
      activeBuilderName = null;
      await renderStoreDetail(decodeURIComponent(routePath.slice("/stores/".length)));
    } else if (routePath === "/secrets") {
      activeBuilderName = null;
      await renderSecrets();
    } else if (routePath === "/settings") {
      activeBuilderName = null;
      await renderSettings();
    } else if (routePath.startsWith("/workflows/")) {
      const name = decodeURIComponent(routePath.slice("/workflows/".length));
      activeBuilderName = name;
      await renderBuilder(name);
    } else {
      activeBuilderName = null;
      topbarTitle(
        t("empty.notFoundTitle"),
        `<a href="#/workflows">${t("nav.workspace")}</a>`
      );
      view.innerHTML = `<div class="card empty"><h3>${t("empty.notFoundTitle")}</h3><div style="margin-bottom:12px">${t("empty.notFoundDesc")}</div><a class="btn primary" href="#/workflows">${t("empty.backToWorkflows")}</a></div>`;
    }
    lastHash = location.hash || "#/";
  } catch (err) {
    activeBuilderName = null;
    setBuilderChrome(false);
    renderError(err);
  }
  applyI18n(document);
  syncStaticChrome();
}

async function route() {
  if (routing) {
    pendingRoute = true;
    return;
  }
  routing = true;
  try {
    do {
      pendingRoute = false;
      const hash = normalizeHash(location.hash);
      await performRender(hash);
    } while (pendingRoute);
  } finally {
    routing = false;
  }
}

function bindChrome() {
  document.querySelectorAll("button[data-lang]").forEach((button) => {
    button.addEventListener("click", () => {
      const lang = button.dataset.lang === "zh" ? "zh" : "en";
      if (document.documentElement.dataset.lang === lang) {
        applyI18n(document);
        syncStaticChrome();
        return;
      }
      setLang(lang);
    });
  });

  document.getElementById("theme-toggle")?.addEventListener("click", () => {
    toggleTheme();
  });

  document.getElementById("logout-btn")?.addEventListener("click", () => {
    void logout();
  });
}

onLangChange(async () => {
  applyI18n(document);
  syncStaticChrome();
  await refreshHealth();
  // Builder subscribes to onLangChange and re-renders itself while keeping
  // step drafts in state.drafts; avoid a second full route render.
  if (activeBuilderName && builderNameFor(normalizeHash(location.hash)) === activeBuilderName) {
    return;
  }
  await route();
});

onThemeChange(() => {
  syncStaticChrome();
});

window.addEventListener("hashchange", () => {
  void route();
});

window.addEventListener("beforeunload", (event) => {
  if (!hasUnsavedBuilderWork()) return;
  event.preventDefault();
  event.returnValue = "";
});

window.addEventListener("flowkit:refresh-chrome", () => {
  applyI18n(document);
  syncStaticChrome();
});

// Allow palette/views to trigger a rerender without reloading the page.
window.addEventListener("flowkit:rerender", () => {
  void route();
});

async function boot() {
  initTheme();
  applyI18n(document);
  bindChrome();
  installPalette();
  try {
    await Promise.allSettled([loadSession(), refreshHealth()]);
  } catch (err) {
    console.error(err);
  }
  syncStaticChrome();
  await route();
  state.healthTimer = setInterval(() => {
    void refreshHealth();
  }, 30000);
}

void boot();
