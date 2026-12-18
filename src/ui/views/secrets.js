import { api } from "../lib/api.js";
import {
  confirmDialog,
  fmtTime,
  h,
  openDialog,
  t,
  toast,
  topbarTitle,
  view,
} from "../lib/dom.js";

export async function renderSecrets() {
  const secrets = await api("/api/secrets");
  const actions = topbarTitle(
    t("secrets.title"),
    `<a href="#/">${h(t("nav.workspace"))}</a><span class="sep">/</span><span>${h(t("secrets.title"))}</span>`
  );
  actions.innerHTML = `<button type="button" class="btn primary" id="secret-add" data-testid="add-secret">+ ${h(t("secrets.add"))}</button>`;

  view.innerHTML = `
    <div class="section">
      <div class="banner info">${h(t("secrets.banner"))}</div>
      <div class="card">
        <div class="table-wrap">
          <table class="rtable">
            <thead><tr>
              <th>${h(t("secrets.colName"))}</th>
              <th>${h(t("secrets.updated"))}</th>
              <th></th>
            </tr></thead>
            <tbody>${
              secrets.length
                ? secrets
                    .map(
                      (secret) => `<tr data-testid="secret-row" data-secret-name="${h(secret.name)}">
              <td data-label="${h(t("secrets.colName"))}"><span class="mono cell-main">${h(secret.name)}</span></td>
              <td data-label="${h(t("secrets.updated"))}">${h(fmtTime(secret.updatedAt))}</td>
              <td style="text-align:right;white-space:nowrap">
                <button type="button" class="btn xs" data-secret-edit="${h(secret.name)}">${h(t("secrets.replace"))}</button>
                <button type="button" class="btn xs danger" data-secret-delete="${h(secret.name)}">${h(t("common.delete"))}</button>
              </td>
            </tr>`
                    )
                    .join("")
                : `<tr><td colspan="3" class="empty">${h(t("secrets.empty"))}</td></tr>`
            }</tbody>
          </table>
        </div>
      </div>
    </div>`;

  document.getElementById("secret-add")?.addEventListener("click", () => void openSecretDialog(null));
  view.querySelectorAll("[data-secret-edit]").forEach((button) => {
    button.addEventListener("click", () => void openSecretDialog(button.dataset.secretEdit));
  });
  view.querySelectorAll("[data-secret-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      const name = button.dataset.secretDelete;
      const ok = await confirmDialog(
        t("secrets.deleteTitle"),
        t("secrets.deleteMessage", { name }),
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

async function openSecretDialog(name) {
  const result = await openDialog(
    name ? t("secrets.replaceTitle", { name }) : t("secrets.addTitle"),
    `<div class="field">
      <label for="secret-name">${h(t("secrets.name"))}</label>
      <input id="secret-name" data-testid="secret-name" value="${h(name || "")}" ${name ? "readonly" : ""} placeholder="${h(t("secrets.namePlaceholder"))}" autocomplete="off">
    </div>
    <div class="field">
      <label for="secret-value">${h(t("secrets.value"))}</label>
      <input id="secret-value" data-testid="secret-value" type="password" placeholder="${h(t("secrets.valuePlaceholder"))}" autocomplete="new-password">
    </div>
    <div class="hint">${h(t("secrets.hint"))}</div>`,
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
          if (!secretName || !value) throw new Error(t("secrets.required"));
          await api("/api/secrets", "PUT", { name: secretName, value });
        },
      },
    ]
  );
  if (result === "ok") {
    await renderSecrets();
    toast(t("secrets.saved"));
  }
}
