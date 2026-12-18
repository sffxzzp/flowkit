import { loadEnvironments, refreshHealth, state, updateEnvChrome } from "./lib/api.js";
import { renderError, setNav, view } from "./lib/dom.js";
import { renderBuilder } from "./views/builder.js";
import { renderEvents } from "./views/events.js";
import { clearRunLive, renderRun, renderRuns } from "./views/runs.js";
import { renderSecrets } from "./views/secrets.js";
import { renderSettings } from "./views/settings.js";
import { renderStoreDetail, renderStores } from "./views/stores.js";
import { renderWorkflows } from "./views/workflows.js";

const envSelect = document.getElementById("env-select");

async function changeEnvironment(next) {
  if (next === state.env) return;
  if (state.dirty && !confirm("You have unsaved step changes. Discard them?")) {
    if (envSelect) envSelect.value = state.env;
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
  if ((location.hash || "#/") === currentHash) await route();
}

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
    else if (hash === "/settings") await renderSettings(changeEnvironment);
    else if (hash.startsWith("/workflows/")) await renderBuilder(decodeURIComponent(hash.slice(11)));
    else {
      view.innerHTML = `<div class="card empty"><h3>Not found</h3><div><a href="#/">Back to workflows</a></div></div>`;
    }
  } catch (err) {
    renderError(err);
  }
}

envSelect?.addEventListener("change", () => changeEnvironment(envSelect.value));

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
