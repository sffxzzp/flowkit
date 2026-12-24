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
function normalizeHost(raw: string, protocol = "http:"): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  try {
    return new URL(`${protocol}//${trimmed}`).host;
  } catch {
    return trimmed;
  }
}

export function isSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !origin) return true;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const originHost = originUrl.host.toLowerCase();
  const candidates: string[] = [];
  if (typeof req.headers.host === "string" && req.headers.host) {
    candidates.push(normalizeHost(req.headers.host, originUrl.protocol));
  }
  if (trustProxyFromEnv()) {
    const fwdHost = headerValue(req, "x-forwarded-host").split(",")[0]?.trim();
    if (fwdHost) candidates.push(normalizeHost(fwdHost, originUrl.protocol));
  }
  if (candidates.length === 0) return false;
  return candidates.includes(originHost);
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
 * Trust reverse-proxy IP headers only when explicitly enabled, or on Fly.io
 * (FLY_APP_NAME) unless explicitly disabled. Direct deployments stay safe from
 * forged Fly-Client-IP / X-Forwarded-For headers.
 */
export function trustProxyFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.FLOWKIT_TRUST_PROXY?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  return Boolean(env.FLY_APP_NAME);
}

function headerValue(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" ? raw.trim() : "";
}

export function clientIp(req: IncomingMessage, trustProxy = trustProxyFromEnv()): string {
  if (!trustProxy) return req.socket.remoteAddress ?? "unknown";
  const flyIp = headerValue(req, "fly-client-ip");
  if (flyIp) return flyIp;
  const cfIp = headerValue(req, "cf-connecting-ip");
  if (cfIp) return cfIp;
  const realIp = headerValue(req, "x-real-ip");
  if (realIp) return realIp;
  const forwarded = headerValue(req, "x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "unknown";
}

interface RateLimitEntry {
  count: number;
  firstAt: number;
  blockedUntil: number;
}

/**
 * In-memory per-IP rate limiter with exponential backoff for failed auth attempts.
 */
export class AuthRateLimiter {
  private readonly entries = new Map<string, RateLimitEntry>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly baseBlockMs: number;
  private readonly maxBlockMs: number;
  private readonly maxEntries: number;

  constructor(options: {
    maxAttempts?: number;
    windowMs?: number;
    baseBlockMs?: number;
    maxBlockMs?: number;
    maxEntries?: number;
  } = {}) {
    this.maxAttempts = options.maxAttempts ?? 3;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.baseBlockMs = options.baseBlockMs ?? 5 * 60_000;
    this.maxBlockMs = options.maxBlockMs ?? 60 * 60_000;
    this.maxEntries = options.maxEntries ?? 5000;
  }

  private prune(now: number): void {
    if (this.entries.size < 1000) return;
    for (const [ip, entry] of this.entries) {
      if (entry.blockedUntil <= now && now - entry.firstAt > this.windowMs) {
        this.entries.delete(ip);
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  check(ip: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const entry = this.entries.get(ip);
    if (!entry) return { allowed: true, retryAfterSec: 0 };
    if (entry.blockedUntil > now) {
      return { allowed: false, retryAfterSec: Math.ceil((entry.blockedUntil - now) / 1000) };
    }
    if (now - entry.firstAt > this.windowMs) {
      this.entries.delete(ip);
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(ip: string, now = Date.now()): { blocked: boolean; retryAfterSec: number } {
    this.prune(now);
    const existing = this.entries.get(ip);
    const entry: RateLimitEntry =
      !existing || now - existing.firstAt > this.windowMs
        ? { count: 1, firstAt: now, blockedUntil: 0 }
        : { ...existing, count: existing.count + 1 };

    if (entry.count >= this.maxAttempts) {
      const exponent = Math.min(entry.count - this.maxAttempts, 8);
      const blockMs = Math.min(this.maxBlockMs, this.baseBlockMs * 2 ** exponent);
      entry.blockedUntil = now + blockMs;
    }
    this.entries.set(ip, entry);
    if (entry.blockedUntil > now) {
      return { blocked: true, retryAfterSec: Math.ceil((entry.blockedUntil - now) / 1000) };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  recordSuccess(ip: string): void {
    this.entries.delete(ip);
  }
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

export type LoginLang = "zh" | "en";

/** Pick the initial login page language from Accept-Language. */
export function loginLangFromHeader(header: string | undefined): LoginLang {
  if (!header) return "en";
  let best: { lang: LoginLang; q: number } | null = null;
  for (const part of header.split(",")) {
    const [rawTag, ...params] = part.trim().split(";");
    const tag = rawTag.trim().toLowerCase();
    const lang: LoginLang | null = tag === "zh" || tag.startsWith("zh-") ? "zh" : tag === "en" || tag.startsWith("en-") ? "en" : null;
    if (!lang) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param);
      if (match) q = Number(match[1]);
    }
    if (!Number.isFinite(q) || q <= 0) continue;
    if (!best || q > best.q) best = { lang, q };
    if (best.lang === "zh" || best.lang === "en") {
      if (q === 1) break;
    }
  }
  return best?.lang ?? "en";
}

const LOGIN_TEXT: Record<LoginLang, Record<string, string>> = {
  en: {
    title: "flowkit · sign in",
    badge: "fk",
    brand: "flowkit",
    heading: "Sign in to flowkit",
    subtitle: "Enter the builder token configured for this instance.",
    label: "Access token",
    placeholder: "Paste your token",
    submit: "Sign in",
    footer: "Self-hosted automation runtime",
    toggle: "中文",
    invalid: "That token is not valid.",
    origin: "Cross-origin sign-in is not allowed.",
  },
  zh: {
    title: "flowkit · 登录",
    badge: "fk",
    brand: "flowkit",
    heading: "登录 flowkit",
    subtitle: "输入此实例配置的访问令牌。",
    label: "访问令牌",
    placeholder: "粘贴你的令牌",
    submit: "登录",
    footer: "自托管自动化运行时",
    toggle: "EN",
    invalid: "令牌无效。",
    origin: "不允许跨站登录。",
  },
};

function localizeLoginError(error: string | undefined, lang: LoginLang): string | undefined {
  if (!error) return undefined;
  if (lang === "zh") {
    if (error === LOGIN_TEXT.en.invalid) return LOGIN_TEXT.zh.invalid;
    if (error === LOGIN_TEXT.en.origin) return LOGIN_TEXT.zh.origin;
  }
  return error;
}

export function loginPage(error?: string, lang: LoginLang = "en"): string {
  const text = LOGIN_TEXT[lang] ?? LOGIN_TEXT.en;
  const message = localizeLoginError(error, lang);
  const dict = JSON.stringify(LOGIN_TEXT).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="${lang === "zh" ? "zh-CN" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(text.title)}</title>
  <script>try{var t=localStorage.getItem("flowkit.theme")==="light"?"light":"dark";document.documentElement.dataset.theme=t;var l=localStorage.getItem("flowkit.lang");if(l==="zh"||l==="en")document.documentElement.dataset.lang=l;}catch(e){document.documentElement.dataset.theme="dark";}</script>
  <style>
    :root, [data-theme="dark"] {
      color-scheme: dark;
      --bg-canvas: #09090b; --bg-surface: #12131a; --border-subtle: rgba(255,255,255,.07);
      --border-default: rgba(255,255,255,.12); --border-strong: rgba(255,255,255,.22);
      --text-primary: #f4f4f8; --text-secondary: #a1a1b5; --text-muted: #6c6d82;
      --accent: #6366f1; --accent-2: #06b6d4;
      --accent-gradient: linear-gradient(135deg, #6366f1 0%, #3b82f6 52%, #06b6d4 100%);
      --glass-bg: rgba(18,19,26,.82); --input-bg: rgba(9,9,11,.65);
      --shadow-card: 0 24px 60px -20px rgba(0,0,0,.75), inset 0 1px 0 rgba(255,255,255,.06);
      --error: #fda4af; --error-soft: rgba(244,63,94,.14);
    }
    [data-theme="light"] {
      color-scheme: light;
      --bg-canvas: #f6f7fb; --bg-surface: #ffffff; --border-subtle: rgba(15,23,42,.07);
      --border-default: rgba(15,23,42,.12); --border-strong: rgba(15,23,42,.22);
      --text-primary: #0f172a; --text-secondary: #475569; --text-muted: #94a3b8;
      --accent: #4f46e5; --accent-2: #0891b2;
      --accent-gradient: linear-gradient(135deg, #4f46e5 0%, #2563eb 55%, #0891b2 100%);
      --glass-bg: rgba(255,255,255,.86); --input-bg: #ffffff;
      --shadow-card: 0 24px 50px -22px rgba(15,23,42,.22), 0 1px 2px rgba(15,23,42,.06);
      --error: #be123c; --error-soft: rgba(225,29,72,.09);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
      font: 14px/1.5 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      color: var(--text-primary);
      background: radial-gradient(60% 320px at 50% 0%, rgba(99,102,241,.18), transparent 72%), var(--bg-canvas);
      transition: background .2s, color .2s;
    }
    .lang-btn {
      position: fixed; top: 18px; right: 20px; height: 30px; padding: 0 12px;
      border-radius: 999px; border: 1px solid var(--border-default);
      background: var(--glass-bg); color: var(--text-secondary); font: inherit; font-size: 12px;
      font-weight: 600; cursor: pointer; backdrop-filter: blur(10px);
      transition: border-color .15s, color .15s;
    }
    .lang-btn:hover { border-color: var(--border-strong); color: var(--text-primary); }
    .card {
      width: min(390px, 100%); padding: 32px;
      background: var(--glass-bg); border: 1px solid var(--border-default);
      border-radius: 18px; box-shadow: var(--shadow-card); backdrop-filter: blur(18px);
    }
    .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 24px; }
    .mark {
      width: 36px; height: 36px; border-radius: 10px; display: grid; place-items: center;
      background: var(--accent-gradient); color: #fff; font-weight: 800; font-size: 13px;
      letter-spacing: -.03em; box-shadow: 0 8px 22px -8px rgba(99,102,241,.75);
    }
    .brand-name { font-size: 16px; font-weight: 700; letter-spacing: -.02em; }
    h1 { margin: 0 0 6px; font-size: 22px; font-weight: 700; letter-spacing: -.025em; }
    p.sub { margin: 0 0 22px; color: var(--text-secondary); font-size: 13px; }
    label { display: block; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .09em; color: var(--text-muted); margin-bottom: 7px; }
    input {
      width: 100%; height: 42px; padding: 0 13px; border-radius: 10px;
      border: 1px solid var(--border-default); background: var(--input-bg);
      color: var(--text-primary); font: inherit; outline: none;
      transition: border-color .15s, box-shadow .15s;
    }
    input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(99,102,241,.22), 0 0 24px -8px rgba(99,102,241,.55); }
    button[type="submit"] {
      margin-top: 16px; width: 100%; height: 42px; border: 0; border-radius: 10px;
      background: var(--accent-gradient); color: #fff; font: inherit; font-weight: 650; font-size: 14px;
      cursor: pointer; box-shadow: 0 10px 24px -10px rgba(99,102,241,.8);
      transition: transform .12s, filter .12s;
    }
    button[type="submit"]:hover { filter: brightness(1.08); transform: translateY(-1px); }
    button[type="submit"]:active { transform: scale(.985); }
    .error {
      margin-top: 14px; padding: 9px 11px; border-radius: 8px;
      background: var(--error-soft); border: 1px solid rgba(244,63,94,.25);
      color: var(--error); font-size: 12.5px;
    }
    .foot { margin-top: 22px; text-align: center; color: var(--text-muted); font-size: 11.5px; }
  </style>
</head>
<body data-initial-lang="${lang}">
  <button class="lang-btn" id="lang-toggle" type="button">${escapeHtml(text.toggle)}</button>
  <main class="card">
    <div class="brand">
      <div class="mark">fk</div>
      <div class="brand-name">flowkit</div>
    </div>
    <h1 id="login-heading">${escapeHtml(text.heading)}</h1>
    <p class="sub" id="login-subtitle">${escapeHtml(text.subtitle)}</p>
    <form method="post" action="/auth/login">
      <label for="token" id="login-label">${escapeHtml(text.label)}</label>
      <input id="token" name="token" type="password" placeholder="${escapeHtml(text.placeholder)}" autocomplete="current-password" autofocus required>
      <button type="submit" id="login-submit">${escapeHtml(text.submit)}</button>
      ${message ? `<div class="error" id="login-error" role="alert">${escapeHtml(message)}</div>` : ""}
    </form>
    <div class="foot" id="login-foot">${escapeHtml(text.footer)}</div>
  </main>
  <script>
    (function () {
      var dict = ${dict};
      var lang = document.documentElement.dataset.lang || "${lang}";
      var btn = document.getElementById("lang-toggle");
      function apply(next) {
        lang = next === "zh" ? "zh" : "en";
        var t = dict[lang];
        document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
        document.documentElement.dataset.lang = lang;
        document.title = t.title;
        document.getElementById("login-heading").textContent = t.heading;
        document.getElementById("login-subtitle").textContent = t.subtitle;
        document.getElementById("login-label").textContent = t.label;
        document.getElementById("token").placeholder = t.placeholder;
        document.getElementById("login-submit").textContent = t.submit;
        document.getElementById("login-foot").textContent = t.footer;
        btn.textContent = t.toggle;
        var err = document.getElementById("login-error");
        if (err) {
          var raw = err.getAttribute("data-raw") || err.textContent;
          err.setAttribute("data-raw", raw);
          err.textContent = raw === dict.en.invalid ? t.invalid : raw === dict.en.origin ? t.origin : raw;
        }
      }
      btn.addEventListener("click", function () {
        var next = lang === "zh" ? "en" : "zh";
        try { localStorage.setItem("flowkit.lang", next); } catch (e) {}
        apply(next);
      });
      try {
        var saved = localStorage.getItem("flowkit.lang");
        if (saved === "zh" || saved === "en") apply(saved);
      } catch (e) {}
    })();
  </script>
</body>
</html>`;
}
