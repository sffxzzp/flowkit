import type { Trigger } from "../sdk/types.ts";

const RESERVED_PREFIXES = ["/api", "/ui", "/auth", "/login", "/metrics"] as const;

export function isReservedPath(path: string): boolean {
  const clean = path.trim();
  return (
    clean === "/" ||
    RESERVED_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(`${prefix}/`))
  );
}

/** Validate and normalize a webhook path, rejecting system/admin routes. */
export function validateWebhookPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error("webhook path must not be empty or contain whitespace, '?' or '#'");
  }
  if (trimmed.includes("..") || trimmed.includes("//")) {
    throw new Error("webhook path must not contain '..' or '//'");
  }
  const base = trimmed.startsWith("/") ? trimmed : `/hooks/${trimmed}`;
  if (isReservedPath(base)) {
    throw new Error(`webhook path "${base}" conflicts with a reserved server route`);
  }
  return trimmed;
}

/** The un-prefixed path a webhook trigger declares. */
export function webhookBase(trigger: Trigger): string | null {
  if (trigger.type !== "webhook") return null;
  const base = trigger.path.startsWith("/") ? trigger.path : `/hooks/${trigger.path}`;
  return isReservedPath(base) ? null : base;
}

/** The public URL path for a webhook trigger. */
export function webhookPath(trigger: Trigger): string | null {
  return webhookBase(trigger);
}

function renameWebhookPath(path: string, oldName: string, newName: string): string {
  const absolute = path.startsWith("/");
  const normalized = absolute ? path : `/hooks/${path}`;
  const oldPrefix = `/hooks/${oldName}`;
  if (normalized !== oldPrefix && !normalized.startsWith(`${oldPrefix}/`)) return path;
  const renamed = `/hooks/${newName}${normalized.slice(oldPrefix.length)}`;
  return absolute ? renamed : renamed.slice("/hooks/".length);
}

/** Rewrite the default webhook paths (`/hooks/<old>` and its subpaths) for a workflow rename. */
export function renameWorkflowWebhookTriggers(
  triggers: Trigger[],
  oldName: string,
  newName: string
): Trigger[] {
  return triggers.map((trigger) => {
    if (!trigger || typeof trigger !== "object" || trigger.type !== "webhook") return trigger;
    if (typeof trigger.path !== "string") return trigger;
    const nextPath = renameWebhookPath(trigger.path, oldName, newName);
    return nextPath === trigger.path ? trigger : { ...trigger, path: nextPath };
  });
}
