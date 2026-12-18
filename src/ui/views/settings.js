import { api, state } from "../lib/api.js";
import { envBadge, h, toast, topbarTitle, view } from "../lib/dom.js";

export async function renderSettings(changeEnvironment) {
  const [settings, envData] = await Promise.all([api("/api/settings"), api("/api/environments")]);
  topbarTitle("Settings", `Workspace · ${state.env}`);
  view.innerHTML = `
    <div class="section">
      <div class="card">
        <div class="card-head"><h2>Environments</h2><span class="spacer"></span><span class="meta-line">Development is editable · production is read-only</span></div>
        <div class="card-body grid-2">
          ${envData.environments
            .map(
              (env) => `<div class="card pad">
              <div style="display:flex;align-items:center;gap:8px">${envBadge(env.name)}<span class="spacer"></span>${env.name === state.env ? `<span class="badge green">current</span>` : `<button class="btn xs" data-switch-env="${env.name}">Switch</button>`}</div>
              <div class="grid-3" style="margin-top:12px">
                <div><div class="section-label">Workflows</div><div style="font-size:20px;font-weight:700">${env.workflows}</div></div>
                <div><div class="section-label">Runs</div><div style="font-size:20px;font-weight:700">${env.runs}</div></div>
                <div><div class="section-label">Stores</div><div style="font-size:20px;font-weight:700">${env.stores}</div></div>
              </div>
            </div>`
            )
            .join("")}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Error handling</h2><span class="spacer"></span><span class="meta-line">${h(state.env)}</span></div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:11px">
          <div class="field"><label>Failure webhook URL</label><input id="set-webhook" type="text" placeholder="https://example.com/flowkit-errors" value="${h(settings.error_webhook || "")}"></div>
          <div class="field-row">
            <div class="field"><label>Error event name</label><input id="set-event" type="text" placeholder="error" value="${h(settings.error_event || "")}"><div class="hint">Emitted to workflows with a matching event trigger.</div></div>
            <div class="field"><label>Alert after N failures</label><input id="set-alert" type="number" min="1" value="${h(settings.alert_after_failures || "1")}"><div class="hint">Consecutive failures before the webhook fires.</div></div>
          </div>
          <div><button class="btn primary" id="set-save" data-testid="save-settings">Save settings</button></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Retention</h2><span class="spacer"></span><span class="meta-line">database ${h((settings.dbSizeBytes / 1024 / 1024).toFixed(2))} MB</span></div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:11px">
          <div class="field-row">
            <div class="field"><label>Keep runs for (days)</label><input id="set-retention" type="number" min="0" value="${h(settings.retention_days)}"></div>
            <div class="field"><label>Max runs per workflow</label><input id="set-maxruns" type="number" min="1" value="${h(settings.max_runs_per_workflow)}"></div>
            <div class="field"><label>Max versions per workflow</label><input id="set-maxversions" type="number" min="1" value="${h(settings.max_versions_per_workflow)}"></div>
          </div>
          <div class="search-row">
            <button class="btn primary" id="set-retention-save">Save retention</button>
            <button class="btn" id="set-prune">Prune now</button>
            <span class="hint">Running and suspended runs are never removed. The deployed version is always kept.</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Runtime</h2></div>
        <div class="card-body" style="display:flex;gap:8px;flex-wrap:wrap">
          <a class="btn" href="/api/openapi.json" target="_blank">OpenAPI JSON</a>
          <a class="btn" href="/metrics" target="_blank">Metrics</a>
          <a class="btn" href="/api/backup?env=${encodeURIComponent(state.env)}">Download SQLite backup</a>
          <a class="btn" href="#/secrets">Secrets</a>
          <form method="post" action="/auth/logout" style="display:inline"><button class="btn" type="submit">Sign out</button></form>
        </div>
      </div>
      <div class="banner info">Two isolated SQLite files live under <code>.data/</code>: <code>development.db</code> and <code>production.db</code>. Deploy copies steps, triggers and settings from development to production and creates a version you can roll back to.</div>
    </div>`;
  document.getElementById("set-save").addEventListener("click", async () => {
    try {
      await api("/api/settings", "PUT", {
        error_webhook: document.getElementById("set-webhook").value.trim(),
        error_event: document.getElementById("set-event").value.trim(),
        alert_after_failures: Number(document.getElementById("set-alert").value),
      });
      toast("Settings saved");
    } catch (err) {
      toast(err.message, "err");
    }
  });
  document.getElementById("set-retention-save").addEventListener("click", async () => {
    try {
      await api("/api/settings", "PUT", {
        retention_days: Number(document.getElementById("set-retention").value),
        max_runs_per_workflow: Number(document.getElementById("set-maxruns").value),
        max_versions_per_workflow: Number(document.getElementById("set-maxversions").value),
      });
      toast("Retention saved");
      await renderSettings(changeEnvironment);
    } catch (err) {
      toast(err.message, "err");
    }
  });
  document.getElementById("set-prune").addEventListener("click", async () => {
    try {
      const result = await api("/api/maintenance/prune", "POST", {});
      const total = result.pruned.reduce((sum, entry) => sum + entry.runs, 0);
      toast(`Pruned ${total} run(s)`);
      await renderSettings(changeEnvironment);
    } catch (err) {
      toast(err.message, "err");
    }
  });
  view.querySelectorAll("[data-switch-env]").forEach((button) => {
    button.addEventListener("click", () => changeEnvironment(button.dataset.switchEnv));
  });
}
