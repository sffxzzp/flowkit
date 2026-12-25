import { state } from "./api.js";
import { fmtTime, statusLabel, t } from "./i18n.js";

export { t, fmtTime, statusLabel };

export const view = document.getElementById("view");
export const topbar = document.getElementById("topbar");
const toastBox = document.getElementById("toast");
const dlg = document.getElementById("dlg");
const dlgTitle = document.getElementById("dlg-title");
const dlgBody = document.getElementById("dlg-body");
const dlgFoot = document.getElementById("dlg-foot");

export function h(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

export function workflowDisplayName(id) {
  const name = String(id ?? "");
  const workflow = (state.workflows || []).find((candidate) => candidate?.name === name);
  const display = workflow?.displayName;
  return typeof display === "string" && display.trim() ? display : name;
}

export function workflowLabelHtml(id) {
  const raw = String(id ?? "");
  const label = workflowDisplayName(raw);
  const title = label !== raw ? ` title="${h(raw)}"` : "";
  return `<span class="workflow-label"${title}>${h(label)}</span>`;
}

export function fmtDuration(ms) {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return t("settings.dbSizeUnknown");
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

export function shortId(id) {
  return String(id || "").replace(/^run_/, "").slice(0, 10);
}

const STATUS_CLASS = {
  succeeded: "green",
  failed: "red",
  running: "blue",
  exited: "gray",
  timed_out: "amber",
  cancelled: "gray",
  suspended: "purple",
  queued: "blue",
  skipped: "gray",
};

export function statusBadge(status) {
  const cls = STATUS_CLASS[status] || "gray";
  const runningClass = status === "running" ? " running" : "";
  return `<span class="badge ${cls}${runningClass}" data-status="${h(status)}"><span class="dot"></span>${h(statusLabel(status))}</span>`;
}

export function langShort(language, kind) {
  if (kind === "delay") return "WAIT";
  if (kind === "http") return "HTTP";
  if (kind === "filter") return "FILTER";
  switch (String(language || "").toLowerCase()) {
    case "python":
    case "py":
      return "PY";
    case "bash":
    case "sh":
    case "shell":
      return "SH";
    case "go":
    case "golang":
      return "GO";
    default:
      return "TS";
  }
}

export function langClass(language, kind) {
  if (kind === "delay") return "delay";
  if (kind === "http") return "http";
  if (kind === "filter") return "filter";
  const l = String(language || "").toLowerCase();
  if (l === "python" || l === "py") return "python";
  if (l === "bash" || l === "sh" || l === "shell") return "bash";
  if (l === "go" || l === "golang") return "go";
  return "node";
}

export function triggerSummary(trigger) {
  switch (trigger?.type) {
    case "manual":
      return t("triggers.summary.manual", { name: trigger.name ? ` · ${trigger.name}` : "" });
    case "webhook":
      return t("triggers.summary.webhook", {
        method: trigger.method || "ANY",
        path: trigger.path,
      });
    case "cron":
      return t("triggers.summary.cron", {
        schedule: trigger.schedule,
        timezone: trigger.timezone ? ` · ${trigger.timezone}` : "",
      });
    case "poll":
      return t("triggers.summary.poll", {
        method: trigger.method || "GET",
        url: trigger.url,
        interval: trigger.interval,
      });
    case "event":
      return t("triggers.summary.event", { name: trigger.name });
    default:
      return String(trigger?.type || "");
  }
}

export function triggerBadge(trigger) {
  const cls =
    trigger.type === "cron"
      ? "blue"
      : trigger.type === "webhook"
        ? "purple"
        : trigger.type === "poll"
          ? "amber"
          : "gray";
  return `<span class="badge ${cls}" data-trigger-type="${h(trigger.type)}">${h(triggerSummary(trigger))}</span>`;
}

export function toast(message, kind) {
  if (!toastBox) return;
  const isError = kind === "err" || kind === "error";
  const isSuccess = kind === "ok" || kind === "success";
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " err" : isSuccess ? " ok" : "");
  el.setAttribute("role", "status");
  el.textContent = message;
  toastBox.appendChild(el);
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 220);
  }, 4200);
}

export function openDialog(title, body, buttons, opts = {}) {
  if (!dlg) return Promise.resolve("");
  dlgTitle.textContent = title;
  dlgBody.innerHTML = body;
  dlgFoot.innerHTML = "";
  dlg.className = opts.wide ? "wide" : "";
  if (opts.testid) dlg.setAttribute("data-testid", opts.testid);
  else dlg.removeAttribute("data-testid");
  const list = buttons || [{ label: t("common.close"), value: "close" }];
  for (const spec of list) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn " + (spec.variant || "");
    if (spec.testid) button.setAttribute("data-testid", spec.testid);
    if (spec.id) button.id = spec.id;
    button.textContent = spec.label || spec.text || t("common.close");
    button.onclick = async () => {
      if (!spec.onClick) {
        dlg.close(spec.value || "close");
        return;
      }
      try {
        button.disabled = true;
        const result = await spec.onClick();
        if (result !== false) dlg.close(spec.value || "ok");
      } catch (err) {
        toast(err?.message || String(err), "err");
      } finally {
        button.disabled = false;
      }
    };
    dlgFoot.appendChild(button);
  }
  if (!dlg.open) {
    dlg.returnValue = "";
    dlg.showModal();
  }
  queueMicrotask(() => {
    const target = dlgBody.querySelector("input:not([type=hidden]):not([disabled]), textarea, select");
    if (target) target.focus();
  });
  return new Promise((resolve) => {
    const done = () => {
      dlg.removeEventListener("close", done);
      dlg.removeEventListener("cancel", done);
      const value = dlg.returnValue;
      if (!dlg.open) {
        dlgBody.innerHTML = "";
        dlgFoot.innerHTML = "";
      }
      resolve(value);
    };
    dlg.addEventListener("close", done);
  });
}

export async function confirmDialog(title, message, label, opts = {}) {
  const cancelLabel = opts.cancelLabel || t("common.cancel");
  const confirmLabel = label || opts.confirmLabel || t("common.confirm");
  const result = await openDialog(
    title,
    `<p class="dialog-message">${h(message)}</p>`,
    [
      { label: cancelLabel, value: "cancel" },
      { label: confirmLabel, value: "ok", variant: opts.variant || "danger" },
    ],
    { testid: "confirm-dialog" }
  );
  return result === "ok";
}

export function parseJsonField(value, label) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(t("errors.invalidJson", { field: label }));
  }
}

export function copyText(text, successMessage) {
  const done = () => toast(successMessage || t("common.copied"));
  const fail = () => toast(t("common.copyFailed"), "err");
  if (!navigator.clipboard?.writeText) {
    fail();
    return;
  }
  navigator.clipboard.writeText(text).then(done).catch(fail);
}

export function download(filename, text, type) {
  const blob = new Blob([text], { type: type || "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function setNav(hash) {
  const segment = String(hash || "").replace(/^#/, "").split("?")[0].split("/").filter(Boolean)[0] || "dashboard";
  const section = segment === "" ? "dashboard" : segment === "events" ? "runs" : segment;
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.nav === section);
  });
}

export function topbarTitle(title, crumbs = "") {
  topbar.innerHTML = `<div class="topbar-title"><div class="crumbs">${crumbs || ""}</div><h1>${h(title)}</h1></div><div class="spacer"></div><div class="toolbar" id="top-actions"></div>`;
  return document.getElementById("top-actions");
}

export function renderError(err) {
  const message = err?.message || String(err || t("errors.generic"));
  topbar.innerHTML = `<div class="topbar-title"><div class="crumbs"><a href="#/workflows">${h(t("nav.workspace"))}</a></div><h1>${h(t("common.error"))}</h1></div>`;
  view.innerHTML = `<div class="card pad"><div class="banner err"><strong>${h(message)}</strong></div><div style="margin-top:12px"><a class="btn" href="#/workflows">${h(t("empty.backToWorkflows"))}</a></div></div>`;
  console.error(err);
}

export function debounce(fn, ms) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}
