import { api, state } from "../lib/api.js";
import {
  confirmDialog,
  debounce,
  download,
  fmtTime,
  h,
  openDialog,
  parseJsonField,
  toast,
  topbar,
  topbarTitle,
  view,
} from "../lib/dom.js";

export async function renderStores() {
  const stores = await api("/api/data-stores");
  const actions = topbarTitle("Data Stores", `Workspace · ${state.env}`);
  actions.innerHTML = `<button class="btn primary" id="store-new">+ New data store</button>`;
  view.innerHTML = `
    <div class="card">
      <div class="table-wrap"><table class="rtable">
        <thead><tr><th>Name</th><th>Records</th><th>Updated</th><th></th></tr></thead>
        <tbody>${stores.length ? stores
          .map(
            (store) => `<tr class="clickable" data-store="${h(store.name)}">
            <td data-label="Name"><span class="cell-main mono">${h(store.name)}</span></td>
            <td data-label="Records">${store.count}</td>
            <td data-label="Updated">${h(fmtTime(store.updatedAt))}</td>
            <td style="text-align:right"><button class="btn xs" data-store-open="${h(store.name)}">Open</button></td>
          </tr>`
          )
          .join("") : `<tr><td colspan="4" class="empty">No data stores. Create one, or let a workflow write with <code>$.store</code>.</td></tr>`}</tbody>
      </table></div>
    </div>`;
  document.getElementById("store-new").addEventListener("click", async () => {
    let name = "";
    const result = await openDialog(
      "New data store",
      `<div class="field"><label>Name</label><input id="store-name" placeholder="my-store"></div>`,
      [
        { label: "Cancel", value: "cancel" },
        {
          label: "Create",
          value: "ok",
          variant: "primary",
          onClick: async () => {
            name = document.getElementById("store-name").value.trim();
            await api("/api/data-stores", "POST", { name });
          },
        },
      ]
    );
    if (result === "ok" && name) location.hash = "#/stores/" + encodeURIComponent(name);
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
    <div style="min-width:0"><div class="crumbs"><a href="#/stores">Data Stores</a><span class="sep">/</span><span class="mono">${h(namespace)}</span></div><h1 class="mono">${h(namespace)}</h1></div>
    <div class="spacer"></div>
    <div class="toolbar">
      <button class="btn" id="store-rename">Rename</button>
      <button class="btn danger" id="store-delete">Delete store</button>
    </div>`;
  view.innerHTML = `
    <div class="card">
      <div class="card-head">
        <input class="search" id="store-q" type="search" placeholder="Search key or value">
        <button class="btn" id="store-export">Export JSON</button>
        <button class="btn" id="store-export-csv">Export CSV</button>
        <button class="btn" id="store-import">Import</button>
        <span class="spacer"></span>
        <button class="btn primary" id="store-add">+ Add record</button>
        <input type="file" id="store-file" accept="application/json" hidden>
      </div>
      <div class="table-wrap" id="store-table"></div>
      <div class="pager" id="store-pager"></div>
    </div>`;
  await loadStoreEntries();
  document.getElementById("store-q").addEventListener(
    "input",
    debounce(() => {
      state.store.q = document.getElementById("store-q").value.trim();
      state.store.offset = 0;
      loadStoreEntries();
    }, 250)
  );
  document.getElementById("store-add").addEventListener("click", () => openKvEditor(namespace, null));
  document.getElementById("store-rename").addEventListener("click", async () => {
    let next = "";
    const result = await openDialog(
      "Rename data store",
      `<div class="field"><label>New name</label><input id="store-rename-name" value="${h(namespace)}"></div>`,
      [
        { label: "Cancel", value: "cancel" },
        {
          label: "Rename",
          value: "ok",
          variant: "primary",
          onClick: async () => {
            next = document.getElementById("store-rename-name").value.trim();
            await api(`/api/data-stores/${encodeURIComponent(namespace)}/rename`, "POST", { name: next });
          },
        },
      ]
    );
    if (result === "ok" && next) location.hash = "#/stores/" + encodeURIComponent(next);
  });
  document.getElementById("store-delete").addEventListener("click", async () => {
    if (!(await confirmDialog("Delete data store", `Delete "${namespace}" and all of its records?`, "Delete"))) return;
    try {
      await api(`/api/data-stores/${encodeURIComponent(namespace)}`, "DELETE");
      toast("Data store deleted");
      location.hash = "#/stores";
    } catch (err) {
      toast(err.message, "err");
    }
  });
  document.getElementById("store-export").addEventListener("click", async () => {
    const all = await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&limit=1000`);
    const object = {};
    for (const entry of all.entries) object[entry.key] = entry.value;
    download(`${namespace}.json`, JSON.stringify(object, null, 2), "application/json");
  });
  document.getElementById("store-export-csv").addEventListener("click", async () => {
    const all = await api(`/api/kv?namespace=${encodeURIComponent(namespace)}&limit=1000`);
    const escape = (value) => `"${String(value == null ? "" : value).replace(/"/g, '""')}"`;
    const lines = ["key,value,updatedAt"].concat(
      all.entries.map((entry) => [escape(entry.key), escape(JSON.stringify(entry.value)), escape(entry.updatedAt)].join(","))
    );
    download(`${namespace}.csv`, lines.join("\n"), "text/csv");
  });
  const fileInput = document.getElementById("store-file");
  document.getElementById("store-import").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      const entries = JSON.parse(await file.text());
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
        throw new Error("JSON must be an object of key → value");
      }
      const result = await api("/api/kv/import", "POST", { namespace, entries });
      toast(`Imported ${result.count} records`);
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
  const rows = data.entries
    .map(
      (entry) => `<tr data-key="${h(entry.key)}">
      <td data-label="Key"><span class="mono cell-main">${h(entry.key)}</span></td>
      <td data-label="Value"><span class="kv-value">${h(JSON.stringify(entry.value))}</span></td>
      <td data-label="Updated">${h(fmtTime(entry.updatedAt))}</td>
      <td style="text-align:right;white-space:nowrap">
        <button class="btn xs" data-kv-edit="${h(entry.key)}">Edit</button>
        <button class="btn xs danger" data-kv-delete="${h(entry.key)}">Delete</button>
      </td>
    </tr>`
    )
    .join("");
  table.innerHTML = `<table class="rtable"><thead><tr><th>Key</th><th>Value</th><th>Updated</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="4" class="empty">No records.</td></tr>`}</tbody></table>`;
  const pager = document.getElementById("store-pager");
  if (pager) {
    pager.innerHTML = `<button class="btn sm" id="kv-prev" ${state.store.offset === 0 ? "disabled" : ""}>← Previous</button>
      <button class="btn sm" id="kv-next" ${state.store.offset + data.entries.length >= data.total ? "disabled" : ""}>Next →</button>
      <span class="spacer"></span><span class="meta-line">${data.total ? `${state.store.offset + 1}–${state.store.offset + data.entries.length} of ${data.total}` : "0"}</span>`;
    document.getElementById("kv-prev").addEventListener("click", () => {
      state.store.offset = Math.max(0, state.store.offset - 100);
      loadStoreEntries();
    });
    document.getElementById("kv-next").addEventListener("click", () => {
      state.store.offset += 100;
      loadStoreEntries();
    });
  }
  table.querySelectorAll("[data-kv-edit]").forEach((button) => {
    button.addEventListener("click", () => openKvEditor(namespace, button.dataset.kvEdit));
  });
  table.querySelectorAll("[data-kv-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!(await confirmDialog("Delete record", `Delete ${button.dataset.kvDelete}?`, "Delete"))) return;
      try {
        await api(
          `/api/kv?namespace=${encodeURIComponent(namespace)}&key=${encodeURIComponent(button.dataset.kvDelete)}`,
          "DELETE"
        );
        await loadStoreEntries();
        toast("Record deleted");
      } catch (err) {
        toast(err.message, "err");
      }
    });
  });
}

async function openKvEditor(namespace, key) {
  let current = "";
  if (key != null) {
    try {
      const entry = await api(
        `/api/kv/entry?namespace=${encodeURIComponent(namespace)}&key=${encodeURIComponent(key)}`
      );
      current = JSON.stringify(entry.value, null, 2);
    } catch {
      current = "";
    }
  }
  const result = await openDialog(
    key ? `Edit ${key}` : "Add record",
    `<div class="field"><label>Key</label><input id="kv-key" value="${h(key || "")}" ${key ? "readonly" : ""} placeholder="key"></div>
     <div class="field"><label>Value (JSON)</label><textarea id="kv-value" class="mono" rows="10">${h(current || "null")}</textarea></div>
     <div class="hint">Values are stored as JSON. Strings need quotes: <code>"hello"</code>.</div>`,
    [
      { label: "Cancel", value: "cancel" },
      {
        label: "Save",
        value: "ok",
        variant: "primary",
        onClick: async () => {
          const savedKey = document.getElementById("kv-key").value.trim();
          if (!savedKey) throw new Error("key is required");
          const value = parseJsonField(document.getElementById("kv-value").value || "null", "value");
          await api("/api/kv", "PUT", { namespace, key: savedKey, value });
        },
      },
    ]
  );
  if (result === "ok") {
    await loadStoreEntries();
    toast("Record saved");
  }
}
