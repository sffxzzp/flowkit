import { api, state } from "../lib/api.js";
import { confirmDialog, fmtTime, h, openDialog, toast, topbarTitle, view } from "../lib/dom.js";

export async function renderSecrets() {
  const secrets = await api("/api/secrets");
  const actions = topbarTitle("Secrets", `Workspace · ${state.env}`);
  actions.innerHTML = `<button class="btn primary" id="secret-add" data-testid="add-secret">+ Add secret</button>`;
  view.innerHTML = `
    <div class="banner info" style="margin-bottom:12px">Secrets are scoped to <strong>${h(state.env)}</strong> and available to code as <code>$.secret("NAME")</code> or <code>process.env.NAME</code>. Values are never returned to the browser.</div>
    <div class="card">
      <div class="table-wrap"><table class="rtable">
        <thead><tr><th>Name</th><th>Updated</th><th></th></tr></thead>
        <tbody>${secrets.length ? secrets
          .map(
            (secret) => `<tr>
            <td data-label="Name"><span class="mono cell-main">${h(secret.name)}</span></td>
            <td data-label="Updated">${h(fmtTime(secret.updatedAt))}</td>
            <td style="text-align:right;white-space:nowrap">
              <button class="btn xs" data-secret-edit="${h(secret.name)}">Replace</button>
              <button class="btn xs danger" data-secret-delete="${h(secret.name)}">Delete</button>
            </td>
          </tr>`
          )
          .join("") : `<tr><td colspan="3" class="empty">No secrets in ${h(state.env)}. Use <code>.env</code> for boot-time values too.</td></tr>`}</tbody>
      </table></div>
    </div>`;
  document.getElementById("secret-add").addEventListener("click", () => openSecretDialog(null));
  view.querySelectorAll("[data-secret-edit]").forEach((button) => {
    button.addEventListener("click", () => openSecretDialog(button.dataset.secretEdit));
  });
  view.querySelectorAll("[data-secret-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!(await confirmDialog("Delete secret", `Delete ${button.dataset.secretDelete}?`, "Delete"))) return;
      try {
        await api(`/api/secrets/${encodeURIComponent(button.dataset.secretDelete)}`, "DELETE");
        await renderSecrets();
        toast("Secret deleted");
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
}

async function openSecretDialog(name) {
  const result = await openDialog(
    name ? `Replace ${name}` : "Add secret",
    `<div class="field"><label>Name</label><input id="secret-name" value="${h(name || "")}" ${name ? "readonly" : ""} placeholder="API_TOKEN"></div>
     <div class="field"><label>Value</label><input id="secret-value" type="password" placeholder="paste value"></div>
     <div class="hint">The value is written to the ${h(state.env)} database and never displayed again.</div>`,
    [
      { label: "Cancel", value: "cancel" },
      {
        label: "Save",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const secretName = document.getElementById("secret-name").value.trim();
          const value = document.getElementById("secret-value").value;
          if (!secretName || !value) throw new Error("name and value are required");
          await api("/api/secrets", "PUT", { name: secretName, value });
        },
      },
    ]
  );
  if (result === "ok") {
    await renderSecrets();
    toast("Secret saved");
  }
}
