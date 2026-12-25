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
  /\b(?:process|Bun)\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\b(?:process|Bun)\.env\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]/g,
  /\b(?:os\.)?environ\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g,
  /\b(?:os\.)?environ\.(?:get|pop|setdefault)\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /\b(?:os\.)?getenv\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g,
  /["']([A-Za-z_][A-Za-z0-9_]*)["']\s+in\s+(?:os\.)?environ\b/g,
  /\bos\.(?:Getenv|LookupEnv)\(\s*["`]([A-Za-z_][A-Za-z0-9_]*)["`]/g,
];

const DESTRUCTURE_ENV = /\{\s*([^}]+)\s*\}\s*=\s*(?:process|Bun)\.env\b/g;
const BASH_VAR = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\b/g;

function keysIn(text: string, language?: string): string[] {
  const found = new Set<string>();
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match) {
      if (match[1]) found.add(match[1]);
      match = pattern.exec(text);
    }
  }
  DESTRUCTURE_ENV.lastIndex = 0;
  let destructMatch = DESTRUCTURE_ENV.exec(text);
  while (destructMatch) {
    for (const part of destructMatch[1].split(",")) {
      const key = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(part)?.[1];
      if (key) found.add(key);
    }
    destructMatch = DESTRUCTURE_ENV.exec(text);
  }
  if (language === "bash") {
    BASH_VAR.lastIndex = 0;
    let bashMatch = BASH_VAR.exec(text);
    while (bashMatch) {
      if (bashMatch[1] && bashMatch[1] !== "PIPEDREAM_STEPS" && bashMatch[1] !== "PIPEDREAM_EXPORTS") {
        found.add(bashMatch[1]);
      }
      bashMatch = BASH_VAR.exec(text);
    }
  }
  return [...found];
}

/**
 * Static scan of declarative workflows for secret references: step code,
 * step conditions, step env values and webhook trigger secret names.
 * Never reads secret values.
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
      for (const key of keysIn(step.code ?? "", step.language)) add(key, step.name);
      if (step.condition) {
        for (const key of keysIn(step.condition)) add(key, step.name);
      }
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
