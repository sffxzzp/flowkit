export const state = {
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
  healthTimer: null,
};

export async function api(path, method, body, envOverride) {
  const url = new URL(path, location.origin);
  if (!url.searchParams.has("env")) url.searchParams.set("env", envOverride || state.env);
  const init = { method: method || "GET", headers: {} };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (res.status === 401) {
    location.href = "/login";
    throw new Error("unauthorized");
  }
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

export function updateEnvChrome() {
  const envSelect = document.getElementById("env-select");
  const envNote = document.getElementById("env-note");
  if (envSelect) {
    envSelect.value = state.env;
    const wrap = envSelect.closest(".env-switch");
    if (wrap) wrap.classList.toggle("production", state.env === "production");
  }
  if (envNote) {
    envNote.textContent =
      state.env === "production"
        ? "production · read-only, run deployed versions"
        : "development · edit here, deploy to production";
  }
}

export async function loadEnvironments() {
  const data = await api("/api/environments");
  state.environments = data.environments;
  if (!data.environments.some((e) => e.name === state.env)) state.env = data.default;
  const envSelect = document.getElementById("env-select");
  if (envSelect) {
    envSelect.innerHTML = data.environments
      .map(
        (e) =>
          `<option value="${h(e.name)}"${e.name === state.env ? " selected" : ""}>${h(e.name)}</option>`
      )
      .join("");
  }
  updateEnvChrome();
}

export async function refreshHealth() {
  const healthEl = document.getElementById("health");
  const healthDot = document.getElementById("health-dot");
  try {
    const res = await fetch("/api/health");
    if (!res.ok) throw new Error(String(res.status));
    const health = await res.json();
    healthDot?.classList.remove("bad");
    if (healthEl) {
      healthEl.textContent = `connected · ${health.environments
        .map((e) => `${e.name[0]}:${e.workflows}`)
        .join(" ")}`;
    }
  } catch {
    healthDot?.classList.add("bad");
    if (healthEl) healthEl.textContent = "API unavailable";
  }
}

function h(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}
