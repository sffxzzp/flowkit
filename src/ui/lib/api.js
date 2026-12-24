import { t } from "./i18n.js";

export const state = {
  workflows: [],
  workflow: null,
  selectedStep: null,
  /** Step drafts keyed by `${workflow}:${step}` (non-blocking, in-memory). */
  drafts: new Map(),
  dirty: false,
  wfQuery: "",
  wfFilter: "all",
  wfOnlyFailed: false,
  wfCategory: "",
  dashboard: { days: 7 },
  wfView: (() => {
    try {
      return localStorage.getItem("flowkit.wfView") === "list" ? "list" : "grid";
    } catch {
      return "grid";
    }
  })(),
  workflowStats: { failed: 0 },
  runs: { workflow: "", status: "", q: "", offset: 0, total: 0 },
  events: { workflow: "", trigger: "", offset: 0, total: 0 },
  store: { namespace: "", q: "", offset: 0, total: 0 },
  runTab: "output",
  runStep: null,
  runLogStep: null,
  runDetail: null,
  runSource: null,
  runAutoTimer: null,
  healthTimer: null,
  health: null,
  healthState: "idle",
  session: { authEnabled: false, actor: "local" },
  focusSearch: false,
  palette: null,
};

function draftKey(workflowName, stepName) {
  return `${workflowName}:${stepName}`;
}

export function getDraft(workflowName, stepName) {
  return state.drafts.get(draftKey(workflowName, stepName)) ?? null;
}

export function setDraft(workflowName, stepName, draft) {
  state.drafts.set(draftKey(workflowName, stepName), draft);
  state.dirty = state.drafts.size > 0;
}

export function deleteDraft(workflowName, stepName) {
  state.drafts.delete(draftKey(workflowName, stepName));
  state.dirty = state.drafts.size > 0;
}

export function clearDrafts(workflowName) {
  if (!workflowName) {
    state.drafts.clear();
  } else {
    const prefix = `${workflowName}:`;
    for (const key of [...state.drafts.keys()]) {
      if (key.startsWith(prefix)) state.drafts.delete(key);
    }
  }
  state.dirty = state.drafts.size > 0;
}

export function hasDraftsFor(workflowName) {
  if (!workflowName) return state.drafts.size > 0;
  const prefix = `${workflowName}:`;
  for (const key of state.drafts.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export async function api(path, method = "GET", body) {
  const url = new URL(path, location.origin);
  const init = {
    method: method || "GET",
    headers: { accept: "application/json" },
    credentials: "same-origin",
  };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error(t("errors.network"));
  }
  if (res.status === 401) {
    if (!location.pathname.startsWith("/login")) location.href = "/login";
    throw new Error(t("errors.unauthorized"));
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

export async function loadWorkflows() {
  const workflows = await api("/api/workflows");
  state.workflows = Array.isArray(workflows) ? workflows : [];
  return state.workflows;
}

export async function loadSession() {
  const data = await api("/api/session");
  state.session = {
    authEnabled: Boolean(data?.authEnabled),
    actor: typeof data?.actor === "string" ? data.actor : "local",
  };
  return state.session;
}

export async function refreshHealth() {
  const healthEl = document.getElementById("health");
  const healthDot = document.getElementById("health-dot");
  try {
    const res = await fetch("/api/health", { credentials: "same-origin" });
    if (!res.ok) throw new Error(String(res.status));
    const health = await res.json();
    state.health = health;
    state.healthState = "ok";
    healthDot?.classList.remove("bad");
    healthDot?.classList.add("online");
    if (healthEl) {
      const count = Number.isFinite(health.activeWorkflows)
        ? health.activeWorkflows
        : state.workflows.length;
      healthEl.textContent = t("common.onlineCount", { count });
    }
  } catch {
    state.health = null;
    state.healthState = "error";
    healthDot?.classList.remove("online");
    healthDot?.classList.add("bad");
    if (healthEl) healthEl.textContent = t("common.apiUnavailable");
  }
}

export async function logout() {
  try {
    await fetch("/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      redirect: "manual",
    });
  } catch {
    /* redirecting to /login regardless */
  }
  location.href = "/login";
}
