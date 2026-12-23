import type { Event } from "../sdk/types.ts";

export interface HttpStepInput {
  name: string;
  rawConfig: string;
  event: Event;
  steps: Record<string, unknown>;
  secretLookup: (key: string) => string;
  log: (level: "info" | "warn" | "error", message: string) => void;
  signal?: AbortSignal;
  /** Explicit step timeout. When unset, the remaining workflow budget is used. */
  timeoutMs?: number;
  /** Workflow deadline as epoch milliseconds. */
  deadline: number;
}

interface HttpStepConfig {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: string;
  failOnError?: boolean;
}

/**
 * Run one HTTP Request step: JSON config parsing, placeholder interpolation
 * (`{{steps.*}}`, `{{trigger.*}}`, `{{secrets.*}}`), query encoding, timeout
 * control, logging and `failOnError`.
 */
export async function executeHttpStep<T = Record<string, unknown>>(
  input: HttpStepInput
): Promise<T> {
  const { name, event, steps, secretLookup, signal } = input;
  let parsed: HttpStepConfig;
  try {
    parsed = JSON.parse(input.rawConfig || "{}") as HttpStepConfig;
  } catch {
    throw new Error(`http step "${name}" has invalid JSON config`);
  }
  const lookupPath = (path: string): unknown => {
    const parts = path.split(".").filter(Boolean);
    const root = parts.shift();
    if (root === "secrets") {
      const key = parts.join(".");
      return key ? secretLookup(key) : "";
    }
    let cur: unknown =
      root === "trigger"
        ? { event }
        : root === "steps"
          ? { trigger: { event }, ...steps }
          : undefined;
    for (const part of parts) {
      if (
        cur &&
        typeof cur === "object" &&
        Object.prototype.hasOwnProperty.call(cur, part)
      ) {
        cur = (cur as Record<string, unknown>)[part];
      } else {
        return "";
      }
    }
    return cur ?? "";
  };
  const isInsideJsonString = (text: string, index: number): boolean => {
    let inString = false;
    for (let i = 0; i < index; i++) {
      const ch = text[i];
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inString = !inString;
      }
    }
    return inString;
  };
  const escapeJsonContent = (value: string): string => JSON.stringify(value).slice(1, -1);
  const interpolate = (value: string): string =>
    value.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, expr: string, offset: number) => {
      const resolved = lookupPath(expr);
      const text =
        typeof resolved === "object" && resolved !== null
          ? JSON.stringify(resolved)
          : String(resolved ?? "");
      return isInsideJsonString(value, offset) ? escapeJsonContent(text) : text;
    });

  const method = String(parsed.method || "GET").trim().toUpperCase();
  let url = interpolate(String(parsed.url || "").trim());
  if (!url) throw new Error(`http step "${name}" requires a URL`);
  if (parsed.query && typeof parsed.query === "object" && !Array.isArray(parsed.query)) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(parsed.query)) {
      if (v === undefined || v === null) continue;
      params.append(k, interpolate(String(v)));
    }
    const queryString = params.toString();
    if (queryString) url += (url.includes("?") ? "&" : "?") + queryString;
  }

  const headers: Record<string, string> = {};
  if (parsed.headers && typeof parsed.headers === "object") {
    for (const [k, v] of Object.entries(parsed.headers)) {
      if (k.trim()) headers[k.trim()] = interpolate(String(v ?? ""));
    }
  }
  const hasBody =
    method !== "GET" && method !== "HEAD" && typeof parsed.body === "string" && parsed.body.length > 0;
  const body = hasBody ? interpolate(parsed.body!) : undefined;
  if (hasBody && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }

  input.log("info", `HTTP ${method} ${url}`);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timeoutMs = input.timeoutMs ?? Math.max(1000, input.deadline - Date.now());
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal,
    });
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    let data: unknown = text;
    if (contentType.includes("json") && text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    const resHeaders: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      resHeaders[key] = value;
    });
    input.log(res.ok ? "info" : "error", `HTTP ${res.status} ${res.statusText}`);
    if (!res.ok && parsed.failOnError !== false) {
      throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 300)}`);
    }
    return {
      status: res.status,
      ok: res.ok,
      headers: resHeaders,
      data,
    } as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
