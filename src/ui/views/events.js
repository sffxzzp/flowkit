import { api, state } from "../lib/api.js";
import { fmtTime, h, openDialog, shortId, toast, topbarTitle, view } from "../lib/dom.js";

export async function renderEvents() {
  if (state.workflows.length === 0) state.workflows = await api("/api/workflows");
  const actions = topbarTitle("Event History", `Workspace · ${state.env}`);
  actions.innerHTML = `<button class="btn" id="events-refresh">Refresh</button>`;
  const params = new URLSearchParams({ limit: "50", offset: String(state.events.offset) });
  if (state.events.workflow) params.set("workflow", state.events.workflow);
  if (state.events.trigger) params.set("trigger", state.events.trigger);
  const data = await api(`/api/events?${params.toString()}`);
  const rows = data.events
    .map(
      (event) => `<tr class="clickable" data-event="${h(event.id)}">
      <td data-label="Time">${h(fmtTime(event.at))}</td>
      <td data-label="Workflow">${h(event.workflow)}</td>
      <td data-label="Trigger"><span class="badge gray">${h(event.trigger)}</span>${event.name ? ` ${h(event.name)}` : ""}</td>
      <td data-label="Method">${h(event.method || "—")}</td>
      <td data-label="Run">${event.runId ? `<a class="mono" href="#/runs/${encodeURIComponent(event.runId)}">${h(shortId(event.runId))}</a>` : `<span class="muted">dropped</span>`}</td>
    </tr>`
    )
    .join("");
  view.innerHTML = `
    <div class="card">
      <div class="card-head">
        <select id="events-workflow"><option value="">All workflows</option>${state.workflows
          .map((wf) => `<option value="${h(wf.name)}"${state.events.workflow === wf.name ? " selected" : ""}>${h(wf.name)}</option>`)
          .join("")}</select>
        <select id="events-trigger"><option value="">All triggers</option>${["manual", "webhook", "cron", "poll", "event"]
          .map((t) => `<option value="${t}"${state.events.trigger === t ? " selected" : ""}>${t}</option>`)
          .join("")}</select>
        <span class="spacer"></span>
        <span class="meta-line">${data.total} events</span>
      </div>
      <div class="table-wrap"><table class="rtable">
        <thead><tr><th>Time</th><th>Workflow</th><th>Trigger</th><th>Method</th><th>Run</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5" class="empty">No events yet.</td></tr>`}</tbody>
      </table></div>
      <div class="pager">
        <button class="btn sm" id="events-prev" ${state.events.offset === 0 ? "disabled" : ""}>← Newer</button>
        <button class="btn sm" id="events-next" ${state.events.offset + data.events.length >= data.total ? "disabled" : ""}>Older →</button>
        <span class="spacer"></span><span class="meta-line">${data.total ? `${state.events.offset + 1}–${state.events.offset + data.events.length} of ${data.total}` : "0"}</span>
      </div>
    </div>`;
  const rerender = () => {
    state.events.workflow = document.getElementById("events-workflow").value;
    state.events.trigger = document.getElementById("events-trigger").value;
    state.events.offset = 0;
    renderEvents();
  };
  document.getElementById("events-workflow").addEventListener("change", rerender);
  document.getElementById("events-trigger").addEventListener("change", rerender);
  document.getElementById("events-refresh").addEventListener("click", () => renderEvents());
  document.getElementById("events-prev").addEventListener("click", () => {
    state.events.offset = Math.max(0, state.events.offset - 50);
    renderEvents();
  });
  document.getElementById("events-next").addEventListener("click", () => {
    state.events.offset += 50;
    renderEvents();
  });
  view.querySelectorAll("[data-event]").forEach((row) => {
    row.addEventListener("click", () => openEvent(row.dataset.event));
  });
}

async function openEvent(id) {
  try {
    const event = await api(`/api/events/${encodeURIComponent(id)}`);
    await openDialog(
      `Event ${event.id}`,
      `<dl class="dl">
        <dt>Workflow</dt><dd>${h(event.workflow)}</dd>
        <dt>Trigger</dt><dd>${h(event.trigger)}${event.name ? ` · ${h(event.name)}` : ""}</dd>
        <dt>Time</dt><dd>${h(fmtTime(event.at))}</dd>
        <dt>Method</dt><dd>${h(event.method || "—")}</dd>
        <dt>Run</dt><dd>${event.runId ? `<a class="mono" href="#/runs/${encodeURIComponent(event.runId)}">${h(event.runId)}</a>` : "dropped"}</dd>
      </dl>
      <div class="section-label">Headers</div><pre class="json">${h(JSON.stringify(event.headers, null, 2))}</pre>
      <div class="section-label">Query</div><pre class="json">${h(JSON.stringify(event.query, null, 2))}</pre>
      <div class="section-label">Payload</div><pre class="json">${h(JSON.stringify(event.payload, null, 2))}</pre>`,
      [
        { label: "Close", value: "close" },
        {
          label: "Replay",
          value: "replay",
          variant: "primary",
          onClick: async () => {
            const queued = await api(`/api/events/${encodeURIComponent(event.id)}/replay`, "POST", {});
            toast("Replay started");
            setTimeout(() => {
              location.hash = "#/runs/" + encodeURIComponent(queued.runId);
            }, 250);
          },
        },
      ],
      { wide: true }
    );
  } catch (err) {
    toast(err.message, "err");
  }
}
