import { api } from "../lib/api.js";
import {
  formatBytes,
  h,
  t,
  toast,
  topbarTitle,
  view,
} from "../lib/dom.js";

export async function renderSettings() {
  const [settings, health] = await Promise.all([
    api("/api/settings"),
    api("/api/health").catch(() => ({})),
  ]);
  const runtimes = health?.runtimes || {};
  const runtimeLabels = { node: "Node / Bun", python: "Python", bash: "Bash", go: "Go" };
  topbarTitle(
    t("settings.title"),
    `<a href="#/workflows">${h(t("settings.crumb"))}</a><span class="sep">/</span><span>${h(t("settings.title"))}</span>`
  );

  view.innerHTML = `
    <div class="settings-grid">
      <div class="card">
        <div class="card-head">
          <h2>${h(t("settings.errorHandling"))} · ${h(t("settings.retention"))}</h2>
        </div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:16px">
          <div class="section-label">${h(t("settings.errorHandling"))}</div>
          <div class="field">
            <label for="set-webhook">${h(t("settings.failureWebhook"))}</label>
            <div style="display:flex;gap:8px;align-items:center">
              <input id="set-webhook" data-testid="settings-error-webhook" type="url" placeholder="${h(t("settings.failureWebhookPlaceholder"))}" value="${h(settings.error_webhook || "")}" style="flex:1;min-width:0">
              <button type="button" class="btn" id="set-test-webhook" data-testid="settings-test-webhook">${h(t("settings.testWebhook"))}</button>
            </div>
            <div class="hint">${h(t("settings.failureWebhookPlatforms"))}</div>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="set-event">${h(t("settings.errorEvent"))}</label>
              <input id="set-event" data-testid="settings-error-event" type="text" placeholder="${h(t("settings.errorEventPlaceholder"))}" value="${h(settings.error_event || "")}">
              <div class="hint">${h(t("settings.errorEventHint"))}</div>
            </div>
            <div class="field">
              <label for="set-alert">${h(t("settings.alertAfter"))}</label>
              <input id="set-alert" data-testid="settings-alert-after" type="number" min="1" value="${h(settings.alert_after_failures || "1")}">
              <div class="hint">${h(t("settings.alertAfterHint"))}</div>
            </div>
          </div>

          <div class="divider"></div>
          <div class="section-label">${h(t("settings.retention"))}</div>
          <div class="field-row">
            <div class="field">
              <label for="set-retention">${h(t("settings.keepRunsDays"))}</label>
              <input id="set-retention" data-testid="settings-retention-days" type="number" min="0" value="${h(settings.retention_days ?? 30)}">
            </div>
            <div class="field">
              <label for="set-maxruns">${h(t("settings.maxRuns"))}</label>
              <input id="set-maxruns" data-testid="settings-max-runs" type="number" min="1" value="${h(settings.max_runs_per_workflow ?? 500)}">
            </div>
            <div class="field">
              <label for="set-maxversions">${h(t("settings.maxVersions"))}</label>
              <input id="set-maxversions" data-testid="settings-max-versions" type="number" min="1" value="${h(settings.max_versions_per_workflow ?? 50)}">
            </div>
          </div>
          <div class="hint">${h(t("settings.retentionHint"))}</div>

          <div class="search-row">
            <button type="button" class="btn primary" id="set-save" data-testid="save-settings">${h(t("settings.saveSettings"))}</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>${h(t("settings.databaseTitle"))}</h2></div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:14px">
          <div class="storage-card">
            <div class="storage-meter" aria-hidden="true">◈</div>
            <div style="min-width:0;flex:1">
              <div class="stat-label">${h(t("settings.dbSize"))}</div>
              <div class="db-size-value" data-testid="db-size" data-bytes="${h(settings.dbSizeBytes ?? 0)}">${h(formatBytes(settings.dbSizeBytes))}</div>
              <div class="hint">${h(t("settings.databaseDesc"))}</div>
            </div>
            <a class="btn primary" href="/api/backup" data-testid="download-backup" download="flowkit.db">${h(t("settings.downloadBackup"))}</a>
          </div>
          <div class="search-row">
            <button type="button" class="btn" id="set-prune" data-testid="prune-now">${h(t("settings.pruneNow"))}</button>
            <button type="button" class="btn" id="set-vacuum" data-testid="vacuum-now">${h(t("settings.vacuumNow"))}</button>
            <span class="hint">${h(t("settings.pruneHint"))}</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>${h(t("settings.runtime"))}</h2></div>
        <div class="card-body" style="display:flex;flex-direction:column;gap:12px">
          <div class="section-label">${h(t("settings.runtimes"))}</div>
          <div class="pill-row" data-testid="runtime-status">
            ${["node", "python", "bash", "go"]
              .map((key) => {
                const info = runtimes[key];
                const ok = info?.available === true;
                return `<span class="badge ${ok ? "green" : "gray"}" data-runtime="${h(key)}" data-available="${ok}" title="${h(info?.version || "")}">${h(runtimeLabels[key])} · ${h(
                  ok ? info?.version || t("common.online") : t("settings.runtimeMissing")
                )}</span>`;
              })
              .join("")}
          </div>
          <div class="hint">${h(t("settings.runtimesHint"))}</div>
          <div class="runtime-links">
            <a class="btn" href="/api/openapi.json" target="_blank" rel="noopener">${h(t("settings.openapi"))}</a>
            <a class="btn" href="/metrics" target="_blank" rel="noopener">${h(t("settings.metrics"))}</a>
            <a class="btn" href="#/secrets">${h(t("settings.secretsLink"))}</a>
          </div>
          <div class="banner info">${h(t("settings.singleDatabaseNote"))}</div>
        </div>
      </div>
    </div>`;

  document.getElementById("set-save")?.addEventListener("click", async () => {
    const button = document.getElementById("set-save");
    const alertAfter = Number(document.getElementById("set-alert").value);
    const retentionDays = Number(document.getElementById("set-retention").value);
    const maxRuns = Number(document.getElementById("set-maxruns").value);
    const maxVersions = Number(document.getElementById("set-maxversions").value);
    if (!Number.isInteger(alertAfter) || alertAfter < 1) {
      toast(t("common.invalidNumber"), "err");
      return;
    }
    if (
      !Number.isInteger(retentionDays) ||
      retentionDays < 0 ||
      !Number.isInteger(maxRuns) ||
      maxRuns < 1 ||
      !Number.isInteger(maxVersions) ||
      maxVersions < 1
    ) {
      toast(t("common.invalidNumber"), "err");
      return;
    }
    if (button) button.disabled = true;
    try {
      await api("/api/settings", "PUT", {
        error_webhook: document.getElementById("set-webhook").value.trim(),
        error_event: document.getElementById("set-event").value.trim(),
        alert_after_failures: alertAfter,
        retention_days: retentionDays,
        max_runs_per_workflow: maxRuns,
        max_versions_per_workflow: maxVersions,
      });
      toast(t("settings.saved"));
    } catch (err) {
      toast(err.message, "err");
    } finally {
      if (button) button.disabled = false;
    }
  });

  document.getElementById("set-test-webhook")?.addEventListener("click", async () => {
    const button = document.getElementById("set-test-webhook");
    const url = (document.getElementById("set-webhook")?.value || "").trim();
    if (!url) {
      toast(t("settings.testWebhookEmpty"), "err");
      return;
    }
    if (button) {
      button.disabled = true;
      button.textContent = t("settings.testWebhookSending");
    }
    try {
      const result = await api("/api/settings/test-webhook", "POST", { url });
      if (result?.ok) {
        toast(t("settings.testWebhookOk", { status: result.status }), "ok");
      } else {
        toast(
          t("settings.testWebhookFail", {
            status: result?.status ?? 0,
            error: result?.error || "",
          }),
          "err"
        );
      }
    } catch (err) {
      toast(t("settings.testWebhookFail", { status: 0, error: err.message }), "err");
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = t("settings.testWebhook");
      }
    }
  });

  document.getElementById("set-prune")?.addEventListener("click", async () => {
    const button = document.getElementById("set-prune");
    if (button) button.disabled = true;
    try {
      const result = await api("/api/maintenance/prune", "POST", {});
      const raw = result?.pruned;
      const summary = Array.isArray(raw)
        ? raw.reduce(
            (acc, entry) => ({
              runs: acc.runs + Number(entry.runs ?? 0),
              events: acc.events + Number(entry.events ?? 0),
              versions: acc.versions + Number(entry.versions ?? 0),
              idempotency: acc.idempotency + Number(entry.idempotency ?? 0),
              kv: acc.kv + Number(entry.kv ?? 0),
            }),
            { runs: 0, events: 0, versions: 0, idempotency: 0, kv: 0 }
          )
        : {
            runs: Number(raw?.runs ?? 0),
            events: Number(raw?.events ?? 0),
            versions: Number(raw?.versions ?? 0),
            idempotency: Number(raw?.idempotency ?? 0),
            kv: Number(raw?.kv ?? 0),
          };
      const changed = summary.runs + summary.events + summary.versions + summary.idempotency + summary.kv;
      toast(
        changed
          ? t("settings.pruned", {
              runs: summary.runs,
              events: summary.events,
              versions: summary.versions,
              idempotency: summary.idempotency,
              kv: summary.kv,
            })
          : t("settings.pruneNothing")
      );
      await renderSettings();
    } catch (err) {
      toast(err.message, "err");
      if (button) button.disabled = false;
    }
  });

  document.getElementById("set-vacuum")?.addEventListener("click", async () => {
    const button = document.getElementById("set-vacuum");
    if (button) {
      button.disabled = true;
      button.textContent = t("settings.vacuumRunning");
    }
    try {
      const result = await api("/api/maintenance/vacuum", "POST", {});
      toast(
        t("settings.vacuumDone", {
          before: formatBytes(result?.beforeBytes ?? 0),
          after: formatBytes(result?.afterBytes ?? 0),
        }),
        "ok"
      );
      await renderSettings();
    } catch (err) {
      toast(err.message, "err");
      if (button) {
        button.disabled = false;
        button.textContent = t("settings.vacuumNow");
      }
    }
  });
}
