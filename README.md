# flowkit

A self-hosted alternative to **Pipedream Workflows**. Run Pipedream-style automation pipelines on your own infrastructure with a single Bun process and a single SQLite database — no external services required.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun >= 1.2](https://img.shields.io/badge/Bun-%3E%3D1.2-black)](https://bun.sh)
[![Docker](https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ED)](https://github.com/sffxzzp/flowkit/pkgs/container/flowkit)

---

## Features

- **Single runtime, single database**: All workflows, steps, triggers, snapshots, run history, logs, events, key-value stores, secrets, and settings live in one SQLite file (`.data/flowkit.db`). Edits apply immediately without a dual-environment split.
- **Polyglot & built-in steps**:
  - **Node.js / TypeScript** (`defineComponent`, automatic npm install)
  - **Python** (`def handler(pd)` **or** plain top-level scripts with `if __name__ == "__main__":`, `pd.inputs["data_store"]`, `SystemExit(0)` support, PyPI auto-install)
  - **Bash** (`$PIPEDREAM_STEPS` / `$PIPEDREAM_EXPORTS`)
  - **Go** (`pd.Steps`, `pd.Export`, content-hashed binary cache)
  - **HTTP Request** (built-in request step with `{{steps.*}}`, `{{trigger.*}}`, and `{{secrets.*}}` interpolation, `query` parameters, `failOnError`, and JSON-safe string escaping)
  - **Filter** (`kind: "filter"` / `step.filter`: evaluates a JS expression; `false` ends the run cleanly as `exited` with no retry or alert)
  - **Delay** (durable waits ≥ 5s persist in SQLite and resume after restarts)
- **Data Stores**: per-workflow persistent key-value store (`$.store` / `pd.store`) with optional TTL, atomic `incr`, `setIfAbsent`, `mget` and `mset`, prefix `keys()`, REST API, and a Data Store UI with TTL editing, search, and CSV export/import.
- **Portable bundles**: export and import declarative workflows (optionally with Data Store records) from the Workflows UI, CLI (`flowkit bundle`), or HTTP API. Conflict modes are `skip`, `overwrite`, and `error`. Bundles never include secrets or run history.
- **Operations Dashboard**: `#/` (and `#/dashboard`) shows 4 KPI cards, a zero-dependency inline SVG daily stacked bar chart with hover tooltips, an unhealthy-workflow ranking, upcoming cron runs with live countdowns, and recent failures with one-click log/replay. Window switch supports `24h` / `7d` / `14d`; `GET /api/dashboard?days=1|7|14|30` feeds it. The workflow list (`#/workflows`) shows 7-day failure badges and a **Failed only** filter.
- **Flexible triggers**: Webhooks (`/hooks/<name>` with optional HMAC-SHA256 verification and idempotency keys), Cron (preset & IANA timezone pickers + catch-up), HTTP Poll (`format: "json" | "rss" | "text"` with dedupe, RSS 2.0 / Atom parsing, and SHA-256 text-change detection), internal Events, and Manual runs.
- **Modern bilingual IDE Builder**: Obsidian Dark / Porcelain Light themes, live 中文 / EN switching without losing drafts, CodeMirror 6 editor, non-blocking step drafts, `⌘K` command palette, drag-to-reorder steps, inline step testing, SSE live log streaming, workflow categories & Unicode display names, grid/list views with separated Active/Paused sections, and version snapshots with visual diff & rollback.
- **Reliability**: Workflow-level default retries + per-step retry overrides with exponential backoff, per-step and whole-run timeouts (a run timeout aborts running child processes and HTTP requests), JS step conditions, filter steps, `continueOnError`, concurrency limits, bounded queues, and run cancellation. Failure webhook alerts adapt payloads for Slack, Discord, Feishu, DingTalk, and Telegram, keep generic JSON for other URLs, and can be verified with **Send test** in Settings. Each workflow can also set `muteAlerts: true` (silence alerts and skip the failure streak) and its own `errorWebhook` (overrides the global URL).
- **Secret usage tracking & webhook simulator**: `GET /api/secrets/usage` statically scans declarative step code/env and webhook trigger secrets for `{{secrets.KEY}}`, `$.secret()`, `pd.secret()`, `process.env`, `os.environ`, and `os.getenv` references (never values). The Secrets page shows clickable workflow tags and warns before deleting a referenced key. The Builder drawer has a **Simulate webhook** tab that posts a real webhook Event in dry-run mode through `POST /api/workflows/<name>/test-webhook` and shows `$.respond()` status, headers, body, step outputs, and logs.
- **Built-in MCP server**: `flowkit mcp` (stdio) and `POST /api/mcp` expose 10 tools over JSON-RPC 2.0 (protocol `2024-11-05`) with zero dependencies. Never exposes secret values or destructive database operations.
- **Run chains**: Runs triggered by `$.emit()` / `pd.emit()` record `parent_run_id`. Run detail (`GET /api/runs/<id>`) returns `parentRun` and `childRuns`, and the UI links both directions.
- **Built-in templates**: New workflow dialog ships four starters: blank, Cron monitor + Data Store dedupe + notification, Webhook filter & forward, and Python scheduled script.
- **Security & Operations**: Optional token auth (`FLOWKIT_TOKEN`) with HMAC-signed `HttpOnly` session cookies, SameSite/Origin checks, per-IP brute-force rate limiting (3 failed attempts → 5m–60m exponential backoff; proxy headers trusted only with `FLOWKIT_TRUST_PROXY=1` or on Fly.io), baseline security response headers, dual-mode Secrets (encrypted/hidden) vs visible Environment Variables, SQLite hot backup/restore, retention pruning, OpenAPI (`/api/openapi.json`), Prometheus metrics (`/metrics`), and runtime detection (`/api/health` reports Node/Python/Bash/Go availability, shown in Settings).

---

## Quick Start

### Local (Bun)

Requires **Bun >= 1.2**. Optional per step language: `python3`, `bash`, and a Go toolchain.

```bash
git clone https://github.com/sffxzzp/flowkit.git
cd flowkit
bun install
bun run dev
```

Open <http://127.0.0.1:3000/>. The default home (`#/`) is the operations **Dashboard**; the workflow list lives at `#/workflows`. The first start initializes `.data/flowkit.db` and seeds example workflows from `workflows/`.

### Docker (Recommended for self-hosting)

**Docker Compose:**

```bash
docker compose up -d --build
```

**Pre-built multi-arch image (`linux/amd64`, `linux/arm64`):**

```bash
docker run -d --name flowkit \
  -p 127.0.0.1:3000:3000 \
  -v flowkit-data:/data \
  -e FLOWKIT_TOKEN="$(openssl rand -hex 24)" \
  ghcr.io/sffxzzp/flowkit:latest
```

The image bundles Bun, Python, Bash, Go, and common CLI tools under the unprivileged `bun` user. For a lightweight Bun + Bash-only image, build with `--build-arg WITH_PYTHON=0 --build-arg WITH_GO=0`. Put your own reverse proxy with HTTPS in front before exposing it publicly.

---

## Web UI & Builder

| View / Feature | Highlights |
| --- | --- |
| **Dashboard** (`#/`, `#/dashboard`) | KPI cards, pure SVG daily run trend, unhealthy workflows, upcoming cron countdowns, recent failures with replay; `24h` / `7d` / `14d` windows and manual refresh |
| **Workflows** (`#/workflows`) | Grid & list views, 7-day failure badges + **Failed only** filter, category tags & filter, Unicode/Chinese display names, Active/Paused separated sections, built-in starter templates, bundle export/import, direct delete & per-workflow run history |
| **IDE Builder** (`#/workflows/<name>`) | Left pipeline rail with inline trigger editor (friendly cron presets & timezone picker, Poll `format` selector), CodeMirror 6 workbench, language switcher (auto-updates default templates, warns on custom code), visual HTTP Request, Filter & Delay editors, Inputs explorer, collapsible SSE test/run drawer with a **Simulate webhook** tab, and workflow settings for `muteAlerts` / `errorWebhook` |
| **Runs** | Filterable run history, step timeline, live SSE logs, event payload, and parent/child run links for `$.emit()` chains |
| **Snapshots & Diff** | Immutable version snapshots with notes, visual diff against live edits, and 1-click rollback (auto-saves a safety backup snapshot first) |
| **Data Stores** | Per-workflow key-value records with TTL editing, search, CSV export/import, and store management |
| **Secrets & Env** | Store encrypted **Secrets** (never returned to the browser) or visible **Environment Variables** per toggle; shows which workflows reference each key and warns on delete |
| **Settings** | Failure webhook & error event, alert threshold with one-click **Send test**, retention limits, hot backup download, prune now, runtime status |

### Shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘K` / `Ctrl+K` | Open global command palette |
| `⌘S` / `Ctrl+S` | Save current step |
| `⌘Enter` / `Ctrl+Enter` | Test current step |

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

### Data Stores

Each workflow has a persistent key-value namespace exposed as `$.store` (Node/TS) or `pd.store` (Python), and as `pd.inputs["data_store"]` in Python. The same records are managed in the **Data Stores** view and through `/api/data-stores` and `/api/kv`.

| Method (JS / Python) | Behavior |
| --- | --- |
| `get(key)` / `set(key, value, { ttlMs })` (Python: `set(key, value, ttl_ms=...)`) | Read or write a value. A positive `ttlMs` expires the entry; `null` or `0` clears expiry. |
| `delete(key)` | Remove an entry. |
| `keys(prefix?)` | List live keys, optionally filtered by prefix. |
| `incr(key, delta?)` | Atomically add a number to a value (missing keys start at `0`). |
| `setIfAbsent(key, value, opts?)` (Python: `set_if_absent(key, value, ttl_ms=...)`) | Write only when no live entry exists; returns a boolean. |
| `mget(keys)` / `mset(entries, opts?)` (Python: `mset(entries, ttl_ms=...)`) | Read or write several keys at once; `mset` is atomic. |

Expired entries are hidden immediately and removed by maintenance pruning.

---

## Triggers & Step Options

### Triggers

| Type | Behavior |
| --- | --- |
| `webhook` | Mounted at `/hooks/<name>`. Reserved prefixes (`/api`, `/ui`, `/auth`, `/login`, `/metrics`) are rejected. Supports optional HMAC `secret` (`x-flowkit-signature` / `x-hub-signature-256`) and `Idempotency-Key` dedupe. |
| `cron` | 5-field cron schedule with IANA `timezone` and optional `catchUp: true`. |
| `poll` | Polls a URL on an interval (min 10s). `format: "json"` (default) emits items deduped by `idField` (optional dot `path`). `format: "rss"` parses RSS 2.0 `<item>` / Atom `<entry>` (CDATA + XML entities) into `{ id, title, link, published, summary }` and dedupes by `idField` or `id \|\| link \|\| title`. `format: "text"` hashes the response (optional `path` regex extracts a fragment, first match group or whole match) with SHA-256 and emits one `{ url, hash, previousHash, content, changedAt }` event only when the hash changes. First poll always primes without triggering. |
| `event` | Fired when another workflow calls `$.emit(name, payload)`. |
| `manual` | Triggered from the UI, CLI, or API. |

### Workflow-level alerts

Declarative workflows accept `muteAlerts?: boolean` and `errorWebhook?: string | null`:

```ts
export default defineWorkflow({
  name: "checkin",
  triggers: [{ type: "cron", schedule: "0 9 * * *" }],
  muteAlerts: false,
  errorWebhook: "https://open.feishu.cn/open-apis/bot/v2/hook/…",
  steps: [/* … */],
});
```

- `muteAlerts: true` returns from failure notifications before the streak is counted or any alert is sent.
- `errorWebhook` overrides the global **Failure webhook URL** for that workflow only (must be an `http(s)` URL; clear it to inherit the global setting).
- Bundles and TypeScript exports keep `muteAlerts` but intentionally omit `errorWebhook` because alert URLs often embed auth tokens. The MCP `get_workflow` tool reports only `errorWebhookConfigured`.

### Step Options

| Option | Meaning |
| --- | --- |
| `kind` | `"code"` (default), `"http"`, `"delay"`, or `"filter"` |
| `retries` | Extra attempts after failure (falls back to workflow `retries`, then `0`) |
| `retryDelayMs` | Base exponential backoff delay in ms (default `500`) |
| `timeoutMs` | Per-attempt timeout |
| `condition` | JS expression over `steps`, `trigger`, and `$`; skips step when false. Required for `filter` steps, where a false result ends the run with status `exited`. |
| `continueOnError` | Record failure and continue to the next step |
| `packages` | Python only: extra PyPI packages to install |
| `env` | Extra environment variables for the child process |

### HTTP Request Steps

`kind: "http"` steps keep a JSON config in `code`:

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

- `url`, `query`, `headers`, and `body` accept `{{steps.*}}`, `{{trigger.*}}`, and `{{secrets.*}}` placeholders.
- `query` values are URL-encoded automatically. Placeholders inside JSON strings are escaped automatically.
- `failOnError` defaults to `true`. Set it to `false` to record non-2xx responses as successful steps with `ok: false`.
- Imperatively, call `await step.http(name, JSON.stringify(config), opts)`.

### Filter Steps

A declarative filter step ends the run cleanly when its expression is false:

```ts
{ name: "only-paid", kind: "filter", condition: "steps.trigger.event.payload.plan === 'pro'" }
```

Imperatively, call `await step.filter("only-paid", "steps.trigger.event.payload.plan === 'pro'")`.

The run records the step as succeeded with `{ passed: false }`, finishes with status `exited`, and skips later steps. Exited runs are not failures: there is no retry and no error alert.

### Built-in Workflow Templates

The **New workflow** dialog offers four starters (stored as normal editable declarative workflows):

| Template | Flow |
| --- | --- |
| Blank workflow | Manual trigger + one Node step (default) |
| Cron monitor · dedupe · notify | Hourly cron → HTTP GET → Node step using `$.store.setIfAbsent()` → Filter → HTTP POST alert |
| Webhook filter & forward | Webhook POST → Filter on a payload field → HTTP POST forward with `{{steps.trigger.event.body.*}}` |
| Python scheduled script | Daily 09:00 cron → Python top-level script using `pd.store` and `os.environ` |

### Run Chains

When a workflow calls `$.emit(name, payload)` (Node) or `pd.emit(name, payload)` (Python), every triggered child run records the caller in `parent_run_id`. `GET /api/runs/<id>` returns `parentRun` and `childRuns`, and the run detail view links both directions.

---

## Pipedream Compatibility

| Language | Supported |
| --- | --- |
| **Node / TS** | `export default defineComponent({ async run({ steps, $ }) })`, `return` → `steps.<name>.$return_value`, `$.export`, `$.respond`, `$.flow.exit`, `$.store` (TTL, atomic ops), `process.env`, auto npm install |
| **Python** | `def handler(pd)` **and** plain top-level scripts (`if __name__ == "__main__":`), `pd.steps`, `pd.export`, `pd.respond`, `pd.secret`, `pd.emit`, `pd.store` (TTL, atomic ops), `pd.inputs["data_store"]` (incl. `has()`, dict syntax, and null values), `pd.flow.exit`, `exit(0)` / `sys.exit(0)` clean exit, PyPI auto-install (incl. `# pipedream add-package` and aliases such as `Cryptodome` → `pycryptodomex`) |
| **Bash** | `$PIPEDREAM_STEPS` and `$PIPEDREAM_EXPORTS` (`key:json=<json>`) |
| **Go** | `func main()`, `pd.Steps`, `pd.Export`, `pd.Respond`, `pd.Unmarshal` / `pd.MustUnmarshal` |

### Key differences

- **HTTP trigger payload**: Matches Pipedream (`body`, `headers`, `method`, `path`, `query`, `url`) with parsed JSON body keys also spread at the top level of `steps.trigger.event`.
- **No `$.flow.delay` / `$.flow.suspend` / `$.flow.rerun`**: Use declarative `kind: "delay"` steps or `step.delay(name, ms)`.
- **No connected OAuth accounts / destinations**: Store tokens in **Secrets** and call APIs with the built-in HTTP Request step or `fetch` / `requests`.
- **Subprocess isolation**: All code steps run in isolated child processes with `FLOWKIT_*` stripped from `process.env` and `$.store`/`$.secret`/`$.emit` proxied via framed stdio RPC.
- **Paused workflows**: Skip cron, poll, and event triggers and return `503` on webhooks, while allowing manual runs and Builder step tests.

---

## Security & Authentication

Set `FLOWKIT_TOKEN` (e.g., `openssl rand -hex 24`) to protect the UI and admin API:

- Accepts `Authorization: Bearer <token>`, `x-flowkit-token`, or an HMAC-derived `HttpOnly; SameSite=Strict` session cookie from `/login`.
- Cookie-authenticated mutations verify `Origin` matches `Host`.
- Built-in per-IP rate limiter on `/auth/login` and failed token auth attempts: **3 consecutive failures** within 15 minutes trigger a cooldown with exponential backoff (**5m → 10m → 20m → 40m → 60m max**), returning `429` with `Retry-After`.
- By default the limiter uses the TCP peer address, so forged `Fly-Client-IP` / `X-Forwarded-For` headers cannot bypass it. Set `FLOWKIT_TRUST_PROXY=1` behind Nginx / Caddy / Cloudflare and other reverse proxies; trusted headers are read in order `Fly-Client-IP` → `CF-Connecting-IP` → `X-Real-IP` → `X-Forwarded-For` first entry. Fly.io (`FLY_APP_NAME`) is auto-detected unless `FLOWKIT_TRUST_PROXY=0`.
- Settings → **Send test** (`POST /api/settings/test-webhook`) posts a `[flowkit] test alert` through the same payload formatting as failure alerts and shows the target status code.
- Leaving `FLOWKIT_TOKEN` unset keeps the server open — use only on localhost.

---

## Backup & Migration

All application state (workflows, steps, triggers, snapshots, runs, logs, events, KV data stores, secrets, env vars, and settings) lives in a single SQLite file: `<FLOWKIT_DATA_DIR>/flowkit.db`.

To move only declarative workflows (and optionally Data Store records) between instances, use `flowkit bundle export` / `flowkit bundle import` or the Workflows UI. Bundles never include secrets or run history.

1. **Export hot backup** from **Settings** (`GET /api/backup`) or CLI:
   ```bash
   flowkit backup flowkit.db
   ```
2. **Restore on the new host** (while the new instance is stopped):
   ```bash
   cp /path/to/backup/flowkit.db ./data/flowkit.db
   rm -f ./data/flowkit.db-wal ./data/flowkit.db-shm
   ```
3. Set `FLOWKIT_TOKEN` (and any local `workflows/*.ts` files if you maintain code-first files outside the UI), stop the old instance to avoid duplicate triggers, and start the new one.

---

## CLI & API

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
flowkit secrets [list|set|delete]    Manage secrets
flowkit backup [out.db]              Create SQLite hot backup
flowkit restore <in.db>              Restore from backup
flowkit mcp [--url http://host]      Start the MCP server over stdio (local data dir or remote API)
```

Full REST API schema is served at `GET /api/openapi.json`; Prometheus metrics are served at `GET /metrics`; health check is always public at `GET /api/health` and includes detected runtimes. Workflow bundles are also available at `GET /api/workflows/bundle` (`names`, `includeStores=1`) and `POST /api/workflows/bundle/import` (`onConflict`).

Additional v2 endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/dashboard?days=1\|7\|14\|30` | Dashboard KPIs, daily buckets, unhealthy list, upcoming crons, recent failures |
| `GET /api/secrets/usage` | Static secret reference map (workflow → steps); never returns values |
| `POST /api/workflows/{name}/test-webhook` | Dry-run a real webhook Event; returns `{ runId, status, durationMs, response, steps, logs, error }` without alerts |
| `POST /api/mcp` | MCP JSON-RPC 2.0 endpoint (Bearer auth + rate limiting; notifications return `202` with an empty body) |

## MCP Server

`flowkit mcp` speaks line-delimited JSON-RPC 2.0 over stdio (protocol version `2024-11-05`) and exposes 10 tools: `list_workflows`, `get_workflow`, `upsert_workflow`, `toggle_workflow`, `run_workflow`, `list_runs`, `get_run`, `create_snapshot`, `rollback_workflow`, and `get_dashboard`. Stdout carries protocol frames only; logs go to stderr. Secret values are never exposed.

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

**Remote via stdio proxy** (uses the HTTP API, with optional `FLOWKIT_TOKEN`):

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

**Cursor / Claude Desktop / HTTP MCP clients** can point at `https://flowkit.example.com/api/mcp` with an `Authorization: Bearer <FLOWKIT_TOKEN>` header (use the stdio config above for clients that only support stdio servers).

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
| `FLOWKIT_TRUST_PROXY` | unset (auto on Fly.io) | Trust proxy client-IP headers for rate limiting (`1`/`true`/`yes` or `0`/`false`/`no`) |
| `FLOWKIT_URL` | unset | Default server URL for remote CLI commands and `flowkit mcp` remote mode |

See [`.env.example`](.env.example) for a starter template.

---

## Development

```bash
bun run typecheck     # tsc --noEmit
bun run check:ui      # syntax-check UI scripts
bun run check:i18n    # verify en/zh i18n keys match
bun run check:bundle  # verify the editor bundle hash header matches sources and package.json
bun run test          # runtime, CLI, features, and integration tests
bun run test:ui       # Playwright E2E tests
bun run build:ui      # rebuild src/ui/vendor/codemirror.js
```

## Layout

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
