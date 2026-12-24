import { api, state } from "../lib/api.js";
import {
  confirmDialog,
  debounce,
  download,
  fmtTime,
  h,
  openDialog,
  parseJsonField,
  t,
  toast,
  topbar,
  topbarTitle,
  view,
} from "../lib/dom.js";

export async function renderStores() {
  const stores = await api("/api/data-stores");
  const actions = topbarTitle(
    t("stores.title"),
    `<a href="#/workflows">${h(t("nav.workspace"))}</a><span class="sep">/</span><span>${h(t("stores.title"))}</span>`
  );
  actions.innerHTML = `<button type="button" class="btn primary" id="store-new" data-testid="new-store">+ ${h(t("stores.new"))}</button>`;

  view.innerHTML = `
    <div class="card">
      <div class="table-wrap">
        <table class="rtable stores-table">
          <thead><tr>
            <th>${h(t("stores.colName"))}</th>
            <th>${h(t("stores.colRecords"))}</th>
            <th>${h(t("stores.colUpdated"))}</th>
            <th></th>
          </tr></thead>
          <tbody>${
            stores.length
              ? stores
                  .map(
                    (store) => `<tr class="clickable" data-store="${h(store.name)}" data-testid="store-row" data-store-name="${h(store.name)}">
              <td data-label="${h(t("stores.colName"))}"><span class="cell-main mono">${h(store.name)}</span></td>
              <td data-label="${h(t("stores.colRecords"))}">${h(store.count)}</td>
              <td data-label="${h(t("stores.colUpdated"))}">${h(fmtTime(store.updatedAt))}</td>
              <td style="text-align:right"><button type="button" class="btn xs" data-store-open="${h(store.name)}">${h(t("stores.open"))}</button></td>
            </tr>`
                  )
                  .join("")
              : `<tr><td colspan="4" class="empty">${h(t("stores.empty"))}</td></tr>`
          }</tbody>
        </table>
      </div>
    </div>`;

  document.getElementById("store-new")?.addEventListener("click", async () => {
    let name = "";
    const result = await openDialog(
      t("stores.newTitle"),
      `<div class="field"><label for="store-name">${h(t("stores.nameLabel"))}</label><input id="store-name" data-testid="new-store-name" placeholder="${h(t("stores.namePlaceholder"))}" autocomplete="off"></div>`,
      [
        { label: t("common.cancel"), value: "cancel" },
        {
          label: t("common.create"),
          value: "ok",
          variant: "primary",
          testid: "create-store-submit",
          onClick: async () => {
            const value = document.getElementById("store-name").value.trim();
            if (!value) throw new Error(t("errors.nameRequired"));
            await api("/api/data-stores", "POST", { name: value });
            name = value;
          },
        },
      ]
    );
    if (result === "ok" && name) {
      toast(t("stores.created"));
      location.hash = "#/stores/" + encodeURIComponent(name);
    }
  });

  view.querySelectorAll("[data-store]").forEach((row) => {
    row.addEventListener("click", (event) => {
      if (event.target.closest("button")) return;
      location.hash = "#/stores/" + encodeURIComponent(row.dataset.store);
    });
  });
  view.querySelectorAll("[data-store-open]").forEach((button) => {
    button.addEventListener("click", () => {
      location.hash = "#/stores/" + encodeURIComponent(button.dataset.storeOpen);
    });
  });
}

export async function renderStoreDetail(namespace) {
  state.store.namespace = namespace;
  state.store.q = "";
  state.store.offset = 0;
  topbar.innerHTML = `
    <div class="topbar-title">
      <div class="crumbs"><a href="#/stores">${h(t("stores.title"))}</a><span class="sep">/</span><span class="mono">${h(namespace)}</span></div>
      <h1 class="mono">${h(namespace)}</h1>
    </div>
    <div class="spacer"></div>
    <div class="toolbar">
      <button type="button" class="btn" id="store-rename">${h(t("stores.rename"))}</button>
      <button type="button" class="btn danger" id="store-delete">${h(t("stores.deleteTitle"))}</button>
    </div>`;

  view.innerHTML = `
    <div class="card">
      <div class="card-head">
        <input class="search" id="store-q" data-testid="store-search" type="search" placeholder="${h(t("stores.searchPlaceholder"))}">
        <button type="button" class="btn" id="store-export">${h(t("stores.exportJson"))}</button>
        <button type="button" class="btn" id="store-export-csv">${h(t("stores.exportCsv"))}</button>
        <button type="button" class="btn" id="store-import">${h(t("stores.import"))}</button>
        <span class="spacer"></span>
        <button type="button" class="btn primary" id="store-add" data-testid="add-record">+ ${h(t("stores.addRecord"))}</button>
        <input type="file" id="store-file" accept="application/json" hidden>
      </div>
      <div class="table-wrap" id="store-table"></div>
      <div class="pager" id="store-pager"></div>
    </div>`;

  await loadStoreEntries();

  document.getElementById("store-q")?.addEventListener(
    "input",
    debounce(() => {
      state.store.q = document.getElementById("store-q").value.trim();
      state.store.offset = 0;
      void loadStoreEntries();
    }, 250)
  );
  document.getElementById("store-add")?.addEventListener("click", () => void openKvEditor(namespace, null));
  document.getElementById("store-rename")?.addEventListener("click", async () => {
    let next = "";
    const result = await openDialog(
      t("stores.renameTitle"),
      `<div class="field"><label for="store-rename-name">${h(t("stores.newName"))}</label><input id="store-rename-name" value="${h(namespace)}"></div>`,
      [
        { label: t("common.cancel"), value: "cancel" },
        {
          label: t("stores.rename"),
          value: "ok",
          variant: "primary",
          onClick: async () => {
            const value = document.getElementById("store-rename-name").value.trim();
            if (!value) throw new Error(t("errors.nameRequired"));
            await api(`/api/data-stores/${encodeURIComponent(namespace)}/rename`, "POST", { name: value });
            next = value;
          },
        },
      ]
    );
    if (result === "ok" && next) {
      toast(t("stores.renamed"));
      location.hash = "#/stores/" + encodeURIComponent(next);
    }
  });

  document.getElementById("store-delete")?.addEventListener("click", async () => {
    const ok = await confirmDialog(
      t("stores.deleteTitle"),
      t("stores.deleteMessage", { name: namespace }),
      t("stores.deleteConfirm")
    );
    if (!ok) return;
    try {
      await api(`/api/data-stores/${encodeURIComponent(namespace)}`, "DELETE");
      toast(t("stores.deleted"));
      location.hash = "#/stores";
    } catch (err) {
      toast(err.message, "err");
    }
  });

  document.getElementById("store-export")?.addEventListener("click", async () => {
    try {
      const all = await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&limit=1000`);
      const object = {};
      for (const entry of all.entries) object[entry.key] = entry.value;
      download(`${namespace}.json`, JSON.stringify(object, null, 2), "application/json");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  document.getElementById("store-export-csv")?.addEventListener("click", async () => {
    try {
      const all = await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&limit=1000`);
      const escape = (value) => `"${String(value == null ? "" : value).replace(/"/g, '""')}"`;
      const lines = ["key,value,updatedAt"].concat(
        all.entries.map((entry) =>
          [escape(entry.key), escape(JSON.stringify(entry.value)), escape(entry.updatedAt)].join(",")
        )
      );
      download(`${namespace}.csv`, lines.join("\n"), "text/csv");
    } catch (err) {
      toast(err.message, "err");
    }
  });

  const fileInput = document.getElementById("store-file");
  document.getElementById("store-import")?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      const entries = JSON.parse(await file.text());
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
        throw new Error(t("stores.importInvalid"));
      }
      const result = await api("/api/kv/import", "POST", { namespace, entries });
      toast(t("stores.imported", { count: result.count ?? 0 }));
      await loadStoreEntries();
    } catch (err) {
      toast(err.message, "err");
    } finally {
      fileInput.value = "";
    }
  });
}

async function loadStoreEntries() {
  const namespace = state.store.namespace;
  const params = new URLSearchParams({
    namespace,
    limit: "100",
    offset: String(state.store.offset),
  });
  if (state.store.q) params.set("q", state.store.q);
  const data = await api(`/api/kv?${params.toString()}`);
  state.store.total = data.total;
  const table = document.getElementById("store-table");
  if (!table) return;
  const entries = data.entries || [];
  const rows = entries
    .map(
      (entry) => `<tr data-key="${h(entry.key)}">
      <td data-label="${h(t("stores.colKey"))}"><span class="mono cell-main">${h(entry.key)}</span></td>
      <td data-label="${h(t("stores.colValue"))}"><span class="kv-value">${h(JSON.stringify(entry.value))}</span></td>
      <td data-label="${h(t("stores.colUpdated"))}">${h(fmtTime(entry.updatedAt))}</td>
      <td data-label="${h(t("stores.colExpires"))}">${h(fmtRemaining(entry.expiresAt))}</td>
      <td style="text-align:right;white-space:nowrap">
        <button type="button" class="btn xs" data-kv-edit="${h(entry.key)}">${h(t("common.edit"))}</button>
        <button type="button" class="btn xs danger" data-kv-delete="${h(entry.key)}">${h(t("common.delete"))}</button>
      </td>
    </tr>`
    )
    .join("");
  table.innerHTML = `<table class="rtable">
    <thead><tr><th>${h(t("stores.colKey"))}</th><th>${h(t("stores.colValue"))}</th><th>${h(t("stores.colUpdated"))}</th><th>${h(t("stores.colExpires"))}</th><th></th></tr></thead>
    <tbody>${rows || `<tr><td colspan="5" class="empty">${h(t("stores.noRecords"))}</td></tr>`}</tbody>
  </table>`;

  const pager = document.getElementById("store-pager");
  if (pager) {
    pager.innerHTML = `
      <button type="button" class="btn sm" id="kv-prev" ${state.store.offset === 0 ? "disabled" : ""}>← ${h(t("stores.previous"))}</button>
      <button type="button" class="btn sm" id="kv-next" ${state.store.offset + entries.length >= (data.total ?? 0) ? "disabled" : ""}>${h(t("stores.next"))} →</button>
      <span class="spacer"></span>
      <span class="meta-line">${data.total ? h(t("stores.range", { from: state.store.offset + 1, to: state.store.offset + entries.length, total: data.total })) : "0"}</span>`;
    document.getElementById("kv-prev")?.addEventListener("click", () => {
      state.store.offset = Math.max(0, state.store.offset - 100);
      void loadStoreEntries();
    });
    document.getElementById("kv-next")?.addEventListener("click", () => {
      state.store.offset += 100;
      void loadStoreEntries();
    });
  }

  table.querySelectorAll("[data-kv-edit]").forEach((button) => {
    button.addEventListener("click", () => void openKvEditor(namespace, button.dataset.kvEdit));
  });
  table.querySelectorAll("[data-kv-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      const ok = await confirmDialog(
        t("stores.deleteRecordTitle"),
        t("stores.deleteRecordMessage", { key: button.dataset.kvDelete }),
        t("common.delete")
      );
      if (!ok) return;
      try {
        await api(
          `/api/kv?namespace=${encodeURIComponent(namespace)}&key=${encodeURIComponent(button.dataset.kvDelete)}`,
          "DELETE"
        );
        await loadStoreEntries();
        toast(t("stores.recordDeleted"));
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
}

function fmtRemaining(iso) {
  if (!iso) return t("stores.neverExpires");
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return t("stores.expired");
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) return `${Math.floor(totalSec / 60)}m`;
  if (totalSec < 86400) {
    return `${Math.floor(totalSec / 3600)}h ${Math.floor((totalSec % 3600) / 60)}m`;
  }
  return `${Math.floor(totalSec / 86400)}d ${Math.floor((totalSec % 86400) / 3600)}h`;
}

async function openKvEditor(namespace, key) {
  let current = "";
  let ttlSeconds = "";
  if (key != null) {
    try {
      const entry = await api(
        `/api/kv/entry?namespace=${encodeURIComponent(namespace)}&key=${encodeURIComponent(key)}`
      );
      current = JSON.stringify(entry.value, null, 2);
      if (entry.expiresAt) {
        const remaining = Math.ceil((new Date(entry.expiresAt).getTime() - Date.now()) / 1000);
        ttlSeconds = String(Math.max(1, remaining));
      }
    } catch {
      current = "";
    }
  }
  const result = await openDialog(
    key ? t("stores.editRecordTitle", { key }) : t("stores.addRecordTitle"),
    `<div class="field">
      <label for="kv-key">${h(t("stores.key"))}</label>
      <input id="kv-key" value="${h(key || "")}" ${key ? "readonly" : ""} placeholder="${h(t("stores.keyPlaceholder"))}">
    </div>
    <div class="field">
      <label for="kv-value">${h(t("stores.value"))}</label>
      <textarea id="kv-value" class="mono" rows="10" spellcheck="false">${h(current || "null")}</textarea>
    </div>
    <div class="field">
      <label for="kv-ttl">${h(t("stores.ttlLabel"))}</label>
      <input id="kv-ttl" data-testid="kv-ttl" type="number" min="0" step="1" value="${h(ttlSeconds)}" placeholder="${h(t("stores.ttlPlaceholder"))}">
      <div class="hint">${h(t("stores.ttlHint"))}</div>
    </div>
    <div class="hint">${h(t("stores.valueHint"))}</div>`,
    [
      { label: t("common.cancel"), value: "cancel" },
      {
        label: t("common.save"),
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const savedKey = document.getElementById("kv-key").value.trim();
          if (!savedKey) throw new Error(t("stores.keyRequired"));
          let value;
          try {
            value = parseJsonField(document.getElementById("kv-value").value || "null", t("stores.value"));
          } catch {
            throw new Error(t("stores.invalidValue"));
          }
          const ttlRaw = String(document.getElementById("kv-ttl").value || "").trim();
          let ttlMs = null;
          if (ttlRaw) {
            const seconds = Number(ttlRaw);
            if (!Number.isFinite(seconds) || seconds < 0) {
              throw new Error(t("common.invalidNumber"));
            }
            ttlMs = Math.round(seconds * 1000);
          }
          await api("/api/kv", "PUT", { namespace, key: savedKey, value, ttlMs });
        },
      },
    ]
  );
  if (result === "ok") {
    await loadStoreEntries();
    toast(t("stores.recordSaved"));
  }
}
