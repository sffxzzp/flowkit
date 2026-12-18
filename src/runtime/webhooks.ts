import type { Trigger } from "../sdk/types.ts";
import type { EnvName } from "./environments.ts";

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

/** The environment-specific URL path for a webhook trigger. */
export function webhookPath(trigger: Trigger, env: EnvName): string | null {
  const base = webhookBase(trigger);
  if (!base) return null;
  if (base.startsWith("/hooks/")) return base.replace(/^\/hooks/, `/hooks/${env}`);
  if (base === "/hooks") return `/hooks/${env}`;
  return `/hooks/${env}${base}`;
}
