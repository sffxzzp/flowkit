export const view = document.getElementById("view");
export const topbar = document.getElementById("topbar");
const toastBox = document.getElementById("toast");
export const dlg = document.getElementById("dlg");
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

export function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function fmtDuration(ms) {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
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
  return `<span class="badge ${STATUS_CLASS[status] || "gray"}"><span class="dot"></span>${h(status)}</span>`;
}

export function envBadge(env) {
  return `<span class="badge ${env === "production" ? "prod" : "dev"}">${h(env)}</span>`;
}

export function langShort(language, kind) {
  if (kind === "delay") return "WAIT";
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
      return "JS";
  }
}

export function langClass(language, kind) {
  if (kind === "delay") return "delay";
  const l = String(language || "").toLowerCase();
  if (l === "python" || l === "py") return "python";
  if (l === "bash" || l === "sh" || l === "shell") return "bash";
  if (l === "go" || l === "golang") return "go";
  return "node";
}

export function triggerSummary(trigger) {
  switch (trigger.type) {
    case "manual":
      return "Manual" + (trigger.name ? ` · ${trigger.name}` : "");
    case "webhook":
      return `HTTP ${trigger.method || "ANY"} ${trigger.path}`;
    case "cron":
      return `Cron ${trigger.schedule}${trigger.timezone ? ` · ${trigger.timezone}` : ""}`;
    case "poll":
      return `Poll ${trigger.method || "GET"} ${trigger.url} · ${trigger.interval}s`;
    case "event":
      return `Event ${trigger.name}`;
    default:
      return trigger.type;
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
  return `<span class="badge ${cls}">${h(triggerSummary(trigger))}</span>`;
}

export function lineCount(code) {
  return Math.max(1, String(code || "").split("\n").length);
}

export function gutterFor(code) {
  return Array.from({ length: lineCount(code) }, (_, i) => i + 1).join("\n");
}

export function toast(message, kind) {
  const el = document.createElement("div");
  el.className = "toast" + (kind === "err" ? " err" : "");
  el.textContent = message;
  toastBox.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

export function openDialog(title, body, buttons, opts) {
  dlgTitle.textContent = title;
  dlgBody.innerHTML = body;
  dlgFoot.innerHTML = "";
  dlg.className = opts && opts.wide ? "wide" : "";
  const list = buttons || [{ label: "Close", value: "close" }];
  for (const spec of list) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn " + (spec.variant || "");
    button.textContent = spec.label;
    button.onclick = async () => {
      if (!spec.onClick) {
        dlg.close(spec.value || "close");
        return;
      }
      try {
        const result = await spec.onClick();
        if (result !== false) dlg.close(spec.value || "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    };
    dlgFoot.appendChild(button);
  }
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise((resolve) => {
    const done = () => {
      dlg.removeEventListener("close", done);
      resolve(dlg.returnValue);
    };
    dlg.addEventListener("close", done);
  });
}

export async function confirmDialog(title, message, label) {
  const result = await openDialog(title, `<p style="margin:0">${h(message)}</p>`, [
    { label: "Cancel", value: "cancel" },
    { label: label || "Confirm", value: "ok", variant: "danger" },
  ]);
  return result === "ok";
}

export function parseJsonField(value, label) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

export function copyText(text) {
  navigator.clipboard
    .writeText(text)
    .then(() => toast("Copied"))
    .catch(() => toast("Copy failed", "err"));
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
  const section = hash.split("/")[1] || "workflows";
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.nav === section);
  });
}

export function topbarTitle(title, crumbs) {
  topbar.innerHTML = `<div style="min-width:0"><div class="crumbs">${crumbs || ""}</div><h1>${h(title)}</h1></div><div class="spacer"></div><div class="toolbar" id="top-actions"></div>`;
  return document.getElementById("top-actions");
}

export function renderError(err) {
  topbar.innerHTML = `<h1>Error</h1>`;
  view.innerHTML = `<div class="card pad"><div class="banner err"><strong>${h(err.message || err)}</strong></div><div style="margin-top:12px"><a class="btn" href="#/">Back to workflows</a></div></div>`;
  console.error(err);
}

export function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
