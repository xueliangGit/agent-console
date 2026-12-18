# Agent Console — AI Agent 多主机远程控制台

## 桌面 APP 下载与安装（Tauri v2）

桌面版位于 `apps/desktop`，使用 **Tauri v2**（Rust 壳 + 系统 WebView）+ Node 22 sidecar，随包内置 Host Agent、Claude hooks 转发脚本与 node-pty，无需本机安装 Node/pnpm；支持托盘（Linux 检测真实托盘宿主，无宿主时关窗最小化到任务栏而不隐身）、关闭最小化、内嵌控制台窗口（启动后直接显示，保留 local-token 鉴权与外部浏览器降级）、开机自启、本地/网关模式切换、已连接设备列表与远程移除、自动更新。面向最终用户的安装、首次启动、配对与手机 PWA 操作步骤见 [`docs/user-guide.md`](docs/user-guide.md)。

- 下载：进入 [GitHub Releases](https://github.com/xueliangGit/agent-console/releases/latest) 选择对应平台安装包（Linux `.deb`/`.AppImage`、Windows NSIS/MSI、macOS dmg/app）。
- Linux 安装示例：`sudo apt install ./Agent\ Console_*_amd64.deb`，或给 AppImage 加执行权限后直接运行：`chmod +x Agent\ Console_*_amd64.AppImage && ./Agent\ Console_*_amd64.AppImage`。
- 从源码构建：`pnpm install && pnpm build && pnpm --filter @agent-console/desktop prepare:host`，开发运行 `pnpm --filter @agent-console/desktop tauri dev`，打包见 [`docs/desktop-app.md`](docs/desktop-app.md)。
- 自动更新签名密钥、CI 发版流程、体积对比与未签名/Gatekeeper/SmartScreen/Linux WebKit 依赖等限制见 [`docs/desktop-app.md`](docs/desktop-app.md)。
- GitHub Actions：`.github/workflows/ci.yml` 在 push `master`/PR 时自动执行 `pnpm typecheck/test/build/check:kernel` 与桌面 Rust 测试；`.github/workflows/release-desktop.yml` 在推送 `v*` tag（或手动触发）时构建 macOS/Windows/Linux 安装包并发布到 Releases，配置签名密钥后附带 `latest.json` 与 `.sig` 供客户端自动更新。

按技术方案从零搭建的 TypeScript 全栈工程，已完成 **M0–M4**：

- **M0 协议层**：模型、统一信封、bootstrap/resync、8 个命令动作、审批/事件契约（zod，三端共用）。
- **M1 Host Agent**：统一状态 reducer、SQLite 存储、审批与 24h 放行规则、CommandRunner 幂等/冲突处理、Claude Code CLI 适配器（hooks + stream-json）、新增多 Agent CLI 适配器（CodeBuddy Code `cbc`、Qoder CLI `qodercli`、Agy `agy`、DeepSeek Harness `dsh`、OpenCode `opencode`、Codex `codex`、Gemini `gemini`，见下文与 `docs/adapters.md`）、PTY 兜底适配器（node-pty / tmux）、本地 WebSocket/HTTP 网关与 debug-web 调试台。
- **M2 云端网关**：Host 注册（enroll secret）、6 位配对码与长期设备凭据（默认 90 天滑动续期，持久化到 SQLite/PostgreSQL，重启/重连不丢）、多主机聚合、命令路由与跨实例 relay、事件环与 delta resync、memory/Redis 状态、SQLite/PostgreSQL 持久化、设备列表与远程撤销、静态托管移动端 PWA 与 SDK。
- **M3 移动端 PWA**：手机端流式聊天、审批卡片（高危全屏长按 1.5 秒确认）、主机/会话列表（需用户处理优先）、停止/继续/新建会话、适配器能力展示（不硬编码 Agent 名称）、加密凭据存储、长期设备连接与滑动续期、当前设备详情/解除配对、离线 shell 与 manifest。
- **M4 Core SDK**：`packages/core-sdk` 统一客户端核心（seq 连续性、final 覆盖 delta、乐观消息、16ms 微批、命令幂等键与重试、断线重连/resync、离线缓存），同时供移动端与后续桌面端复用。

技术栈：pnpm workspace、TypeScript（Node 22，ESM）、zod、`node:sqlite`、`ws`、ioredis/pg、esbuild、Service Worker + WebCrypto + IndexedDB；进程附着使用 `node-pty`（不可用回退 `tmux`）。

## 架构与端口

```text
手机 PWA (HTTPS/WSS)
      │ 出站
      ▼
Caddy/Nginx (80/443 TLS, WS 透传)
      ▼
Cloud Gateway packages/gateway (:8788)
  ├─ 状态: memory 或 Redis（配对码/令牌/在线/快照/事件环/relay）
  └─ 持久化: memory / SQLite / PostgreSQL（hosts/sessions/approvals/allow_rules/audit_logs/devices）
      ▲
      │ 仅 Host 主动出站 WSS/HTTPS
Host Agent host-agent (本地 127.0.0.1:8787)
  └─ 适配器 → Agent CLI（使用者自行登录）/ PTY 兜底
```

- Host 本地网关默认只监听 `127.0.0.1:8787`，无公网入站端口需求；云端接入由 `AGENT_CONSOLE_GATEWAY_URL` 触发主动出站连接。本地网关启用本地 token 鉴权（使用 `AGENT_CONSOLE_LOCAL_TOKEN` 固定或每次启动随机生成；无论固定或随机都会把当前 token 写入 `<dataDir>/local-token` mode 0600，固定值不自动轮换，随机值重启变化，并注入同值页面 meta 且属性转义），并校验 Host/Origin（仅 localhost/回环/绑定地址/allowed origins 主机名，可配 `AGENT_CONSOLE_ALLOWED_ORIGINS`，HTTPS 反代必须配置）。
- 移动端 PWA（`skins/mobile-web`）与云端/本地网关共用同一份 `core-sdk` 浏览器包（`/sdk/core-sdk.js`，全局 `CoreSDK`）。
- 详细部署、TLS、自启动、备份监控、扩容与排障见 [`docs/deployment.md`](docs/deployment.md)。

## 目录结构

```
agent-console/
├── docs/
│   ├── protocol.md              # 协议 v1 契约 + 网关/本地接口补充
│   ├── adapters.md              # AgentAdapter 接口、Claude/多 CLI/PTY 适配器说明
│   ├── deployment.md            # 部署与运维指南（单机/域名 TLS/Host 自启动/手机 PWA/扩容）
│   ├── user-guide.md            # 最终用户使用指南（桌面 APP/手机 PWA/最简部署/FAQ）
│   ├── desktop-app.md           # 桌面 APP（Tauri v2）：结构、构建、CI 发版、更新签名、限制
│   └── implementation-report.md # 实现报告（架构要点、M0-M4 完成情况、测试与限制）
├── apps/
│   └── desktop/                 # Tauri v2 桌面 APP（Rust 壳 + 轻量状态页 + Node 22 sidecar）
├── .github/workflows/release-desktop.yml  # 多平台桌面构建与 Release 发布
├── packages/
│   ├── protocol/                # @agent-console/protocol（模型/信封/身份/23 测试）
│   ├── gateway/                 # @agent-console/gateway（云端网关/存储/55 测试/Dockerfile/migrations）
│   └── core-sdk/                # @agent-console/core-sdk（客户端核心 + 浏览器 IIFE + 113 测试）
├── host-agent/                  # @agent-console/host-agent
│   ├── src/
│   │   ├── main.ts config.ts core.ts
│   │   ├── state/               # reducer + SessionStore（200 事件环 + SQLite）
│   │   ├── executor/            # CommandRunner / ApprovalManager / risk
│   │   ├── adapters/            # registry / claude / claude-compat / turn-based / binary / cbc / qodercli / agy / dsh / opencode / codex / gemini / pty
│   │   ├── storage/db.ts
│   │   └── uplink/              # local-gateway.ts（本地 HTTP/WS/静态）+ cloud-link.ts（云端出站）
│   ├── scripts/                 # claude-hook-forwarder.mjs、claude-external-hook-forwarder.mjs、mock CLI 脚本（claude / claude-compat / dsh / opencode / codex / gemini）
│   └── test/                    # 117 测试（reducer/runner/store/gateway/pty/lock/cloud-link/e2e-claude/adapters-extended/external-hooks/local-sessions/ask-user-question）
├── skins/
│   ├── debug-web/               # 本机调试台（默认 Host 静态目录，默认中控台总览，37 个 ui-logic 单测）
│   └── mobile-web/              # 移动端 PWA（public/ + 32 个 ui-logic 单测，含中控台总览）
├── deploy/                      # Caddyfile、nginx.conf
├── scripts/check-kernel-purity.mjs
├── docker-compose.yml           # gateway + redis + postgres + caddy
├── .env.example                 # 网关/Host/Compose 配置模板
└── package.json / pnpm-workspace.yaml / tsconfig.base.json / pnpm-lock.yaml
```

## 快速开始

环境：Node ≥ 22（使用内置 `node:sqlite`；启动脚本已关闭 ExperimentalWarning）、pnpm 10+（验证版本 12.18.0）、`git`；`tmux` 可选。

```bash
cd /data/shared/agent-console
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm check:kernel
```

当前测试构成（共 395 个用例，另含桌面端 Rust 55 个单元测试）：

- `@agent-console/protocol`：23 个契约测试（模型、状态迁移、Event/Command/信封往返、标识与同步、本机会话报告 schema 与 bootstrap `localSessions`，含 allowRules 与 seq_gap；Approval questions/answers 与 AskUserQuestion 选项 schema、approve 携带 answers）。
- `@agent-console/host-agent`：117 个测试（reducer、CommandRunner 幂等持久化/审批/用户消息落盘时机、外部终端与本机只读会话 send_message 清晰拒绝、SessionStore 环与持久化/allowRules、LocalGateway HTTP/WS/心跳/本地 token 鉴权/Host 与 Origin 严格校验/移动端静态与 SDK/`/api/devices` 鉴权代理与错误透传/共享本机会话采集与 bootstrap `localSessions` 注入、PTY、单实例锁恢复与并发保护、cloud-link ack/outbox 结算与设备列表/撤销/401 重新注册重试/hello.ok 刷新并 snapshot 上报 `localSessions`、mock CLI 端到端；15 个适配器测试覆盖 cbc/qodercli/agy/dsh/opencode/codex/gemini 的探测、流式消息、工具调用、hooks 审批、失败退出与 stop/resume，并覆盖 thinking 忽略/不提前 idle/stop 去重与 raw 诊断日志输出；另有 17 个外部 hooks 审批测试覆盖发现文件/token 0600、127.0.0.1 与 token/Origin 校验、PermissionRequest/PreToolUse 登记与聚合、允许/拒绝/always_allow、AskUserQuestion updatedInput/answers 应答、TTL 过期回落、overlays 合并，以及外部 forwarder 不可达/超时无输出退出、端到端决定、settings 安装/合并/幂等/卸载与保留已有 relay-guard hooks/字段/权限/无效 JSON 不改写；LocalGateway 新增外部会话 overlay 合并、分页与 CLI 过滤测试；本机发现 statusCounts 汇总与分页一致；AskUserQuestion 归一化/答案校验/禁止 always_allow/畸形降级 4 个专门测试；mock CLI e2e 覆盖 AskUserQuestion PreToolUse updatedInput 往返与拒绝）。
- `@agent-console/gateway`：55 个测试（auth/storage、设备持久化与滑动续期/撤销/旧令牌迁移、本机扫描报告按 host 存储、`localSessions` snapshot/relay 透传与 bootstrap 带 hostId 聚合、网关 HTTP/WS/鉴权/限流/审批/管理员吊销与跨实例通知/空主机 resync 隔离、网关 + host cloud-link 集成与重连恢复/缺口降级/seq_gap 重放）。
- `@agent-console/core-sdk`：113 个测试（连接/鉴权与 4003 host_revoked 保留令牌、bootstrap/snapshot `localSessions` 解析与缓存恢复、`newSession` 透传 `resumeNativeKey`、设备凭据解析/持久化/hello 更新设备信息/refresh/revoke/4003 文案、事件 seq 与批处理、动作与乐观更新、审批（含 approve 透传 answers、AskUserQuestion 禁止 always_allow）、外部终端/只读会话 canSend=false、重连/心跳/新重试指纹语义、allowRules 同步、缓存、URL/pair 工具）。
- `@agent-console/mobile-web`：32 个 `ui-logic` 测试 + 脚本语法检查（排序/优先级、审批按钮与长按状态机、允许规则、流式消息上滑跟底、高危全屏样式、能力展示、AskUserQuestion 选项/多选/其他/畸形降级与 core.approve answers 接线、当前设备/解除配对与长期连接逻辑、转义与卡片渲染、布局与接线检查、中控台聚合/去重/排序筛选/汇总分页/审批同步/三类通信提示与导入续聊 `resumeNativeKey` 接线/发送阻止原因等）。
- `@agent-console/debug-web`：37 个 `ui-logic` 与静态接线测试 + 脚本语法检查（消息/审批/节流、会话 ended 原因摘要、failed 无 nativeKey 禁 resume、项目路径空默认与 localStorage 记忆、失败原因渲染、外部终端会话徽标/待审批卡片/拒绝原因与超时状态/来源区分/无导入按钮、审批操作按卡片 sessionId 发送与拒绝原因输入；AskUserQuestion 解析/选项 UI/多选/其他自由文本/畸形降级/审批历史清洗与答案展示；默认中控台总览聚合 Host 会话+本机发现+外部终端、排序与筛选、汇总统计与 50/100 分页加载更多、默认 Tab 与单会话入口保留、外部终端/只读会话发送禁用原因与 send_blocked 接线、四类通信提示与详情/卡片渲染接线）。
- `@agent-console/desktop`：18 个 `node:test` 前端格式化/校验（网关 URL 格式与更新禁用文案、已连接设备列表/时间/状态格式化）、Tauri 配置（macOS 11.0）、界面元素引用（含内嵌控制台默认入口、浏览器降级入口与已连接设备列表）、资源校验（含 hooks 转发脚本）、版本同步与 workflow 结构测试；`apps/desktop/src-tauri` 另有 55 个 Rust 单元测试（路径/配置读写校验与损坏备份、日志截取、健康与配对码/设备列表解析、sidecar 启停与进程组清理/hooks 校验、Host PATH 前置内置 Node 目录并保留 pnpm/npm-global 等追加目录、更新状态机、打开控制台 fallback、托盘宿主检测与关窗/退出保护策略、托盘菜单/模板图标与 macOS 延迟切换 Accessory 策略、设置窗口单实例与关窗同时隐藏控制台、内嵌控制台导航白名单/设置入口注入/自动显示策略）。

`pnpm build` 会生成各包 `dist/` 与 `packages/core-sdk/dist/browser/core-sdk.js`；运行网关或 Host 本地移动端页面前需先构建，否则 `/sdk/core-sdk.js` 返回 404。

### 启动云端网关（本地试用）

```bash
pnpm build
GATEWAY_STATE=memory GATEWAY_DB=sqlite GATEWAY_ENROLL_SECRET=dev-secret pnpm gateway
# 另开终端验证：
curl -s http://127.0.0.1:8788/healthz
```

### 启动 Host Agent 并接入网关（mock CLI，无需登录真实 Agent）

```bash
AGENT_CONSOLE_DATA_DIR=/tmp/ac-host \
CLAUDE_BIN=/data/shared/agent-console/host-agent/scripts/mock-claude-cli.mjs \
AGENT_CONSOLE_GATEWAY_URL=http://127.0.0.1:8788 \
AGENT_CONSOLE_ENROLL_SECRET=dev-secret \
pnpm host
```

启动日志输出 hostId、本地地址、配对码与适配器探测；`cloud-link` 会自动注册并上报配对码（有效期 5 分钟，写入 `<dataDir>/pairing.json`，不自动定时轮换，过期后需 Host 按需重新生成/重启获取新码）。浏览器打开 `http://127.0.0.1:8788/` 进入移动端 PWA，选择「云端」，输入网关地址、6 位配对码与设备名即可连接；配对成功后网关签发长期设备凭据（默认 90 天，滑动续期）并持久化到网关数据库，同一设备重新连接或网关重启后自动恢复。

本机不经过云端也可调试：`pnpm host` 默认托管 debug-web（`http://127.0.0.1:8787/`）；设置 `AGENT_CONSOLE_STATIC_DIR=$PWD/skins/mobile-web/public` 可让本地 Host 托管移动端页面，在 PWA 选择「本机」模式连接 `http://127.0.0.1:8787`。本地网关会校验本地 token（启动时使用 `AGENT_CONSOLE_LOCAL_TOKEN`，未设置则每次启动随机生成；无论固定或随机都会把当前 token 写入 `<dataDir>/local-token` mode 0600，固定值不自动轮换，随机值重启后变化并注入同值 HTML meta），页面会自动读取；同时校验 Host/Origin（仅 localhost/回环/绑定地址/allowed origins，经 HTTPS 反代访问需配置 `AGENT_CONSOLE_ALLOWED_ORIGINS`）；仅限本机/可信内网。

### 本地调试台（debug-web）

默认 `http://127.0.0.1:8787/`：

1. 左侧底部「新建会话」选择适配器（`claude` 或 `pty`），填写项目绝对路径与可选初始消息（默认留空并带 placeholder，本机记住上次成功使用的路径，未填写不会提交）；
2. 会话出现后，右侧查看状态、消息流、工具调用、diff、审批卡片和放行规则；发送消息后出现 `.msg.user` 气泡并实时追加助手流式输出；
3. 输入消息发送（`send_message`）；工具审批可批准 / 拒绝 / 总是允许(24h)；高危命令卡片不显示「总是允许(24h)」；规则区可撤销；
4. 顶部可 `stop` / `resume`，侧栏可刷新快照与重新探测适配器；会话结束后输入框禁用，`resume` 后状态回到 `idle`，历史消息保留且新回复不复用旧 `messageId`；失败会话在详情与消息流展示 `session.ended` 的 reason/exitCode/summary（如 `spawn ENOENT`），启动即失败且无 `nativeKey` 的会话禁用 `resume` 并提示「该会话没有 nativeKey（启动即失败），请修正后新建会话」。

mock CLI 行为：消息含 `no-tool` 直接回复；否则默认发起 Bash `ls -la` 并触发 PreToolUse hook；含 `danger` 发起 `rm -rf /tmp/demo`（高危，不可 always_allow）；含 `write` 发起 Write `demo.txt`（产生 `diff.updated`）。

也可直接 curl / WS 验证本地 Host（`/api/probes`、`/api/bootstrap`、`/api/resync` 与 `/ws` 需携带本地 token；可设置 `AGENT_CONSOLE_LOCAL_TOKEN=dev-local` 启动（该值同样会写入 `<dataDir>/local-token` 且不自动轮换），或从页面 meta/`local-token` 读取随机 token）：

```bash
curl -s http://127.0.0.1:8787/api/health
curl -s -H 'authorization: Bearer dev-local' http://127.0.0.1:8787/api/probes
curl -s -H 'authorization: Bearer dev-local' http://127.0.0.1:8787/api/bootstrap
curl -s -X POST http://127.0.0.1:8787/api/resync \
  -H 'authorization: Bearer dev-local' \
  -H 'content-type: application/json' -d '{"hostId":"*","afterSeq":{}}'
```

### 审批外部终端 Claude 会话（本机 hooks 入口）

Host 启动时会在回环地址额外监听一个外部 hooks 入口（默认随机端口，可用 `AGENT_CONSOLE_EXTERNAL_HOOK_PORT` 指定 0–65535 端口；`0` 或未设置为随机），仅接受 `127.0.0.1` 连接，并在 `<dataDir>` 写入：

- `external-hooks.json`（mode `0600`）：发现文件，含 `version`、`protocol:"agent-console-external-hooks-v1"`、`url:"http://127.0.0.1:<port>/hook"`、`tokenFile:"external-hooks-token"`、`tokenPath`、`pid`、`startedAt`、`supportedEvents:["PermissionRequest","PreToolUse"]`；**不包含 token 明文**。
- `external-hooks-token`（mode `0600`）：随机鉴权 token，不在 Host 日志、发现文件或界面中输出。

安装外部终端 hook（脚本自包含、仅使用 Node 内置模块；默认只安装 `PermissionRequest`，不覆盖现有 `PreToolUse` 等 hooks）：

```bash
# 安装到用户默认 ~/.claude/settings.json（可用 --settings 指定文件，或 CLAUDE_SETTINGS_PATH / CLAUDE_CONFIG_DIR）
node host-agent/scripts/claude-external-hook-forwarder.mjs --install
# 指定 Host 数据目录的发现文件（也可在安装后通过 AGENT_CONSOLE_HOOK_DISCOVERY 环境变量指定）
node host-agent/scripts/claude-external-hook-forwarder.mjs --install --discovery /path/to/host-data/external-hooks.json
# 可选：额外注册只登记外部会话、不做决定的 PreToolUse（默认不改已有 PreToolUse）
node host-agent/scripts/claude-external-hook-forwarder.mjs --install --with-pretooluse
# 查看将写入的 settings 片段 / 卸载（仅移除引用 claude-external-hook-forwarder.mjs 的条目）
node host-agent/scripts/claude-external-hook-forwarder.mjs --print-settings
node host-agent/scripts/claude-external-hook-forwarder.mjs --uninstall
```

等价 settings 片段（实际 `command` 为安装时 Node 可执行文件与安装后脚本的绝对路径，如 `"/usr/local/bin/node" "/Users/you/.agent-console/claude-external-hook-forwarder.mjs"`；`--install` 会合并保留其他设置、已有其他 hooks（如 `relay-guard` 的 `guard_bash.py`/`guard_write.py` PreToolUse）、文件原有权限，幂等不重复追加；无效 JSON/结构报错且不改写）：

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "\"/usr/local/bin/node\" \"/Users/you/.agent-console/claude-external-hook-forwarder.mjs\"",
            "timeout": 300
          }
        ]
      }
    ]
  }
}
```

行为与安全边界：

- forwarder 把 Claude stdin JSON POST 到发现文件中的 `http://127.0.0.1:<port>/hook`（`x-agent-console-hook-token` 或 `Authorization: Bearer`）；发现顺序为 `AGENT_CONSOLE_HOOK_DISCOVERY`/`AGENT_CONSOLE_EXTERNAL_HOOK_DISCOVERY`、安装配置与 `~/.agent-console/external-hooks.json`、`AGENT_CONSOLE_DATA_DIR`、平台数据目录（桌面版 `host-data`）、仓库开发 `.host-data/external-hooks.json`。可通过 `--discovery` 或 `--install-dir` 指定。
- `PermissionRequest` 在 Host 生成待审批卡片并等待 debug-web/移动端决定；允许返回 `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`，拒绝同样在 `decision` 中返回 `{"behavior":"deny","message":"..."}`；等待上限默认 240s（`AGENT_CONSOLE_HOOK_WAIT_TIMEOUT_MS`），需小于 hook timeout 300s，超时/Host 未运行/不可达/无决定/非 200 时 forwarder **exit 0 且不输出任何内容**（fail-to-terminal，由 Claude 回落到终端权限弹窗）；Host 对超时审批返回 204、会话回到运行状态并记录过期状态。
- `PreToolUse` 仅用于登记外部会话元数据（会话 ID、cwd、工具摘要等，不决策、不输出决定）；默认 `--install` 不修改用户已有 PreToolUse，`--with-pretooluse` 才追加 timeout 10 的通知项；错误均忽略。
- 外部会话在 debug-web「本机会话」列表中显示 `外部终端` 徽标、待审批徽标与审批卡片（批准/拒绝/总是允许 24h，高危不可 always_allow；拒绝可填原因），并展示最近审批的拒绝原因、过期/等待超时状态与来源说明（`external-hook`/`external-hook-approval`）；外部会话由终端进程管理，不提供导入/续聊按钮。移动端 PWA 使用通用审批事件（`approval.requested`/`approval.resolved`）自动展示与操作，无需额外改动。
- 仅展示本机会话元数据与脱敏后的工具命令/标题（不读取或展示对话正文），单个会话/文件异常互相隔离；入口只监听 `127.0.0.1`、拒绝带 `Origin` 的请求（403）、无/错 token 返回 401、body 上限 1MB；Host 停止时清理发现/令牌文件并让未决审批过期。请勿把该端口暴露到公网。安装脚本需由用户显式执行 `--install` 才会写入本机 Claude 设置，不会自动修改或覆盖现有设置。
- 与内部 `claude-hook-forwarder.mjs`（Host 自己启动的 Claude 会话，fail-closed）相互独立：外部终端共用同一 Host 数据目录，但只读取发现文件；卸载外部 hook 不影响内部会话桥。

## 移动端 PWA（skins/mobile-web）

- 连接页支持「云端」（网关 URL + 6 位配对码 + 设备名）与「本机」（Host 本地地址）；云端长期设备凭据默认 90 天滑动续期，经 WebCrypto AES-GCM 加密存入 IndexedDB（不可导出密钥），`localStorage` 只存非敏感设置；安全上下文不可用时退化为仅内存并提示。同一设备 token 重连自动恢复连接状态，不再有后台自动清除。
- 主机/会话列表按「等待审批/等待输入」优先排序并显示待办徽标；会话卡片展示适配器能力标签、模型、路径、状态与阻塞原因。
- 会话页：固定 100dvh 布局，仅消息区滚动；增量同步消息并带跟底控制器，流式输出时仅在接近底部自动滚底，用户上滑查看历史时保持位置；流式消息、工具/审批/错误/离线提示、停止/继续、待审批列表与允许规则列表（来自 bootstrap/resync/snapshot/allow.list，刷新后仍展示；active 显示到期倒计时并可撤销）；低/中风险审批提供 批准 / 拒绝 / 总是允许 三按钮；高危审批进入全屏红色确认页（`role="dialog" aria-modal="true"`），展示命令原文，必须连续长按 1.5 秒（环形进度），松手/移出即取消，且不支持总是允许；审批 revision 变化或过期会强制重新核对/刷新。
- 新建会话：选择主机、输入项目路径，适配器候选来自本地探测（`/api/probes`）或现有会话中出现的 Agent，展示能力摘要；不硬编码任何 Agent 名称。
- 连接状态胶囊打开连接详情：状态、模式、同步状态、当前设备（名称/设备 ID/配对时间/最近活跃/凭据有效期）、重连/手动 resync、全部允许规则与撤销、云端模式「解除配对并退出」（调用服务端撤销并使当前设备凭据立即失效）/本机模式「断开连接」；连接表单输入变化会清除旧错误提示。
- 长期连接：从后台返回前台只会自动 `resume()` 重连/重同步并刷新凭据，不会清除云端凭据；凭据仅在滑动续期下延长，或由用户手动解除配对、桌面端/Host 移除设备、标记轮换/过期而在服务端失效（WS 4003 明确提示）。
- Service Worker 缓存应用外壳，不缓存 `/api/`、`/ws`、`/healthz`；`/sdk/core-sdk.js` 网络优先回退缓存；已提供 `manifest.webmanifest` 与 192/512 图标，可安装为 PWA（需 HTTPS）。

## 部署与配置

- 一键部署模板：`docker-compose.yml` + `packages/gateway/Dockerfile` + `deploy/Caddyfile`（自动 TLS/WS）/`deploy/nginx.conf`。
- 配置模板：`.env.example`（网关、Compose、Host Agent 环境变量全部带注释）。
- 完整步骤：域名/TLS、2C4G 单机（Compose 或裸机 Node + systemd）、Host Agent 在 macOS LaunchAgent / Linux systemd --user / Windows WSL2 的自启动、配对流程、手机 HTTPS + PWA 安装、安全边界（仅出站、无开放端口、密钥存储、本地 token 鉴权与 `<dataDir>/local-token`、断开开关、管理员 host 吊销接口 `GATEWAY_ADMIN_TOKEN` 即时通知、设备列表与撤销、跨实例 relay 广播与直接改库收敛）、2–3 台 4C8G 扩容、备份/日志/监控、升级回滚（含 devices 表自动迁移与旧令牌迁移）与故障排查，见 [`docs/deployment.md`](docs/deployment.md)；最终用户操作与常见问题见 [`docs/user-guide.md`](docs/user-guide.md)。

## 多 Agent CLI 适配器（新增）

除 `claude` 与 `pty` 外，Host 现支持以下本机 CLI 适配器（按用户 Mac 只读 `--help` 探测结果实现，详细参数、事件解析与限制见 [`docs/adapters.md`](docs/adapters.md)）：

| 适配器 | CLI 版本（用户 Mac 实测） | 二进制覆盖环境变量 | 默认查找名/常见路径 | 接入方式 | approval | 主要限制 |
| --- | --- | --- | --- | --- | --- | --- |
| `cbc` | CodeBuddy Code 2.191.3 | `CBC_BIN` | `cbc` / `codebuddy` / `codebuddy-code`（`~/Library/pnpm`） | 长驻 stream-json + `--settings` hooks | native/trinomial | 真实 hooks 字段兼容性未真机验证；`CBC_DANGEROUS_MODE=1` 跳过权限 |
| `qodercli` | Qoder CLI 1.1.103 | `QODERCLI_BIN` | `qodercli`（`~/.local/bin`） | 长驻 stream-json + `--include-partial-messages` + `--settings` hooks | native/trinomial | hooks/参数兼容性未完整真机验证；`QODERCLI_DANGEROUS_MODE=1` |
| `agy` | Agy 1.5.28 | `AGY_BIN` | `agy`（`~/.local/bin`） | 长驻 stream-json（`-p=`，兼容顶层 `event`，无 `--settings`） | none | 无 Host 审批/diff/usage 解析；默认可能等待 CLI 自身权限确认，可设 `AGY_DANGEROUS_MODE=1`；账号不支持 Antigravity 时 `Eligibility check failed` 为账号侧限制 |
| `dsh` | DeepSeek Harness 0.2.1-rc.2 / App 0.3.0-rc.1 | `DSH_BIN` | `dsh`（`/usr/local/bin`、`~/Library/pnpm`） | 逐轮 `dsh headless --json` NDJSON（新会话省略 `--session-id`，仅续轮/resume 传入） | none | 无 Host 审批；未接 ACP/TUI/web；事件 schema 保守推断未真机验证 |
| `opencode` | OpenCode 1.16.2 | `OPENCODE_BIN` | `opencode`（`~/Library/pnpm`） | 逐轮 `opencode run --format json` | none | 无 Host 审批；`OPENCODE_DANGEROUS_MODE=1`；用户本机因 `~/.config/opencode/opencode.jsonc` schema 不兼容未验证，新会话从事件解析 sessionID |
| `codex` | Codex CLI 0.145.0 | `CODEX_BIN` | `codex`（`~/.npm-global/bin`） | 逐轮 `codex exec --json` JSONL（关闭 stdin），resume 用 `exec resume` | none | 固定 `-a never` + 默认 `-s workspace-write`（`CODEX_SANDBOX` 可调），`CODEX_DANGEROUS_MODE=1` 走 bypass；无 Host 审批/diff |
| `gemini` | Gemini CLI 0.73.0 | `GEMINI_BIN` | `gemini`（`~/.npm-global/bin`） | 逐轮 `gemini -p ... -o stream-json --skip-trust` | none | 无 Host 审批；`GEMINI_APPROVAL_MODE`/`GEMINI_DANGEROUS_MODE=1`/`GEMINI_SANDBOX` 配置 CLI 行为；账号套餐不符 `IneligibleTierError` 为账号侧限制 |

- 所有适配器均支持 `<TOOL>_BIN` 覆盖；未设置时自动在 PATH 与 `~/Library/pnpm`、`~/.npm-global/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.local/share/pnpm` 查找。桌面 APP sidecar 会把内置 Node 所在目录置于 Host 子进程 PATH 最前（保证 pnpm/npm 包装脚本可 `exec node`），并追加这些目录。
- `cbc`、`qodercli`、`agy` 复用 Claude Code 的 stream-json/hook 骨架（`claude-compat.ts`）；`dsh`、`opencode`、`codex`、`gemini` 使用逐轮非交互进程骨架（`turn-based.ts`），每轮结束后会话回到 `idle`，`stop`/`resume` 按各自原生参数工作。逐轮适配器不伪造审批事件，`approval:"none"`，由各 CLI 自身策略/环境变量控制权限。
- 云电脑未安装上述任何真实 CLI，全部适配器仅通过 `host-agent/scripts/mock-*.mjs` 做单元/集成验证；真实 CLI 的 stream-json/NDJSON/JSONL 字段与 hooks 兼容性尚未在本机实测，需要在已安装并登录的机器上复核后再按实际输出调整解析。

## 真机验证步骤（安装 Claude Code CLI 后）

当前云电脑未安装 `claude`，真机链路尚未实测；以下步骤供在已安装且**由用户本人登录** Claude Code 的机器上验证。本工程不会也不应代为登录任何 Agent 账号。

1. 用户本人安装 Claude Code CLI 并完成登录，确认 `claude --version` 与 `claude -p "hi" --output-format stream-json --verbose` 正常。
2. 启动 Host（不设置 `CLAUDE_BIN`，默认走 PATH 中的 `claude`）：`pnpm host`；确认探测结果 `claude` 为 `available v<版本>`、`fidelity=structured`、`approval=native/trinomial`。
3. 在 debug-web 或移动端新建 `claude` 会话，项目路径填本地 git 项目目录；观察状态变为 `idle`、`nativeKey` 为 `claude:<session_id>`、`model` 来自 init 事件。
4. 发送纯文本消息：应看到 `message.delta`、`message.final`、`usage`，随后回到 `idle`。
5. 发送触发工具的请求：PreToolUse hook 回到 Host 生成审批卡片；验证批准/拒绝/总是允许（24h 规则）/撤销/高危 `always_allow` 被拒。
6. 触发写文件工具：批准后出现 `diff.updated`。
7. 验证 `stop`（会话 `done`、`reason=stopped`）与 `resume`（`--resume <native_id>`，回到 `idle`），以及异常退出 `failed` 带 stderr 摘要。
8. 可选：`CLAUDE_DANGEROUS_MODE=1 pnpm host` 新建会话，确认 `dangerMode=true` 且 `capabilities.approval=none`。

若真实 CLI 的 stream-json 事件或 hooks 格式与 mock 有差异，按 `docs/adapters.md` 在 `host-agent/src/adapters/claude.ts` 解析/配置生成处适配，内核与协议层无需改动。

## 当前验证结果与已知限制

已验证：

- `pnpm typecheck`、`pnpm test`（395 用例；其中 host-agent 2 个既有时间敏感 local-sessions 用例在当前容器日期下失败，实际 393 通过，含桌面端 18 个）、`pnpm build`、`pnpm check:kernel`（内核 `state/executor/uplink/storage/core` 无特定 Agent 名）；`apps/desktop/src-tauri` Rust 55 个测试通过（`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`）。
- 协议 23/23；host-agent 117 用例中 115 通过（2 个既有 local-sessions 时间敏感用例失败；含 LocalGateway 对移动端静态壳 `/sdk/core-sdk.js`、`/api/probes`、SPA 回退与防穿越、本地 token 鉴权、Host/Origin 严格校验与 token 属性转义、共享本机会话采集与 `/api/bootstrap` `localSessions` 注入；CommandRunner 用户消息仅在 send 成功后落盘；approval 规则固定审批会话+字面匹配且不解释正则；SessionStore allowRules；单实例锁陈旧接管/并发保护/恢复失败保留 claim 副本；cloud-link ack 将 invalid 计入批次结算并保留未完全确认 outbox、设备列表/撤销与 401 重新注册重试、hello.ok 刷新并 snapshot 上报 `localSessions`，LocalGateway `/api/devices` 鉴权代理；mock CLI 端到端含 hooks 审批/拒绝/always_allow/撤销/diff/stop/resume/dangerMode 与 interrupted 收尾、thinking 忽略、delayed init 不提前 idle、stop 不重复 final、pty 转义/控制字符清理与 raw 诊断日志；外部 hooks 审批入口仅 0600 发现/token、401/403/404、PreToolUse 登记聚合、PermissionRequest 批准/拒绝/always_allow、TTL 过期 204 与 overlays 合并，以及外部 forwarder 不可达/缺发现/超时 exit 0 无输出、端到端决定、--install 合并/幂等/--with-pretooluse/--uninstall/--print-settings 保留 relay-guard 与其他字段/权限、无效 JSON 不改写；LocalGateway 外部会话 overlay 匹配/合成/分页/CLI 过滤）；gateway 55/55（auth、存储与 allowRules 持久化/空主机过滤/本机扫描报告、snapshot/relay `localSessions` 透传与 bootstrap 聚合、设备持久化/滑动续期/撤销/旧令牌迁移、append 枚举、WS/HTTP、限流/撤销、管理员主机吊销运行时通知/跨实例 relay 与过滤、空主机 resync 返回空 delta 不泄露、统一审批上限、resync/replay、网关 + host cloud-link 集成与重连恢复/缺口降级/seq_gap 重放补齐）；core-sdk 113/113（连接/鉴权与本地 token、bootstrap/snapshot `localSessions` 解析与缓存恢复、`newSession` 透传 `resumeNativeKey`、设备凭据解析/持久化/hello 设备信息/refresh/revoke/4003 文案、4003 `host revoked` 保留令牌且不触发 auth_required、lastSeq 已应用游标与 serverLastSeq 分离、seq 连续性、final 覆盖/迟到 delta 忽略/乐观替换、allowRules 权威替换与合并、乐观更新、16ms 微批、审批乐观/冲突/AskUserQuestion answers 透传与禁止 always_allow、外部终端/只读 canSend、新重试语义（默认新 key、显式 retry 复用 120s 指纹、仅 send_message/new_session 记录指纹、审批超时不复用）、缓存、工具函数）；mobile-web 32/32 逻辑/静态/接线测试（含 AskUserQuestion 选项/多选/其他自由文本/畸形降级/answers 提交、流式上滑跟底控制器、failed 无 nativeKey 禁 resume 与 ended 摘要提示、后台保留凭据/当前设备展示/解除配对撤销/长期连接、中控台聚合/筛选搜索/汇总分页/审批同步/通信提示/导入续聊与发送阻止原因）；debug-web 37/37（AskUserQuestion 问题/选项/多选/其他/畸形降级与审批历史清洗、默认中控台总览聚合/排序/筛选/汇总/分页/卡片、外部终端只读会话发送禁用与原因提示、四类通信提示与详情/卡片渲染、外部终端会话徽标/审批卡片/拒绝原因/过期超时/来源区分与无导入按钮、审批操作 sessionId 与拒绝原因输入接线）。
- 真实进程冒烟（SQLite + memory 网关、Host + mock CLI + cloud-link、Host 本地移动端静态；该记录在本地 token 鉴权改造前采集，当前本地鉴权与 Host/Origin 校验由测试覆盖）：`/healthz` 正常、host 主动注册并连接（`hostsConnected=1`）；网关与本地 Host 的 `/`、`/sw.js`、`/manifest.webmanifest`、`/sdk/core-sdk.js` 均可访问；Host `/api/probes` 返回适配器（`claude`、`pty`）；使用 `pairing.json` 配对码在网关完成配对（历史记录采集时令牌 TTL 7200s；现已改为默认 90 天滑动续期的长期设备凭据，由 gateway/core-sdk 测试覆盖），`/api/bootstrap` 返回 online 主机；错误令牌 401，`/api/auth/revoke` 后原令牌 401。
- 修复/完善：Host 本地网关支持移动端静态托管、`/sdk/core-sdk.js`、`/api/probes`、SPA 回退与路径穿越防护及本地 token 鉴权（`<dataDir>/local-token`）；云缓存/本地缓存与安全断开；`host-agent/dist/main.js` 可直接作为进程入口；移动端修复 U1 布局滚动、U2 令牌倒计时、U3 允许规则、U4 连接错误清理、U5 全屏红色高危确认；第二轮复核修复 lastSeq 游标分离、流式上滑跟底、allowRules 全链路持久化与同步、always_allow scope 忽略、审批上限统一、host 吊销通知与过滤、重试指纹新语义、用户消息落盘时机、单实例锁原子接管、Host 校验收紧与 token 转义、seq_gap 检测与重放；第三轮定向复核修复 SQLite/PostgreSQL `listApprovals([])`/`listAllowRules([])` 空主机过滤泄露与 resync 空目标主机安全空 delta、`host_revoked` 跨实例 relay 广播、allow 规则固定审批会话+字面完全匹配（旧正则规则不再匹配）、cloud-link ack 计入 `invalid` 并保留未完全确认 outbox、单实例锁恢复失败保留 claim 副本、Core SDK 4003 `host revoked` 保留 token 不触发重新配对。

尚未验证 / 已知限制：

- **界面未由本角色做修复后浏览器/真机复测**：当前执行环境无 Browser；移动端已按两轮实测与复核修复 U1–U5 及 A–L，并完成第三轮定向复核的后端修复（resync 隔离、host_revoked relay、4003 处理、allow 规则字面匹配、cloud-link ack、单实例锁）与第五轮中控台总览/在线审批/导入续聊/通信提示界面；由 host-agent 117 个测试（含 cloud-link/锁、新增适配器、外部 hooks、AskUserQuestion 与 send_message 拒绝用例、设备列表/撤销与 `/api/devices` 代理、本机会话透传）及 gateway/core-sdk 新增用例覆盖，当前移动端仍由 32 个 `ui-logic`/静态/接线测试覆盖；修复后的真机/移动端浏览器终测需由 Main 复测确认（重点：断网重连补齐、流式输出上滑保持、刷新后 allowRules 展示、权限吊销与 4003 流程、当前设备详情/解除配对与长期连接、中控台聚合/筛选/搜索/加载更多/在线审批/导入续聊/外部终端通信提示）；debug-web 仍由 37 个单测与静态托管验证，AskUserQuestion 问答卡片、默认中控台总览布局、通信提示与外部终端会话详情禁用态、移动端通用审批 UI 的视觉/交互（含高危长按 1.5 秒、PWA 安装与 Service Worker 缓存行为）需由 Main 安排独立复核与浏览器/真机实测；桌面端「已连接设备」列表/移除与 4003 断开提示需在重新打包后实机复核。
- **外部终端 hooks 审批未在真实 Claude 终端/macOS 上实测安装**：云端仅通过临时 HOME/临时 settings 与模拟 hook 请求/forwarder 子进程验证（安装合并、幂等、卸载、relay-guard 保留、fail-to-terminal、批准/拒绝/always_allow 与超时回落）；未修改云端任何真实 `~/.claude/settings.json`，真实 Claude Code 对 `PermissionRequest` hook 输出字段的解析与超时行为需在已登录 Claude 的机器上按 README「审批外部终端 Claude 会话」步骤复核。
- **Redis / PostgreSQL / Docker 运行态未在本沙箱实跑**：环境未安装 redis-server、postgres 与 docker。RedisStateStore / PgPersistentStore 已实现并通过类型检查，测试覆盖了 MemoryStateStore、SqlitePersistentStore、PG schema 形状与网关/集成逻辑；实际 Redis pub/sub relay、PostgreSQL 持久化与 `docker compose up` 需在部署环境按 `docs/deployment.md` 实测。
- **Web Push 未实现**：协议/hello.ok 的 `push` 当前固定为 `"none"`，无离线推送通知；仅支持前台在线 WebSocket + 断线重连。
- 云端新建会话的适配器候选：网关暂无 `/api/probes` 聚合接口，云端模式下移动端从已有会话的 `agent`/能力信息推导候选；本地模式直接读取 Host `/api/probes`。后续可增加云端探测聚合。
- 附件/图片上传、模型切换 UI、会话归档/搜索等协议预留字段尚未接入 UI/命令实现；PTY 模式仅基于文本输出推断 waiting_approval/waiting_input/idle/running，不创建正式 Approval 记录，也不支持审批命令、放行规则或 diff（`approval:"pty"`/`binomial` 仅为能力声明）；新增的 cbc/qodercli/agy/dsh/opencode/codex/gemini 适配器已按用户 Mac 冒烟反馈修正参数与解析（claude/claude-compat 忽略 thinking、init 不提前 idle、流式/final ID 对齐、stop 去重；qodercli 增加 `--include-partial-messages`；agy `-p=` 与 `event`/嵌套 `result` 兼容；dsh 新会话省略 `--session-id`；codex 关闭 stdin 避免阻塞；gemini 增加 `--skip-trust`；pty 清理转义/控制字符并避免半行状态抖动；raw 诊断写入 Host 日志），但云端仍仅用 mock 脚本验证，real CLI 事件 schema、hooks 兼容性与权限行为未完整真机实测（详见 `docs/adapters.md`）；其中 opencode 因用户本机 `~/.config/opencode/opencode.jsonc` schema 不兼容未验证；agy/gemini 账号资格/套餐限制（`Eligibility check failed`、`IneligibleTierError`）属账号侧问题；agy/dsh/opencode/codex/gemini 无 Host 审批桥（`approval:"none"`）。
- 本地 Host 模式已启用本地 token 鉴权（启动时使用 `AGENT_CONSOLE_LOCAL_TOKEN` 固定或每次启动随机生成；无论固定或随机都会把当前 token 写入 `<dataDir>/local-token` mode 0600，固定值不自动轮换，随机值重启变化，并注入同值页面 meta 且属性已转义）与 Host/Origin 校验（Host 仅信任 localhost/回环/绑定地址/allowed origins 主机名，不信任任意 IP；`AGENT_CONSOLE_ALLOWED_ORIGINS` 可配置来源，HTTPS 反代必须配置），仍应仅绑定回环；HTTP 非安全上下文下 PWA 不注册 Service Worker、凭据不落盘；请勿暴露 8787 公网，手机访问建议走云端 HTTPS 域名。
- PWA「解除配对并退出」会先调用服务端 `POST /api/auth/revoke` 撤销当前设备凭据、断开在线连接（WS 4003 提示设备已被移除），再清除本地加密令牌与设置模式；本机模式「断开连接」仅清除本地连接信息。IndexedDB 中的离线会话缓存仍保留（需清除站点数据才能一并删除）；已取消后台 5 分钟自动锁定/清除，长期凭据通过滑动续期。桌面端/Host「已连接设备」移除同样会立即撤销服务端凭据并通知在线连接，重复移除幂等返回 200。
- 事件环仅保留每会话最近 200 条/10 分钟用于 delta resync，不提供持久事件历史与分页；审计 `audit_logs` 非 append-only/防篡改存储，memory 后端限 5000 条，写入失败仅日志，无独立对外查询 API。
- 多网关 relay / 2–3 台横向扩容为配置与实现就绪，未做真实多实例压测；暂无内置 Prometheus 指标端点（以 `/healthz`、日志与数据库审计为主）。
- 真实 Claude Code CLI 兼容性尚未实测（本机未安装）；当前以 `host-agent/scripts/mock-claude-cli.mjs` 做端到端验证。新增 cbc/qodercli/agy/dsh/opencode/codex/gemini 适配器同样仅在云端以 mock 脚本验证，未用真实 CLI 实测。

更多实现细节见 [`docs/implementation-report.md`](docs/implementation-report.md)。
