import type { Event, Workflow } from "../sdk/types.ts";
import type { RunResult } from "./runner.ts";
import type { Store } from "./store.ts";

function streakKey(workflow: string): string {
  return `_fail:${workflow}`;
}

function failureStreak(store: Store, workflow: string): number {
  const raw = store.getSetting(streakKey(workflow));
  const value = Number(raw ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function resetFailureStreak(store: Store, workflow: string): void {
  if (store.getSetting(streakKey(workflow)) !== undefined) {
    store.setSetting(streakKey(workflow), "0");
  }
}

function alertThreshold(store: Store): number {
  const value = Number(store.getSetting("alert_after_failures") ?? 1);
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

/**
 * Best-effort failure notification. The URL is stored in Settings; failures to
 * notify must never affect the run itself. Alerts are suppressed until
 * `alert_after_failures` consecutive failures (default 1).
 */
export async function notifyFailure(
  store: Store,
  workflow: Workflow,
  event: Event,
  result: RunResult
): Promise<void> {
  if (workflow.muteAlerts) return;
  const streak = failureStreak(store, workflow.name) + 1;
  store.setSetting(streakKey(workflow.name), String(streak));
  if (streak < alertThreshold(store)) return;

  const url = workflow.errorWebhook?.trim() || store.getSetting("error_webhook")?.trim();
  if (!url) return;
  const payload = {
    runId: result.id,
    workflow: workflow.name,
    status: result.status,
    error: result.error ?? null,
    streak,
    event,
    at: new Date().toISOString(),
  };
  const text = [
    `[flowkit] workflow "${workflow.name}" ${result.status}`,
    `run: ${result.id}`,
    `error: ${result.error ?? "none"}`,
    `streak: ${streak}`,
  ].join("\n");
  try {
    const formatted = formatWebhookPayload(url, text, payload);
    await fetch(formatted.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(formatted.body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    console.error(`[notify] ${workflow.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Send a clearly marked test alert to the configured webhook. Reuses the same
 * platform payload formatting as real failure alerts. Never throws.
 */
export async function sendTestWebhook(
  url: string
): Promise<{ ok: boolean; status: number; body: string }> {
  const target = url.trim();
  if (!/^https?:\/\//i.test(target)) {
    return { ok: false, status: 0, body: "webhook URL must start with http:// or https://" };
  }
  const at = new Date().toISOString();
  const text = `[flowkit] test alert\nsent at: ${at}`;
  const generic = { test: true, text: "[flowkit] test alert", at };
  const formatted = formatWebhookPayload(target, text, generic);
  try {
    const res = await fetch(formatted.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(formatted.body),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.text().catch(() => "")).slice(0, 300);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, body };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      body: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    };
  }
}

/**
 * Adapt the alert body to common chat webhooks based on the URL host.
 * Unknown URLs keep the generic flowkit JSON payload.
 */
export function formatWebhookPayload(
  url: string,
  text: string,
  generic: Record<string, unknown>
): { url: string; body: unknown } {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = "";
  }
  if (host === "discord.com" || host.endsWith(".discord.com") || host === "discordapp.com" || host.endsWith(".discordapp.com")) {
    return { url, body: { content: text.slice(0, 1900) } };
  }
  if (host === "hooks.slack.com" || host.endsWith(".slack.com")) {
    return { url, body: { text } };
  }
  if (host.includes("feishu.cn") || host.includes("larksuite.com")) {
    return { url, body: { msg_type: "text", content: { text } } };
  }
  if (host.includes("dingtalk.com")) {
    return { url, body: { msgtype: "text", text: { content: text } } };
  }
  if (host === "api.telegram.org" || host.endsWith(".telegram.org")) {
    return { url, body: { text, disable_web_page_preview: true } };
  }
  return { url, body: generic };
}
