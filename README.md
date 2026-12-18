# flowkit

Self-hosted automation runtime. Workflows are TypeScript files; triggers are
webhooks, cron schedules, polls, events or the UI; each step is a code step in
Node, Python, Bash or Go. Runs are persisted in SQLite, with a browser builder,
run history, concurrency control, version snapshots with diff and rollback,
and Active / Paused workflow switches.

No external services: one Bun process and one SQLite file (`.data/flowkit.db`).

## Features

- Workflows as code (`defineWorkflow`) or as declarative `steps: [...]` that the
  builder can edit; edits live in SQLite and survive restarts.
- Triggers: webhook (optional HMAC-SHA256 verification), cron with timezone and
  catch-up, HTTP poll with dedupe, workflow-to-workflow events, manual runs.
- Pipedream-style code steps in Node (`defineComponent`), Python (`pd` shim),
  Bash (`$PIPEDREAM_STEPS` / `$PIPEDREAM_EXPORTS`) and Go (`pd.Steps`,
  `pd.Export`); data flows forward as `steps.<name>`.
- Retries with backoff, per-step and whole-run timeouts, conditions,
  `continueOnError`, and durable delays: waits over 5s suspend the run and it
  resumes after a restart.
- Per-workflow concurrency, bounded queues, `Idempotency-Key` dedupe, run
  cancellation, replay of runs and events.
- Single runtime: edits apply immediately to triggers and steps, with an
  Active / Paused switch per workflow; pausing skips scheduled triggers and
  returns `503` on webhooks while manual runs and step tests still work.
- Version snapshots with notes, visual diffs, and rollback; rollback first
  snapshots unsnapshotted live changes so nothing is lost.
- Modern dark-first Web UI with light theme, Chinese / English switching, IDE
  builder, runs and logs, events, data stores, secrets and settings; token auth
  optional via `FLOWKIT_TOKEN`.
- Backup/restore, retention pruning, structured JSON logs, queue and metrics
  endpoints.

## Requirements

- Bun >= 1.2 (the runtime and the CLI run `.ts` files directly).
- Optional, per step language: `python3`, `bash`, and a Go toolchain.

## Quick start

```bash
bun install
bun run dev
```

Then open <http://127.0.0.1:3000/>. The first start creates
`.data/flowkit.db` and prints the mounted webhook routes.

The runtime seeds declarative workflows from `workflows/` on first load;
afterward, all UI edits, imports, and new workflows live in SQLite (surviving
container rebuilds). If `.data/production.db` or `.data/development.db` exist
from an older version, the first start merges them into `flowkit.db` and keeps
the old files as `.legacy.bak`. When both old databases exist, workflows that
live only in `development.db` are imported paused so their triggers do not fire
unexpectedly. If only one old database exists, it becomes `flowkit.db` as-is.

## Writing a workflow

A declarative workflow — the steps are editable in the UI and drawn in the
builder (including durable `kind: "delay"` wait steps):

```ts
// workflows/hello.ts
import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "hello",
  description: "Greets whoever calls the webhook.",
  triggers: [{ type: "webhook", path: "hello", method: "POST" }],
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
});
`,
    },
  ],
});
```

```bash
curl -s -X POST localhost:3000/hooks/hello \
  -H 'content-type: application/json' -d '{"name":"ada"}'
```

Or imperatively, when the flow is easier to express in TypeScript:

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

A step's return value is persisted and exposed to later steps as
`steps.<name>`; `$.export()` adds named values to the same record. The trigger
itself is available as `steps.trigger.event`, `steps.trigger.headers`,
`steps.trigger.query` and `steps.trigger.context`. For webhook triggers
`steps.trigger.event` has Pipedream's request shape (`body`, `headers`,
`method`, `path`, `query`, `url`), with the parsed body also spread at the top
level so `steps.trigger.event.name` keeps working.

## Triggers

| Type     | Fires when                          | Notes                                                          |
| -------- | ----------------------------------- | -------------------------------------------------------------- |
| `webhook`| An HTTP request hits its path       | Mounted at `/hooks/<name>` (reserved `/api`, `/ui`, `/auth`, `/login`, `/metrics` rejected); old `/hooks/development/…` and `/hooks/production/…` paths still work with a warning; optional `secret` verifies `x-flowkit-signature: sha256=<hex>` (or `x-hub-signature-256`) |
| `cron`   | A 5-field schedule matches          | `timezone` supported; `catchUp: true` runs once for fires missed while down. Runs when the workflow is enabled |
| `poll`   | An interval elapses                 | Polls a URL, emits one event per new item, dedupes on `idField`; minimum 10s |
| `event`  | Another workflow calls `$.emit(name)`| Enabled workflows listening for the event                          |
| `manual` | UI, CLI or API run                  | The default when no trigger is declared                        |

Webhook requests accept an `Idempotency-Key` header (or `idempotencyKey` in the
JSON body) to return the original run id instead of starting another run.

## Step options

Every step accepts:

| Option            | Meaning                                                     |
| ----------------- | ----------------------------------------------------------- |
| `kind`            | `"code"` (default) or `"delay"` (declarative durable wait using `delayMs`) |
| `retries`         | Extra attempts after the first failure (default `0`)        |
| `retryDelayMs`    | Base backoff, doubled per retry (default `500`)             |
| `timeoutMs`       | Per-attempt timeout                                         |
| `condition`       | JS expression over `steps` / `trigger` / `$`; false skips   |
| `continueOnError` | Record the failure and keep going                           |
| `packages`        | Python only: PyPI packages to install for the step          |
| `env`             | Extra environment variables for the child process           |

Workflow-level knobs: `concurrency` (parallel runs, default 1), `maxQueue`
(buffered events before dropping, default 100), `timeoutMs` (whole run, default
60000), `syncResponse` (wait and forward `$.respond()`).

## The `$` helper

| Member               | Purpose                                                       |
| -------------------- | ------------------------------------------------------------- |
| `$.runId`, `$.workflow` | Current run identifiers                                    |
| `$.export(key, value)`  | Attach a named value readable by later steps and history   |
| `$.respond(res)`        | Answer a `syncResponse` webhook                           |
| `$.flow.exit(reason?)`  | Stop the run as `exited`                                  |
| `$.secret(name)`        | Read a secret (SQLite store, then `process.env`)           |
| `$.store`               | Persistent key/value store scoped to this workflow         |
| `$.emit(name, payload)` | Trigger every workflow listening for the event             |
| `$.log/warn/error`      | Step-attributed log lines                                  |

## Pipedream compatibility

Code steps follow Pipedream's conventions, so most steps migrate by pasting
code and renaming the language. What works as in Pipedream:

| Area    | Supported                                                                    |
| ------- | ---------------------------------------------------------------------------- |
| Node    | `export default defineComponent({ async run({ steps, $ }) })`, `return` → `steps.<name>.$return_value`, `$.export`, `$.respond`, `$.flow.exit`, `process.env`, automatic package install |
| Python  | `def handler(pd)`, `pd.steps`, returning a dict, `pd.export`, `pd.respond`, `pd.secret`, `pd.emit`, `pd.flow.exit`, `print` → logs, PyPI auto-install (incl. `# pipedream add-package`) |
| Bash    | `$PIPEDREAM_STEPS` and `$PIPEDREAM_EXPORTS` with `key:json=<json>` lines      |
| Go      | `func main()`, `pd.Steps`, `pd.Export`, `pd.Respond`, `pd.Unmarshal` / `pd.MustUnmarshal`, `pd.StepsEnv` / `pd.ExportsEnv` |
| Data    | `steps.trigger.event`, `steps.trigger.event.body` plus `headers`, `method`, `path`, `query`, `url` for HTTP triggers, `steps.trigger.context` (`id`, `ts`, `workflow_name`), `steps.<name>` |

Known differences when porting a Pipedream workflow:

- **HTTP trigger shape.** Pipedream wraps the request as
  `steps.trigger.event.body` plus `headers`, `method`, `path`, `query`, `url`,
  and that shape is available here too. `steps.trigger.event` additionally
  spreads the parsed body at the top level, so code written against the earlier
  shape (`steps.trigger.event.name`) keeps working. If the body itself has a
  `body`, `headers`, `method`, `path`, `query` or `url` key, the Pipedream
  field wins; read the original under `.body`.
- **No `$.flow.delay` / `$.flow.suspend` / `$.flow.rerun`, no `$.context`.**
  Use declarative `kind: "delay"` steps or imperative `step.delay(name, ms)` — waits ≥ 5s
  suspend the run in SQLite and resume after a restart.
- **No destinations or connected accounts.** `$.send.*`, `$.service`, app props
  and `this.<app>.$auth` are unavailable; keep tokens in Secrets and call the
  API with `fetch`. Sources/app triggers become webhook, poll or cron triggers.
- **All 4 languages run in isolated child processes** (with `FLOWKIT_*` control
  vars stripped from `process.env` and `$.store`/`$.secret`/`$.emit` proxied via
  a local fd pipe RPC). Node steps run on Bun as ESM/TS in a fresh subprocess,
  and missing npm packages are installed under `${FLOWKIT_DATA_DIR}/node_modules`
  (override the binary with `FLOWKIT_BUN`). Cancelling a running step terminates
  the child process immediately.
- **Triggers run only when the workflow is enabled.** Paused workflows skip
  cron, poll and event dispatch, and their webhooks return `503`. Manual runs
  and builder step tests are still allowed while paused.
- **Python `pd.flow.exit()` exits immediately** instead of at the end of the
  step. Go steps cache compiled binaries by content hash under
  `${FLOWKIT_DATA_DIR}/go-bin` and need a Go toolchain on `PATH` (or `FLOWKIT_GO`).

## Snapshots, rollback and pausing

There is one runtime and one database. Saving a step, trigger or workflow
setting takes effect immediately: webhooks, cron, polls and events reload
right away. Every workflow has an Active / Paused switch. Pausing stops its
triggers and makes its webhooks return `503 { "error": "workflow is paused" }`,
but manual runs and step tests still work for safe debugging.

Snapshots record the current steps and metadata with an optional note. The UI
shows live changes against the active snapshot and can roll back to any
earlier version. If the live workflow differs from the active snapshot when
you roll back, flowkit first saves an automatic backup snapshot so edits are
never lost. Rolling back keeps the current Active / Paused state.

```bash
flowkit disable api-sync
flowkit snapshot api-sync --note "tighten retries"
flowkit versions api-sync
flowkit rollback api-sync 3
flowkit enable api-sync
```

`flowkit deploy` remains as a deprecated alias for `flowkit snapshot`.

## Secrets

Secrets live in the single SQLite database and are also read from
`process.env` as a fallback. Manage them in the UI (Settings → Secrets),
through the API, or:

```bash
flowkit secrets list
flowkit secrets set SLACK_BOT_TOKEN xoxb-…
flowkit secrets delete SLACK_BOT_TOKEN
```

## CLI

```text
flowkit dev [--port N] [--host H]    UI + API + single scheduler + recovery
flowkit list                         list workflows with ACTIVE / PAUSED state
flowkit run <workflow> [--payload '<json>'] [--file path] [--url URL]
flowkit enable <workflow> [--url URL]
flowkit disable <workflow> [--url URL]
flowkit snapshot <workflow> [--note "..."] [--json] [--url URL]
flowkit versions <workflow> [--json] [--url URL]
flowkit rollback <workflow> <version> [--json] [--url URL]
flowkit logs [workflow] [--limit N] [--json]
flowkit show <runId> [--json]
flowkit resume [runId]               resume a suspended run (or interrupted runs)
flowkit events [workflow] [--limit N] [--json]
flowkit replay <eventId|runId>
flowkit export <workflow> [--out file.ts]
flowkit secrets [list|set KEY VALUE|delete KEY]
flowkit backup [out.db]
flowkit restore <in.db>
```

## HTTP API and auth

The API is JSON under `/api`, with `/api/health` always open (used by the
Docker healthcheck) and `/api/session` reporting whether auth is enabled and
the current actor. There is no environment selector: old `?env=` query
parameters and `x-flowkit-env` headers are ignored. Set `FLOWKIT_TOKEN` to
require auth, accepted as a bearer token, an `x-flowkit-token` header, or an
HMAC-signed HttpOnly session cookie from `POST /auth/login` (`/login`);
cookie-authenticated mutations are Origin-checked. Unset keeps the server open,
which is only safe on localhost, since the UI can read secrets and download
the database.

Webhooks use bare paths such as `/hooks/hello`. A request to
`/hooks/production/hello` or `/hooks/development/hello` falls back to
`/hooks/hello` and logs one warning so older callers keep working.

## Docker

```bash
docker compose up -d --build
```

The image includes Bun (which runs both the server and Node code steps),
Python, Bash, Go and common CLI tools, drops to the unprivileged `bun` user,
and stores state in the `/data` volume. For a lightweight Bun + Bash-only image,
pass `--build-arg WITH_PYTHON=0 --build-arg WITH_GO=0`. Compose binds
`127.0.0.1:3000:3000` on purpose — put your own reverse proxy and auth in front
before exposing it.

The Docker workflow builds multi-architecture images for `linux/amd64` and
`linux/arm64`, and pushes them to GHCR on every push to `main` (`latest`,
`main`, `sha-…`) and every `v*` tag (`1.2.0`, `1.2`, `latest`). Docker pulls the
matching architecture automatically, so the same tag works on x86 servers and
ARM servers. Compiled Go binaries and build caches live in `/data/go-bin` and `/data/go-cache`, so compiled
steps are reused across restarts and image upgrades as long as `/data` is a
persistent volume. Pull the published image with:

```bash
docker run -d --name flowkit -p 127.0.0.1:3000:3000 -v flowkit-data:/data \
  ghcr.io/sffxzzp/redream:latest
```

### Fly.io

`fly.toml` uses app `redream` and region `iad` from Fly.io Launch and runs
flowkit as one always-on Machine with a persistent volume mounted at `/data`,
reachable at `https://redream.fly.dev` over HTTPS. The SQLite database and
the in-process scheduler need exactly one Machine, so keep `--ha=false` and do
not scale above one. If your app has another name or region, change `app` and
`primary_region` in `fly.toml` and use the same values below.

Fly Launch already created app `redream`; for a fresh app, run
`fly apps create redream` first. Before the first deploy, sign in and check
`fly volumes list`; if there is no `flowkit_data` volume in `iad`, create it
with `fly volumes create flowkit_data --region iad --size 1`. Then set the
admin token and deploy:

```bash
fly auth login
token="$(openssl rand -hex 24)"; echo "$token"   # save this for the login page
fly secrets set FLOWKIT_TOKEN="$token"
fly deploy --ha=false
```

If an earlier deploy already started two Machines, run `fly scale count 1`
before deploying. Once one Machine is running, `fly deploy --ha=false` updates
it in place and keeps the volume. The first deploy can also create the volume
from `initial_size` when no Machine exists yet.

Set `FLOWKIT_TOKEN` before the first deploy and keep the value: without it the
public UI and API are open to anyone, because they can read secrets and
download the database. Webhook routes stay public so external services can
call them. Open `https://redream.fly.dev/login` and sign in with the token.
Deploys briefly stop the single Machine while the volume stays attached;
`fly logs` shows startup output and `fly status` shows the Machine. The config
keeps Fly Launch's 256MB Machine with 512MB swap, which gives cold Go builds
room without raising memory; raise `memory` under `[[vm]]` and redeploy if
larger steps still run out of memory.

## Configuration

| Variable                  | Default        | Purpose                                        |
| ------------------------- | -------------- | ---------------------------------------------- |
| `PORT` / `HOST`           | `3000` / `127.0.0.1` | UI/API listener                          |
| `FLOWKIT_DATA_DIR`        | `.data`        | SQLite and run state                           |
| `FLOWKIT_WORKFLOWS`       | `workflows`    | Workflow directory                             |
| `FLOWKIT_TOKEN`           | unset          | Require this token for the UI/API              |
| `FLOWKIT_ACTOR`           | `local`        | Name recorded on snapshots                     |
| `FLOWKIT_MAX_ACTIVE_RUNS` | `0`            | Global cap on concurrent runs (0 = unlimited)  |
| `FLOWKIT_LOG_FORMAT`      | `text`         | `text` or `json`                               |
| `FLOWKIT_URL`             | unset          | Default server URL for CLI remote commands     |

Secrets may also be supplied as ordinary environment variables; `.env` is
loaded on start (see `.env.example`).

## Development

```bash
bun run typecheck     # tsc --noEmit
bun run test          # runtime, CLI, features and integration suites
bun run test:ui       # Playwright smoke tests against a fixture server
bun run build:ui      # rebuild src/ui/vendor/codemirror.js from editor-src.js
```

## Layout

```text
src/cli.ts            CLI and the dev server entry point
src/sdk/              defineWorkflow and the public types
src/runtime/          store, runner, scheduler, queue, snapshots, code steps
src/server/           HTTP API, auth, webhook route mounting
src/ui/               browser UI (plain JS + vendored CodeMirror bundle)
workflows/            example workflows
test/                 runtime, CLI, integration and Playwright suites
```
