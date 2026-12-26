# Migrating from Pipedream Workflows to flowkit

**English** | [简体中文](migrating-from-pipedream.zh-CN.md) | [← Back to README](../README.md)

If you are looking for a lightweight, self-hosted alternative to **Pipedream Workflows** — a single Bun process and a single SQLite file with no Redis or Postgres — this guide shows what moves over directly, what needs a small tweak, and when another tool is a better fit.

---

## First: Is flowkit the right fit for your workflows?

Be honest up front so you don't waste an afternoon:

| Your Pipedream usage | Fit for flowkit? |
| --- | --- |
| **Python / Node.js / Bash / Go code steps** (cron jobs, scrapers, monitors, API glue, webhook routers) | **Yes — nearly drop-in** |
| **Webhooks, Cron schedules, HTTP Poll / RSS, Data Stores, Secrets & Env vars** | **Yes — built in** |
| **Notifications to Slack, Discord, Feishu, DingTalk, Telegram** (via bot/incoming webhooks) | **Yes — built in** |
| **Heavy reliance on Pipedream's managed OAuth connectors** (Gmail, Google Sheets, Notion, Salesforce, HubSpot pre-built actions) | **No** — flowkit does not host OAuth apps. Look at [n8n](https://n8n.io) or [Activepieces](https://www.activepieces.com) if managed OAuth is your core requirement. |

If most of your workflows are **code steps + Cron/Webhooks + Data Stores + API tokens**, migrating typically takes a few minutes per workflow.

---

## Import Directly from Pipedream's Official Export

Pipedream's **Export Workflows** tool (`connect.pipedream.com/@/workflows-export`) downloads a `project_export-<id>.zip` containing `manifest.json` and one JSON file per workflow (`schema: "workflow.json/2026.01"`).

flowkit can import these files directly:

- **In the Web UI (`#/workflows`)**: Click **Import** and select any exported Pipedream `.json` workflow file. flowkit auto-detects the Pipedream format, converts triggers and steps, pauses the workflow if follow-up is needed, and shows a migration checklist dialog.
- **In bulk via CLI** (entire unzipped export folder):
  ```bash
  unzip project_export-proj_abc123.zip -d ./pd-export
  flowkit import-pipedream ./pd-export
  # Or import into a running remote instance:
  FLOWKIT_TOKEN=your-token flowkit import-pipedream ./pd-export --url https://flowkit.example.com
  ```

**What the importer converts automatically:**
- **Triggers**: `http` → Webhook (with `syncResponse` if custom response is enabled), `timer`/`schedule` → Cron, RSS `source` → RSS Poll; other app sources fall back to `manual` with a warning.
- **Steps**: Node/Python/Bash/Go code steps are preserved verbatim; built-in `http`, `delay`, and `filter` actions convert to native flowkit steps; unsupported OAuth app actions become clearly commented TODO placeholder steps and are listed in the warning summary.
- **Redacted props (`<redacted>`)**: Flagged in the migration summary so you know which keys to add on `#/secrets`.

---

## Concept & API Mapping

| Pipedream | flowkit | Notes |
| --- | --- | --- |
| **Node.js `defineComponent`** | `export default defineComponent({ async run({ steps, $ }) { ... } })` | Same shape. `return` value is exposed as `steps.<step>. $return_value` (`steps.<step>.$return_value`). |
| **Python `def handler(pd)`** | `def handler(pd)` **or** plain top-level script (`if __name__ == "__main__":`) | Both work out of the box. `exit(0)` / `sys.exit(0)` exits cleanly. |
| **Python packages** | Auto-installed from imports + `# pipedream add-package <pkg>` | Includes common aliases (e.g. `Cryptodome` → `pycryptodomex`). |
| **Node npm packages** | Auto-installed from bare imports (`import axios from "axios"`) | Cached under `FLOWKIT_DATA_DIR`. |
| **Data Store (Node)** | `$.store.get/set/delete/keys/incr/setIfAbsent/mget/mset` | Persistent per-workflow SQLite KV with optional `ttlMs`. |
| **Data Store (Python)** | `pd.store.*` **and** `pd.inputs["data_store"]` | Supports dict syntax (`"k" in ds`, `ds["k"]`, `ds["k"] = v`) and `has()`. |
| **Environment Variables / Secrets** | **Secrets** page (`Secret` hidden mode or visible `Env` mode) | Accessible via `process.env`, `os.environ`, `$.secret()`, `pd.secret()`, or `{{secrets.KEY}}`. |
| **HTTP Trigger** | Webhook trigger at `/hooks/<name>` | Same `steps.trigger.event` shape (`body`, `headers`, `method`, `path`, `query`, `url`, plus JSON body spread at top level). |
| **`$.respond()` / `pd.respond()`** | `$.respond({ status, headers, body })` / `pd.respond(...)` | Enable **Sync response** on the workflow to return it directly to the webhook caller. |
| **`$.flow.exit()` / `pd.flow.exit()`** | `$.flow.exit(reason)` / `pd.flow.exit(reason)` or built-in **Filter** step | Ends the run cleanly with status `exited` (no retry, no failure alert). |
| **`$.flow.delay()`** | Built-in **Delay** step (`kind: "delay"`) or `step.delay(name, ms)` | Delays ≥ 5s persist in SQLite and resume after container restarts. |
| **Filter step** | Built-in **Filter** step (`kind: "filter"`) | Evaluates a JS expression; `false` exits cleanly. |
| **HTTP Request step** | Built-in **HTTP Request** step (`kind: "http"`) | Supports `{{steps.*}}`, `{{trigger.*}}`, `{{secrets.*}}`, `query`, and `failOnError`. |
| **Connected OAuth Account** | API Key / Personal Access Token / Bot Webhook in **Secrets** | No managed OAuth token broker. |

---

## Side-by-Side Migration Examples

### 1. Python scheduled script + Data Store + Secrets (Zero code changes)

A typical Pipedream Python step using `pd.inputs["data_store"]` and `os.environ`:

```python
import os, requests

def handler(pd: "pipedream"):
    datastore = pd.inputs["data_store"]
    old_ver = datastore["app"]["version"] if "app" in datastore else "0.0.0"

    res = requests.get("https://api.github.com/repos/owner/repo/releases/latest")
    new_ver = res.json()["tag_name"].lstrip("v")

    if new_ver != old_ver:
        requests.post(
            "https://api.github.com/repos/you/repo/dispatches",
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": "token " + os.environ["GITHUB_TOKEN"],
            },
            json={"event_type": "build-on-demand"},
        )
        datastore["app"] = {"version": new_ver}
        return {"triggered": True, "version": new_ver}

    return {"triggered": False}
```

**In flowkit:**
1. Add `GITHUB_TOKEN` on the **Secrets** page (`#/secrets`).
2. Create a workflow with a **Cron** trigger and one **Python** step.
3. Paste the exact same code — `requests` is auto-installed into the managed venv, and `pd.inputs["data_store"]` works as-is.

---

### 2. Node.js Webhook + Filter + Sync Response

**Pipedream:**
- HTTP trigger → Node step checking `steps.trigger.event.body.plan` → `$.flow.exit()` or `$.respond()`.

**In flowkit:**
1. Create a workflow with a **Webhook** trigger (e.g. `/hooks/stripe-events`, optional HMAC secret) and enable **Sync response** in workflow settings.
2. Add a built-in **Filter** step with condition:
   ```js
   steps.trigger.event.body?.type === "invoice.paid"
   ```
   Non-matching webhooks exit cleanly with HTTP `200` and `status: "exited"`.
3. Add a **Node / TypeScript** step:
   ```ts
   export default defineComponent({
     async run({ steps, $ }) {
       const invoice = steps.trigger.event.body.data.object;
       $.respond({ status: 200, body: { received: invoice.id } });
       return { invoiceId: invoice.id };
     },
   });
   ```
4. Test directly inside the Builder's **Simulate webhook** drawer tab before pointing real traffic at `/hooks/stripe-events`.

---

### 3. Replacing a Managed OAuth Notification Step

If you previously used Pipedream's Slack / Discord / Telegram OAuth action just to send a message:

- **For workflow failure alerts**: Paste your Slack, Discord, Feishu, DingTalk, or Telegram Bot webhook URL into **Settings → Failure webhook URL** (or per-workflow `errorWebhook`). flowkit auto-adapts the JSON payload for all five platforms, and you can verify it with **Send test**.
- **For normal workflow notifications**: Use a built-in **HTTP Request** step pointing to your incoming webhook URL with `{{secrets.WEBHOOK_URL}}` or `{{secrets.BOT_TOKEN}}`.

---

## Known Differences & Gotchas

- **No `pipedream.script_helpers`**: Use `pd.export(...)`, `pd.respond(...)`, `pd.flow.exit(...)`, and `pd.store` directly (or plain Python `exit(0)` / `return`).
- **No `$.flow.delay` / `$.flow.suspend` / `$.flow.rerun`**: Split delays into a built-in **Delay** step (`kind: "delay"`). For polling/re-checking, use a **Cron** or **Poll** trigger (`json`, `rss`, or `text` change detection).
- **No managed OAuth apps**: Use Personal Access Tokens, API keys, service accounts, or bot webhooks stored in **Secrets**.
- **Single environment (no Dev/Prod split)**: Edits in the Builder take effect immediately. Use **Save snapshot** for version history, visual diff, and 1-click rollback.
- **Paused workflows**: Skip cron, poll, and event triggers and return `503` on webhooks, while still letting you test steps manually in the Builder.

---

## Quick Migration Checklist

1. **Spin up flowkit** (`docker run` or `docker compose up -d` with `FLOWKIT_TOKEN` set; add `FLOWKIT_TRUST_PROXY=1` if behind Cloudflare Tunnel / Nginx / Caddy).
2. **Import your tokens** on `#/secrets` (choose encrypted **Secret** or visible **Env** mode per key).
3. **Move one workflow at a time**: start from a built-in template or paste your code step, test it inline with **Test step** or **Simulate webhook**, save a snapshot, and toggle **Active**.
4. **Cut over external webhooks** to `https://<your-domain>/hooks/<name>` and pause the old workflow on Pipedream.
5. **Set up alerts & backups**: configure your failure webhook in **Settings**, click **Send test**, and bookmark **Download flowkit.db** (or `flowkit bundle export` for portable JSON backups).
