# Agent Console 最终用户使用指南

本指南面向**日常使用 Agent Console 的最终用户**：如何在电脑上安装桌面 APP、如何用手机 PWA 连接会话与审批、以及部署者需要准备的最简清单。部署运维（域名、TLS、数据库、备份、扩容、安全边界）见 [`docs/deployment.md`](deployment.md)；桌面 APP 的源码构建、发版与更新签名见 [`docs/desktop-app.md`](desktop-app.md)。

> 重要前提：Agent CLI（如 Claude Code）需要**你本人安装并登录**，本系统不代登录任何 Agent 账号。桌面 APP 与 CLI/systemd Host 二选一即可，**不要同时运行两个 Host**（会抢占同一端口/数据目录）。

---

## 1. 最简部署与安装清单

### 方案 A：云端网关（Docker Compose，推荐多人/手机远程）

前置：一台 Linux 主机（2C4G 起）、Docker 24+ 与 Compose v2、域名 `console.example.com` 已解析到主机、防火墙放行 80/443。

```bash
git clone https://github.com/xueliangGit/agent-console.git
cd agent-console
cp .env.example .env && chmod 600 .env
# 编辑 .env，至少修改：
#   GATEWAY_ENROLL_SECRET=$(openssl rand -base64 32)
#   GATEWAY_DOMAIN=console.example.com
#   POSTGRES_PASSWORD=<强密码；避免 @ : / # ? % 等 URL 保留字符>
docker compose up -d --build
curl -fsS https://console.example.com/healthz
```

然后：

1. 在电脑上安装桌面 APP（或按方案 B 启动 Host），在「运行设置」选择**网关模式**，填写 `https://console.example.com` 与相同的 `ENROLL_SECRET`。
2. 保存并应用后，Host 自动注册并连接网关，桌面显示 6 位配对码。
3. 手机打开 `https://console.example.com/`，输入该配对码完成配对。

不要对外暴露 8787、8788、5432、6379；公网只需 80/443。

### 方案 B：裸机 Node Host（服务器/无图形界面）

需要 Node ≥ 22、pnpm 10+、git；`tmux` 可选。

```bash
git clone https://github.com/xueliangGit/agent-console.git ~/agent-console
cd ~/agent-console
pnpm install --frozen-lockfile && pnpm build
```

准备环境变量（建议独立 env 文件、`chmod 600`）：

```bash
AGENT_CONSOLE_DATA_DIR=/home/me/.local/share/agent-console
AGENT_CONSOLE_NAME=my-laptop
AGENT_CONSOLE_GATEWAY_URL=https://console.example.com
AGENT_CONSOLE_ENROLL_SECRET=<与网关 GATEWAY_ENROLL_SECRET 相同>
# 具体 Agent CLI 由你本人安装并登录；默认从 PATH 查找 claude
# 其他 CLI 可用 CBC_BIN / QODERCLI_BIN / AGY_BIN / DSH_BIN / OPENCODE_BIN / CODEX_BIN / GEMINI_BIN 指定绝对路径
```

启动并查看日志中的 6 位配对码：

```bash
set -a; . ~/.config/agent-console/host.env; set +a
pnpm host
```

需要常驻时用 systemd --user（Linux）、LaunchAgent（macOS）或 WSL2（Windows），模板见 [`docs/deployment.md`](deployment.md) 第 6.2 节。

### 方案 C：只用桌面 APP 本地模式（无需云端）

下载桌面安装包，首次启动自动在本机启动并守护 Host（默认 `127.0.0.1:8787`），Host 就绪后自动显示内嵌控制台窗口（在 APP 内直接使用控制台，无需跳转浏览器；主窗口保持隐藏，可点控制台右下角「设置」或托盘「显示主窗口」打开设置/配对码/日志）。外部浏览器入口仍保留为「在浏览器中打开」备选。若手机也想连，需在云端或可信内网环境按方案 A/B 配置网关；**不要把 8787 暴露到公网**。

### 部署者交付给用户的 4 项信息

- 网关地址（如 `https://console.example.com`）
- 桌面 APP 使用的 `ENROLL_SECRET`（与网关 `GATEWAY_ENROLL_SECRET` 一致）
- 桌面安装包下载地址（[GitHub Releases](https://github.com/xueliangGit/agent-console/releases/latest)）
- 可用的 Agent CLI（由用户本人安装登录，例如 `claude --version` 能正常输出版本）

---

## 2. 桌面 APP 使用指南

### 2.1 下载与安装

从 [GitHub Releases](https://github.com/xueliangGit/agent-console/releases/latest) 下载对应平台安装包：

| 平台 | 包类型 | 安装方式 |
| --- | --- | --- |
| Linux | `.deb` | `sudo apt install "./Agent Console_*_amd64.deb"` |
| Linux | `.AppImage` | `chmod +x "./Agent Console_*_amd64.AppImage" && "./Agent Console_*_amd64.AppImage"` |
| Windows | NSIS / MSI | 运行安装程序并按向导完成 |
| macOS | `.dmg` / `.app`（11.0+） | 打开 dmg 并拖入「应用程序」 |

桌面版内置 Node 22、Host Agent、Claude hooks 转发脚本与 `node-pty`，无需本机安装 Node/pnpm。

**未签名/首次运行提示**（安装包未配置平台签名时可能遇到）：

- macOS：首次提示「无法验证开发者」时，右键应用图标选择「打开」，或到「系统设置 → 隐私与安全性」点「仍要打开」。最低系统版本 macOS 11.0。
- Windows：SmartScreen 可能提示「已保护你的电脑」，点「更多信息 → 仍要运行」。
- Linux：`.deb` 会声明 WebKitGTK 4.1 / GTK3 依赖；无 GPU 或远程桌面环境若出现白屏/渲染异常，可尝试启动前设置 `WEBKIT_DISABLE_COMPOSITING_MODE=1` 或 `WEBKIT_DISABLE_DMABUF_RENDERER=1`。

### 2.2 首次启动

正常启动（未带 `--hidden`）会在本机 Host 就绪后自动打开**内嵌控制台窗口**，直接进入会话界面（探测适配器、新建会话、流式聊天、审批、停止/恢复、多会话切换均在此窗口内完成），不会默认跳转外部浏览器。关闭内嵌控制台窗口会按 2.6 节的托盘/任务栏策略隐藏或最小化，不会退出应用。

主窗口（设置面板）启动时默认隐藏，可通过以下入口打开：

- 内嵌控制台窗口右下角的「设置」按钮；
- 托盘图标左键或托盘菜单「打开设置」（有托盘宿主时）；
- 重复启动 APP（单实例唤起设置窗口）；
- 从任务栏/系统切换回 `Agent Console` 主窗口。

主界面包含以下卡片：

- **Host Agent**：显示运行状态、本地地址（默认 `http://127.0.0.1:8787/`）、Host ID、主机名、版本、PID 与运行时长；提供「打开控制台」（唤起/聚焦内嵌控制台）、「在浏览器中打开」（外部浏览器备选）、「复制地址」「重启 Host」。
- **配对码**：显示 6 位数字与剩余有效时间，提供「复制配对码」「打开日志目录」。
- **运行设置**：本地/网关模式、主机名、网关地址、`ENROLL_SECRET`、本地端口、开机自启与自动检查更新。
- **自动更新**：当前版本、检查更新与安装更新按钮。
- **日志**：可切换查看 `host.log`、`desktop.log`、`update.log`。
- **数据目录**：显示数据与配置路径，可一键打开。

若等待 Host 健康超时或内嵌窗口创建失败（详见 `desktop.log`），会自动回退显示主窗口，仍可点「打开控制台」或「在浏览器中打开」。

数据默认保存在用户配置目录：

- Linux：`~/.config/agent-console`（或 `$XDG_CONFIG_HOME/agent-console`）
- macOS：`~/Library/Application Support/agent-console`
- Windows：`%APPDATA%/agent-console`

其中 Host 数据在 `host-data/`，日志在 `logs/`，桌面配置为 `desktop-config.json`（Unix 权限 0600）。

### 2.3 本地模式 vs 网关模式

在「运行设置」中选择运行模式，点击「保存并应用」后配置生效并自动重启 Host：

- **本地模式（仅本机）**：Host 只在本机回环地址监听，适合个人在本机浏览器/同机使用，不连接云端。「打开控制台」打开本机页面。
- **网关模式（接入云端）**：额外填写：
  - **网关地址**：如 `https://console.example.com`（必须是 `http://` 或 `https://`、可解析主机名、不能含空格；生产必须 HTTPS）。
  - **ENROLL_SECRET**：必须与网关的 `GATEWAY_ENROLL_SECRET` 完全一致。
  - 保存后 Host 用该密钥向云端注册并建立主动出站连接，随后上报配对码。
  - 连接成功后主界面显示「已连接设备」卡片，列出已配对设备名称、配对时间、最近活跃与在线状态；点击「移除」并确认后，该设备的配对凭据立即失效、在线连接断开，手机端会收到「此设备已被移除，配对凭据已失效，请重新配对」提示。
- 其他字段：
  - **主机名（可选）**：手机端主机列表中显示的名称，留空使用系统主机名。
  - **本地端口**：默认 `8787`；修改后「打开控制台」与本地地址随之变化。
  - 「还原」会丢弃尚未保存的修改。

### 2.4 配对码

- Host 启动后生成 6 位数字配对码，写入 `<dataDir>/pairing.json`，**有效期 5 分钟**且一次性消费。
- 配对码不会定时自动轮换；网关模式下 Host 会每 10 秒及连接后上报最新码，过期后 Host 会按需重新生成并上报。
- 本地模式下若配对码过期，点「重启 Host」即可生成新码。
- 配对码卡片显示倒计时；过期后显示「已过期，重启 Host 重新生成」。

### 2.5 打开控制台

- 默认「打开控制台」（以及托盘「打开控制台」）会唤起并聚焦 APP 内嵌控制台窗口，直接加载固定回环地址 `http://127.0.0.1:{端口}/`；不携带 URL token（页面从 Host 注入的 meta 读取 token 自动鉴权，避免把凭据留在地址栏/历史中）。内嵌窗口只允许加载当前 Host 同源页面，并在右下角注入「设置」按钮用于返回设置面板。托盘左键、托盘「打开设置」与重复启动 APP 唤起的是设置窗口。
- 如需在外部浏览器打开，可使用主界面「在浏览器中打开」或托盘「在浏览器中打开控制台」：会用系统默认浏览器打开同一回环地址；若无法调起默认浏览器，会依次尝试 `xdg-open`、`gio open` 及常见浏览器（chromium/chrome/firefox/edge 等）；仍失败时会提示「没找到默认浏览器，请手动打开 http://127.0.0.1:8787/」，可点「复制地址」后手动粘贴。
- 「重启 Host」会重启内置 Host 进程；已加载的内嵌控制台会在新 Host 就绪后自动重新加载。退出应用时也会停止 Host 并释放单实例锁。

### 2.6 托盘与关窗行为

- **检测到系统托盘宿主时**：关闭设置窗口或内嵌控制台窗口会隐藏到托盘，Host 继续在后台运行。托盘菜单包含「打开设置」「打开控制台」「在浏览器中打开控制台」「显示配对码」「检查更新」「退出」。点击托盘图标（左键）或菜单「打开设置」可唤起设置窗口；菜单「打开控制台」唤起内嵌控制台。
- **未检测到托盘宿主时**（如部分 XFCE 精简桌面未启用 Status Tray 插件）：关闭窗口会**最小化到任务栏**而不是隐身，主窗口界面顶部会显示提示横幅，可通过页面右上角「退出」按钮退出应用。若希望使用托盘，请在桌面面板启用 Status Tray 插件后重启应用。
- 彻底退出请使用托盘菜单「退出」或主窗口「退出」，不要仅依赖关窗。

### 2.7 开机自启

- 在「运行设置」勾选「开机自启（最小化到托盘）」并保存。
- macOS 使用 LaunchAgent 并带 `--hidden` 启动；无托盘宿主的环境下以 `--hidden` 启动仍会显示主窗口，避免找不到应用。
- 若设置失败，界面会提示「开机自启设置失败，请检查系统权限后重试（详见 desktop.log）」。

### 2.8 自动更新

- 自动更新仅在打包版本且配置了有效更新签名公钥时启用；开发构建或未配置签名公钥时会禁用，点击「检查更新」会提示「自动更新未启用（开发构建或未配置签名公钥）」。
- 勾选「自动检查更新」会按设置检查更新；启用后可点「检查更新」手动检查，发现新版本后点「重启并安装更新」完成升级。
- 当前版本与 `update.log` 路径显示在「自动更新」卡片底部。

### 2.9 使用自己的 Agent CLI

- 结构化能力最好的是 Claude Code CLI：由你本人安装并登录（确保终端执行 `claude --version` 正常），Host 探测到 `claude` 后，新建会话选择 `claude` 适配器即可使用正式审批、放行规则、diff 与高危确认等完整能力。
- 除 `claude` 外，Host 还会探测本机已安装的多个 Agent CLI（由你本人安装并登录，本系统不代登录）：

  | 适配器 | CLI | 环境变量覆盖 | 说明与限制 |
  | --- | --- | --- | --- |
  | `cbc` | CodeBuddy Code `cbc` / `codebuddy` / `codebuddy-code`（实测 2.191.3） | `CBC_BIN` | 与 Claude 同构的 stream-json + hooks（`--settings`）审批/diff/usage，thinking 块忽略、流式与 final 共用 messageId；`CBC_DANGEROUS_MODE=1` 跳过权限；hooks 兼容性未真机验证 |
  | `qodercli` | Qoder CLI（实测 1.1.103） | `QODERCLI_BIN` | 与 Claude 同构的 stream-json + hooks 审批/diff/usage，已追加 `--include-partial-messages` 以获得流式输出；`QODERCLI_DANGEROUS_MODE=1`；hooks/参数兼容性未完整真机验证 |
  | `agy` | Agy（实测 1.5.28） | `AGY_BIN` | stream-json 结构化消息（`-p=` 传参，兼容顶层 `event` 与嵌套 `result` 字段）；无 hooks/审批桥（`approval:none`），默认可能等待 CLI 自身权限确认；`AGY_DANGEROUS_MODE=1` 跳过权限。账号不支持 Antigravity 时会报 `Eligibility check failed: Your current account is not eligible for Antigravity`（账号侧限制） |
  | `dsh` | DeepSeek Harness（实测 0.2.1-rc.2 / 桌面 0.3.0-rc.1） | `DSH_BIN` | 每轮调用 `dsh headless --json`（NDJSON），新会话省略 `--session-id`、仅续轮/resume 传入并从 `session/session_id` 解析；支持 stop/resume；无 Host 审批/工具 diff |
  | `opencode` | OpenCode（实测 1.16.2） | `OPENCODE_BIN` | 每轮 `opencode run --format json`，支持 `--model`/恢复；`OPENCODE_DANGEROUS_MODE=1` 跳过权限；无 Host 审批。用户本机因 `~/.config/opencode/opencode.jsonc` schema 不兼容未验证，事件字段仍仅 mock 覆盖 |
  | `codex` | Codex CLI（实测 0.145.0） | `CODEX_BIN` | 每轮 `codex exec --json` JSONL，无 stdin 输入时关闭 stdin 避免阻塞读取；支持 `exec resume`/用量；默认 `-a never -s workspace-write`（`CODEX_SANDBOX` 可调），`CODEX_DANGEROUS_MODE=1` 走 bypass；无 Host 审批/diff |
  | `gemini` | Gemini CLI（实测 0.73.0） | `GEMINI_BIN` | 每轮 `gemini -p ... -o stream-json --skip-trust`（非交互免未信任目录报错），支持用量/恢复；权限由 `GEMINI_APPROVAL_MODE`、`GEMINI_DANGEROUS_MODE=1`（yolo）与 `GEMINI_SANDBOX` 控制；无 Host 审批。账号不符合套餐时会报 `IneligibleTierError`（账号侧限制） |

- 探测时优先读取上述 `<TOOL>_BIN`；未设置时自动查找 PATH 以及 `~/Library/pnpm`、`~/.npm-global/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.local/share/pnpm`（桌面 APP 会把内置 Node 所在目录置于 Host 子进程 PATH 最前，再追加这些目录，确保 pnpm/npm 包装脚本可调用 `node`）。如果你的 CLI 安装在其他位置，在启动 Host/桌面配置环境变量中设置 `<TOOL>_BIN` 为绝对路径即可。
- `cbc`、`qodercli` 的 hooks/审批复用 Claude Code 设置格式，但真实 CLI 兼容性尚未完全真机验证；`agy`、`dsh`、`opencode`、`codex`、`gemini` 不提供 Host 审批记录/放行规则，不会伪造审批事件，工具是否执行取决于各 CLI 自身权限模式或上述环境变量。真实 CLI 的流式事件字段仍需在已登录的机器上复核；`claude`/`claude-compat` 的 thinking 块会被忽略，不再进入消息正文，`system/init` 只在无进行中轮次时触发 idle，流式 delta 与 final 使用同一 messageId、stop 不重复收尾；PTY 输出会清理 ANSI 转义与控制字符并避免半行/转义导致的状态抖动；各适配器子进程 stderr/stdout 原始诊断（`raw`）会写入 Host 日志（桌面 APP 为 `host.log`），不进入协议事件流。
- 若都未安装：Host 仍可使用 **PTY 兜底**适配器（`pty`），但能力有限——不创建正式审批记录、不支持放行规则/审批命令/diff，仅根据输出文本推断状态。

---

## 3. 手机端 PWA 使用指南

### 3.1 打开与连接

1. 用手机浏览器（Android Chrome / iOS Safari）打开网关 HTTPS 地址，例如 `https://console.example.com/`。
2. 在「连接 Agent Console」页面选择连接方式：
   - **云端网关**（推荐）：确认「网关地址」（默认当前站点地址）→ 输入桌面/日志中显示的 **6 位配对码** → 可选填写设备名称（如“我的手机”）→ 点「配对并连接」。配对码一次性有效、默认 5 分钟，同一 IP 每分钟最多尝试 10 次。
   - **本机 Host**：仅在可信内网/同机场景，填写 Host 本地地址（如 `http://127.0.0.1:8787`）并点「连接本机 Host」。本机页面会自动注入访问 token；**不要把本机 HTTP 端口暴露到公网或不可信网络**。
3. 配对成功后自动建立 WebSocket 连接并同步主机与会话；顶部状态胶囊显示“已连接”。网关签发长期设备凭据（默认 90 天，记录设备名称与配对时间，连接或回到前台时自动滑动续期），同一设备重连/重新打开会自动恢复，无需反复配对。若失败会显示错误提示，修改输入后旧错误会清除。

### 3.2 添加到主屏幕（安装为 PWA）

- Android Chrome：地址栏菜单 →「安装应用」或「添加到主屏幕」。
- iOS Safari：分享按钮 →「添加到主屏幕」。
- 安装前提：必须是 HTTPS（证书受信任）、浏览器支持 Service Worker；若看不到安装入口，先确认 `/manifest.webmanifest` 与 `/sw.js` 可访问，并尝试刷新或清除旧站点数据。

### 3.3 会话列表

- 调试台（debug-web）默认进入**中控台总览**，顶部可切换「中控台 | 单会话」。中控台汇总 Host 会话、本机发现会话与外部终端会话，展示总会话数/运行中/等待审批（高亮）/空闲/失败异常/残留及 CLI 分布；支持按状态、CLI 与标题/路径搜索筛选，按待审批→运行中→最近活动排序，并可手动刷新或加载更多本机发现条目；点击 Host 条目进入会话、本机发现条目可导入/续聊、外部终端条目进入详情。
- 移动端顶部同样提供「中控台 | 会话」切换并默认进入**中控台**：聚合 Host 托管会话、本机发现 CLI 会话（云端经 Host 上报透传，本机模式直接读取 `/api/local-sessions`）与外部终端会话；卡片展示 CLI、标题、工作目录、状态、进度、待审批数量与最近活跃，待审批置顶；可直接在卡片审核/拒绝或回答 AskUserQuestion，支持按状态/CLI 筛选、搜索、汇总统计与 50 条/页加载更多。Host 托管会话可进入对话直接发消息；本机发现的可续聊会话点击「导入并续聊」恢复为 Host 会话后可继续发消息；外部终端会话仅转发审批，卡片与详情会说明不能发消息的原因（由终端进程托管，未启用本地 socket 注入）与替代办法（在此审批/回答、回原终端操作，或导入其他可续聊本机会话）。
- 移动端顶部可切换不同 Host（主机）；右上角「新建会话」。
- 会话列表优先展示**等待审批**、**等待输入**的会话，方便先处理阻塞事项；卡片展示适配器能力、项目路径、状态与阻塞原因。
- 顶部横幅会提示同步中/离线/缓存显示等状态；离线时可查看已缓存的会话，但不会在后台偷偷发送命令。
- 新建会话：选择主机、适配器（来自 Host 探测或已有会话，展示能力摘要，不硬编码 Agent 名称）、填写**项目路径**（绝对路径，默认留空并带 placeholder，未填写会阻止提交；debug-web 会记住上次成功使用的本机路径）、可选标题与首条消息，点「创建」。

### 3.4 会话与聊天

- 点开一个会话进入聊天页：顶部有「返回」、会话标题与元信息、「恢复」与「停止」。
- 消息支持流式输出；向上翻阅历史时不会强制滚回底部，接近底部时自动跟随。输入框最多 20000 字符，点击「发送」发送消息。
- 会话结束后输入框禁用；点「恢复」可恢复会话（历史保留）。失败会话会显示 `session.ended` 的 reason/exitCode/summary（如 `spawn ENOENT`）；启动即失败且没有 `nativeKey` 的会话不能恢复，会提示「该会话没有 nativeKey（启动即失败），请修正后新建会话」，请修正问题后新建会话。
- 等待审批时，审批卡片显示在消息区上方，命令内容与风险等级一目了然。

### 3.5 审批操作（低/中/高危）

- **低风险 / 中风险**：提供「批准」「拒绝」「总是允许」三个按钮。「总是允许」会创建 24 小时放行规则（固定绑定到当前审批会话并做命令字面匹配）。
- **AskUserQuestion 问答**：模型向用户提问时，审批卡片直接展示问题与选项（支持单选、多选与「其他」自由文本），不再显示原始 JSON；选择后点提交即可把答案回传给对话继续执行，也可拒绝。该类审批不支持「总是允许」，畸形问题数据会安全降级为普通审批。
- **高风险**：不提供「总是允许」，只有「拒绝」与长按确认批准。点击批准会打开全屏红色确认框，显示命令原文，提示“请确认以下命令。长按按钮 1.5 秒批准，松手即取消。”——需**持续按住 1.5 秒**（环形进度走完），中途松手即取消。
- 审批默认 8 分钟过期；若审批内容被更新（revision 变化），页面会提示需要重新核对并再次确认。审批发生冲突或过期时页面会刷新最新状态。
- 提示语包括「已批准」「已拒绝」「已允许并记住」「已批准高危操作」「高危命令不可总是允许」「主机离线，暂时无法审批」等。

### 3.6 查看与撤销放行规则

- 会话页的规则区域（可展开）显示当前会话的放行规则：规则 ID、命令匹配模式、到期倒计时或「已撤销/已过期」。
- 仅生效中的规则显示「撤销」按钮；点击后提示「已撤销放行规则」，撤销中会显示「撤销中…」。
- 点击顶部连接状态胶囊打开「连接状态」弹窗，可查看全部主机/会话的放行规则并撤销。

### 3.7 停止、恢复与连接管理

- 聊天页顶部「停止」可停止当前会话，「恢复」可恢复已停止/结束的会话。
- 点击顶部**连接状态胶囊**打开「连接状态」弹窗：显示连接状态、模式、地址、主机数、推送能力、同步状态、当前设备（名称/ID）、配对时间、最近活跃、凭据有效期倒计时与最近错误。
  - 「立即重连」「立即同步」可手动重连与重新同步。
  - 云端模式「解除配对并退出」会先调用服务端撤销接口使当前设备凭据立即失效（并断开在线连接），再断开本地连接并清除本机保存的配对凭据；本机模式为「断开连接」。
  - 离线会话缓存可能仍留在浏览器 IndexedDB 中，需清除站点数据才能完全删除。

### 3.8 离线、凭据与长期连接

- 令牌经 WebCrypto AES-GCM 加密后保存在 IndexedDB；`localStorage` 只存非敏感设置。HTTP 非安全上下文中 Service Worker 不会注册且凭据仅保存在内存。
- Service Worker 只缓存应用外壳，不缓存 `/api/`、`/ws`、`/healthz`；离线时显示离线提示，恢复网络后可手动重试或重新同步。
- **长期连接**：PWA 不再在后台 ≥ 5 分钟时自动清除本地配对凭据；切回前台/重新打开时会刷新设备凭据并恢复连接与 resync。设备凭据默认 90 天并滑动续期，持久化在网关数据库，网关 memory 状态重启不会丢失。
- 只有手动「解除配对并退出」、桌面端移除该设备、凭据过期（长期离线超过有效期）或网关持久数据被清空时才需要重新配对；桌面端移除设备或被撤销时会提示「此设备已被移除，配对凭据已失效，请重新配对」。

### 3.9 手机连接本机 Host 的额外要求

- Host 默认静态托管的是 debug-web；如需由 Host 托管移动端 PWA，需先 `pnpm build`，并设置 `AGENT_CONSOLE_STATIC_DIR=<仓库>/skins/mobile-web/public` 启动 Host。
- 手机通过可信内网 IP 或 HTTPS 反向代理访问 Host 时，必须把外部来源加入 `AGENT_CONSOLE_ALLOWED_ORIGINS`（否则 Host/Origin 校验返回 403），并建议走 HTTPS；仍然不要将 8787 暴露到公网。
- 重启 Host 后随机生成的本地 token 会变化，需要刷新页面重新读取。

### 3.10 审批外部终端 Claude 会话

- 在运行 Host 的同一台电脑上，用户可显式安装外部终端 hooks（默认写入 `~/.claude/settings.json` 的 `PermissionRequest` 项，合并保留已有 hooks 如 relay-guard）：`node host-agent/scripts/claude-external-hook-forwarder.mjs --install`；可选 `--settings <path>`、`--discovery <host-data>/external-hooks.json`、`--with-pretooluse`；查看片段用 `--print-settings`，卸载用 `--uninstall`（只移除本脚本条目）。
- 安装后在终端里直接运行的 Claude Code 会话出现权限请求时，Host 会在本机会话列表与中控台展示 `外部终端` 会话与待审批卡片，可在 debug-web 或移动端 PWA 中批准 / 拒绝（可填原因）/ 总是允许(24h)；高危不可总是允许。外部会话不提供导入/续聊，且详情中禁用发送输入与发送按钮并提示「外部终端会话不在控制台托管，不能发消息，仅转发审批」；中控台与本机发现卡片同时展示通信提示：外部终端仅转发审批（控制台未启用本地 socket 注入，不能注入终端输入），替代方案是在页面直接审批/回答、回原终端操作或使用其他可续聊的本机会话；本机发现会话为只读，可点击「导入并续聊」恢复为 Host 会话后再发送。
- Host 未运行、不可达或等待超过约 4 分钟未决定时，审批会自动回落到终端自身的权限弹窗，不会卡住终端；超时后界面显示「已过期 / 等待超时」。Host 仅监听本机回环地址，token 文件权限 0600 且不显示在日志或页面中。

---

## 4. 常见问题（FAQ）

| 问题 | 说明与处理 |
| --- | --- |
| 没有安装 `claude` / 适配器不可用 | 用户本人安装 Claude Code CLI 并完成登录，确认 `claude --version` 正常后重启 Host；也可使用已支持的 `cbc`/`qodercli`/`agy`/`dsh`/`opencode`/`codex`/`gemini`（用 `<TOOL>_BIN` 指定路径），临时可用 PTY 兜底适配器。 |
| 桌面 APP 探测不到 pnpm/npm 全局安装的 CLI | 桌面 sidecar 已把内置 Node 目录置于 Host 子进程 PATH 最前，并追加 `~/Library/pnpm`、`~/.npm-global/bin`、`~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`；若包装脚本仍报 `exec: node: not found`，确认安装包包含内置 Node 并重启 Host；仍探测不到时在宿主环境中设置 `CBC_BIN`/`QODERCLI_BIN`/`AGY_BIN`/`DSH_BIN`/`OPENCODE_BIN`/`CODEX_BIN`/`GEMINI_BIN` 为绝对路径并重启 Host。 |
| 新增适配器没有审批卡片 / 工具直接执行 | `agy`、`dsh`、`opencode`、`codex`、`gemini` 未接入 Host 审批桥（`approval:none`），由各 CLI 自身权限策略或环境变量控制；`cbc`/`qodercli` 通过 Claude 兼容 hooks 触发审批（兼容性未真机验证）。 |
| 会话失败但点恢复杂报 `unsupported_capability: 缺少 nativeKey，无法重新附着该会话` | 该会话启动即失败（无 `nativeKey`），已禁用恢复按钮并在详情/消息流展示 `session.ended` 的失败原因（如 `spawn ENOENT`）；请按提示修正环境或项目路径后新建会话。 |
| `agy` 报 `Eligibility check failed: Your current account is not eligible for Antigravity` / `gemini` 报 `IneligibleTierError` | 均为账号侧资格/套餐限制，不是适配器参数或 Host 问题；请按 CLI 提示更换/升级有资格的账号或迁移后重试，或改用其他已安装登录的 CLI。 |
| `gemini` 报未信任目录 `Gemini CLI is not running in a trusted directory...` | 适配器已默认追加 `--skip-trust`；若使用旧版或自定义命令，仍需确保传入 `--skip-trust` 或在环境设置 `GEMINI_CLI_TRUST_WORKSPACE=true`。 |
| `dsh` 报 `session "..." does not exist; omit --session-id to start a new Session` | 新会话不应传 `--session-id`；适配器已改为新会话省略、仅续轮/resume 传入并从 `session/session_id` 事件解析会话 ID。若仍出现，检查是否混用旧版本 Host。 |
| `opencode` 无法启动或报配置 schema 错误 | 用户本机 `~/.config/opencode/opencode.jsonc` 与该版本 opencode 不兼容时 opencode 无法启动；请按 opencode 官方文档修复配置文件后再试（该适配器目前仅在 mock 上验证事件解析）。 |
| macOS 提示应用已损坏或无法验证开发者 | 未签名包属预期：右键应用选「打开」或到「系统设置 → 隐私与安全性」允许；仍不行时确认下载的是对应架构并重新挂载 dmg。 |
| Windows 提示 SmartScreen 已阻止 | 点「更多信息 → 仍要运行」；只从官方 Releases 下载。 |
| Linux 关窗后找不到应用 / 没有托盘图标 | 说明系统未检测到托盘宿主，此时关窗已最小化到任务栏并显示横幅；可点击任务栏恢复，或为面板启用 Status Tray 插件后重启应用；也可用页面「退出」彻底退出。 |
| macOS 菜单栏看不到 Agent Console 托盘图标 | 确认使用包含托盘修复的新版本，并在 `desktop.log` 检查「托盘图标已创建」「macOS 菜单栏托盘模式已启用」；若系统菜单栏管理隐藏了图标，可在「系统设置 → 菜单栏」中允许显示，或重启后重试；托盘创建失败时应用会保留 Dock 图标避免失去入口。 |
| Linux 启动白屏 / 渲染异常 | 确认已安装 WebKitGTK 4.1/GTK3 依赖；远程或虚拟环境可设 `WEBKIT_DISABLE_COMPOSITING_MODE=1` 或 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 后重试。 |
| 点「打开控制台」没反应或内嵌窗口空白 | 先看托盘/任务栏是否有「Agent Console · 控制台」窗口，或在主窗口点「打开控制台」重试；查看 `desktop.log` 是否记录 Host 就绪超时或窗口创建失败。可改用「在浏览器中打开」/托盘「在浏览器中打开控制台」，若仍失败按提示手动打开界面显示的本地地址（默认 `http://127.0.0.1:8787/`），或用「复制地址」粘贴到浏览器。 |
| 自动更新提示未启用 | 仅在打包版本且配置了更新签名公钥时启用；开发构建或未配置签名会禁用，这是预期行为。需要升级时可手动下载新安装包覆盖安装。 |
| 手机提示配对码无效或已过期 | 配对码仅 5 分钟且一次性；在桌面配对码卡片查看最新码，或本地模式点「重启 Host」生成新码；确认 Host 已连接网关；同 IP 每分钟超过 10 次会限流。 |
| 桌面保存网关设置后 Host 无法连接云端 | 核对网关地址是 `https://域名` 而非本机 8787；核对 `ENROLL_SECRET` 与 `GATEWAY_ENROLL_SECRET` 完全一致；查看 `host.log` 中的注册/连接日志；确认反向代理已透传 `/ws`。 |
| 手机页面空白或提示未能加载 core-sdk | 确认网关/镜像已构建（存在 `/sdk/core-sdk.js`）；本地托管移动端需先 `pnpm build`；刷新或清除站点缓存重试。 |
| 无法安装 PWA / 离线不可用 | 必须使用受信任 HTTPS；确认 `/manifest.webmanifest` 与 `/sw.js` 可访问；清除旧站点数据或重装。 |
| 手机频繁掉线或被踢回配对页 | 检查反向代理 WebSocket 超时是否过短；若设备已被桌面端「已连接设备」移除、手动解除配对或凭据失效，会回到配对页并提示「此设备已被移除，配对凭据已失效，请重新配对」，用最新配对码重连即可；后台不再因超过 5 分钟自动清除凭据。 |
| 审批按钮点不动或提示已过期/冲突 | 审批默认 8 分钟过期；内容更新后需重新核对；高危必须连续长按 1.5 秒且中途不能松手。外部终端 hook 等待超时（默认约 4 分钟）会回落终端权限弹窗，界面记录「已过期 / 等待超时」。 |
| 外部终端 Claude 会话的审批没有出现在中控台 | 确认已在同一台电脑安装 `claude-external-hook-forwarder.mjs --install`（settings 含 PermissionRequest 项且 timeout 300），Host 正在运行并生成 `<dataDir>/external-hooks.json`（开发默认 `.host-data/`、桌面版 `host-data/`）；若使用了自定义数据目录，安装时加 `--discovery <path>` 或设置 `AGENT_CONSOLE_HOOK_DISCOVERY`；Host 不可达时 Claude 会直接回落终端弹窗，这是预期行为。 |
| 同时开了桌面 APP 和命令行 Host，启动失败 | 两者二选一；停止其中一个（桌面点「退出」，或停止 systemd/LaunchAgent 服务），避免端口与单实例锁冲突。 |
| 手机连接本机 Host 返回 403 | Host 校验 Host/Origin：把手机访问的域名/来源加入 `AGENT_CONSOLE_ALLOWED_ORIGINS`，使用 HTTPS 反代或可信内网；不要把 8787 暴露公网。 |
| 安全问题 | 生产环境只用 HTTPS；不要把 8787/8788/数据库端口暴露公网；不要让他人代管 Agent 登录凭据；手机丢失或不再使用时，在桌面端「已连接设备」或手机连接详情执行移除/解除配对，使服务端凭据立即失效。 |

---

## 5. 相关文档

- 部署运维、域名 TLS、系统服务自启动、备份监控、扩容与详细排障：[`docs/deployment.md`](deployment.md)
- 桌面 APP 结构、源码构建、CI 发版与自动更新签名：[`docs/desktop-app.md`](desktop-app.md)
- 协议契约与适配器说明：[`docs/protocol.md`](protocol.md)、[`docs/adapters.md`](adapters.md)
- 实现与测试报告：[`docs/implementation-report.md`](implementation-report.md)
