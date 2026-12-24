import type { Runtime } from "./runtime.ts";
import { readSteps } from "./steps.ts";

export interface SecretUsage {
  workflow: string;
  displayName: string | null;
  steps: string[];
}

const SECRET_PATTERNS: RegExp[] = [
  /\{\{\s*secrets\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
  /\$\??\.secret\(\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]/g,
  /\bpd\.secret\(\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]/g,
  /\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bprocess\.env\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]/g,
  /\bos\.environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /\bos\.environ\.get\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\bos\.getenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
];

function keysIn(text: string): string[] {
  const found = new Set<string>();
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match) {
      if (match[1]) found.add(match[1]);
      match = pattern.exec(text);
    }
  }
  return [...found];
}

/**
 * Static scan of declarative workflows for secret references: step code,
 * step env values and webhook trigger secret names. Never reads secret values.
 */
export function collectSecretUsage(runtime: Runtime): Record<string, SecretUsage[]> {
  const usage: Record<string, SecretUsage[]> = {};
  for (const workflow of runtime.workflows) {
    if (!workflow.declarative) continue;
    const steps = readSteps(runtime.store, workflow.name);
    const byKey = new Map<string, Set<string>>();
    const add = (key: string, stepName: string): void => {
      let set = byKey.get(key);
      if (!set) {
        set = new Set<string>();
        byKey.set(key, set);
      }
      set.add(stepName);
    };
    for (const step of steps) {
      for (const key of keysIn(step.code ?? "")) add(key, step.name);
      for (const value of Object.values(step.env ?? {})) {
        for (const key of keysIn(String(value))) add(key, step.name);
      }
    }
    for (const trigger of workflow.triggers) {
      if (trigger.type === "webhook" && trigger.secret) add(trigger.secret, "trigger");
    }
    const displayName = workflow.displayName ?? null;
    for (const [key, stepSet] of byKey) {
      const list = usage[key] ?? [];
      list.push({ workflow: workflow.name, displayName, steps: [...stepSet] });
      usage[key] = list;
    }
  }
  for (const list of Object.values(usage)) {
    list.sort((a, b) => a.workflow.localeCompare(b.workflow));
  }
  return usage;
}
