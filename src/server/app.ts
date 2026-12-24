import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { resolve, sep } from "node:path";
import type { Runtime } from "../runtime/runtime.ts";
import { isReservedPath } from "../runtime/webhooks.ts";
import {
  authFromEnv,
  AuthRateLimiter,
  clearedCookie,
  clientIp,
  cookieValue,
  isAuthorized,
  isCookieAuth,
  isSameOrigin,
  isSecureRequest,
  loginLangFromHeader,
  loginPage,
  SESSION_COOKIE,
  sessionCookie,
  tokenFromRequest,
  tokensMatch,
} from "./auth.ts";
import {
  createServerContext,
  type RouteRequest,
  type WebhookRoute,
} from "./context.ts";
import { readBody, redirect, Router, sendHtml, sendJson } from "./router.ts";
import { registerDataRoutes } from "./routes/data.ts";
import { registerEventRoutes } from "./routes/events.ts";
import { registerRunRoutes } from "./routes/runs.ts";
import { handleWebhookRequest, registerSystemRoutes } from "./routes/system.ts";
import { registerWorkflowCrudRoutes } from "./routes/workflow-crud.ts";
import { registerWorkflowStepRoutes } from "./routes/workflow-steps.ts";
import { registerWorkflowVersionRoutes } from "./routes/workflow-versions.ts";

export type { WebhookRoute } from "./context.ts";

const UI_ROOT = resolve(import.meta.dirname, "..", "ui");
const UI_INDEX = resolve(UI_ROOT, "index.html");

interface CachedAsset {
  body: Buffer;
  contentType: string;
  etag: string;
}

const assetCache = new Map<string, CachedAsset>();

function loadUiAsset(relPath: string): CachedAsset | null {
  if (relPath === "editor-src.js" || relPath.includes("..") || relPath.includes("\0")) return null;
  const cached = assetCache.get(relPath);
  if (cached) return cached;

  const fullPath = resolve(UI_ROOT, relPath);
  if (!fullPath.startsWith(UI_ROOT + sep)) return null;

  try {
    const body = readFileSync(fullPath);
    const etag = `"${createHash("sha1").update(body).digest("hex").slice(0, 16)}"`;
    const contentType = relPath.endsWith(".css")
      ? "text/css; charset=utf-8"
      : relPath.endsWith(".html")
        ? "text/html; charset=utf-8"
        : relPath.endsWith(".svg")
          ? "image/svg+xml"
          : "text/javascript; charset=utf-8";
    const asset: CachedAsset = { body, contentType, etag };
    assetCache.set(relPath, asset);
    return asset;
  } catch {
    return null;
  }
}

export interface AppOptions {
  runtime: Runtime;
  port: number;
  host: string;
  reload: () => Promise<void>;
  log?: (message: string) => void;
  /** Overrides FLOWKIT_TOKEN; unset keeps the server open for local use. */
  token?: string;
  /** Recorded on snapshots; defaults to FLOWKIT_ACTOR or "local". */
  actor?: string;
}

export function startApp(options: AppOptions): {
  close: () => Promise<void>;
  port: number;
  webhooks: () => WebhookRoute[];
} {
  const log = options.log ?? console.log;
  const envAuth = authFromEnv();
  const auth = {
    token: options.token ?? envAuth.token,
    actor: options.actor ?? envAuth.actor,
  };

  const ctx = createServerContext({
    runtime: options.runtime,
    reload: options.reload,
    log,
    actor: auth.actor,
    authEnabled: Boolean(auth.token),
  });

  const router = new Router<RouteRequest>();
  registerSystemRoutes(router);
  registerWorkflowCrudRoutes(router);
  registerWorkflowVersionRoutes(router);
  registerWorkflowStepRoutes(router);
  registerRunRoutes(router);
  registerEventRoutes(router);
  registerDataRoutes(router);

  const authLimiter = new AuthRateLimiter();

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      log(`[server] ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : "internal error" });
      }
    });
  });
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "same-origin");
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname.replace(/\/{2,}/g, "/");
    const method = (req.method ?? "GET").toUpperCase();

    const webhookRoute = !isReservedPath(path) ? ctx.findWebhook(path) : undefined;

    // ---------------------------------------------------------------- auth
    if (auth.token) {
      const loginLang = loginLangFromHeader(req.headers["accept-language"]);
      const ip = clientIp(req);
      if (path === "/login" && method === "GET") {
        if (isAuthorized(req, auth.token)) {
          redirect(res, "/");
          return;
        }
        sendHtml(res, 200, loginPage(undefined, loginLang));
        return;
      }
      if (path === "/auth/login" && method === "POST") {
        if (!isSameOrigin(req)) {
          sendHtml(res, 403, loginPage("Cross-origin sign-in is not allowed.", loginLang));
          return;
        }
        const limit = authLimiter.check(ip);
        if (!limit.allowed) {
          res.setHeader("retry-after", String(limit.retryAfterSec));
          const msg =
            loginLang === "zh"
              ? `尝试次数过多，请在 ${limit.retryAfterSec} 秒后重试。`
              : `Too many failed attempts. Try again in ${limit.retryAfterSec}s.`;
          sendHtml(res, 429, loginPage(msg, loginLang));
          return;
        }
        const raw = await readBody(req).catch(() => "");
        const provided = new URLSearchParams(raw).get("token") ?? "";
        if (!tokensMatch(provided, auth.token)) {
          const failure = authLimiter.recordFailure(ip);
          if (failure.blocked) {
            res.setHeader("retry-after", String(failure.retryAfterSec));
            const msg =
              loginLang === "zh"
                ? `尝试次数过多，请在 ${failure.retryAfterSec} 秒后重试。`
                : `Too many failed attempts. Try again in ${failure.retryAfterSec}s.`;
            sendHtml(res, 429, loginPage(msg, loginLang));
            return;
          }
          sendHtml(res, 401, loginPage("That token is not valid.", loginLang));
          return;
        }
        authLimiter.recordSuccess(ip);
        res.writeHead(303, {
          location: "/",
          "set-cookie": sessionCookie(auth.token, isSecureRequest(req)),
          "cache-control": "no-store",
        });
        res.end();
        return;
      }
      if (path === "/auth/logout") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method not allowed; use POST /auth/logout" });
          return;
        }
        if (isCookieAuth(req, auth.token) && !isSameOrigin(req)) {
          sendJson(res, 403, { error: "cross-origin request rejected" });
          return;
        }
        res.writeHead(303, {
          location: "/login",
          "set-cookie": clearedCookie(),
          "cache-control": "no-store",
        });
        res.end();
        return;
      }

      const isApi = path.startsWith("/api/") || path === "/metrics";
      const isPublic =
        path === "/api/health" ||
        path.startsWith("/ui/") ||
        (Boolean(webhookRoute) && !isReservedPath(path));

      if (!isPublic) {
        const directToken = tokenFromRequest(req);
        const rawCookie = cookieValue(req.headers.cookie, SESSION_COOKIE);
        const presentedCred = Boolean(directToken || rawCookie);
        if (presentedCred) {
          const limit = authLimiter.check(ip);
          if (!limit.allowed) {
            res.setHeader("retry-after", String(limit.retryAfterSec));
            sendJson(res, 429, {
              error: "too_many_requests",
              retryAfter: limit.retryAfterSec,
            });
            return;
          }
        }
        if (!isAuthorized(req, auth.token)) {
          if (presentedCred) {
            const failure = authLimiter.recordFailure(ip);
            if (failure.blocked) {
              res.setHeader("retry-after", String(failure.retryAfterSec));
              sendJson(res, 429, {
                error: "too_many_requests",
                retryAfter: failure.retryAfterSec,
              });
              return;
            }
          }
          if (isApi) {
            res.setHeader("www-authenticate", "Bearer");
            sendJson(res, 401, { error: "unauthorized" });
          } else {
            redirect(res, "/login");
          }
          return;
        }
        if (directToken) authLimiter.recordSuccess(ip);
      }

      const mutating =
        method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
      if (mutating && isCookieAuth(req, auth.token) && !isSameOrigin(req)) {
        sendJson(res, 403, { error: "cross-origin request rejected" });
        return;
      }
    } else if (path === "/auth/logout" && method === "POST") {
      redirect(res, "/");
      return;
    } else if (path === "/login" && method === "GET") {
      redirect(res, "/");
      return;
    }

    // -------------------------------------------------------------- static UI
    if (path.startsWith("/ui/") && method === "GET") {
      const rel = path.slice("/ui/".length);
      if (/^[a-zA-Z0-9_/-]+\.(js|css|svg)$/.test(rel)) {
        const asset = loadUiAsset(rel);
        if (asset) {
          if (req.headers["if-none-match"] === asset.etag) {
            res.writeHead(304, { etag: asset.etag, "cache-control": "no-cache" });
            res.end();
            return;
          }
          res.writeHead(200, {
            "content-type": asset.contentType,
            etag: asset.etag,
            "cache-control": "no-cache",
          });
          res.end(asset.body);
          return;
        }
      }
      sendJson(res, 404, { error: "asset not found" });
      return;
    }

    if ((path === "/" || path === "/ui" || path === "/index.html") && method === "GET") {
      const html = loadUiAsset("index.html");
      if (!html) {
        try {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-cache",
          });
          res.end(readFileSync(UI_INDEX));
        } catch {
          sendJson(res, 500, { error: "ui not found" });
        }
        return;
      }
      if (req.headers["if-none-match"] === html.etag) {
        res.writeHead(304, { etag: html.etag, "cache-control": "no-cache" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        etag: html.etag,
        "cache-control": "no-cache",
      });
      res.end(html.body);
      return;
    }

    // ------------------------------------------------------------- API router
    const matched = router.match(method, path);
    if (matched) {
      await matched.handler({ req, res, url, method, path, ctx }, matched.params);
      return;
    }

    // -------------------------------------------------------------- webhooks
    if (!webhookRoute) {
      sendJson(res, 404, { error: "not found", path });
      return;
    }
    await handleWebhookRequest(req, res, url, method, webhookRoute, ctx);
  }

  let boundPort = options.port;
  server.on("listening", () => {
    const address = server.address();
    if (address && typeof address === "object") boundPort = address.port;
  });
  server.listen(options.port, options.host);

  return {
    get port(): number {
      return boundPort;
    },
    webhooks: ctx.webhookRoutes,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        let settled = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (err?: Error): void => {
          if (settled) return;
          settled = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          if (err) reject(err);
          else resolveClose();
        };
        for (const stream of ctx.activeStreams) {
          try {
            stream.end();
          } catch {
            // ignore
          }
        }
        ctx.activeStreams.clear();
        server.close((err) => finish(err ?? undefined));
        const httpServer = server as {
          closeIdleConnections?: () => void;
          closeAllConnections?: () => void;
        };
        httpServer.closeIdleConnections?.();
        // Streams are ended above, so destroy remaining sockets to release keep-alive connections.
        httpServer.closeAllConnections?.();
        for (const socket of sockets) {
          try {
            socket.destroy();
          } catch {
            // ignore
          }
        }
        sockets.clear();
        // Every socket is destroyed, so no request can still run. Some runtimes
        // occasionally skip the close callback after forced socket teardown.
        fallbackTimer = setTimeout(() => finish(), 100);
        fallbackTimer.unref?.();
      }),
  };
}
