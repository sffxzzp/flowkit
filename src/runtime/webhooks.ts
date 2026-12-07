import type { Trigger } from "../sdk/types.ts";
import type { EnvName } from "./environments.ts";

/** The un-prefixed path a webhook trigger declares. */
export function webhookBase(trigger: Trigger): string | null {
  if (trigger.type !== "webhook") return null;
  return trigger.path.startsWith("/") ? trigger.path : `/hooks/${trigger.path}`;
}

/** The environment-specific URL path for a webhook trigger. */
export function webhookPath(trigger: Trigger, env: EnvName): string | null {
  const base = webhookBase(trigger);
  if (!base) return null;
  if (base.startsWith("/hooks/")) return base.replace(/^\/hooks/, `/hooks/${env}`);
  if (base === "/hooks") return `/hooks/${env}`;
  return `/hooks/${env}${base}`;
}
