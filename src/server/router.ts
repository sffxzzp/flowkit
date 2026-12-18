import type { IncomingMessage, ServerResponse } from "node:http";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface RouteMatch<Ctx> {
  handler: (ctx: Ctx, params: string[]) => Promise<void> | void;
  params: string[];
}

interface RouteDef<Ctx> {
  method: string;
  pattern: RegExp;
  openApiPath: string;
  handler: (ctx: Ctx, params: string[]) => Promise<void> | void;
}

export class Router<Ctx> {
  private readonly routes: RouteDef<Ctx>[] = [];

  private add(
    method: string,
    openApiPath: string,
    pattern: string | RegExp,
    handler: (ctx: Ctx, params: string[]) => Promise<void> | void
  ): void {
    const regex =
      pattern instanceof RegExp
        ? pattern
        : new RegExp(`^${pattern.replace(/:([a-zA-Z0-9_]+)/g, "([^/]+)")}$`);
    this.routes.push({ method: method.toUpperCase(), pattern: regex, openApiPath, handler });
  }

  get(
    openApiPath: string,
    pattern: string | RegExp,
    handler: (ctx: Ctx, params: string[]) => Promise<void> | void
  ): void {
    this.add("GET", openApiPath, pattern, handler);
  }

  post(
    openApiPath: string,
    pattern: string | RegExp,
    handler: (ctx: Ctx, params: string[]) => Promise<void> | void
  ): void {
    this.add("POST", openApiPath, pattern, handler);
  }

  put(
    openApiPath: string,
    pattern: string | RegExp,
    handler: (ctx: Ctx, params: string[]) => Promise<void> | void
  ): void {
    this.add("PUT", openApiPath, pattern, handler);
  }

  patch(
    openApiPath: string,
    pattern: string | RegExp,
    handler: (ctx: Ctx, params: string[]) => Promise<void> | void
  ): void {
    this.add("PATCH", openApiPath, pattern, handler);
  }

  delete(
    openApiPath: string,
    pattern: string | RegExp,
    handler: (ctx: Ctx, params: string[]) => Promise<void> | void
  ): void {
    this.add("DELETE", openApiPath, pattern, handler);
  }

  match(method: string, path: string): RouteMatch<Ctx> | undefined {
    const upper = method.toUpperCase();
    for (const route of this.routes) {
      if (route.method !== upper) continue;
      const m = route.pattern.exec(path);
      if (m) {
        return { handler: route.handler, params: m.slice(1).map(decodeSegment) };
      }
    }
    return undefined;
  }

  openApiPaths(): Record<string, string[]> {
    const map: Record<string, string[]> = {};
    for (const route of this.routes) {
      const list = map[route.openApiPath] ?? [];
      const m = route.method.toLowerCase();
      if (!list.includes(m)) list.push(m);
      map[route.openApiPath] = list;
    }
    return map;
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        reject(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req);
  if (!raw.trim()) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseBody(raw: string, contentType: string | undefined): unknown {
  if (!raw) return null;
  if (contentType && contentType.includes("json")) {
    try {
      return JSON.parse(raw);
    } catch {
      return { raw, parseError: "invalid json" };
    }
  }
  return raw;
}

export function parseMaybe(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function flattenHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  return headers;
}

export function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
  });
  res.end(html);
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>
): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body ?? null));
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function idempotencyKey(
  headers: IncomingMessage["headers"],
  body: Record<string, unknown> | null
): string | undefined {
  const header = headers["idempotency-key"] ?? headers["x-idempotency-key"];
  const raw =
    typeof header === "string"
      ? header
      : Array.isArray(header)
        ? header[0]
        : typeof body?.idempotencyKey === "string"
          ? body.idempotencyKey
          : undefined;
  const key = raw?.trim();
  if (!key) return undefined;
  if (key.length > 200) return undefined;
  return key;
}
