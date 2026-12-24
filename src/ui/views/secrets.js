import { api, state } from "../lib/api.js";
import {
  confirmDialog,
  copyText,
  fmtTime,
  h,
  openDialog,
  t,
  toast,
  topbarTitle,
  view,
} from "../lib/dom.js";

function usageTagsHtml(key, usageMap) {
  const refs = Array.isArray(usageMap?.[key]) ? usageMap[key] : [];
  if (!refs.length) {
    return `<span class="secret-usage-none" data-testid="secret-usage-none">${h(t("secrets.usageUnused"))}</span>`;
  }
  const shown = refs.slice(0, 3);
  const rest = refs.length - shown.length;
  return `<span class="secret-usage-tags">${shown
    .map((ref) => {
      const label = ref.displayName || state.workflows?.find?.((wf) => wf.name === ref.workflow)?.displayName || ref.workflow;
      const stepTitle = `${t("secrets.usageTitle")}: ${(ref.steps || [])
        .map((step) => (step === "trigger" ? t("secrets.usageTrigger") : step))
        .join(", ")}`;
      return `<a class="badge blue secret-usage-link" data-testid="secret-usage-link" data-workflow="${h(ref.workflow)}" href="#/workflows/${encodeURIComponent(ref.workflow)}" title="${h(stepTitle)}">${h(label)}</a>`;
    })
    .join("")}${rest > 0 ? `<span class="secret-usage-more">${h(t("secrets.usageMore", { count: rest }))}</span>` : ""}</span>`;
}

export async function renderSecrets() {
  const [secrets, usageMap] = await Promise.all([
    api("/api/secrets"),
    api("/api/secrets/usage").catch(() => ({})),
  ]);
  if (!state.workflows?.length) {
    try {
      state.workflows = await api("/api/workflows");
    } catch {
      /* tags fall back to workflow ids */
    }
  }
  const actions = topbarTitle(
    t("secrets.title"),
    `<a href="#/workflows">${h(t("nav.workspace"))}</a><span class="sep">/</span><span>${h(t("secrets.title"))}</span>`
  );
  actions.innerHTML = `<button type="button" class="btn primary" id="secret-add" data-testid="add-secret">+ ${h(t("secrets.add"))}</button>`;

  view.innerHTML = `
    <div class="section">
      <div class="banner info">${h(t("secrets.banner"))}</div>
      <div class="card">
        <div class="table-wrap">
          <table class="rtable secrets-table">
            <thead><tr>
              <th>${h(t("secrets.colName"))}</th>
              <th>${h(t("secrets.colType"))}</th>
              <th>${h(t("secrets.colValue"))}</th>
              <th>${h(t("secrets.colUsage"))}</th>
              <th>${h(t("secrets.updated"))}</th>
              <th></th>
            </tr></thead>
            <tbody>${
              secrets.length
                ? secrets
                    .map((secret) => {
                      const isSecret = secret.isSecret !== false;
                      return `<tr data-testid="secret-row" data-secret-name="${h(secret.name)}" data-secret-mode="${isSecret ? "secret" : "env"}">
              <td data-label="${h(t("secrets.colName"))}"><span class="mono cell-main">${h(secret.name)}</span></td>
              <td data-label="${h(t("secrets.colType"))}"><span class="badge ${isSecret ? "purple" : "blue"}">${h(isSecret ? t("secrets.modeSecret") : t("secrets.modeEnv"))}</span></td>
              <td data-label="${h(t("secrets.colValue"))}">${
                isSecret
                  ? `<span class="muted-sm mono">•••••• ${h(t("secrets.hiddenValue"))}</span>`
                  : `<span class="mono cell-main" data-testid="secret-plain-value">${h(secret.value ?? "")}</span> <button type="button" class="btn xs" data-secret-copy="${h(secret.name)}" title="${h(t("common.copy"))}">⧉</button>`
              }              </td>
              <td data-label="${h(t("secrets.colUsage"))}">${usageTagsHtml(secret.name, usageMap)}</td>
              <td data-label="${h(t("secrets.updated"))}">${h(fmtTime(secret.updatedAt))}</td>
              <td style="text-align:right;white-space:nowrap">
                <button type="button" class="btn xs" data-secret-edit="${h(secret.name)}">${h(isSecret ? t("secrets.replace") : t("common.edit"))}</button>
                <button type="button" class="btn xs danger" data-secret-delete="${h(secret.name)}">${h(t("common.delete"))}</button>
              </td>
            </tr>`;
                    })
                    .join("")
                : `<tr><td colspan="6" class="empty">${h(t("secrets.empty"))}</td></tr>`
            }</tbody>
          </table>
        </div>
      </div>
    </div>`;

  document.getElementById("secret-add")?.addEventListener("click", () => void openSecretDialog(null));
  view.querySelectorAll("[data-secret-copy]").forEach((button) => {
    button.addEventListener("click", () => {
      const entry = secrets.find((s) => s.name === button.dataset.secretCopy);
      if (entry && entry.isSecret === false && typeof entry.value === "string") {
        copyText(entry.value, t("common.copied"));
      }
    });
  });
  view.querySelectorAll("[data-secret-edit]").forEach((button) => {
    button.addEventListener("click", () => {
      const entry = secrets.find((s) => s.name === button.dataset.secretEdit) || null;
      void openSecretDialog(entry);
    });
  });
  view.querySelectorAll("[data-secret-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      const name = button.dataset.secretDelete;
      const refs = Array.isArray(usageMap?.[name]) ? usageMap[name] : [];
      const message = refs.length
        ? t("secrets.deleteUsedMessage", {
            name,
            workflows: refs.map((ref) => ref.displayName || ref.workflow).join(", "),
          })
        : t("secrets.deleteMessage", { name });
      const ok = await confirmDialog(
        t("secrets.deleteTitle"),
        message,
        t("secrets.deleteConfirm")
      );
      if (!ok) return;
      try {
        await api(`/api/secrets/${encodeURIComponent(name)}`, "DELETE");
        await renderSecrets();
        toast(t("secrets.deleted"));
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
}

async function openSecretDialog(existing) {
  const name = existing?.name || null;
  const initialIsSecret = existing ? existing.isSecret !== false : true;
  const initialValue = existing && existing.isSecret === false ? existing.value || "" : "";
  const dialogPromise = openDialog(
    name ? t("secrets.replaceTitle", { name }) : t("secrets.addTitle"),
    `<div class="field">
      <label for="secret-name">${h(t("secrets.name"))}</label>
      <input id="secret-name" data-testid="secret-name" value="${h(name || "")}" ${name ? "readonly" : ""} placeholder="${h(t("secrets.namePlaceholder"))}" autocomplete="off">
    </div>
    <div class="field">
      <label for="secret-mode">${h(t("secrets.modeLabel"))}</label>
      <select id="secret-mode" data-testid="secret-mode">
        <option value="secret"${initialIsSecret ? " selected" : ""}>${h(t("secrets.modeSecret"))}</option>
        <option value="env"${!initialIsSecret ? " selected" : ""}>${h(t("secrets.modeEnv"))}</option>
      </select>
    </div>
    <div class="field">
      <label for="secret-value">${h(t("secrets.value"))}</label>
      <input id="secret-value" data-testid="secret-value" type="${initialIsSecret ? "password" : "text"}" value="${h(initialValue)}" placeholder="${h(t("secrets.valuePlaceholder"))}" autocomplete="new-password">
    </div>
    <div class="hint" id="secret-mode-hint">${h(initialIsSecret ? t("secrets.hint") : t("secrets.hintEnv"))}</div>`,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("common.save"),
        value: "ok",
        variant: "primary",
        testid: "save-secret",
        onClick: async () => {
          const secretName = document.getElementById("secret-name").value.trim();
          const value = document.getElementById("secret-value").value;
          const isSecret = document.getElementById("secret-mode").value !== "env";
          if (!secretName || !value) throw new Error(t("secrets.required"));
          await api("/api/secrets", "PUT", { name: secretName, value, isSecret });
        },
      },
    ]
  );
  const modeSelect = document.getElementById("secret-mode");
  const valueInput = document.getElementById("secret-value");
  const hintEl = document.getElementById("secret-mode-hint");
  modeSelect?.addEventListener("change", () => {
    const isSecret = modeSelect.value !== "env";
    if (valueInput) valueInput.type = isSecret ? "password" : "text";
    if (hintEl) hintEl.textContent = isSecret ? t("secrets.hint") : t("secrets.hintEnv");
  });
  const result = await dialogPromise;
  if (result === "ok") {
    await renderSecrets();
    toast(t("secrets.saved"));
  }
}
