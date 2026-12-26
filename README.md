# flowkit

**English** | [简体中文](docs/README.zh-CN.md) | [Migrating from Pipedream →](docs/migrating-from-pipedream.md)

A self-hosted alternative to **Pipedream Workflows**. Run Pipedream-style automation pipelines on your own infrastructure with a single Bun process and a single SQLite database — no Redis, Postgres, or external services required.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun >= 1.2](https://img.shields.io/badge/Bun-%3E%3D1.2-black)](https://bun.sh)
[![Docker](https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ED)](https://github.com/sffxzzp/flowkit/pkgs/container/flowkit)

<p align="center">
  <img src="docs/screenshots/dashboard.png" alt="flowkit Operations Dashboard" width="100%" />
</p>
<p align="center">
  <img src="docs/screenshots/builder.png" alt="flowkit Workflow Builder" width="100%" />
</p>

---

## Highlights

- **Single process, single SQLite file** — Workflows, steps, triggers, snapshots, runs, logs, events, KV data stores, secrets, and settings all live in `.data/flowkit.db`. Edits apply immediately; snapshots provide version diff & 1-click rollback.
- **Polyglot + built-in steps** — Write steps in **Node/TS**, **Python** (`def handler(pd)` or plain scripts), **Bash**, or **Go**, or use zero-code **HTTP Request**, **Filter**, and durable **Delay** steps.
- **Flexible triggers** — Webhooks (`/hooks/<name>` with HMAC-SHA256 & idempotency keys), Cron (friendly presets, IANA timezones, catch-up), HTTP Poll (**JSON**, **RSS 2.0 / Atom**, and **SHA-256 text-change**), internal Events (`$.emit`), and Manual runs.
- **Operations Dashboard & IDE Builder** — Bilingual (EN / 中文), Obsidian Dark & Porcelain Light themes, CodeMirror 6 workbench, live SSE logs, built-in **Simulate webhook** drawer, `⌘K` command palette, starter templates, and mobile-friendly layouts.
- **Built-in Data Stores** — Per-workflow KV (`$.store` / `pd.store`) with optional TTL, atomic `incr`, `setIfAbsent`, `mget`/`mset`, prefix `keys()`, CSV import/export, and portable JSON workflow bundles.
- **Built-in MCP Server** — Zero-dependency JSON-RPC 2.0 server (`flowkit mcp` over stdio + `POST /api/mcp`) so AI agents (Claude, Cursor, etc.) can inspect, build, test, snapshot, and run workflows safely without ever seeing secret values.
- **Production-ready reliability & security** — Workflow & step retries with backoff, timeouts that abort running child processes/HTTP requests, per-workflow alert mute/webhook overrides (auto-formatted for Slack, Discord, Feishu, DingTalk, Telegram), token auth with per-IP brute-force rate limiting, secret usage tracking, hot backups, and live `VACUUM`.

---

## Quick Start

### Docker (Recommended)

**Pre-built multi-arch image (`linux/amd64`, `linux/arm64`):**

```bash
docker run -d --name flowkit \
  -p 127.0.0.1:3000:3000 \
  -v flowkit-data:/data \
  -e FLOWKIT_TOKEN="$(openssl rand -hex 24)" \
  ghcr.io/sffxzzp/flowkit:latest
```

**Or with Docker Compose:**

```bash
docker compose up -d --build
```

The default image bundles Bun, Python, Bash, Go, and common CLI tools under the unprivileged `bun` user. For a lightweight Bun + Bash-only image, build with `--build-arg WITH_PYTHON=0 --build-arg WITH_GO=0`. Put a reverse proxy (Cloudflare Tunnel, Caddy, Nginx, etc.) with HTTPS in front and set `FLOWKIT_TRUST_PROXY=1` when exposing publicly.

### Local (Bun)

Requires **Bun >= 1.2**. Optional per step language: `python3`, `bash`, and `go`.

```bash
git clone https://github.com/sffxzzp/flowkit.git
cd flowkit
bun install
bun run dev
```

Open <http://127.0.0.1:3000/>. The default home (`#/`) is the **Dashboard**; the workflow list lives at `#/workflows`.

---

## Production Deployment

Because flowkit executes code steps and supports full SQLite backups (`GET /api/backup`), treat the Web UI and `/api/*` as a **privileged management plane**. Never expose port `3000` directly to the public internet: keep Docker bound to `127.0.0.1:3000:3000` (or internal Compose networking with no published ports) and always set a strong `FLOWKIT_TOKEN` as defense in depth.

Choose the topology that fits your workflows:

1. **Tailscale (zero public attack surface — best for cron / poll / internal jobs)**
   Run flowkit on `127.0.0.1:3000` with no inbound firewall ports open, then expose HTTPS only to your Tailnet:
   ```bash
   tailscale serve https / http://127.0.0.1:3000
   ```
   The admin UI, CLI, and MCP work seamlessly from your devices without ever touching the public internet.

2. **Cloudflare Tunnel + Cloudflare Access (zero-trust admin + public webhooks)**
   Connect `cloudflared` to `http://127.0.0.1:3000` (or `http://flowkit:3000` inside the same Docker Compose network, with `ports:` removed) and set `FLOWKIT_TRUST_PROXY=1`. In Cloudflare Zero Trust → **Access**, split by path:
   - `flowkit.example.com/*` — require Access login (Email OTP / GitHub / Google + email allowlist) so unauthenticated traffic is blocked at the edge before reaching `/login` or `/api/backup`.
   - `flowkit.example.com/hooks/*` — add a **Bypass** policy for external webhook callers, and set an HMAC `secret` on each public webhook trigger.
   - For remote CLI / MCP access over the public hostname, add an Access Service Token (or connect over Tailscale / SSH tunnel).

3. **Caddy / Nginx path isolation + SSH tunnel (100% self-hosted, no third-party SaaS)**
   Reverse-proxy **only** `/hooks/*` on your public domain and return `403` for everything else (or protect `/` and `/api/*` with mTLS client certificates or Authelia/Authentik `forward_auth`). Open the UI on demand via SSH port forwarding:
   ```bash
   ssh -N -L 3000:127.0.0.1:3000 user@your-vps
   ```

---

## Web UI Overview

| View | Highlights |
| --- | --- |
| **Dashboard** (`#/`) | 4 KPI cards, inline SVG daily stacked trend (`24h` / `7d` / `14d`), upcoming cron countdowns, unhealthy workflows & recent failures (auto-cleared once a workflow recovers, plus manual **Dismiss** and 1-click replay) |
| **Workflows** (`#/workflows`) | Grid & list views, Active/Paused sections, category tags, Unicode/Chinese display names, 7-day failure badges & **Failed only** filter, 4 starter templates, JSON bundle export/import |
| **IDE Builder** (`#/workflows/<name>`) | Pipeline rail with inline trigger editor, CodeMirror 6 workbench, visual HTTP / Filter / Delay editors, Inputs explorer, SSE step-test & **Simulate webhook** drawer, snapshots/diff/rollback, workflow alert overrides |
| **Runs & Raw Events** (`#/runs`, `#/events`) | Unified Runs view with a **Raw events** sub-tab, status/workflow/search filters, step timeline, live SSE logs, parent/child run links for `$.emit()` chains, replay, and single-item delete |
| **Data Stores** (`#/stores`) | Per-workflow KV records with TTL editing, search, and CSV export/import |
| **Secrets & Env** (`#/secrets`) | Encrypted **Secrets** (never returned to the browser) or visible **Environment Variables** per toggle; static usage tags showing which workflows reference each key |
| **Settings** (`#/settings`) | Global failure webhook with 1-click **Send test**, retention limits, hot backup download, **Prune now**, live **Vacuum database**, and detected step runtimes |

**Shortcuts:** `⌘K` / `Ctrl+K` Command palette · `⌘S` / `Ctrl+S` Save step · `⌘Enter` / `Ctrl+Enter` Test step

---

## Writing a Workflow

### Declarative (editable in the Web UI)

```ts
// workflows/hello.ts
import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "hello",
  description: "Greets whoever calls the webhook.",
  triggers: [{ type: "webhook", path: "hello", method: "POST" }],
  retries: 2, // optional workflow-level default retries
  syncResponse: true,
  steps: [
    {
      name: "greet",
      language: "node",
      code: `
export default defineComponent({
  async run({ steps, $ }) {
    const name = steps.trigger.event?.name ?? "world";
    $.export("greeting", "hello " + name);
    return { greeting: "hello " + name };
  },
});`,
    },
  ],
});
```

```bash
curl -s -X POST http://127.0.0.1:3000/hooks/hello \
  -H 'content-type: application/json' -d '{"name":"ada"}'
```

### Imperative

```ts
import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "nightly",
  triggers: [{ type: "cron", schedule: "0 8 * * *", timezone: "Asia/Shanghai" }],
  async run({ event, step, $ }) {
    const users = await step.run("fetch-users", async () => {
      const res = await fetch("https://example.com/users");
      return res.json();
    });
    await step.delay("cool-down", 2_000);
    $.log(`woke at ${event.at} with ${users.length} users`);
  },
});
```

---

## Triggers, Steps & Data Stores

### Triggers

| Type | Behavior |
| --- | --- |
| `webhook` | Mounted at `/hooks/<name>`. Reserved prefixes (`/api`, `/ui`, `/auth`, `/login`, `/metrics`) are rejected. Supports optional HMAC `secret` (`x-flowkit-signature` / `x-hub-signature-256`) and `Idempotency-Key` dedupe. |
| `cron` | 5-field cron schedule with IANA `timezone` and optional `catchUp: true`. |
| `poll` | Polls a URL on an interval (min 10s). `format: "json"` (default) extracts items via optional dot `path` and dedupes by `idField`; `format: "rss"` parses RSS 2.0 `<item>` / Atom `<entry>` (CDATA + entities) into `{ id, title, link, published, summary }`; `format: "text"` hashes the response (optional `path` regex) with SHA-256 and emits only when changed. First poll always primes without triggering. |
| `event` | Fired when another workflow calls `$.emit(name, payload)` / `pd.emit(name, payload)`. Records `parent_run_id` for bidirectional run chains. |
| `manual` | Triggered from the UI, CLI, API, or MCP. |

### Built-in Steps & Options

| Option | Meaning |
| --- | --- |
| `kind` | `"code"` (default), `"http"`, `"delay"`, or `"filter"` |
| `retries` / `retryDelayMs` | Extra attempts after failure (falls back to workflow `retries`, then `0`) with exponential backoff (default `500ms`) |
| `timeoutMs` | Per-attempt timeout (whole-run timeouts also abort running child processes & HTTP requests) |
| `condition` | JS expression over `steps`, `trigger`, and `$`; skips step when false. For `filter` steps, `false` ends the run cleanly with status `exited` (no retry, no alert). |
| `continueOnError` | Record failure and continue to the next step |
| `packages` / `env` | Extra PyPI packages (Python) and child-process environment variables |

<details>
<summary><strong>HTTP Request & Filter step examples</strong></summary>

`kind: "http"` stores a JSON config in `code` (all fields support `{{steps.*}}`, `{{trigger.*}}`, and `{{secrets.*}}` with automatic URL encoding for `query` and JSON escaping inside quoted strings):

```json
{
  "method": "POST",
  "url": "https://api.example.com/items",
  "headers": { "authorization": "Bearer {{secrets.API_TOKEN}}" },
  "query": { "q": "{{steps.trigger.event.payload.query}}" },
  "body": "{\"name\": \"{{steps.trigger.event.payload.name}}\"}",
  "failOnError": true
}
```

`kind: "filter"` ends the run cleanly as `exited` when its JS expression evaluates to `false`:

```ts
{ name: "only-paid", kind: "filter", condition: "steps.trigger.event.payload.plan === 'pro'" }
```

</details>

### Data Stores

Each workflow gets a persistent KV namespace at `$.store` (Node/TS), `pd.store`, and `pd.inputs["data_store"]` (Python):

| Method (JS / Python) | Behavior |
| --- | --- |
| `get(key)` / `set(key, value, { ttlMs })` (`ttl_ms=...`) | Read or write a value. Positive `ttlMs` expires the entry; `null` or `0` clears expiry. |
| `delete(key)` / `keys(prefix?)` | Delete an entry or list live keys matching an optional prefix. |
| `incr(key, delta?)` | Atomically add a number (missing keys start at `0`). |
| `setIfAbsent(key, value, opts?)` (`set_if_absent`) | Write only when no live entry exists; returns a boolean. |
| `mget(keys)` / `mset(entries, opts?)` | Batch read or atomic batch write. |

### Workflow-Level Alerts

Failure webhooks automatically adapt payload formats for **Slack**, **Discord**, **Feishu**, **DingTalk**, and **Telegram** (generic JSON for all other URLs). Individual workflows can override the global setting via `muteAlerts: true` or a per-workflow `errorWebhook` (omitted from bundles and TS exports so embedded tokens never leak).

---

## Pipedream Compatibility

| Language | Supported |
| --- | --- |
| **Node / TS** | `export default defineComponent({ async run({ steps, $ }) })`, `return` → `steps.<name>.$return_value`, `$.export`, `$.respond`, `$.flow.exit`, `$.store`, `process.env`, auto npm install |
| **Python** | `def handler(pd)` **and** plain top-level scripts (`if __name__ == "__main__":`), `pd.steps`, `pd.export`, `pd.respond`, `pd.secret`, `pd.emit`, `pd.store`, `pd.inputs["data_store"]`, `pd.flow.exit`, `exit(0)` / `sys.exit(0)` clean exit, PyPI auto-install (`# pipedream add-package` + aliases like `Cryptodome` → `pycryptodomex`) |
| **Bash** | `$PIPEDREAM_STEPS` and `$PIPEDREAM_EXPORTS` (`key:json=<json>`) |
| **Go** | `func main()`, `pd.Steps`, `pd.Export`, `pd.Respond`, `pd.Unmarshal` / `pd.MustUnmarshal` |

**Key differences:** Use `kind: "delay"` (or `step.delay`) instead of `$.flow.delay`/`suspend`/`rerun`; store third-party tokens in **Secrets** rather than managed OAuth accounts; all code steps run in isolated subprocesses with `FLOWKIT_*` stripped from `process.env`.

---

## MCP Server (AI Agents)

`flowkit mcp` implements zero-dependency JSON-RPC 2.0 (protocol `2024-11-05`) over stdio and HTTP (`POST /api/mcp`), exposing 10 tools: `list_workflows`, `get_workflow`, `upsert_workflow`, `toggle_workflow`, `run_workflow`, `list_runs`, `get_run`, `create_snapshot`, `rollback_workflow`, and `get_dashboard`. Secret values are never exposed.

<details>
<summary><strong>Claude Desktop / Cursor MCP configuration</strong></summary>

**Local stdio** (reads/writes `FLOWKIT_DATA_DIR` directly):

```json
{
  "mcpServers": {
    "flowkit": {
      "command": "bun",
      "args": ["src/cli.ts", "mcp"],
      "cwd": "/path/to/flowkit",
      "env": { "FLOWKIT_DATA_DIR": "/path/to/flowkit/.data" }
    }
  }
}
```

**Remote via stdio proxy** (proxies to a running instance over HTTPS):

```json
{
  "mcpServers": {
    "flowkit": {
      "command": "bun",
      "args": ["src/cli.ts", "mcp"],
      "cwd": "/path/to/flowkit",
      "env": {
        "FLOWKIT_URL": "https://flowkit.example.com",
        "FLOWKIT_TOKEN": "your-token"
      }
    }
  }
}
```

HTTP MCP clients can connect directly to `https://flowkit.example.com/api/mcp` with `Authorization: Bearer <FLOWKIT_TOKEN>`.

</details>

---

## Security, Backup & Migration

- **Authentication**: Set `FLOWKIT_TOKEN` to protect the UI and admin API (Bearer token, `x-flowkit-token`, or HMAC-signed `HttpOnly; SameSite=Strict` session cookie with Origin verification). Leaving it unset keeps the server open for localhost use.
- **Rate limiting**: 3 consecutive failed auth attempts within 15 minutes trigger per-IP exponential backoff (`5m → 10m → 20m → 40m → 60m`, `429 Retry-After`). Proxy headers (`Fly-Client-IP`, `CF-Connecting-IP`, `X-Real-IP`, `X-Forwarded-For`) are trusted only when `FLOWKIT_TRUST_PROXY=1` (or on Fly.io).
- **Backup & Vacuum**: Download a hot `VACUUM INTO` backup anytime from **Settings** (`GET /api/backup`) or `flowkit backup flowkit.db`. Run **Vacuum database** (`POST /api/maintenance/vacuum`) after pruning/deleting records to reclaim disk space on the live database.
- **Portable migration**: Use `flowkit bundle export` / `flowkit bundle import` (or the Workflows UI) to move declarative workflows and optional Data Stores between instances without secrets or run history.

---

## CLI & Key API Endpoints

```text
flowkit dev [--port N] [--host H]    Start UI + API + scheduler
flowkit list                         List workflows with ACTIVE / PAUSED state
flowkit run <workflow> [--payload]   Trigger a run
flowkit enable|disable <workflow>    Toggle workflow triggers
flowkit snapshot <workflow> [--note] Save an immutable version snapshot
flowkit versions <workflow>          List snapshots
flowkit rollback <workflow> <ver>    Roll back to a snapshot (auto-backs up live edits)
flowkit logs [workflow] [--limit N]  View recent runs
flowkit show <runId>                 Inspect a run
flowkit resume [runId]               Resume suspended or interrupted runs
flowkit events [workflow]            List events
flowkit replay <eventId|runId>       Replay an event or run
flowkit export <workflow>            Export workflow as TypeScript
flowkit bundle export [out.json] [--workflows a,b] [--include-stores]
flowkit bundle import <in.json> [--on-conflict skip|overwrite|error]
flowkit import-pipedream <file.json|dir> [--url http://host]
flowkit secrets [list|set|delete]    Manage secrets
flowkit backup [out.db]              Create SQLite hot backup
flowkit restore <in.db>              Restore from backup
flowkit mcp [--url http://host]      Start MCP server over stdio
```

Full OpenAPI spec at `GET /api/openapi.json` · Prometheus metrics at `GET /metrics` · Public health & runtime detection at `GET /api/health`.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/dashboard?days=1\|7\|14\|30` | Dashboard KPIs, daily buckets, unhealthy workflows, upcoming crons, recent failures |
| `GET /api/workflows/bundle` / `POST /api/workflows/bundle/import` | Export or atomically import portable JSON bundles |
| `POST /api/workflows/{name}/test-webhook` | Dry-run a real webhook Event and inspect `$.respond()` output without alerts |
| `POST /api/runs/{id}/dismiss` / `DELETE /api/runs/{id}` | Dismiss a failure from Dashboard or delete a run and its logs |
| `DELETE /api/events/{id}` | Delete a stored raw event |
| `GET /api/secrets/usage` | Static secret reference map (workflow → steps); never returns values |
| `POST /api/maintenance/prune` / `POST /api/maintenance/vacuum` | Prune expired/old data or vacuum the live SQLite database |
| `POST /api/mcp` | MCP JSON-RPC 2.0 endpoint |

---

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | HTTP server bind address |
| `FLOWKIT_DATA_DIR` | `.data` | Directory containing `flowkit.db` and step caches |
| `FLOWKIT_WORKFLOWS` | `workflows` | Directory for local `.ts` workflows |
| `FLOWKIT_TOKEN` | unset | Admin auth token (recommended for any non-localhost deployment) |
| `FLOWKIT_ACTOR` | `local` | Actor recorded on snapshots |
| `FLOWKIT_MAX_ACTIVE_RUNS` | `0` | Global cap on concurrent runs (`0` = unlimited) |
| `FLOWKIT_LOG_FORMAT` | `text` | `text` or `json` |
| `FLOWKIT_TRUST_PROXY` | unset (auto on Fly.io) | Trust proxy client-IP & host headers (`1`/`true`/`yes` or `0`/`false`/`no`) |
| `FLOWKIT_URL` | unset | Default server URL for remote CLI commands and `flowkit mcp` |

See [`.env.example`](.env.example) for a starter template.

---

## Development

```bash
bun run typecheck     # tsc --noEmit
bun run check:ui      # syntax-check UI scripts
bun run check:i18n    # verify en/zh i18n keys match
bun run check:bundle  # verify editor bundle hash header matches sources
bun run test          # unit, CLI, and integration tests
bun run test:ui       # Playwright E2E tests
bun run build:ui      # rebuild src/ui/vendor/codemirror.js
```

```text
src/cli.ts            CLI and dev server entry point
src/sdk/              defineWorkflow and public TypeScript types
src/runtime/          runtime, SQLite store/, insights, secret-usage, poll-parse, snapshots, scheduler, queue, code/ runners
src/mcp/              zero-dependency MCP server (stdio + HTTP), local and remote backends
src/server/           HTTP server, auth & rate limiter, context, routes/
src/ui/               bilingual dark/light SPA (lib/, views/, CodeMirror 6 bundle)
workflows/            example workflows
test/                 unit, integration, and Playwright UI suites
```

## License

[MIT](LICENSE) © 2026 sffxzzp
