# flowkit

[English](../README.md) | **简体中文** | [从 Pipedream 迁移 →](migrating-from-pipedream.zh-CN.md)

一个可自部署的 **Pipedream Workflows** 替代方案。只需单个 Bun 进程 + 单一 SQLite 数据库文件，即可在自己的服务器上运行 Pipedream 风格的自动化工作流——无需 Redis、PostgreSQL 或任何外部依赖服务。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](../LICENSE)
[![Bun >= 1.2](https://img.shields.io/badge/Bun-%3E%3D1.2-black)](https://bun.sh)
[![Docker](https://img.shields.io/badge/Docker-amd64%20%7C%20arm64-2496ED)](https://github.com/sffxzzp/flowkit/pkgs/container/flowkit)

<p align="center">
  <img src="screenshots/dashboard.png" alt="flowkit 运维仪表盘" width="100%" />
</p>
<p align="center">
  <img src="screenshots/builder.png" alt="flowkit 工作流编辑器" width="100%" />
</p>

---

## 核心亮点

- **单进程 + 单 SQLite 文件** — 工作流、步骤、触发器、快照、运行记录、日志、事件、KV 数据存储、密钥与系统设置全部保存在 `.data/flowkit.db` 中。修改即时生效，版本快照支持可视化 Diff 与一键回滚。
- **多语言 + 内置无代码步骤** — 支持 **Node/TS**、**Python**（`def handler(pd)` 或普通顶层脚本）、**Bash**、**Go**，同时内置 **HTTP 请求**、**条件过滤（Filter）** 与持久化 **延时（Delay）** 步骤。
- **丰富触发器** — Webhook（`/hooks/<name>`，支持 HMAC-SHA256 验签与幂等键）、Cron（友好预设、IANA 时区选择、漏跑补偿）、HTTP 轮询（支持 **JSON**、**RSS 2.0 / Atom** 与 **SHA-256 文本变更检测**）、内部事件（`$.emit`）以及手动触发。
- **现代化双语 IDE 界面** — 支持中英实时切换、Obsidian Dark / Porcelain Light 双主题、CodeMirror 6 编辑器、SSE 实时日志、内置 **模拟 Webhook** 调试抽屉、`⌘K` 命令面板、内置启动模板与移动端自适应布局。
- **内置 Data Stores 与整包迁移** — 每个工作流自带持久化 KV 存储（`$.store` / `pd.store`），支持 TTL 过期、原子自增 `incr`、`setIfAbsent`、`mget`/`mset`、前缀 `keys()`、CSV 导入导出，以及便携 JSON Bundle 整包导入导出。
- **内置 MCP Server（AI Agent 原生接入）** — 零依赖实现 JSON-RPC 2.0（`flowkit mcp` stdio + `POST /api/mcp`），让 Claude / Cursor 等 AI 工具可直接查询、编写、单步测试、快照并运行工作流，绝不暴露密钥明文。
- **生产级可靠性与安全** — 工作流/步骤级重试（指数退避）、超时自动终止子进程与 HTTP 请求、工作流级静音/独立告警覆写（自动适配 Slack / Discord / 飞书 / 钉钉 / Telegram）、Token 鉴权 + 单 IP 防爆破限流、密钥静态引用追踪、热备份与线上 `VACUUM`。

---

## 快速开始

### Docker（推荐自部署方式）

**直接使用多架构预构建镜像（`linux/amd64`、`linux/arm64`）：**

```bash
docker run -d --name flowkit \
  -p 127.0.0.1:3000:3000 \
  -v flowkit-data:/data \
  -e FLOWKIT_TOKEN="$(openssl rand -hex 24)" \
  ghcr.io/sffxzzp/flowkit:latest
```

**或使用 Docker Compose：**

```bash
docker compose up -d --build
```

默认镜像以非 root 的 `bun` 用户运行，内置 Bun、Python、Bash、Go 及常用 CLI 工具。如需精简版（仅 Bun + Bash），构建时可加 `--build-arg WITH_PYTHON=0 --build-arg WITH_GO=0`。公网部署建议前置 HTTPS 反向代理（Cloudflare Tunnel、Caddy、Nginx 等）并配置 `FLOWKIT_TRUST_PROXY=1`。

### 本地运行（Bun）

需要 **Bun >= 1.2**；按需可选安装 `python3`、`bash`、`go`。

```bash
git clone https://github.com/sffxzzp/flowkit.git
cd flowkit
bun install
bun run dev
```

浏览器打开 <http://127.0.0.1:3000/>。默认首页（`#/`）为 **Dashboard**，工作流列表位于 `#/workflows`。

---

## 生产部署与安全建议

由于 flowkit 本身可执行任意代码步骤且支持完整 SQLite 热备份（`GET /api/backup`），请将 Web UI 与 `/api/*` 视为**高权限管理面**。切勿将 `3000` 端口直接暴露到公网：保持 Docker 仅绑定 `127.0.0.1:3000:3000`（或置于内部 Docker 网络、不映射宿主机端口），并始终配置高强度随机 `FLOWKIT_TOKEN` 作为纵深防御。

按是否需要接收公网 Webhook 选择部署方案：

1. **Tailscale（零公网攻击面，最推荐用于定时 / 轮询 / 内网任务）**
   容器只监听 `127.0.0.1:3000` 且 VPS 不开任何入站端口，仅对自己的 Tailnet 设备提供 HTTPS：
   ```bash
   tailscale serve https / http://127.0.0.1:3000
   ```
   公网完全不可见管理界面，手机/电脑安装 Tailscale 即可直接访问 Dashboard、CLI 与 MCP。

2. **Cloudflare Tunnel + Cloudflare Access（兼顾公网 Webhook 与零信任管理面）**
   用 `cloudflared` 转发到 `http://127.0.0.1:3000`（若 `cloudflared` 在同一 Docker Compose 网络中，可直接去掉 `ports:` 并指向 `http://flowkit:3000`），并开启 `FLOWKIT_TRUST_PROXY=1`。在 Cloudflare Zero Trust → **Access** 中按路径分层：
   - `flowkit.example.com/*` — 开启 Access 登录策略（邮箱 OTP / GitHub / Google + 仅允许个人邮箱），未认证请求在边缘直接拦截，根本无法触达 `/login` 与 `/api/backup`。
   - `flowkit.example.com/hooks/*` — 单独添加 **Bypass** 规则放行第三方回调，并在 flowkit 对应 Webhook 触发器上启用 HMAC `secret` 验签。
   - 如需从公网使用远端 CLI / MCP，可配置 Access Service Token，或改走 Tailscale / SSH 隧道。

3. **Caddy / Nginx 路径隔离 + SSH 隧道（纯自托管、零第三方依赖）**
   在反代中**仅暴露 `/hooks/*`** 到公网，对 `/` 与 `/api/*` 直接返回 `403`（或为其配置 mTLS 客户端证书 / Authelia、Authentik `forward_auth`）；需要管理时用 SSH 端口转发临时打开本机管理页：
   ```bash
   ssh -N -L 3000:127.0.0.1:3000 user@your-vps
   ```

---

## Web 界面概览

| 页面 | 主要能力 |
| --- | --- |
| **仪表盘**（`#/`） | 4 张核心 KPI 卡片、纯内联 SVG 每日堆叠趋势图（`24h` / `7d` / `14d`）、即将执行的定时任务倒计时、异常工作流榜与最近失败（任务后续恢复后自动清零，支持手动「忽略」与一键重放） |
| **工作流**（`#/workflows`） | 卡片/列表双视图、运行中/已暂停分区、分类标签、中文显示名、近 7 天失败徽章与「仅看失败」筛选、4 套内置模板、JSON Bundle 整包导出与导入 |
| **IDE 编辑器**（`#/workflows/<name>`） | 左侧步骤流水线与内联触发器配置、CodeMirror 6 代码区、可视化 HTTP / Filter / Delay 编辑表单、Inputs 变量浏览、SSE 单步测试与「模拟 Webhook」抽屉、快照/Diff/回滚、工作流级告警设置 |
| **运行记录与原始事件**（`#/runs`、`#/events`） | 统一的运行页内置「原始事件」次级标签，支持状态/工作流/关键词筛选、步骤时间线、SSE 实时日志、`$.emit()` 父子运行双向跳转、重放与单条删除 |
| **数据存储**（`#/stores`） | 按工作流隔离的 KV 记录管理，支持 TTL 过期编辑、搜索与 CSV 导入导出 |
| **密钥与环境变量**（`#/secrets`） | 支持全加密隐藏的 **Secret** 与可见的 **环境变量** 两种模式；静态扫描展示各密钥被引用的工作流，删除时提醒受影响范围 |
| **系统设置**（`#/settings`） | 全局失败告警 Webhook 与一键「发送测试」、保留策略、SQLite 热备份下载、「立即清理」、线上「压缩数据库 (VACUUM)」以及本机运行时检测 |

**常用快捷键：** `⌘K` / `Ctrl+K` 命令面板 · `⌘S` / `Ctrl+S` 保存当前步骤 · `⌘Enter` / `Ctrl+Enter` 测试当前步骤

---

## 编写工作流

### 声明式（支持在 Web UI 中直接编辑）

```ts
// workflows/hello.ts
import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "hello",
  description: "向 Webhook 调用方打招呼。",
  triggers: [{ type: "webhook", path: "hello", method: "POST" }],
  retries: 2, // 可选：工作流级默认重试次数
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

### 命令式（Code-First）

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

## 触发器、步骤与数据存储

### 触发器

| 类型 | 说明 |
| --- | --- |
| `webhook` | 挂载在 `/hooks/<name>`（禁止使用 `/api`、`/ui`、`/auth`、`/login`、`/metrics` 等保留前缀）。支持可选 HMAC `secret`（`x-flowkit-signature` / `x-hub-signature-256`）与 `Idempotency-Key` 幂等去重。 |
| `cron` | 标准 5 段 Cron 表达式，支持 IANA `timezone` 与 `catchUp: true` 漏跑补偿。 |
| `poll` | 定时轮询 URL（最小间隔 10 秒）。`format: "json"`（默认）支持点路径 `path` 与 `idField` 去重；`format: "rss"` 解析 RSS 2.0 `<item>` / Atom `<entry>`（含 CDATA 与 XML 实体）为 `{ id, title, link, published, summary }`；`format: "text"` 使用 SHA-256 检测全文或 `path` 正则片段变更。首次轮询仅建立基线不误触发。 |
| `event` | 当其他工作流调用 `$.emit(name, payload)` / `pd.emit(name, payload)` 时触发，自动记录 `parent_run_id` 串联父子运行。 |
| `manual` | 从 Web UI、CLI、API 或 MCP 手动触发。 |

### 内置步骤与通用选项

| 选项 | 说明 |
| --- | --- |
| `kind` | `"code"`（默认）、`"http"`、`"delay"` 或 `"filter"` |
| `retries` / `retryDelayMs` | 失败后额外重试次数（默认继承工作流 `retries`，再回退 `0`），按指数退避延迟（默认基数 `500ms`） |
| `timeoutMs` | 单次尝试超时时间（工作流总超时触发时会立即中止子进程与 HTTP 请求） |
| `condition` | 基于 `steps`、`trigger`、`$` 的 JS 表达式；为 `false` 时跳过步骤。在 `filter` 步骤中，`false` 会以 `exited` 状态干净结束运行（不重试、不告警）。 |
| `continueOnError` | 失败后记录错误并继续执行后续步骤 |
| `packages` / `env` | Python 额外 PyPI 依赖包及子进程环境变量 |

<details>
<summary><strong>HTTP 请求与 Filter 步骤配置示例</strong></summary>

`kind: "http"` 将 JSON 配置保存在 `code` 中（所有字段均支持 `{{steps.*}}`、`{{trigger.*}}`、`{{secrets.*}}` 模板插值，`query` 自动 URL 编码，JSON 字符串内插值自动安全转义）：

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

`kind: "filter"` 在 JS 表达式为 `false` 时以 `exited` 状态干净结束运行：

```ts
{ name: "only-paid", kind: "filter", condition: "steps.trigger.event.payload.plan === 'pro'" }
```

</details>

### Data Stores（KV 存储）

每个工作流拥有独立持久化 KV 命名空间，在 Node/TS 中通过 `$.store` 访问，在 Python 中通过 `pd.store` 或 `pd.inputs["data_store"]` 访问：

| 方法（JS / Python） | 行为 |
| --- | --- |
| `get(key)` / `set(key, value, { ttlMs })`（`ttl_ms=...`） | 读写数据；正数 `ttlMs` 设置过期时间，`null` 或 `0` 清除过期。 |
| `delete(key)` / `keys(prefix?)` | 删除键或按可选前缀列出未过期键。 |
| `incr(key, delta?)` | 原子自增（不存在时从 `0` 起算）。 |
| `setIfAbsent(key, value, opts?)`（`set_if_absent`） | 仅当不存在有效键时写入，返回布尔值。 |
| `mget(keys)` / `mset(entries, opts?)` | 批量读取或事务内原子批量写入。 |

### 工作流级告警控制

失败告警 Webhook 会按目标域名自动适配 **Slack**、**Discord**、**飞书**、**钉钉**、**Telegram** 的消息格式，其余地址发送通用 JSON。单个工作流可配置 `muteAlerts: true` 静音告警，或指定独立的 `errorWebhook` 覆写全局地址（Bundle 与 TS 导出会自动省略 `errorWebhook` 以防内嵌令牌外泄）。

---

## Pipedream 兼容性

| 语言 | 已支持能力 |
| --- | --- |
| **Node / TS** | `export default defineComponent({ async run({ steps, $ }) })`、`return` → `steps.<name>.$return_value`、`$.export`、`$.respond`、`$.flow.exit`、`$.store`、`process.env`、自动安装 npm 包 |
| **Python** | `def handler(pd)` **以及** 普通顶层脚本（`if __name__ == "__main__":`）、`pd.steps`、`pd.export`、`pd.respond`、`pd.secret`、`pd.emit`、`pd.store`、`pd.inputs["data_store"]`、`pd.flow.exit`、`exit(0)` / `sys.exit(0)` 正常退出、自动安装 PyPI 包（支持 `# pipedream add-package` 与 `Cryptodome` → `pycryptodomex` 等别名） |
| **Bash** | `$PIPEDREAM_STEPS` 与 `$PIPEDREAM_EXPORTS`（`key:json=<json>`） |
| **Go** | `func main()`、`pd.Steps`、`pd.Export`、`pd.Respond`、`pd.Unmarshal` / `pd.MustUnmarshal` |

**主要差异**：使用 `kind: "delay"`（或 `step.delay`）替代 `$.flow.delay`/`suspend`/`rerun`；第三方令牌保存在 **Secrets** 中而非托管 OAuth；所有代码步骤在独立子进程中执行，并自动剥离 `FLOWKIT_*` 系统环境变量。

---

## MCP Server（AI Agent 接入）

`flowkit mcp` 零依赖实现 JSON-RPC 2.0（协议 `2024-11-05`），支持 stdio 与 HTTP（`POST /api/mcp`）双通道，暴露 10 个工具：`list_workflows`、`get_workflow`、`upsert_workflow`、`toggle_workflow`、`run_workflow`、`list_runs`、`get_run`、`create_snapshot`、`rollback_workflow`、`get_dashboard`。绝不暴露任何 Secret 明文。

<details>
<summary><strong>Claude Desktop / Cursor MCP 配置示例</strong></summary>

**本地 stdio 模式**（直接读写本地 `FLOWKIT_DATA_DIR`）：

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

**远端 stdio 代理模式**（通过 HTTPS 代理到运行中的实例）：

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

支持 HTTP MCP 的客户端可直接连接 `https://flowkit.example.com/api/mcp` 并附带 `Authorization: Bearer <FLOWKIT_TOKEN>` 请求头。

</details>

---

## 安全、备份与迁移

- **身份认证**：设置 `FLOWKIT_TOKEN` 开启鉴权（支持 `Authorization: Bearer`、`x-flowkit-token` 与 `/login` 下发的 HMAC 签名 `HttpOnly; SameSite=Strict` Cookie，附同源校验）。未设置时保持开放，仅限本机开发使用。
- **防爆破限流**：15 分钟内同一 IP 连续失败 3 次即触发指数退避冷却（`5m → 10m → 20m → 40m → 60m`，返回 `429 Retry-After`）。仅在设置 `FLOWKIT_TRUST_PROXY=1`（或 Fly.io 环境）时信任反代 IP 头（`Fly-Client-IP` → `CF-Connecting-IP` → `X-Real-IP` → `X-Forwarded-For`）。
- **热备份与 VACUUM**：可在 **系统设置**（`GET /api/backup`）或 `flowkit backup flowkit.db` 随时下载经 `VACUUM INTO` 整理的完整 SQLite 备份；删除旧记录后点击 **压缩数据库 (VACUUM)**（`POST /api/maintenance/vacuum`）即可回收线上数据库磁盘空间。
- **跨实例迁移**：使用 `flowkit bundle export` / `flowkit bundle import` 或工作流页面按钮导出/导入便携 JSON Bundle（可选附带 Data Store，不含密钥与运行历史）。

---

## CLI 与核心 API

```text
flowkit dev [--port N] [--host H]    启动 UI + API + 调度器
flowkit list                         列出工作流及启用/暂停状态
flowkit run <workflow> [--payload]   手动触发一次运行
flowkit enable|disable <workflow>    启用或暂停工作流触发器
flowkit snapshot <workflow> [--note] 保存不可变版本快照
flowkit versions <workflow>          查看快照列表
flowkit rollback <workflow> <ver>    回滚到指定快照（自动先备份当前状态）
flowkit logs [workflow] [--limit N]  查看近期运行记录
flowkit show <runId>                 查看单次运行详情
flowkit resume [runId]               恢复挂起或中断的运行
flowkit events [workflow]            列出原始事件
flowkit replay <eventId|runId>       重放事件或运行
flowkit export <workflow>            导出为 TypeScript 文件
flowkit bundle export [out.json] [--workflows a,b] [--include-stores]
flowkit bundle import <in.json> [--on-conflict skip|overwrite|error]
flowkit import-pipedream <file.json|dir> [--url http://host]
flowkit secrets [list|set|delete]    管理密钥
flowkit backup [out.db]              生成 SQLite 热备份
flowkit restore <in.db>              从备份恢复
flowkit mcp [--url http://host]      以 stdio 模式启动 MCP Server
```

完整 OpenAPI 文档：`GET /api/openapi.json` · Prometheus 指标：`GET /metrics` · 健康检查与运行时检测：`GET /api/health`。

| 接口 | 用途 |
| --- | --- |
| `GET /api/dashboard?days=1\|7\|14\|30` | 仪表盘 KPI、每日趋势、异常榜单、即将执行的 Cron 与最近失败 |
| `GET /api/workflows/bundle` / `POST /api/workflows/bundle/import` | 导出或事务内原子导入便携 JSON Bundle |
| `POST /api/workflows/{name}/test-webhook` | 干跑真实 Webhook 事件并预览 `$.respond()` 返回（不触发告警） |
| `POST /api/runs/{id}/dismiss` / `DELETE /api/runs/{id}` | 在仪表盘忽略失败记录，或永久删除单条运行及日志 |
| `DELETE /api/events/{id}` | 删除单条原始事件 |
| `GET /api/secrets/usage` | 静态扫描密钥引用关系（工作流 → 步骤），不返回明文 |
| `POST /api/maintenance/prune` / `POST /api/maintenance/vacuum` | 按策略清理旧数据，或压缩整理线上 SQLite 数据库 |
| `POST /api/mcp` | MCP JSON-RPC 2.0 HTTP 入口 |

---

## 环境变量配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | HTTP 服务监听端口与地址 |
| `FLOWKIT_DATA_DIR` | `.data` | 存放 `flowkit.db` 与依赖缓存的目录 |
| `FLOWKIT_WORKFLOWS` | `workflows` | 本地 `.ts` 工作流目录 |
| `FLOWKIT_TOKEN` | 未设置 | 管理鉴权令牌（非本机部署强烈建议设置） |
| `FLOWKIT_ACTOR` | `local` | 快照记录的操作者标识 |
| `FLOWKIT_MAX_ACTIVE_RUNS` | `0` | 全局最大并发运行数（`0` 为不限制） |
| `FLOWKIT_LOG_FORMAT` | `text` | 日志格式：`text` 或 `json` |
| `FLOWKIT_TRUST_PROXY` | 未设置（Fly.io 自动开启） | 是否信任反代 IP 与 Host 头（`1`/`true`/`yes` 或 `0`/`false`/`no`） |
| `FLOWKIT_URL` | 未设置 | 远端 CLI 命令与 `flowkit mcp` 代理模式的默认服务地址 |

完整模板见 [`.env.example`](../.env.example)。

---

## 开发与校验

```bash
bun run typecheck     # TypeScript 类型检查
bun run check:ui      # 前端脚本语法检查
bun run check:i18n    # 校验中英文 i18n 键一致性
bun run check:bundle  # 校验 CodeMirror bundle 指纹新鲜度
bun run test          # 单元、CLI 与集成测试
bun run test:ui       # Playwright 端到端冒烟测试
bun run build:ui      # 重新构建 src/ui/vendor/codemirror.js
```

## 开源协议

[MIT](../LICENSE) © 2026 sffxzzp
