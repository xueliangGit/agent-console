# Agent Console 部署与运维指南

本文面向单机试用、家庭/团队内网到生产多网关的部署运维，所有命令默认在仓库根目录执行，示例域名统一为 `console.example.com`。面向最终用户的桌面 APP 安装/设置、手机 PWA 配对/审批操作与常见问题见 [`docs/user-guide.md`](user-guide.md)。

## 1. 架构与组件清单

```text
                        手机 / 桌面浏览器
                     HTTPS + WSS（仅主动出站）
                              │
                              ▼
                 ┌────────────────────────┐
                 │  Caddy / Nginx / CDN   │  80/443 TLS 终止、WebSocket 透传
                 └───────────┬────────────┘
                             │ HTTP / WS 8788（内网）
                             ▼
              ┌──────────────────────────────┐
              │  Cloud Gateway (packages/gateway) │
              │  /healthz /api/* /ws /sdk/* 静态 PWA │
              └──────┬─────────────────┬─────┘
                     │                 │
             实时状态 │                 │ 持久化数据
                     ▼                 ▼
                 Redis（可选）   SQLite / PostgreSQL
              配对码 / 令牌 /      hosts / sessions / devices /
              在线状态 / 快照 /    approvals / allow_rules / audit_logs
              事件环形缓冲 / relay
                     ▲
                     │ WSS + HTTPS（仅由 Host 主动发起出站连接）
              ┌──────┴───────────────────────┐
              │ Host Agent (host-agent)      │
              │ 本地 127.0.0.1:8787（仅本机） │
              │ .host-data/ SQLite / pairing │
              └──────┬───────────────────────┘
                     │ 子进程 / PTY / hooks
              Agent CLI（由使用者本人安装并登录，例如 Claude Code；或 PTY 兜底）
```

| 组件 | 路径 / 包 | 职责 | 默认端口 |
| --- | --- | --- | --- |
| 协议包 | `packages/protocol` (`@agent-console/protocol`) | 模型、信封、同步/命令/审批契约（zod） | - |
| Core SDK | `packages/core-sdk` (`@agent-console/core-sdk`) | 状态管理、seq 连续性、乐观更新、16ms 微批、命令幂等键、重连/resync；构建出浏览器 IIFE `dist/browser/core-sdk.js`（全局 `CoreSDK`） | - |
| 云端网关 | `packages/gateway` (`@agent-console/gateway`) | Host 注册/配对鉴权、多主机聚合、命令路由/relay、事件环、静态托管移动端 PWA 与 SDK、SQLite/PostgreSQL 持久化、memory/Redis 状态 | `8788` |
| 移动端 PWA | `skins/mobile-web` (private) | 手机端界面、流式聊天、审批卡片（高危长按确认）、主机/会话列表需用户优先、离线 shell、安装 manifest；与网关共用 core-sdk | 由网关/本地 Host 托管 |
| Host Agent | `host-agent` (`@agent-console/host-agent`) | 本地会话执行、SQLite 状态、审批与放行规则、适配器（结构化 CLI / PTY 兜底）、本地网关、云端出站链路 | `8787`（默认仅 `127.0.0.1`） |
| 调试台 | `skins/debug-web` | 本机调试页面（默认 Host 静态目录） | 由 Host 托管 |
| 桌面 APP | `apps/desktop` (`@agent-console/desktop`) | Tauri v2 图形外壳与守护管理器：内置 Node 22 运行 Host Agent、配对码/网关模式/自启/托盘/自动更新 | 托管 Host 的 `8787` |
| 反向代理 | 仓库 `deploy/Caddyfile` / `deploy/nginx.conf` | TLS、HTTP→HTTPS、WebSocket Upgrade、访问日志 | `80` / `443` |
| 状态/持久化 | Redis 7、PostgreSQL 16（可选，Docker Compose 默认启用） | 生产/多网关共享状态与持久化；单机也可用 memory + SQLite | 不对外暴露 |

对外只需暴露反向代理的 80/443。网关 8788 只在容器网络或本机回环监听；Host Agent 的 8787 只监听 `127.0.0.1`，不需要也不应该做公网端口映射。

## 2. 最快单机部署（2C4G）

### 2.1 Docker Compose（推荐）

前置条件：Linux 主机 2C4G 及以上、Docker 24+ 与 Docker Compose v2、域名 DNS 已解析到公网 IP、防火墙放行 80/443（Let's Encrypt 校验与 HTTPS）。Compose 会启动 `gateway + redis + postgres + caddy`，其中 Redis 与 PostgreSQL 只在内网 `compose` 网络可见，Caddy 自动签发/续期证书并透传 WebSocket。

```bash
git clone https://github.com/xueliangGit/agent-console.git
cd agent-console
cp .env.example .env
chmod 600 .env
# 编辑 .env，至少修改：
#   GATEWAY_ENROLL_SECRET=$(openssl rand -base64 32)
#   GATEWAY_DOMAIN=console.example.com
#   POSTGRES_PASSWORD=<强密码；避免 @ : / # ? % 等 URL 保留字符，Compose 会直接拼入 DATABASE_URL>
docker compose up -d --build
docker compose ps
curl -fsS https://console.example.com/healthz
```

说明：

- Compose 会覆盖为 `GATEWAY_STATE=redis`、`GATEWAY_DB=postgres`、`GATEWAY_TRUST_PROXY=1`，连接串由 `POSTGRES_PASSWORD` 直接拼装为 `postgres://agent_console:<password>@postgres:5432/agent_console`；`.env` 中其余参数仍生效。若自行设置 `DATABASE_URL`（例如托管 PostgreSQL），密码中的 `@ : / # ? %` 等特殊字符必须先做 URL 编码。
- 数据在命名卷 `redis-data`、`postgres-data`、`caddy-data`、`caddy-config`；重建容器不会丢数据，`docker compose down -v` 才会删除卷。
- 镜像构建在 `packages/gateway/Dockerfile` 中完成协议包、网关、core-sdk 浏览器包构建，并在镜像内包含 `skins/mobile-web/public` 与 `/sdk/core-sdk.js`。
- 内存占用约：gateway 200–400MB、postgres 100–200MB、redis 20–50MB、caddy 20–40MB，2C4G 足够单机小规模使用。
- 如需更精简（仅 SQLite + memory、单实例无 Redis/PostgreSQL），可使用下方裸机 Node 方式；或只保留 gateway+caddy 并将 `GATEWAY_STATE=memory`、`GATEWAY_DB=sqlite`（需自行给 SQLite 路径挂卷）。

### 2.2 裸机 Node

前置条件：Linux（Ubuntu 22.04+ 等）、Node.js ≥ 22（使用内置 `node:sqlite`）、pnpm 10+（本项目验证版本 12.18.0）、git；可选 Redis/PostgreSQL、Caddy 或 Nginx。

```bash
git clone https://github.com/xueliangGit/agent-console.git /opt/agent-console
cd /opt/agent-console
corepack enable
pnpm install --frozen-lockfile
pnpm build                       # 生成 packages/*/dist 与 core-sdk 浏览器包
cp .env.example .env && chmod 600 .env
# 编辑 .env：GATEWAY_ENROLL_SECRET 等；裸机默认 memory + sqlite 即可跑通
set -a; . ./.env; set +a
pnpm gateway                     # 或 node --disable-warning=ExperimentalWarning packages/gateway/dist/main.js
```

验证：

```bash
curl -fsS http://127.0.0.1:8788/healthz
```

返回 JSON 包含 `ok:true`、`stateBackend`、`persistentBackend`、`hostsConnected`、`clientsConnected`。

用 systemd 托管网关（示例，按实际 node/pnpm 路径调整）：

```ini
# /etc/systemd/system/agent-console-gateway.service
[Unit]
Description=Agent Console Cloud Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=agent-console
WorkingDirectory=/opt/agent-console
EnvironmentFile=/opt/agent-console/.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning packages/gateway/dist/main.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now agent-console-gateway
sudo journalctl -u agent-console-gateway -f
```

若网关前有 Caddy/Nginx，请在 `.env` 中设置 `GATEWAY_TRUST_PROXY=1`（用于按 `X-Forwarded-For` 做配对限流），并把 `GATEWAY_HOST=127.0.0.1`（仅本机反代访问）或保持 `0.0.0.0` 配合防火墙。

### 2.3 本机不经过云端直接试用（可选）

```bash
cd /data/shared/agent-console
# 默认托管 debug-web；若要用移动端 PWA 作为本地静态页：
AGENT_CONSOLE_STATIC_DIR=$PWD/skins/mobile-web/public \
CLAUDE_BIN=$PWD/host-agent/scripts/mock-claude-cli.mjs \
pnpm host
```

本机访问 `http://127.0.0.1:8787/`，移动端 PWA 选择「本机」模式填写 `http://127.0.0.1:8787`。本地网关会校验本地 token：启动时使用 `AGENT_CONSOLE_LOCAL_TOKEN`，未设置时每次进程启动随机生成（重启后变化）；无论固定还是随机，启动时都会把当前 token 写入 `<dataDir>/local-token`（mode `0600`），固定值不自动轮换，随机值每次重启变化。页面 HTML 会注入同值的 `<meta name="agent-console-local-token" content="...">`（属性值已转义），客户端从 meta 读取后通过 `Authorization: Bearer`、`x-agent-console-token` 或 WebSocket `?token=` 携带；`/api/health` 与静态资源本身无需 token。所有请求（含 `/api/health`）都会校验 Host 头与 Origin：Host 头仅信任 `localhost`、`127.0.0.1`、`::1`、绑定地址（忽略 `0.0.0.0`/`::`）与 `AGENT_CONSOLE_ALLOWED_ORIGINS` 中的主机名；Origin 允许同源或配置的 allowed origins。移动端页面已自动读取 meta 中的 token，debug-web 亦同。Host 网关只应绑定 `127.0.0.1`；如需手机在可信内网或 HTTPS 反向代理后访问，必须把外部域名/来源加入 `AGENT_CONSOLE_ALLOWED_ORIGINS`（否则 Host/Origin 校验返回 403），并限制来源，**不要把 8787 暴露到公网**；重启后随机 token 变化，需要刷新页面/重新读取 `local-token` 或固定 `AGENT_CONSOLE_LOCAL_TOKEN`。

### 2.4 桌面 APP（本机个人电脑推荐）

面向个人电脑/桌面用户的推荐方式：从 [GitHub Releases](https://github.com/xueliangGit/agent-console/releases/latest) 下载对应平台安装包（`.deb`/`.AppImage`、NSIS/MSI、dmg/app），或按 [`docs/desktop-app.md`](desktop-app.md) 从源码构建。桌面版是 Tauri v2 图形外壳，已随包内置 Node 22、Host Agent 与 node-pty，无需手动执行 `pnpm host` 或配置 systemd/LaunchAgent：

- 自动启动并守护本机 Host（默认 `127.0.0.1:8787`），界面显示运行状态、配对码与倒计时、日志与版本；可一键打开控制台、重启 Host、退出（退出时停止 Host 并释放锁）。
- 在「运行设置」中切换本地/网关模式并填写网关地址与 `ENROLL_SECRET`（与云端网关 `GATEWAY_ENROLL_SECRET` 一致），保存后自动重启 Host 并连接云端。
- 网关模式下界面展示「已连接设备」列表（设备名称、配对时间、最近活跃、在线状态），可确认后移除设备；移除会调用云端撤销接口，该设备的配对凭据立即失效并断开在线连接。
- 支持托盘（打开控制台/显示配对码/检查更新/退出）、关闭最小化到托盘、开机自启与自动更新；未配置签名公钥或未签名的安装包会禁用自动更新，macOS Gatekeeper/Windows SmartScreen 需手动允许。
- 数据默认保存在用户配置目录（Linux `~/.config/agent-console`、macOS `~/Library/Application Support/agent-console`、Windows `%APPDATA%/agent-console`），Host 数据在 `host-data/`，日志在 `logs/`。

服务器或无图形界面环境仍使用下方的裸机/systemd 方式；桌面版与 CLI/systemd Host 二选一即可，不要同时启动两个 Host 占用同一数据目录/端口。

## 3. 域名与 TLS

1. 将 `console.example.com` 的 A/AAAA 记录指向服务器公网 IP，等待解析生效。
2. 安全组/防火墙仅放行 80、443（以及 SSH 管理端口），不要放行 8788、5432、6379。
3. 使用仓库自带的 Caddy 配置（Compose 默认启用，`deploy/Caddyfile`）自动申请 Let's Encrypt 证书，并自动处理 WS Upgrade：

   ```caddyfile
   {$GATEWAY_DOMAIN} {
     encode zstd gzip
     reverse_proxy gateway:8788
   }
   ```

   裸机使用 Caddy 时，把 `reverse_proxy gateway:8788` 改为 `reverse_proxy 127.0.0.1:8788`。
4. 若使用 Nginx，参考 `deploy/nginx.conf`（含 80→443 跳转、TLS、`/ws` 的 `Upgrade`/`Connection` 头与超时、`X-Forwarded-*`），证书可用 certbot 签发并自动续期。
5. 校验：

   ```bash
   curl -fsS https://console.example.com/healthz
   curl -fsSI https://console.example.com/
   curl -fsSI https://console.example.com/sdk/core-sdk.js
   ```

   浏览器打开 `https://console.example.com/` 应加载移动端 PWA。HTTP 下 Service Worker、IndexedDB WebCrypto 等能力不可用，因此生产必须 HTTPS。

## 4. 环境变量

完整带注释的模板见仓库根目录 `.env.example`。关键项：

### 4.1 云端网关（`packages/gateway`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `GATEWAY_HOST` / `GATEWAY_PORT` | `0.0.0.0` / `8788` | 监听地址与端口 |
| `GATEWAY_ENROLL_SECRET` | 未设置 | Host 注册密钥；设置后 `/api/host/register` 需 header `x-enroll-secret` 或 body `enrollSecret` 匹配。生产必须设置 |
| `GATEWAY_ADMIN_TOKEN` | 未设置 | 设置后启用管理员接口 `POST /api/hosts/:hostId/revoke`（需 `Authorization: Bearer <token>`）；未设置时该接口返回 403 |
| `GATEWAY_STATE` | `memory` | `memory` \| `redis`；仅当设为 `redis` 时才使用 `REDIS_URL` 连接 Redis，设为 `memory` 时即使配置了 `REDIS_URL` 也不会使用 Redis |
| `REDIS_URL` / `REDIS_KEY_PREFIX` | 无 / `ac:` | Redis 连接串与键前缀 |
| `GATEWAY_DB` | 未设置时按 `DATABASE_URL` 推断，否则 `sqlite` | `memory` \| `sqlite` \| `postgres` |
| `GATEWAY_SQLITE_PATH` | `<repo>/.gateway-data/gateway.sqlite` | SQLite 文件路径 |
| `DATABASE_URL` / `GATEWAY_DATABASE_URL` | 无 | PostgreSQL 连接串（`GATEWAY_DB=postgres` 时必须）；密码特殊字符需 URL 编码 |
| `GATEWAY_STATIC_DIR` | `<repo>/skins/mobile-web/public` | PWA 静态目录 |
| `GATEWAY_SDK_BUNDLE` | `<repo>/packages/core-sdk/dist/browser/core-sdk.js` | 浏览器端 core-sdk 产物 |
| `GATEWAY_TRUST_PROXY` | `0` | 位于可信反代后设为 `1`，从 `X-Forwarded-For` 取客户端 IP |
| `GATEWAY_RELAY` / `GATEWAY_RELAY_CHANNEL` | `1` / `ac:relay` | 多网关实例跨实例命令转发（依赖共享 Redis 状态） |
| `GATEWAY_PAIRING_TTL_MS` | `300000`（5 分钟） | 配对码有效期上限 |
| `GATEWAY_DEVICE_TTL_MS` | `7776000000`（90 天） | 长期设备凭据有效期（滑动续期：每次 WS `hello` 或 `POST /api/auth/refresh` 从当前时间重新计算）；持久化到 SQLite/PostgreSQL `devices` 表，默认 90 天，可撤销 |
| `GATEWAY_CLIENT_TOKEN_TTL_MS` | 未设置（旧兼容项） | 旧版客户端令牌 TTL；未设置 `GATEWAY_DEVICE_TTL_MS` 时作为设备凭据 TTL 的回退值。升级时若 `.env` 仍保留旧的 `7200000`（2 小时），请删除该行或显式设置 `GATEWAY_DEVICE_TTL_MS`，否则设备凭据仍按 2 小时计算 |
| `GATEWAY_HOST_ONLINE_TTL_MS` | `60000` | Host 在线判定 TTL |
| `GATEWAY_SESSION_TTL_MS` | `300000`（5 分钟） | 会话快照状态 TTL |
| `GATEWAY_EVENT_RING_MAX` / `_TTL_MS` | `200` / `600000` | 会话事件环形缓冲条数与 TTL（用于 delta resync） |
| `GATEWAY_PAIR_RATE_MAX` / `_WINDOW_MS` | `10` / `60000` | 每个 IP 配对尝试限流 |
| `GATEWAY_COMMAND_RATE_MAX` / `_WINDOW_MS` | `120` / `60000` | 每客户端命令限流 |
| `GATEWAY_HEARTBEAT_MS` / `GATEWAY_HELLO_TIMEOUT_MS` / `GATEWAY_OFFLINE_SWEEP_MS` | `20000` / `5000` / `10000` | 心跳、hello 超时、离线扫描 |
| `GATEWAY_PERIODIC_PERSIST_MS` | `30000` | 周期性持久化间隔 |

### 4.2 Host Agent（`host-agent`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGENT_CONSOLE_DATA_DIR` | `<repo>/.host-data` | 数据目录：SQLite、`pairing.json`、`cloud-credentials.json`、`local-token`（mode 0600）、锁文件 |
| `AGENT_CONSOLE_DB` | `<dataDir>/host.sqlite` | Host SQLite 文件路径（覆盖默认值） |
| `AGENT_CONSOLE_HOST` / `AGENT_CONSOLE_PORT` | `127.0.0.1` / `8787` | 本地网关监听地址/端口；保持仅回环 |
| `AGENT_CONSOLE_LOCAL_TOKEN` | 未设置时每次启动随机生成 | 本地网关鉴权 token；无论固定或随机，启动时都会把当前 token 写入 `<dataDir>/local-token`（mode 0600）；固定值不自动轮换，随机值每次重启变化。页面 HTML 会注入同值 meta（属性已转义），客户端通过 Bearer/`x-agent-console-token`/WS `?token=` 携带；`/api/health`、静态资源与 SDK 产物无需 token |
| `AGENT_CONSOLE_ALLOWED_ORIGINS` | 未设置 | 逗号分隔的允许 Origin 列表（如 `http://192.168.1.10:8787,https://host.example.com`），其主机名用于本地网关 Host 头校验，完整 Origin 用于 Origin 校验与 CORS；经 HTTPS 反向代理访问本地网关时必须配置，否则 403 |
| `AGENT_CONSOLE_STATIC_DIR` | `<repo>/skins/debug-web/public` | 本地静态目录；使用移动端 PWA 时设为 `<repo>/skins/mobile-web/public` |
| `AGENT_CONSOLE_SDK_BUNDLE` | `<repo>/packages/core-sdk/dist/browser/core-sdk.js` | 本地网关 `/sdk/core-sdk.js` 产物路径 |
| `AGENT_CONSOLE_NAME` | 主机名 | 主机显示名 |
| `AGENT_CONSOLE_HOST_ID` | 首次生成并持久化 | 固定 hostId |
| `AGENT_CONSOLE_CHANNEL` | `stable` | 发布通道：`stable` \| `beta` |
| `AGENT_CONSOLE_HEARTBEAT_MS` | 未设置（默认 20000） | Host 心跳间隔（毫秒） |
| `AGENT_CONSOLE_MAX_SESSIONS` | `5` | 活跃会话上限 |
| `AGENT_CONSOLE_APPROVAL_TTL_MS` | 8 分钟 | 审批过期时间 |
| `AGENT_CONSOLE_GATEWAY_URL` | 未设置 | 设置后启用云端出站链路（`https://域名` 或 `wss://域名/ws`） |
| `AGENT_CONSOLE_ENROLL_SECRET` | 未设置 | 与云端 `GATEWAY_ENROLL_SECRET` 一致 |
| `CLAUDE_BIN` | `claude` | 结构化适配器 CLI 路径；`.mjs/.js` 用当前 Node 执行 |
| `CLAUDE_DANGEROUS_MODE` | 未设置 | `1` 时跳过 CLI 权限确认（高危，审批能力降级，仅在明确知情时使用） |
| `AGENT_CONSOLE_PTY_CMD` | `$SHELL` | PTY 兜底适配器启动命令 |

### 4.3 Compose 专用

| 变量 | 说明 |
| --- | --- |
| `GATEWAY_DOMAIN` | 对外域名，Caddy 据此申请证书 |
| `POSTGRES_PASSWORD` | PostgreSQL 密码，用于初始化与 `DATABASE_URL` |

## 5. 数据库初始化与迁移

### 5.1 SQLite（默认裸机）

- 首次启动自动创建 `<repo>/.gateway-data/gateway.sqlite`（或 `GATEWAY_SQLITE_PATH`），使用 Node 内置 `node:sqlite`，WAL 模式；无需手动迁移。
- 确保运行用户对所在目录有写权限，并把该文件纳入备份。

### 5.2 PostgreSQL（Compose 默认 / 生产推荐）

- 网关启动时 `PgPersistentStore.init()` 会自动执行幂等的建表 schema（定义见 `packages/gateway/src/storage/schema.ts`，包含 `devices` 表），无需手工迁移，也不会修改或清空现有 `hosts`/`sessions`/`approvals` 数据。
- 也可手动执行仓库中的迁移（均为幂等 `CREATE ... IF NOT EXISTS`，可重复执行）：

  ```bash
  psql "$DATABASE_URL" -f packages/gateway/migrations/001_init.sql
  psql "$DATABASE_URL" -f packages/gateway/migrations/002_devices.sql
  ```

- 表结构：`hosts`、`sessions`、`approvals`、`allow_rules`、`devices`、`audit_logs`（含索引）。`hosts` 保存 hostToken 哈希与 `revoked_at`，`allow_rules` 保存已批准放行规则（用于刷新/重连后 bootstrap/resync），`devices` 保存长期设备凭据：`device_id`、`client_id`、`client_name`、`token_hash`、`host_ids`、`paired_at`、`last_seen_at`、`expires_at`、`revoked_at`、`created_at`、`updated_at`，`audit_logs` 记录注册、配对、限流、刷新/撤销令牌与移除设备等事件。
- 升级到设备凭据版本时：新 `devices` 表为纯新增表，向后兼容旧版本应用；现有主机注册与会话数据保持不变。升级前仍建议按 9.1 做一次 `pg_dump` 备份。

### 5.3 Redis（可选状态后端）

- 无表结构/迁移；保存短期状态：配对码、旧版客户端令牌（仅用于向持久化 `devices` 表迁移）、Host 在线状态、会话快照与事件环形缓冲、限流计数、跨网关 relay 频道。
- Compose 已开启 AOF（`--appendonly yes`）并挂载卷；Redis 数据丢失不会丢失主机/会话持久化记录，也不会丢失已持久化的设备凭据（在 PostgreSQL `devices` 表中），但会导致尚未迁移到持久库的旧版令牌失效（需重新配对）、在线状态短暂重建与事件环清空（客户端回退全量 bootstrap）。

## 6. Host Agent 安装、配置、自启动与配对

### 6.1 安装与配置

在要运行 Agent 的个人电脑/服务器（macOS、Linux、Windows WSL2）上：

```bash
# Node.js 22+、pnpm 10+（验证版本 12.18.0）、git
git clone https://github.com/xueliangGit/agent-console.git ~/agent-console
cd ~/agent-console
pnpm install --frozen-lockfile
pnpm build
```

准备环境文件（建议 `chmod 600`，不要提交 Git）：

```bash
# ~/.config/agent-console/host.env
AGENT_CONSOLE_DATA_DIR=/home/me/.local/share/agent-console
AGENT_CONSOLE_NAME=my-laptop
AGENT_CONSOLE_GATEWAY_URL=https://console.example.com
AGENT_CONSOLE_ENROLL_SECRET=<与云端相同的随机密钥>
# 如需让本机浏览器/同机 PWA 使用移动端界面：
# AGENT_CONSOLE_STATIC_DIR=/home/me/agent-console/skins/mobile-web/public
# 具体 Agent CLI 由你本人安装并登录，本工程不代登录：
# CLAUDE_BIN=claude
```

也可以直接复制仓库 `.env.example` 为独立 env 文件并只保留 Host 段变量。启动前可手动验证：

```bash
set -a; . ~/.config/agent-console/host.env; set +a
cd ~/agent-console && pnpm host
```

启动日志会输出 `hostId`、本地地址、`dataDir`、6 位配对码与适配器探测结果；配置了 `AGENT_CONSOLE_GATEWAY_URL` 时还会输出 `[host-agent] cloud gateway=...` 与 `[cloud-link] 已注册到网关 ...` / `已连接网关 ...`。Host 会在 `<dataDir>` 生成 `cloud-credentials.json`（mode `0600`，含 hostId、gatewayUrl、hostToken）。

### 6.2 自启动

#### Linux（systemd --user）

```ini
# ~/.config/systemd/user/agent-console-host.service
[Unit]
Description=Agent Console Host Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/me/agent-console
EnvironmentFile=/home/me/.config/agent-console/host.env
# 注意使用 `command -v node` 得到的绝对路径（需先执行 pnpm build）
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning host-agent/dist/main.js
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now agent-console-host
loginctl enable-linger "$USER"     # 未登录也保持运行
systemctl --user status agent-console-host
journalctl --user -u agent-console-host -f
```

#### macOS（LaunchAgent）

```xml
<!-- ~/Library/LaunchAgents/com.agentconsole.host.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.agentconsole.host</string>
  <key>WorkingDirectory</key><string>/Users/me/agent-console</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>set -a; . "$HOME/.config/agent-console/host.env"; set +a; exec node --disable-warning=ExperimentalWarning host-agent/dist/main.js</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/me/Library/Logs/agent-console-host.log</string>
  <key>StandardErrorPath</key><string>/Users/me/Library/Logs/agent-console-host.err.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.agentconsole.host.plist
launchctl print "gui/$(id -u)/com.agentconsole.host"
launchctl kickstart -k "gui/$(id -u)/com.agentconsole.host"
# 卸载：launchctl bootout "gui/$(id -u)/com.agentconsole.host"
```

macOS 可能要求终端/守护进程对项目目录具备完全磁盘访问权限；日志写到 `~/Library/Logs/`。

#### Windows（WSL2）

1. 在 Windows 中安装 WSL2 与 Ubuntu 发行版，确保 `/etc/wsl.conf` 开启 systemd：

   ```ini
   [boot]
   systemd=true
   ```

   执行 `wsl --shutdown` 后重新进入 WSL。
2. 在 WSL2 内按 Linux 小节安装 Node 22、pnpm、仓库与 Host Agent，Agent CLI 也装在 WSL2 内并由你本人登录。
3. 使用 `systemd --user` 托管并 `loginctl enable-linger "$USER"`。
4. WSL2 会在所有终端关闭一段时间后自动休眠，导致 Host 离线；需要常驻时可在 Windows 任务计划程序登录时执行 `wsl.exe -d Ubuntu -- systemctl --user start agent-console-host`，或保持一个 WSL 会话运行。Host 断线后会自动指数退避重连，恢复后网关会重新聚合会话。

### 6.3 配对流程

1. Host 启动后生成 6 位数字配对码，写入 `<dataDir>/pairing.json`（有效期 5 分钟）。配对码不会自动轮换：`ensurePairingFile` 仅在文件缺失/损坏、hostId 变化或已过期时按需重新生成；配置云端网关后，Host 通过 HTTPS `PUT /api/host/pairing-code` 主动上报当前配对码，并每 10 秒及连接 hello 后刷新上报当前码。若码已过期，需等待 Host 下次生成新码（如重启 Host 或触发按需生成）后在日志/`pairing.json` 查看，再完成配对。
2. 首次注册：Host 使用 `AGENT_CONSOLE_ENROLL_SECRET` 调 `POST /api/host/register` 换取 `hostToken`（mode `0600` 保存），随后用 `hostToken` 建立出站 WSS 连接到网关 `/ws`（hello role=host）。
3. 手机/PWA 打开 `https://console.example.com/` → 选择「云端」→ 填写网关地址（默认当前 HTTPS Origin）与 6 位配对码、设备名称 → 配对。网关消费一次性配对码（5 分钟 TTL、每个 IP 每分钟最多 10 次尝试），签发长期设备凭据（默认 90 天，记录设备名称、配对时间 `pairedAt`、最近活跃 `lastSeenAt` 并持久化到 `devices` 表；`token` 仍为 Bearer 形式）。
4. 配对成功后 PWA 自动连接 `/ws` 并拉取 bootstrap；`hello.ok` 会返回当前设备信息。凭据滑动续期：每次 WS `hello` 或 `POST /api/auth/refresh`（移动端页面回到前台时调用）都会把 `expiresAt` 顺延一个 TTL，同一设备重连自动恢复，无需重复配对；网关 memory 状态重启也不会丢失设备凭据。配对码过期后不会自动轮换，需等待 Host 重新生成新码（重启 Host 或过期后再次生成）并从日志或 `pairing.json` 获取；仅当设备被移除/撤销、凭据过期或网关数据被清空时才需重新配对。
5. 若网关未设置 `GATEWAY_ENROLL_SECRET`（仅建议本地调试），Host 可不带密钥注册；生产必须同时设置两端的 enroll secret。

### 6.4 云端断开开关与安全边界

- **PWA 端断开开关**：顶部连接状态胶囊 → 连接详情弹窗 → 「解除配对并退出」（本机模式为「断开连接」）。云端模式下会先调用 `POST /api/auth/revoke` 撤销服务端设备凭据（网关关闭该设备在线连接并广播 `device_revoked`），再断开 WebSocket、清除 IndexedDB 中加密保存的云端凭据并将模式重置为未配对；本机模式仅断开并清理本地凭据。离线缓存仍保留在 IndexedDB（可在浏览器站点数据中清除）。
- **设备列表与移除**：桌面 APP「已连接设备」卡片（网关模式）通过本地网关 `GET /api/devices`（本地 token 鉴权，代理到云端 `GET /api/host/devices`）展示设备名称、配对时间、最近活跃与在线状态；点击移除会调用 `DELETE /api/devices/:deviceId` → 云端 `DELETE /api/host/devices/:deviceId`。移除后该设备 token 立即失效、在线 WS 关闭并收到 `device revoked`（4003）明确通知，其他网关实例通过 relay 收到 `device_revoked` 后同样断开并通知；移动端回到配对页提示「此设备已被移除，配对凭据已失效，请重新配对」。也可直接带 hostToken 调用云端接口（`GET /api/host/devices`、`DELETE /api/host/devices/:deviceId`）。
- **Host 端停止出站**：停止服务（`systemctl --user stop agent-console-host` / `launchctl bootout ...` / 停止 WSL 内服务），或删除 `<dataDir>/cloud-credentials.json` 后重启以重新注册。若怀疑泄露，轮换 `GATEWAY_ENROLL_SECRET` 并重启网关+重新注册 Host；也可通过管理员接口吊销主机：先设置 `GATEWAY_ADMIN_TOKEN`，再调用 `POST /api/hosts/:hostId/revoke` 并带上 `Authorization: Bearer <GATEWAY_ADMIN_TOKEN>`（未配置时返回 403 `invalid_command`，缺少/错误凭证返回 401 `auth_expired`，主机不存在返回 404）。管理员接口运行时立即生效，无需重启网关：持久化 `hosts.revoked_at`、关闭该 Host 连接并发送 `host_revoked`（WS close 4003 reason `host revoked`）、通知宿主端停止重试并进入 `auth_error`；向持有该主机的客户端连接发送 `host_revoked`（错误 details 含 hostId），若令牌仅剩被吊销主机则立即关闭该连接（4003），并通过 relay 广播 `host_revoked` 使其他网关实例同样通知其本地客户端；`/api/me`、`/api/hosts`、bootstrap/resync 与命令路由过滤已吊销主机，新配对返回 403 `host_revoked`。若绕过 API 直接在数据库更新 `hosts.revoked_at`，也无需重启即可收敛：各网关在 Host 消息与心跳 tick 中检查 `revokedAt`，最迟一个心跳周期内断开该 Host 并广播/通知客户端；若主机已离线，则客户端在后续 API、命令或重连时按持久化状态过滤收敛。
- **仅出站**：Host 不开放任何公网入站端口；手机也只主动发起 HTTPS/WSS 出站连接。云端与 Host 之间由 Host 主动连接建立通道，网关不需要回连 Host。
- **密钥存储**：Host 端 `cloud-credentials.json`、`pairing.json` 权限 `0600`；PWA 端令牌通过 WebCrypto AES-GCM 256 加密后存入 IndexedDB，密钥为不可导出的 `CryptoKey`，`localStorage` 仅保存非敏感设置（模式、URL、设备名、clientId），不落明文 token。
- **长期连接与凭据续期**：移动端 PWA 已取消后台 ≥ 5 分钟自动清除本地配对凭据的逻辑；设备凭据默认 90 天并在连接/前台刷新时滑动续期。回到前台或重新打开 PWA 时会自动 `refreshSession()` 并恢复连接/resync；只有手动「解除配对并退出」或桌面端移除设备才会清除本地凭据。
- **审批安全**：高危命令（如 `rm -rf` 类）审批在 PWA 中进入全屏红色确认页（`role="dialog" aria-modal="true"`）展示命令原文，必须长按确认按钮 1.5 秒（环形进度走完）才发送批准，松手/移出/取消即中止；审批内容 revision 变化会强制重新核对；高危不支持「总是允许」。审批默认 8 分钟过期，批准/拒绝带 `expectedRevision` 防竞态。低/中风险审批获得「总是允许」后可在会话页或连接详情弹窗查看允许规则，并看到有效期倒计时/已撤销/已过期状态，对 active 规则可点击撤销。
- **其他**：配对码一次性且短时有效；网关按 IP 限流配对与按客户端限流命令；生产必须启用 HTTPS，避免在不可信网络使用自签 HTTP 或把 Host 8787 暴露公网；不要让 Agent 账号凭据经过本系统，CLI 登录态保存在使用者本机。

## 7. 手机 HTTPS 与 PWA 安装

1. 手机与服务器网络互通后，用 Chrome（Android）或 Safari（iOS）打开 `https://console.example.com/`。首次打开是连接页：可选择「云端」（域名 + 配对码）或「本机」（本地 Host 地址，仅同机/可信内网）。
2. 配对成功后即可看到主机列表、会话列表（等待审批/等待输入的会话优先置顶）、聊天流式消息、审批卡片、停止/继续/新建会话；新建会话时可查看 Host 探测到的适配器与其能力（不同 Agent 由适配器能力描述展示，页面不硬编码 Agent 名称）。
3. 安装为 PWA：
   - Android Chrome：地址栏菜单 →「安装应用 / 添加到主屏幕」；或等待安装提示。
   - iOS Safari：分享按钮 →「添加到主屏幕」。
   - 安装要求 HTTPS 安全上下文与 Service Worker 正常注册；`manifest.webmanifest` 已声明 standalone、竖屏与 192/512 图标。
4. 离线与更新：Service Worker 预缓存应用外壳（`/`、`/index.html`、`/styles.css`、`/app.js`、`/ui-logic.js`、`/credential-store.js`、manifest、图标）；不缓存 `/api/`、`/ws`、`/healthz`；`/sdk/core-sdk.js` 采用网络优先并回退缓存；导航请求网络优先回退 `index.html`。若更新后页面仍显示旧版，刷新或清除站点数据/重装 PWA。
5. 本地模式注意：Host 默认静态目录是 debug-web，启用移动端页面需 `AGENT_CONSOLE_STATIC_DIR=<repo>/skins/mobile-web/public` 并先 `pnpm build`（生成 `/sdk/core-sdk.js`）。本地网关会校验本地 token（启动时使用 `AGENT_CONSOLE_LOCAL_TOKEN`，未设置则每次启动随机生成；无论固定或随机都会把当前 token 写入 `<dataDir>/local-token` mode 0600，固定值不自动轮换，随机值重启后变化）：HTML 页面注入同值 `<meta name="agent-console-local-token">`，`/api/probes`、`/api/bootstrap`、`/api/resync` 与 `/ws` 需 Bearer / `x-agent-console-token` / `?token=`，`/api/health` 与静态资源无需 token；同时校验 Host 头（仅 localhost/回环/绑定地址/`AGENT_CONSOLE_ALLOWED_ORIGINS` 主机名）与 Origin（同源或 allowed origins）。若通过 HTTPS 反向代理访问，必须把代理域名加入 `AGENT_CONSOLE_ALLOWED_ORIGINS`，否则请求 403；HTTP 非安全上下文下 PWA 不会注册 SW 且凭据仅内存保存；仅限本机/可信内网调试，勿暴露 8787 公网。
6. 功能与安全边界：PWA 只展示网关返回的状态与能力，不包含任何 Agent CLI 登录流程；高危审批保护见 6.4；长期设备凭据默认 90 天并自动滑动续期，不再因后台 5 分钟自动清除；断网时显示离线提示与手动重试按钮，不会在后台偷偷发送命令。

## 8. 扩容到 2–3 台 4C8G 网关

单机网关已可支撑小规模个人/团队使用；需要高可用或更多并发时，横向部署 2–3 台网关并共享状态与持久化：

前置条件：

- 独立或托管 PostgreSQL（共享 `DATABASE_URL`），独立或托管 Redis（共享 `REDIS_URL`），建议跨可用区/主从并定期备份。
- 所有网关使用同一镜像/代码版本、相同 `GATEWAY_ENROLL_SECRET`、相同 `GATEWAY_STATIC_DIR`/`GATEWAY_SDK_BUNDLE`（镜像内已内置）。
- 每台网关设置：
  - `GATEWAY_STATE=redis`、`REDIS_URL=redis://...`、相同的 `GATEWAY_RELAY_CHANNEL`（默认 `ac:relay`）、`GATEWAY_RELAY=1`；
  - `GATEWAY_DB=postgres`、`DATABASE_URL=postgres://...`；
  - `GATEWAY_TRUST_PROXY=1`；
  - 各自 `GATEWAY_PORT=8788`（容器内/内网），不要互相占用同一主机端口。
- 前端负载均衡（云 LB、L7 代理，或一台 Caddy/Nginx 轮询）终止 TLS，转发 `/`、`/api/*`、`/sdk/*` 与 `/ws`（含 WebSocket Upgrade）到网关实例池，健康检查 `GET /healthz`。建议 LB 对 WebSocket 使用长超时（≥120s）并支持连接升级；跨实例命令通过 `GATEWAY_RELAY` 转发，客户端与 Host 无需固定到同一实例。
- 容量参考：每网关进程约 200–400MB 常驻，4C8G 单机建议只跑一个网关进程 + 本地反代/监控，或两个轻载进程；Redis/PostgreSQL 建议独立部署或使用托管服务。3 台网关可先以 4C8G × 3 + 共享 Redis/PostgreSQL 起步，按 `/healthz` 的 `hostsConnected`/`clientsConnected` 与 CPU/内存监控扩容。

部署步骤建议：

1. 准备共享 PostgreSQL 并执行迁移/初始化（见第 5 节），验证 5432/6379 仅内网可达。
2. 在三台机器构建/拉取同一镜像，写入各自 env（除本机标识外相同）。
3. 逐台启动网关并用内网 `curl http://<ip>:8788/healthz` 检查，再接上 LB。
4. 用 `curl -fsS https://console.example.com/healthz` 验证，多请求几次确认实例池健康；手机重新配对/连接后，Host 可连任意实例。
5. 注意：当前版本未内置 Prometheus 指标与连接级粘性要求，若网络不稳定建议 LB 开启基于客户端 IP 的会话保持（sticky）以降低 WS 重连；跨实例 relay（命令/事件/快照/主机状态/`host_revoked`）依赖共享 Redis 的 pub/sub。升级/排障时逐台摘除并重启，保持至少一台在线。

## 9. 备份、日志与监控

### 9.1 备份

- **PostgreSQL**：每日 `pg_dump` 逻辑备份并异地保存；例如：

  ```bash
  docker compose exec -T postgres pg_dump -U agent_console agent_console | gzip > backups/agent-console-$(date +%F).sql.gz
  # 恢复：gunzip -c backups/xxx.sql.gz | docker compose exec -T postgres psql -U agent_console agent_console
  ```

- **SQLite（裸机）**：停服或使用 `sqlite3 .gateway-data/gateway.sqlite ".backup 'backup.sqlite'"`，备份默认在 `<repo>/.gateway-data/`；也可配置 `GATEWAY_SQLITE_PATH` 到独立数据盘。
- **Redis**：Compose 已开启 AOF + 卷；Redis 数据为短期状态，可按需备份 RDB/AOF，不是唯一真相来源。
- **Host Agent 数据目录**：备份 `<dataDir>/host.sqlite`、`pairing.json`、`cloud-credentials.json`（含密钥，妥善限制备份权限）；恢复后 hostId 保持不变，可继续配对。
- 定期做恢复演练：在测试环境恢复数据库并验证 `/healthz`、登录与历史会话可见。

### 9.2 日志

- 网关与 Host 日志都输出到 stdout/stderr，带 `[gateway]`、`[host-agent]`、`[cloud-link]` 前缀；关键事件包含启动配置（注意 `main.ts` 会打印连接串/路径，生产请控制日志访问权限）、注册、配对码上报、连接/断开、错误码。
- Docker：`docker compose logs -f gateway`、`docker compose logs -f caddy`，建议在 compose 或 daemon 配置日志轮转（`json-file` `max-size`/`max-file`）。
- 裸机：`journalctl -u agent-console-gateway -f`；Host：`journalctl --user -u agent-console-host -f`（macOS 查看 `~/Library/Logs/agent-console-host*.log`）。
- 审计：网关把 `host_register`、`host_revoke`、`pair`（成功/无效码/限流/吊销）、`revoke_token` 等写入持久化 `audit_logs` 表，可用于排查异常配对尝试（查询示例：`SELECT ts, actor, action, outcome FROM audit_logs ORDER BY ts DESC LIMIT 50;`）。当前限制：`appendAudit` 失败只记录 `console.error`，不阻断协议处理；memory 持久化后端最多保留最近 5000 条，SQLite/PostgreSQL 追加写入但不做 append-only/防篡改保护，也没有独立的对外查询 API（仅 `PersistentStore.listAudit` 内部接口）。

### 9.3 监控

- 探活：每分钟探测 `https://console.example.com/healthz`，检查 HTTP 200 与 JSON `ok=true`；同时监控 TLS 证书剩余有效期（Caddy 自动续期，Nginx/certbot 可用 `certbot renew --dry-run` 验证）。
- 指标：`/healthz` 提供 `hostsConnected`、`clientsConnected`、`stateBackend`、`persistentBackend`，可做简单阈值告警（例如主机连接数突降为 0）。
- 资源：监控磁盘使用（PostgreSQL/Redis 卷、SQLite 文件、日志）、内存/CPU、文件描述符与网络连接数；容器 `docker stats`，裸机 systemd + node_exporter 等。
- 应用日志：关注 `rate_limited`、`auth_expired`、`host_revoked`、`[gateway]` 启动失败、`[cloud-link]` 重连日志与 WS 错误；当前尚未内置 Prometheus 指标端点，可先用健康检查 + 日志告警。

## 10. 升级与回滚

通用原则：先备份数据库与 Host 数据目录；协议版本固定 v1，不兼容版本会返回 `protocol_mismatch` 而非静默降级，尽量保持网关、Host、PWA 同版本发布。

Docker Compose（保留现有 `postgres-data` / `redis-data` 卷，不执行 `down -v`）：

```bash
# 1. 备份（建议在升级前执行，见 9.1）
mkdir -p backups
docker compose exec -T postgres pg_dump -U agent_console agent_console | gzip > backups/agent-console-$(date +%F-%H%M).sql.gz
cp .env .env.bak

# 2. 拉取新代码并检查 .env
git fetch origin && git checkout <目标版本/提交>
# 如 .env 中仍有旧的 GATEWAY_CLIENT_TOKEN_TTL_MS=7200000，请删除，或显式设置：
#   GATEWAY_DEVICE_TTL_MS=7776000000   # 90 天；其余 env 保持不变（GATEWAY_ENROLL_SECRET、POSTGRES_PASSWORD、GATEWAY_DOMAIN 等）
# 取消注释/确认持久化：Compose 已强制 GATEWAY_STATE=redis、GATEWAY_DB=postgres、GATEWAY_TRUST_PROXY=1。

# 3. 重新构建网关镜像并只重建网关（保留卷）
docker compose build gateway
docker compose up -d --no-deps gateway caddy

# 4. 启动时自动迁移：网关 init 会幂等创建 devices 表（不会改动既有 hosts/sessions 数据）
#    如需手工确认/执行：docker compose exec -T postgres psql -U agent_console agent_console -f - < packages/gateway/migrations/002_devices.sql
docker compose ps
docker compose logs --tail=100 gateway
curl -fsS https://<你的域名>/healthz
docker compose exec -T postgres psql -U agent_console agent_console -c "\d devices"
```

- **需要设置/调整的环境变量**：`GATEWAY_DEVICE_TTL_MS`（可选，默认 90 天；若旧 `.env` 保留了 `GATEWAY_CLIENT_TOKEN_TTL_MS=7200000` 会被当作回退值，必须删除或显式覆盖）；其余保持原有 `GATEWAY_ENROLL_SECRET`、`GATEWAY_DOMAIN`、`POSTGRES_PASSWORD` 等不变。`GATEWAY_DB=postgres`、`GATEWAY_STATE=redis` 由 Compose 自动覆盖。
- **老 token 如何处理**：升级后无需停机清库。已有主机注册（`hosts`、`sessions` 等）完整保留，Host 继续使用本机 `cloud-credentials.json` 中的 hostToken，无需重新注册或重新配对。旧的客户端令牌若仍在 Redis 状态中（Compose 默认 `GATEWAY_STATE=redis`，卷保留即仍有效），升级后的网关在首次鉴权（WS `hello`、`/api/me`、`/api/auth/refresh`、bootstrap/resync）时会自动将其迁移为持久化 `devices` 记录并删除 Redis 中的旧令牌映射，随后即按长期设备凭据（默认 90 天、滑动续期）工作，手机端不需要重新配对。若移动端此前只在内存状态（`GATEWAY_STATE=memory` 且网关进程已重启）持有令牌、旧令牌已过期/被撤销、Redis 数据被清空且未迁移，或设备已被移除，则该令牌无法恢复，需要用最新 6 位配对码重新配对。
- **是否需要重新配对**：正常保留 Postgres/Redis 卷升级时，**手机端不需要重新配对**，桌面端也无需重新连接；仅上述旧令牌已丢失/过期/被移除的情况需要重新配对。
- **桌面 APP**：设备列表与移除功能位于桌面端代码中，需要在 Mac 上重新执行构建/打包（例如 `pnpm --filter @agent-console/desktop ...` 或按 `docs/desktop-app.md` 的本地构建步骤生成安装包）并覆盖安装正在使用的本地打包版本，然后重启桌面 APP；Host Agent 与移动端静态资源随新网关镜像/新构建更新。
- Host Agent 升级：停止服务 → `git pull && pnpm install --frozen-lockfile && pnpm build` → 启动并检查日志（`cloud-credentials.json` 会保留 hostToken；若网关轮换了数据/密钥需重新配对）。Host 新增了 `/api/devices` 本地代理与本机扫描 `localSessions` 上报（`/api/bootstrap` 可选带 `localSessions`，cloud-link `hello.ok`/周期快照上报）；旧 Host 即使不升级也不影响云端设备凭据与移动端长期连接，但桌面端设备列表需要新版 Host Agent，云端中控台要看到本机发现会话也需新版 Host Agent。
- 本轮升级（移动端中控台/本机扫描透传）：**需重新构建并部署网关与 Host Agent**（网关新增 `localSessions` 状态存储、bootstrap 聚合与 snapshot/relay 透传；静态 PWA 随网关镜像更新）。**无新增数据库迁移**：仍为 `001_init.sql` 与 `002_devices.sql`（已部署过第四轮 devices 迁移则无需再次执行）。若桌面 APP 内置 Host 本地代理请求 `GET /api/devices` 返回 404 `{"error":"接口不存在"}`，通常是云端网关仍是旧版本未重新构建/部署（Host 本地代理正常透传上游 404；无 token 仍应 401、`DELETE /api/devices/` 缺 deviceId 仍应 400 属预期），按上文重新构建网关镜像并重启即可。
- PWA 静态资源由网关镜像内置，升级网关即更新；浏览器端 Service Worker 缓存版本为 `agent-console-shell-v1`，如涉及外壳文件变更需在后续版本中提升缓存名，升级后刷新/重装 PWA。
- 回滚：
  - 应用回滚：切回上一个 Git 提交（或重新构建上一个镜像 tag）并重启网关/Host；
  - 数据库：若新版本执行了不兼容迁移，先用备份恢复 PostgreSQL/SQLite；仅新增表/字段的迁移一般可向前兼容；
  - Redis 状态可清空重建（客户端需重新配对并全量 bootstrap）；
  - Host 回滚后如遇旧进程锁，确认无存活进程后 Host 启动会自动接管陈旧锁；如锁文件异常可删除 `<dataDir>/host.lock.json` 再启动。

## 11. 故障排查

| 现象 | 排查与处理 |
| --- | --- |
| 手机配对提示「配对码无效或已过期」 | 配对码 5 分钟有效且一次性；查看 Host 日志或 `<dataDir>/pairing.json` 取最新 6 位码；确认 Host 已连接网关（`cloud-link 已连接网关`）；同一 IP 每分钟超过 10 次会被限流，稍后重试。 |
| Host 注册失败 401 | `AGENT_CONSOLE_ENROLL_SECRET` 与网关 `GATEWAY_ENROLL_SECRET` 不一致；修改后重启 Host（必要时删除 `cloud-credentials.json` 强制重新注册）。 |
| Host 一直连不上网关 | 检查 DNS、HTTPS/WSS 出站（企业代理/防火墙）、`AGENT_CONSOLE_GATEWAY_URL` 是否应使用 `https://console.example.com`；`curl -v https://console.example.com/healthz`；确认反向代理已透传 `/ws` 的 Upgrade 头与足够超时。 |
| 网关 `/healthz` 不可用或容器反复重启 | `docker compose logs gateway` / `journalctl`；Redis 未就绪或 `REDIS_URL` 错；`DATABASE_URL`/`POSTGRES_PASSWORD` 错（密码含 `@:/#` 需 URL 编码）；端口被占用；检查健康检查依赖服务是否 healthy。 |
| 手机页面空白或提示「未能加载 core-sdk」 | 确认已执行 `pnpm build`（生成 `packages/core-sdk/dist/browser/core-sdk.js`）或使用完整镜像；直接访问 `/sdk/core-sdk.js` 看是否 404 及提示文案；Host 本地模式检查 `AGENT_CONSOLE_SDK_BUNDLE`。 |
| PWA 无法安装 / 离线不可用 | 必须 HTTPS 且证书受信任（自签不行）；Chrome/Safari 支持 Service Worker；检查 `/manifest.webmanifest` 与 `/sw.js` 可访问；清除旧站点数据或重装。 |
| 手机端频繁掉线重连 | 反向代理 WS 读超时过短或中间设备断开长连接；调大 `proxy_read_timeout`、启用 TCP keepalive；心跳默认 20s，3 个周期无响应会主动重连；移动网络切换后返回页面会触发 resume 重同步。 |
| 令牌过期/设备被移除而重新配对 | 长期设备凭据默认 90 天并在 WS 连接/前台刷新时滑动续期，正常长期使用不会因 2 小时过期；设备凭据持久化在 SQLite/PostgreSQL，网关 memory 状态重启不会丢失。仅在设备被桌面端/接口移除、手动解除配对、凭据过期或网关持久库被清空时需用最新配对码重新配对；若刚执行过撤销/断开开关属预期。 |
| 审批按钮点不动/提示冲突 | 审批可能已过期（默认 8 分钟）或被其他端更新（revision 变化/`approval_conflict`），页面会刷新最新审批内容；高危需连续长按 1.5s，提前松开不会发送。 |
| 数据库迁移失败 | 确认已按顺序执行 `packages/gateway/migrations/001_init.sql` 与 `002_devices.sql`（或依赖启动时自动建表）；查看具体报错；确认数据库用户有建表权限；升级前已做备份时可先恢复再重试。 |
| 桌面端/本地代理调用 `/api/devices` 返回 404 `接口不存在` | 上游云端网关仍为旧版本（未包含 `/api/host/devices` 路由）；重新构建并部署网关后重试。Host 本地代理会透传上游状态码；无 token 返回 401、`DELETE /api/devices/` 缺少 deviceId 返回 400 为预期防护。 |
| Host 报「宿主已有实例在运行」 | 确认持锁进程是否仍存活（`ps -p <pid>`）；若进程已退出，Host 启动时会自动接管陈旧锁并恢复并发新锁，无需手工删除；若锁文件损坏也会被替换。仅在确认无存活实例但仍无法启动时检查 `<dataDir>/host.lock.json` 内容与权限后手工清理。 |
| Docker 构建时锁文件/依赖报错 | 在仓库根目录执行 `pnpm install` 更新 `pnpm-lock.yaml` 后再构建；确认 Docker 网络可访问 npm registry；Node 镜像需 22+。 |
| Host 本地 PWA 打开正常但云端模式不行 | 检查 `AGENT_CONSOLE_GATEWAY_URL` 是否指向 HTTPS 域名而不是本机 8787；确认 Host 已打印 `已连接网关`；网关 `/healthz` 的 `hostsConnected` 应 ≥1。 |

更多协议与适配器细节见 `docs/protocol.md`、`docs/adapters.md`，实现与测试情况见 `docs/implementation-report.md`。
