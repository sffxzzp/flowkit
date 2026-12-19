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
  - **HTTP Request** (built-in no-code request step with `{{steps.*}}`, `{{trigger.*}}`, and `{{secrets.*}}` interpolation)
  - **Delay** (durable waits ≥ 5s persist in SQLite and resume after restarts)
- **Flexible triggers**: Webhooks (`/hooks/<name>` with optional HMAC-SHA256 verification and idempotency keys), Cron (preset & IANA timezone pickers + catch-up), HTTP Poll (with dedupe), internal Events, and Manual runs.
- **Modern bilingual IDE Builder**: Obsidian Dark / Porcelain Light themes, live 中文 / EN switching without losing drafts, CodeMirror 6 editor, non-blocking step drafts, `⌘K` command palette, drag-to-reorder steps, inline step testing, SSE live log streaming, workflow categories & Unicode display names, grid/list views with separated Active/Paused sections, and version snapshots with visual diff & rollback.
- **Reliability**: Workflow-level default retries + per-step retry overrides with exponential backoff, per-step and whole-run timeouts, JS step conditions, `continueOnError`, concurrency limits, bounded queues, and run cancellation.
- **Security & Operations**: Optional token auth (`FLOWKIT_TOKEN`) with HMAC-signed `HttpOnly` session cookies, SameSite/Origin checks, per-IP brute-force rate limiting (3 failed attempts → 5m–60m exponential backoff), dual-mode Secrets (encrypted/hidden) vs visible Environment Variables, SQLite hot backup/restore, retention pruning, OpenAPI (`/api/openapi.json`), and Prometheus metrics (`/metrics`).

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

Open <http://127.0.0.1:3000/>. The first start initializes `.data/flowkit.db` and seeds example workflows from `workflows/`.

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
| **Workflows** | Grid & list views, category tags & filter, Unicode/Chinese display names, Active/Paused separated sections, direct delete & per-workflow run history |
| **IDE Builder** (`#/workflows/<name>`) | Left pipeline rail with inline trigger editor (friendly cron presets & timezone picker), CodeMirror 6 workbench, language switcher (auto-updates default templates, warns on custom code), visual HTTP Request & Delay editors, Inputs explorer, collapsible SSE test/run drawer |
| **Snapshots & Diff** | Immutable version snapshots with notes, visual diff against live edits, and 1-click rollback (auto-saves a safety backup snapshot first) |
| **Secrets & Env** | Store encrypted **Secrets** (never returned to the browser) or visible **Environment Variables** per toggle |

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

## Triggers & Step Options

### Triggers

| Type | Behavior |
| --- | --- |
| `webhook` | Mounted at `/hooks/<name>`. Reserved prefixes (`/api`, `/ui`, `/auth`, `/login`, `/metrics`) are rejected. Supports optional HMAC `secret` (`x-flowkit-signature` / `x-hub-signature-256`) and `Idempotency-Key` dedupe. |
| `cron` | 5-field cron schedule with IANA `timezone` and optional `catchUp: true`. |
| `poll` | Polls a URL on an interval (min 10s), emits new items deduped by `idField`. |
| `event` | Fired when another workflow calls `$.emit(name, payload)`. |
| `manual` | Triggered from the UI, CLI, or API. |

### Step Options

| Option | Meaning |
| --- | --- |
| `kind` | `"code"` (default), `"http"`, or `"delay"` |
| `retries` | Extra attempts after failure (falls back to workflow `retries`, then `0`) |
| `retryDelayMs` | Base exponential backoff delay in ms (default `500`) |
| `timeoutMs` | Per-attempt timeout |
| `condition` | JS expression over `steps`, `trigger`, and `$`; skips step when false |
| `continueOnError` | Record failure and continue to the next step |
| `packages` | Python only: extra PyPI packages to install |
| `env` | Extra environment variables for the child process |

---

## Pipedream Compatibility

| Language | Supported |
| --- | --- |
| **Node / TS** | `export default defineComponent({ async run({ steps, $ }) })`, `return` → `steps.<name>.$return_value`, `$.export`, `$.respond`, `$.flow.exit`, `process.env`, auto npm install |
| **Python** | `def handler(pd)` **and** plain top-level scripts (`if __name__ == "__main__":`), `pd.steps`, `pd.export`, `pd.respond`, `pd.secret`, `pd.emit`, `pd.store`, `pd.inputs["data_store"]` (incl. `has()` and dict syntax), `pd.flow.exit`, `exit(0)` / `sys.exit(0)` clean exit, PyPI auto-install (incl. `# pipedream add-package` and aliases such as `Cryptodome` → `pycryptodomex`) |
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
- Leaving `FLOWKIT_TOKEN` unset keeps the server open — use only on localhost.

---

## Backup & Migration

All application state (workflows, steps, triggers, snapshots, runs, logs, events, KV data stores, secrets, env vars, and settings) lives in a single SQLite file: `<FLOWKIT_DATA_DIR>/flowkit.db`.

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
flowkit secrets [list|set|delete]    Manage secrets
flowkit backup [out.db]              Create SQLite hot backup
flowkit restore <in.db>              Restore from backup
```

Full REST API schema is served at `GET /api/openapi.json`; Prometheus metrics are served at `GET /metrics`; health check is always public at `GET /api/health`.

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
| `FLOWKIT_URL` | unset | Default server URL for remote CLI commands |

See [`.env.example`](.env.example) for a starter template.

---

## Development

```bash
bun run typecheck     # tsc --noEmit
bun run test          # runtime, CLI, features, and integration tests
bun run test:ui       # Playwright E2E tests
bun run build:ui      # rebuild src/ui/vendor/codemirror.js
```

## Layout

```text
src/cli.ts            CLI and dev server entry point
src/sdk/              defineWorkflow and public TypeScript types
src/runtime/          runtime, SQLite store/, snapshots, scheduler, queue, code/ runners
src/server/           HTTP server, auth & rate limiter, context, routes/
src/ui/               bilingual dark/light SPA (lib/, views/, CodeMirror 6 bundle)
workflows/            example workflows
test/                 unit, integration, and Playwright UI suites
```

## License

[MIT](LICENSE) © 2026 sffxzzp
