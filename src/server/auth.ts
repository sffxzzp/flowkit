import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** Cookie that carries a verified builder session (HMAC-derived, never raw token). */
export const SESSION_COOKIE = "flowkit_token";

export interface AuthConfig {
  /** When absent, the server stays open (local development mode). */
  token?: string;
  /** Recorded on deploys and exposed to the UI. */
  actor: string;
}

/** Read the optional shared token from the environment. */
export function authFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const token = env.FLOWKIT_TOKEN?.trim();
  return {
    token: token || undefined,
    actor: env.FLOWKIT_ACTOR?.trim() || "local",
  };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Derive a deterministic HMAC session value from the configured admin token. */
export function sessionToken(token: string): string {
  return createHmac("sha256", token).update("flowkit-session-v1").digest("hex");
}

/** Constant-time comparison that does not reveal the expected token length. */
export function tokensMatch(provided: string | undefined, expected: string | undefined): boolean {
  if (!expected) return true;
  if (!provided) return false;
  return timingSafeEqual(digest(provided), digest(expected));
}

export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== "string") return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim();
}

function headerToken(req: IncomingMessage): string | undefined {
  const value = req.headers["x-flowkit-token"];
  return typeof value === "string" ? value.trim() : undefined;
}

export function tokenFromRequest(req: IncomingMessage): string | undefined {
  return bearer(req) ?? headerToken(req);
}

export function isAuthorized(req: IncomingMessage, expected: string | undefined): boolean {
  if (!expected) return true;
  const direct = tokenFromRequest(req);
  if (direct && tokensMatch(direct, expected)) return true;
  const cookie = cookieValue(req.headers.cookie, SESSION_COOKIE);
  return Boolean(cookie && tokensMatch(cookie, sessionToken(expected)));
}

/**
 * Mutating requests authenticated by a cookie must come from this origin.
 * Bearer tokens are not sent by browsers, so they are exempt.
 */
export function isSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return true;
  const host = req.headers.host;
  if (typeof host !== "string" || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function isCookieAuth(req: IncomingMessage, expected: string | undefined): boolean {
  if (!expected) return false;
  const direct = tokenFromRequest(req);
  if (direct && tokensMatch(direct, expected)) return false;
  const cookie = cookieValue(req.headers.cookie, SESSION_COOKIE);
  return Boolean(cookie && tokensMatch(cookie, sessionToken(expected)));
}

export function sessionCookie(token: string, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(sessionToken(token))}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=86400",
  ];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearedCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export function isSecureRequest(req: IncomingMessage): boolean {
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = typeof forwarded === "string" ? forwarded.split(",")[0].trim().toLowerCase() : "";
  if (proto === "https") return true;
  return "encrypted" in req.socket && Boolean(req.socket.encrypted);
}

/**
 * Verify a webhook HMAC. Accepts `sha256=<hex>` in x-flowkit-signature or
 * x-hub-signature-256, and also a bare hex digest.
 */
export function verifyWebhookSignature(
  secret: string,
  raw: string,
  signature: string | undefined
): boolean {
  if (!signature) return false;
  const provided = signature.trim().replace(/^sha256=/i, "");
  if (!/^[a-f0-9]{64}$/i.test(provided)) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  const actual = Buffer.from(provided, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch] ?? ch));
}

export function loginPage(error?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>flowkit · sign in</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 ui-sans-serif, system-ui, sans-serif; background: #0f1115; color: #e6e8ee; }
    form { width: min(360px, calc(100vw - 32px)); padding: 28px; border: 1px solid #2a2f3a; border-radius: 14px; background: #161a21; }
    h1 { margin: 0 0 4px; font-size: 20px; }
    p { margin: 0 0 18px; color: #9aa3b2; font-size: 13px; }
    label { display: block; font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: #9aa3b2; margin-bottom: 6px; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #333a47; background: #0f1319; color: inherit; font: inherit; }
    button { margin-top: 14px; width: 100%; padding: 10px 12px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
    .error { margin-top: 12px; color: #f87171; font-size: 13px; }
  </style>
</head>
<body>
  <form method="post" action="/auth/login">
    <h1>flowkit</h1>
    <p>Enter the builder token configured for this instance.</p>
    <label for="token">Access token</label>
    <input id="token" name="token" type="password" autocomplete="current-password" autofocus required>
    <button type="submit">Sign in</button>
    ${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
  </form>
</body>
</html>`;
}
