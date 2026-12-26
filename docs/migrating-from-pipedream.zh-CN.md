# 从 Pipedream Workflows 迁移到 flowkit

[English](migrating-from-pipedream.md) | **简体中文** | [← 返回 README](README.zh-CN.md)

如果你正在寻找一个轻量、可自部署的 **Pipedream Workflows** 替代方案（单 Bun 进程 + 单 SQLite 文件，无需 Redis/Postgres），这篇指南会直接说明哪些工作流可以几乎无痛迁移、哪些需要微调，以及什么场景下更适合用其他工具。

---

## 先说清楚：flowkit 适合你的工作流吗？

先把边界讲透，避免白折腾：

| 你在 Pipedream 上的用法 | 是否适合迁到 flowkit？ |
| --- | --- |
| **Python / Node.js / Bash / Go 代码步骤**（定时任务、爬虫监控、签到脚本、API 胶水、Webhook 转发） | **非常适合——几乎直接粘贴即跑** |
| **Webhook、Cron 定时、HTTP/RSS 轮询、Data Stores、Secrets 与环境变量** | **非常适合——全部原生内置** |
| **发送 Slack / Discord / 飞书 / 钉钉 / Telegram 通知**（通过机器人 Webhook） | **非常适合——原生支持** |
| **重度依赖 Pipedream 托管 OAuth 连接器**（Gmail、Google Sheets、Notion、Salesforce 等现成 OAuth 动作） | **不适合**——flowkit 不做托管 OAuth 代理；如果这是核心诉求，建议看 [n8n](https://n8n.io) 或 [Activepieces](https://www.activepieces.com)。 |

如果你的工作流主要是 **代码步骤 + Cron/Webhook + Data Store + API Token**，单个工作流迁移通常只需几分钟。

---

## 直接导入 Pipedream 官方导出文件

Pipedream 官方的 **Export Workflows** 工具（`connect.pipedream.com/@/workflows-export`）会导出一个 `project_export-<id>.zip`，里面包含 `manifest.json` 和每个工作流对应的 JSON 文件（`schema: "workflow.json/2026.01"`）。

flowkit 支持直接导入这些文件：

- **Web 页面导入（`#/workflows`）**：点击工具栏 **「导入」**，直接选择解压出来的 Pipedream 工作流 `.json` 文件。系统会自动识别并转换触发器与步骤；若有需要手动补充的项（如密钥或 OAuth 占位步骤），会自动以暂停状态导入并弹出迁移提示清单。
- **CLI 批量导入整个导出目录**：
  ```bash
  unzip project_export-proj_abc123.zip -d ./pd-export
  flowkit import-pipedream ./pd-export
  # 或直接导入到远端运行中的实例：
  FLOWKIT_TOKEN=your-token flowkit import-pipedream ./pd-export --url https://flowkit.example.com
  ```

**自动转换规则**：
- **触发器**：`http` → Webhook（若启用自定义响应则自动开启 `syncResponse`）、`timer`/`schedule` → Cron、RSS 源 → RSS Poll；其他 App 触发源回退为 `manual` 并给出提示。
- **步骤**：Node / Python / Bash / Go 代码步骤原样保留；内置 `http`、`delay`、`filter` 动作转为 flowkit 原生步骤；不支持的 OAuth 预置动作会生成带原配置注释的 TODO 占位步骤并在清单中列出。
- **脱敏字段（`<redacted>`）**：会在迁移清单中逐项列出，方便去 `#/secrets` 补录。

---

## 概念与 API 一对一映射

| Pipedream | flowkit | 说明 |
| --- | --- | --- |
| **Node.js `defineComponent`** | `export default defineComponent({ async run({ steps, $ }) { ... } })` | 写法一致，`return` 返回值挂在 `steps.<step>.$return_value`。 |
| **Python `def handler(pd)`** | `def handler(pd)` **或** 普通顶层脚本（`if __name__ == "__main__":`） | 两种写法都支持，`exit(0)` / `sys.exit(0)` 视为正常退出。 |
| **Python 依赖包** | 按 `import` 自动安装 + 支持 `# pipedream add-package <pkg>` | 内置常见别名映射（如 `Cryptodome` → `pycryptodomex`）。 |
| **Node npm 依赖** | 按裸导入自动安装（如 `import axios from "axios"`） | 缓存在 `FLOWKIT_DATA_DIR`。 |
| **Data Store（Node）** | `$.store.get/set/delete/keys/incr/setIfAbsent/mget/mset` | 按工作流隔离的 SQLite 持久化 KV，支持可选 `ttlMs`。 |
| **Data Store（Python）** | `pd.store.*` **以及** `pd.inputs["data_store"]` | 支持字典语法（`"k" in ds`、`ds["k"]`、`ds["k"] = v`）与 `has()`。 |
| **环境变量 / Secrets** | **密钥**页面（全加密 `Secret` 模式或可见 `Env` 模式） | 支持 `process.env`、`os.environ`、`$.secret()`、`pd.secret()`、`{{secrets.KEY}}`。 |
| **HTTP Trigger** | Webhook 触发器 `/hooks/<name>` | 与 Pipedream 相同的 `steps.trigger.event` 结构（`body`、`headers`、`method`、`path`、`query`、`url`，且 JSON body 顶层展开）。 |
| **`$.respond()` / `pd.respond()`** | `$.respond({ status, headers, body })` / `pd.respond(...)` | 在工作流设置中开启 **同步响应** 即可直接返回给 Webhook 调用方。 |
| **`$.flow.exit()` / `pd.flow.exit()`** | `$.flow.exit(reason)` / `pd.flow.exit(reason)` 或内置 **Filter** 步骤 | 以 `exited` 状态干净结束（不重试、不触发失败告警）。 |
| **`$.flow.delay()`** | 内置 **Delay** 步骤（`kind: "delay"`）或 `step.delay(name, ms)` | ≥ 5 秒的延时持久化到 SQLite，重启容器后自动恢复。 |
| **Filter 步骤** | 内置 **Filter** 步骤（`kind: "filter"`） | 执行 JS 表达式，`false` 时干净退出。 |
| **HTTP Request 步骤** | 内置 **HTTP 请求**步骤（`kind: "http"`） | 支持 `{{steps.*}}`、`{{trigger.*}}`、`{{secrets.*}}`、`query` 与 `failOnError`。 |
| **托管 OAuth 账号** | 在 **密钥** 中配置 API Key / Personal Access Token / 机器人 Webhook | 无托管 OAuth 代理。 |

---

## 常见迁移对比示例

### 1. Python 定时脚本 + Data Store + Secrets（几乎零改动）

一个典型的 Pipedream Python 脚本：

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

**迁到 flowkit 只需 3 步**：
1. 在 `#/secrets` 新增 `GITHUB_TOKEN`。
2. 新建工作流，配置 **Cron** 触发器并添加一个 **Python** 步骤。
3. 原样粘贴代码——`requests` 会自动装进内置 venv，`pd.inputs["data_store"]` 直接兼容。

---

### 2. Node.js Webhook + 条件过滤 + 同步响应

1. 新建工作流，配置 **Webhook** 触发器（如 `/hooks/stripe-events`，可选 HMAC 验签）并在设置中开启 **同步响应**。
2. 添加内置 **Filter** 步骤，条件填写：
   ```js
   steps.trigger.event.body?.type === "invoice.paid"
   ```
   不匹配的请求会干净退出并返回 HTTP `200`（`status: "exited"`）。
3. 添加 **Node / TypeScript** 步骤调用 `$.respond({ status: 200, body: { ... } })`。
4. 切流前先在编辑器底部的 **模拟 Webhook** 抽屉里干跑验证响应状态码、头和响应体。

---

### 3. 替代托管 OAuth 通知步骤

- **失败告警**：直接在 **系统设置 → 失败告警 Webhook**（或单个工作流的独立 `errorWebhook`）填入飞书、钉钉、Slack、Discord 或 Telegram Bot 地址，flowkit 自动适配消息格式，点 **发送测试** 即可验证。
- **业务通知**：使用内置 **HTTP 请求**步骤调用群机器人 Webhook，Token 放在 **Secrets** 中通过 `{{secrets.*}}` 引用。

---

## 已知差异与避坑清单

- **不支持 `pipedream.script_helpers`**：直接使用 `pd.export(...)`、`pd.respond(...)`、`pd.flow.exit(...)`、`pd.store` 或普通 Python `exit(0)` / `return`。
- **不支持 `$.flow.delay` / `$.flow.suspend` / `$.flow.rerun`**：延时请使用内置 **Delay** 步骤；轮询检测请使用 **Cron** 或 **Poll**（支持 `json` / `rss` / `text` 变更检测）。
- **无托管 OAuth**：统一使用 API Token、Personal Access Token 或机器人 Webhook。
- **单一环境（无 Dev/Prod 割裂）**：保存即生效，通过 **保存快照** 做版本管理、可视 Diff 与一键回滚。
- **已暂停的工作流**：跳过 Cron / Poll / Event 触发并在 Webhook 返回 `503`，但仍可在编辑器里手动单步调试。

---

## 5 步迁移清单

1. **启动 flowkit**（Docker 运行并设置 `FLOWKIT_TOKEN`；经 Cloudflare Tunnel / Nginx / Caddy 反代时加上 `FLOWKIT_TRUST_PROXY=1`）。
2. **录入密钥**（`#/secrets` 按需选择加密 **Secret** 或明文 **Env**）。
3. **逐个迁移并验证**：粘贴代码，在编辑器里用 **测试步骤** 或 **模拟 Webhook** 跑通，保存快照后启用。
4. **切换外部 Webhook 地址** 到 `https://<你的域名>/hooks/<name>`，停用 Pipedream 上的旧任务。
5. **配好告警与备份**：在 **系统设置** 配置失败告警并点 **发送测试**，定期通过 **下载 flowkit.db** 或 **导出包** 备份。
