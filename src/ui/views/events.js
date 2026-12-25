import { api, state } from "../lib/api.js";
import {
  confirmDialog,
  copyText,
  fmtTime,
  h,
  openDialog,
  shortId,
  t,
  toast,
  topbarTitle,
  view,
  workflowDisplayName,
  workflowLabelHtml,
} from "../lib/dom.js";

const TRIGGERS = ["manual", "webhook", "cron", "poll", "event"];

function triggerLabel(type) {
  const key = `triggers.${type}`;
  const label = t(key);
  return label === key ? String(type) : label;
}

export async function renderEvents() {
  const [workflows, data] = await Promise.all([
    api("/api/workflows").catch(() => state.workflows || []),
    api(`/api/events?${eventsQuery().toString()}`),
  ]);
  state.workflows = Array.isArray(workflows) ? workflows : [];

  const actions = topbarTitle(
    t("runs.title"),
    `<a href="#/workflows">${h(t("nav.workspace"))}</a><span class="sep">/</span><span>${h(t("runs.title"))}</span>`
  );
  actions.innerHTML = `<button type="button" class="btn" id="events-refresh" data-testid="events-refresh">${h(t("events.refresh"))}</button>`;

  const events = data.events || [];
  const rows = events
    .map(
      (event) => `<tr class="clickable" data-event="${h(event.id)}" data-testid="event-row">
      <td data-label="${h(t("events.colTime"))}">${h(fmtTime(event.at))}</td>
      <td data-label="${h(t("events.colWorkflow"))}"><a class="workflow-link" href="#/workflows/${encodeURIComponent(event.workflow)}">${workflowLabelHtml(event.workflow)}</a>${
        workflowDisplayName(event.workflow) !== event.workflow
          ? `<div class="cell-sub" data-testid="event-workflow-id">${h(event.workflow)}</div>`
          : ""
      }</td>
      <td data-label="${h(t("events.colTrigger"))}"><span class="badge purple">${h(triggerLabel(event.trigger))}</span>${event.name ? ` <span class="tag">${h(event.name)}</span>` : ""}</td>
      <td data-label="${h(t("events.colMethod"))}">${h(event.method || "—")}</td>
      <td data-label="${h(t("events.colRun"))}">${event.runId ? `<a class="mono" href="#/runs/${encodeURIComponent(event.runId)}">${h(shortId(event.runId))}</a>` : `<span class="badge gray">${h(t("events.dropped"))}</span>`}</td>
      <td class="actions-cell" style="text-align:right;white-space:nowrap">
        <button type="button" class="btn xs ghost danger" data-delete-event="${h(event.id)}" data-testid="delete-event">${h(t("common.delete"))}</button>
      </td>
    </tr>`
    )
    .join("");

  view.innerHTML = `
    <div class="section">
      <div class="view-tabs" role="tablist">
        <a class="filter-pill" href="#/runs" role="tab" aria-selected="false" data-testid="runs-tab-runs">${h(t("runs.tabRuns"))}</a>
        <a class="filter-pill active" href="#/events" role="tab" aria-selected="true" data-testid="runs-tab-events">${h(t("runs.tabEvents"))}</a>
      </div>
      <div class="card">
        <div class="card-head">
          <select id="events-workflow" data-testid="events-workflow-filter" aria-label="${h(t("events.colWorkflow"))}">
            <option value="">${h(t("events.allWorkflows"))}</option>
            ${state.workflows
              .map(
                (wf) =>
                  `<option value="${h(wf.name)}" title="${h(wf.name)}"${state.events.workflow === wf.name ? " selected" : ""}>${h(workflowDisplayName(wf.name))}</option>`
              )
              .join("")}
          </select>
          <select id="events-trigger" data-testid="events-trigger-filter" aria-label="${h(t("events.colTrigger"))}">
            <option value="">${h(t("events.allTriggers"))}</option>
            ${TRIGGERS.map(
              (type) =>
                `<option value="${type}"${state.events.trigger === type ? " selected" : ""}>${h(triggerLabel(type))}</option>`
            ).join("")}
          </select>
          <span class="spacer"></span>
          <span class="meta-line">${h(t("events.total", { count: data.total ?? 0 }))}</span>
        </div>
        <div class="table-wrap">
          <table class="rtable events-table">
            <thead><tr>
              <th>${h(t("events.colTime"))}</th>
              <th>${h(t("events.colWorkflow"))}</th>
              <th>${h(t("events.colTrigger"))}</th>
              <th>${h(t("events.colMethod"))}</th>
              <th>${h(t("events.colRun"))}</th>
              <th></th>
            </tr></thead>
            <tbody>${rows || `<tr><td colspan="6" class="empty">${h(t("events.empty"))}</td></tr>`}</tbody>
          </table>
        </div>
        <div class="pager">
          <button type="button" class="btn sm" id="events-prev" ${state.events.offset === 0 ? "disabled" : ""}>← ${h(t("events.newer"))}</button>
          <button type="button" class="btn sm" id="events-next" ${state.events.offset + events.length >= (data.total ?? 0) ? "disabled" : ""}>${h(t("events.older"))} →</button>
          <span class="spacer"></span>
          <span class="meta-line">${data.total ? h(t("events.range", { from: state.events.offset + 1, to: state.events.offset + events.length, total: data.total })) : "0"}</span>
        </div>
      </div>
    </div>`;

  const rerender = () => {
    state.events.workflow = document.getElementById("events-workflow").value;
    state.events.trigger = document.getElementById("events-trigger").value;
    state.events.offset = 0;
    void renderEvents();
  };
  document.getElementById("events-workflow")?.addEventListener("change", rerender);
  document.getElementById("events-trigger")?.addEventListener("change", rerender);
  document.getElementById("events-refresh")?.addEventListener("click", () => void renderEvents());
  document.getElementById("events-prev")?.addEventListener("click", () => {
    state.events.offset = Math.max(0, state.events.offset - 50);
    void renderEvents();
  });
  document.getElementById("events-next")?.addEventListener("click", () => {
    state.events.offset += 50;
    void renderEvents();
  });
  view.querySelectorAll("[data-event]").forEach((row) => {
    row.addEventListener("click", (event) => {
      if (event.target.closest("a, button")) return;
      void openEvent(row.dataset.event);
    });
  });
  view.querySelectorAll("[data-delete-event]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      const id = button.dataset.deleteEvent;
      if (!id) return;
      const ok = await confirmDialog(
        t("events.deleteTitle"),
        t("events.deleteMessage", { id: shortId(id) }),
        t("common.delete")
      );
      if (!ok) return;
      button.disabled = true;
      try {
        await api(`/api/events/${encodeURIComponent(id)}`, "DELETE");
        toast(t("events.deleted"));
        await renderEvents();
      } catch (err) {
        toast(err.message, "err");
        button.disabled = false;
      }
    });
  });
}

function eventsQuery() {
  const params = new URLSearchParams({ limit: "50", offset: String(state.events.offset) });
  if (state.events.workflow) params.set("workflow", state.events.workflow);
  if (state.events.trigger) params.set("trigger", state.events.trigger);
  return params;
}

async function openEvent(id) {
  try {
    const event = await api(`/api/events/${encodeURIComponent(id)}`);
    const payloadText = JSON.stringify(event.payload ?? null, null, 2);
    const workflowLabel = workflowDisplayName(event.workflow);
    const showWorkflowId = workflowLabel !== event.workflow;
    const result = await openDialog(
      t("events.detailTitle", { id: event.id }),
      `<dl class="dl">
        <dt>${h(t("events.workflow"))}</dt><dd><a class="workflow-link" href="#/workflows/${encodeURIComponent(event.workflow)}" data-testid="event-detail-workflow" title="${h(event.workflow)}">${h(workflowLabel)}</a>${showWorkflowId ? ` <span class="mono-sm" data-testid="event-detail-workflow-id" title="${h(event.workflow)}">${h(event.workflow)}</span>` : ""}</dd>
        <dt>${h(t("events.trigger"))}</dt><dd>${h(triggerLabel(event.trigger))}${event.name ? ` · <span class="tag">${h(event.name)}</span>` : ""}</dd>
        <dt>${h(t("events.time"))}</dt><dd>${h(fmtTime(event.at))}</dd>
        <dt>${h(t("events.method"))}</dt><dd>${h(event.method || "—")}</dd>
        <dt>${h(t("events.run"))}</dt><dd>${event.runId ? `<a class="mono" href="#/runs/${encodeURIComponent(event.runId)}">${h(event.runId)}</a>` : h(t("events.dropped"))}</dd>
      </dl>
      <div>
        <div class="section-label" style="margin-bottom:5px">${h(t("events.headers"))}</div>
        <pre class="json">${h(JSON.stringify(event.headers ?? {}, null, 2))}</pre>
      </div>
      <div>
        <div class="section-label" style="margin-bottom:5px">${h(t("events.query"))}</div>
        <pre class="json">${h(JSON.stringify(event.query ?? {}, null, 2))}</pre>
      </div>
      <div>
        <div class="section-label" style="margin-bottom:5px">${h(t("events.payload"))}</div>
        <pre class="json" data-testid="event-payload">${h(payloadText)}</pre>
      </div>`,
      [
        { label: t("common.close"), value: "close" },
        {
          label: t("common.delete"),
          value: "delete",
          variant: "danger",
          testid: "delete-event-detail",
          onClick: async () => {
            await api(`/api/events/${encodeURIComponent(event.id)}`, "DELETE");
            toast(t("events.deleted"));
          },
        },
        {
          label: t("events.copyPayload"),
          value: "copy",
          testid: "copy-event-payload",
          onClick: () => {
            copyText(payloadText, t("events.copiedPayload"));
            return false;
          },
        },
        {
          label: t("events.replay"),
          value: "replay",
          variant: "primary",
          testid: "replay-event",
          onClick: async () => {
            const queued = await api(`/api/events/${encodeURIComponent(event.id)}/replay`, "POST", {});
            toast(t("events.replayed"));
            const runId = queued?.runId ?? queued?.run_id;
            if (runId) {
              setTimeout(() => {
                location.hash = "#/runs/" + encodeURIComponent(runId);
              }, 180);
            }
          },
        },
      ],
      { wide: true, testid: "event-detail-dialog" }
    );
    if (result === "delete") await renderEvents();
  } catch (err) {
    toast(err.message, "err");
  }
}
