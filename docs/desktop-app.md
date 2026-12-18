# 桌面 APP（Tauri v2）

Agent Console 桌面版位于 `apps/desktop`，使用 **Tauri v2（Rust 壳 + 系统 WebView 轻量页面）** 托管本机 Host Agent，作为图形外壳与守护管理器随包分发 Node 22 运行时，使用者无需自备 Node/pnpm 环境。原 Electron 方案已移除。

## 1. 结构

```text
apps/desktop/
├── package.json              # @agent-console/desktop：检查/测试/准备资源/调用 tauri CLI
├── ui/                       # 轻量状态页（静态 HTML/CSS/ESM，无需前端构建）
│   ├── index.html
│   ├── styles.css
│   ├── app.js                # 通过 window.__TAURI__.core.invoke 调用 Rust 命令
│   └── format.js             # 纯格式化/校验函数（单测覆盖）
├── scripts/
│   ├── prepare-host.mjs      # 打包 Host + 复制 hooks/node-pty/皮肤/SDK + 校验 SHA256 下载 Node 22
│   ├── verify-resources.mjs  # 校验随包必需资源（Node/Host/hooks/node-pty/皮肤/SDK）
│   ├── set-version.mjs       # 按发布 tag 同步 tauri.conf/Cargo.toml/package.json 版本
│   └── check.mjs             # 语法检查、Tauri 配置/图标/界面元素引用/清单版本检查
├── test/format.test.mjs      # node:test 前端逻辑、配置、资源校验与版本同步测试
├── test/scripts.test.mjs     # node:test 脚本函数与 release workflow 结构测试
└── src-tauri/
    ├── Cargo.toml            # tauri 2 + single-instance/autostart/opener/updater
    ├── tauri.conf.json       # 窗口、CSP、bundle、资源、updater 配置
    ├── capabilities/default.json
    ├── icons/                # png/ico/icns 全平台图标
    └── src/
        ├── main.rs / lib.rs  # 插件、托盘、命令、窗口/退出清理、单实例
        ├── console_window.rs # 内嵌控制台 WebviewWindow、导航白名单、启动等待与设置入口注入
        ├── paths.rs          # 平台用户数据目录（可用 AGENT_CONSOLE_DESKTOP_USER_DATA 覆盖）
        ├── config.rs         # desktop-config.json 读写/校验、Host 环境变量映射
        ├── logs.rs           # host/desktop/update 日志追加与截取
        ├── health.rs         # 通过 TcpStream 读取 Host /api/health、pairing.json 与本地网关 /api/devices
        ├── sidecar.rs        # 启动/停止 Host sidecar（内置 Node + 进程组/进程树清理）
        ├── browser.rs        # 外部浏览器打开控制台 fallback 链与中文友好失败提示
        ├── tray_host.rs      # Linux 托盘宿主探测、关窗策略
        └── update.rs         # 更新状态机、检查/下载/安装、定时调度
```

随包资源（`apps/desktop/src-tauri/resources/`，由 `prepare-host` 生成，已 gitignore）：

- `node/bin/node`（Windows 为 `node/node.exe`）：官方 Node 22.22.0 单二进制；
- `host-agent/dist/main.js`：esbuild 打包的 Host Agent（`node-pty` 保持外部依赖）；
- `host-agent/node_modules/node-pty`（含 `build/Release/*.node` 原生模块与 `node-addon-api`）；
- `scripts/claude-hook-forwarder.mjs`：内部 Claude 会话 hooks 转发脚本（Host 打包产物按 `../../scripts/...` 解析，缺失会导致内部 hooks 桥不可用）；
- `scripts/claude-external-hook-forwarder.mjs`：外部终端 Claude 会话 hooks 转发脚本（fail-to-terminal，支持 `--install`/`--uninstall`/`--print-settings`，供用户显式安装到其 Claude 设置中；桌面版与 Host 使用同一发现文件 `<root>/host-data/external-hooks.json`）；
- `skins/debug-web/public`、`skins/mobile-web/public`：Host 本地托管的调试台与移动端 PWA；
- `packages/core-sdk/dist/browser/core-sdk.js`：浏览器 SDK 产物。

`prepare-host` 按 `process.platform`/`process.arch`（可用 `AGENT_CONSOLE_TARGET_PLATFORM` / `AGENT_CONSOLE_TARGET_ARCH` 覆盖）从 `https://nodejs.org/dist/v22.22.0/` 下载对应 Node 压缩包，缓存到 `apps/desktop/.cache/`（已 gitignore）；内置 v22.22.0 五平台官方 SHA256，可通过 `AGENT_CONSOLE_NODE_SHA256` 覆盖或回退读取官方 `SHASUMS256.txt`，校验失败会删除归档并报错；也可用 `AGENT_CONSOLE_NODE_BIN` 指定本地 Node 可执行文件。脚本末尾与独立的 `check:resources` 都会执行 `verify-resources.mjs`，强制确认 Node、Host 入口、两个 hooks 转发脚本、node-pty `.node`、皮肤与 SDK 齐全。

### 运行时行为

- 启动时确保用户数据目录与 `desktop-config.json` 存在（默认 `%APPDATA%/agent-console`、`~/Library/Application Support/agent-console`、`$XDG_CONFIG_HOME/agent-console` 或 `~/.config/agent-console`），Host 数据在 `<root>/host-data`，日志在 `<root>/logs/`。配置解析/校验失败时把损坏文件备份为 `desktop-config.json.corrupt.<ms>` 并重写默认配置（日志记录备份路径）。
- 通过 `std::process::Command` 启动内置 Node 运行 `resources/host-agent/dist/main.js`，注入 `AGENT_CONSOLE_DATA_DIR`、`AGENT_CONSOLE_PORT`、`AGENT_CONSOLE_HOST=127.0.0.1`、`AGENT_CONSOLE_AUTOSTART=1`、主机名，以及网关模式下的 `AGENT_CONSOLE_GATEWAY_URL`/`AGENT_CONSOLE_ENROLL_SECRET`；清空继承的 `AGENT_CONSOLE_*`、`NODE_OPTIONS`、`NODE_PATH`、`ELECTRON_RUN_AS_NODE` 避免串环境。stdout/stderr 追加到 `<logs>/host.log`。
- 启动 Host 时将内置 Node 二进制所在目录（`spec.program` 父目录）置于子进程 PATH 最前（所有平台），Unix 下再在继承 PATH 末尾追加 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/Library/pnpm`、`~/.npm-global/bin`、`~/.local/share/pnpm`（去重），使 pnpm/npm 包装脚本（`exec node`）以及非交互 login shell 下都能找到内置 Node 和 `claude`、`cbc`、`opencode`、`codex`、`gemini`、`qodercli`、`agy`、`dsh`；Host 侧仍可用 `CLAUDE_BIN`、`CBC_BIN`、`QODERCLI_BIN`、`AGY_BIN`、`DSH_BIN`、`OPENCODE_BIN`、`CODEX_BIN`、`GEMINI_BIN` 显式覆盖（适配器探测与 mock/云端验证范围见 `docs/adapters.md`）。
- Unix 下 sidecar 以独立进程组启动，停止时先 SIGTERM 整个进程组，最多等待 5s，超时 SIGKILL 进程组，避免子进程残留；Windows 使用 `taskkill /PID <pid> /T /F` 终止进程树。退出、重启、安装更新前均停止 sidecar，保证 `host.lock.json` 释放；Unix 下接管 SIGTERM/SIGINT，应用退出事件兜底清理。
- 单实例由 `tauri-plugin-single-instance` 保证；第二次启动会唤起并聚焦程序内设置窗口（label `main`，已存在则 show/unminimize/focus，不重复创建，也不打开外部页面）。
- 启动与内嵌控制台：正常启动（非 `--hidden`）在 Host 健康检查通过后自动显示独立的内嵌控制台窗口（label `console`，标题「Agent Console · 控制台」，1280×860、最小 920×640、居中），主窗口保持隐藏。控制台窗口以预建隐藏 `about:blank` 窗口加载本机 Host 地址 `http://127.0.0.1:{port}/`（不把 local token 放入 URL；Host 在 HTML 注入 `agent-console-local-token` meta，debug-web 自动读取并完成 Bearer/WS 鉴权；WebView 仅加载远程页面，capability 仅授权 `main` 窗口，不授予控制台页面 Tauri IPC）。窗口注入右下角「设置」按钮（id `ac-open-settings`，脚本不含 token），点击跳转哨兵路径 `/__agent_console_settings`，由 `on_navigation` 拦截并唤起/聚焦同一个程序内设置窗口；导航仅允许与当前控制台同源及 `about:blank`，其他地址被阻止并写 `desktop.log`。Host 重启或端口变更后，已加载的控制台窗口会在新 Host 健康后自动重新导航。等待 Host 健康超时或启动失败时写日志「等待 Host 就绪超时，未自动显示内嵌控制台」并在正常启动时回退显示设置窗口；`--hidden` 启动不自动弹出控制台，仅在无托盘宿主时显示设置窗口。
- 托盘与关窗：启动时保存托盘句柄并同时检查托盘创建与 Linux 真实托盘宿主（Session DBus 上 `org.kde.StatusNotifierWatcher`/`org.freedesktop.StatusNotifierWatcher`，或 X11 `_NET_SYSTEM_TRAY_S{screen}` selection owner）。macOS 使用单色模板托盘图标（`icons/tray-template.png`，由系统按亮暗菜单栏自动着色）并设置固定 `autosave_name`；启动时先保持默认 `Regular` 激活策略创建并填充状态栏图标，延迟 250ms 后再切换为 `ActivationPolicy::Accessory` 并隐藏 Dock 图标，避免 macOS 26 Tahoe 在 Accessory 状态下过早创建 `NSStatusItem` 导致图标不显示或位置丢失；若托盘创建失败则保持 Dock 图标显示，不进入无入口的 Accessory 状态。日志会记录「托盘图标已创建」与「macOS 菜单栏托盘模式已启用」/失败原因。设置窗口单实例复用（托盘左键、托盘菜单「打开设置」、单实例二次启动、控制台右下角「设置」按钮均只打开/聚焦 `main`，不存在时才按配置重建）。有宿主时关闭设置窗口会隐藏设置窗口并一并隐藏内嵌控制台、确保托盘可见，托盘菜单：打开设置、打开控制台、在浏览器中打开控制台、显示配对码、检查更新、退出；托盘右键打开菜单（左键不自动弹菜单）。关闭窗口不会停止 Host sidecar，只有托盘「退出」或显式退出/结束信号才清理 sidecar；托盘可用且窗口全部隐藏时阻止隐式退出以保持托盘常驻。无托盘宿主（如部分 XFCE 面板未启用 Status Tray/AppIndicator 插件、精简 Linux、无 DBus/X11 会话）时**不会隐身**：关闭窗口改为最小化到任务栏，界面显示提示并可由“退出”按钮退出，日志记录降级原因。真实桌面若看不到托盘图标，可给 XFCE panel 添加 Status Tray 插件，或直接最小化后通过任务栏/界面按钮操作。
- 外部浏览器降级：界面「在浏览器中打开」按钮（命令 `open_console_external`）和托盘「在浏览器中打开控制台」仍保留原有外部浏览器打开链：URL 固定为回环 `http://127.0.0.1:{port}/`，优先 `xdg-open`/`gio open`（macOS `open`、Windows `cmd start`/`rundll32`），失败后探测常见浏览器（chromium/chromium-browser/google-chrome/chrome/microsoft-edge/firefox/firefox-esr/brave/vivaldi/opera/epiphany/falkon 等，root 运行 Chromium 类自动加 `--no-sandbox`）。全部失败时界面只显示中文友好提示「没找到默认浏览器，请手动打开 http://127.0.0.1:8787/」，原始尝试细节写入 `desktop.log`；界面提供“复制地址”和“复制配对码”按钮。
- 开机自启使用 `tauri-plugin-autostart`（macOS LaunchAgent 传 `--hidden`，带参数时启动只在托盘可用时驻留托盘；无托盘时会显示设置窗口）。应用自启设置失败时写入 `desktop.log` 并在设置卡片显示中文警告「开机自启设置失败，请检查系统权限后重试（详见 desktop.log）」。`--hidden` 下后续通过托盘或设置入口唤醒时复用已存在窗口执行 show/unminimize/focus。
- 界面每 1.5s 轮询 `get_desktop_state` 展示 Host 状态、本地地址、配对码与剩余时间、运行时长、网关摘要、更新状态、日志与数据目录；可切换本地/网关模式并保存网关地址与 `ENROLL_SECRET`（原子写入配置，Unix 下 0600，网关 URL 要求 http/https 且无空白/可解析主机名）、复制配对码/复制本地地址、打开内嵌控制台、在浏览器中打开、重启 Host、检查更新/重启安装更新、退出。自动更新卡片与日志卡整行对齐；未启用更新器时点击“检查更新”如实提示「自动更新未启用（开发构建或未配置签名公钥）」，启用后提示“已开始检查更新”。网关模式下还会展示「已连接设备」列表（名称、配对时间、最近活跃、在线状态），通过本地 Host `GET /api/devices` 读取并可用 `revoke_device`（Tauri 命令，内部调用 `DELETE /api/devices/:deviceId`）移除设备，移除失败时在卡片内展示错误。

### 自动更新

- `tauri-plugin-updater`，endpoint 指向 `https://github.com/xueliangGit/agent-console/releases/latest/download/latest.json`。
- 启动后默认延迟 20s 检查一次，之后每 6h 检查（调试可用 `AGENT_CONSOLE_UPDATE_INITIAL_DELAY_MS` / `AGENT_CONSOLE_UPDATE_INTERVAL_MS` 覆盖）；设置中可开关自动更新。
- 发现新版本后后台下载（带进度），下载完成显示「重启并安装更新」，用户确认后停止 Host 再安装/重启（Windows 由 updater 拉起 NSIS 安装器）。
- 仅在打包构建且 `plugins.updater.pubkey` 已替换为真实公钥时启用；debug 构建默认禁用（可用 `AGENT_CONSOLE_FORCE_UPDATER=1` 强制测试）。占位公钥 `REPLACE_WITH_TAURI_SIGNER_PUBLIC_KEY` 会被视为未配置，更新状态显示禁用；手动检查返回「自动更新未启用（开发构建或未配置签名公钥）」。

## 2. 开发与本地构建

前置条件：Node 22+、pnpm 10+（验证 12.18.0）、Rust stable（验证 1.99.1），以及各平台 Tauri 系统依赖。

Linux（Ubuntu 22.04+）：

```bash
sudo apt-get install -y build-essential curl wget file patchelf \
  libwebkit2gtk-4.1-dev libgtk-3-dev libsoup-3.0-dev \
  libjavascriptcoregtk-4.1-dev libayatana-appindicator3-dev \
  librsvg2-dev libxdo-dev libssl-dev
```

macOS：Xcode Command Line Tools（`xcode-select --install`）。Windows：WebView2（Win10 1803+/Win11 自带）与 MSVC Build Tools + Rust。

仓库根目录执行：

```bash
pnpm install
pnpm build                                          # 生成 host-agent/dist、core-sdk 浏览器包
pnpm --filter @agent-console/desktop prepare:host   # 生成 src-tauri/resources（首次会下载 Node 22）
pnpm --filter @agent-console/desktop tauri dev      # 开发运行
# 本地 release 打包（未配置签名时关闭更新产物签名）：
pnpm --filter @agent-console/desktop exec tauri build \
  --bundles deb,appimage \
  --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

也可一次执行 `pnpm --filter @agent-console/desktop desktop:build`（prepare-host + tauri build；若启用更新签名需配置下方环境变量）。macOS 本地重打包可用：

```bash
pnpm --filter @agent-console/desktop exec tauri build \
  --bundles app,dmg \
  --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

检查与测试：

```bash
pnpm --filter @agent-console/desktop typecheck       # 语法/Tauri 配置/图标/界面元素引用/清单版本检查
pnpm --filter @agent-console/desktop test            # 前端逻辑/配置/脚本与 workflow 结构测试（18 个）
pnpm --filter @agent-console/desktop check:resources # 校验已生成的随包资源
pnpm --filter @agent-console/desktop test:rust       # Rust 单元测试（55 个，含 PATH 注入内置 Node 目录、设备列表解析、托盘菜单/模板图标与延迟 Accessory 策略、设置/控制台窗口关窗与托盘退出保护）
pnpm --filter @agent-console/desktop set-version v0.2.0 # 手动同步三个版本清单（发版 workflow 自动调用）
```

调试用环境变量：`AGENT_CONSOLE_DESKTOP_USER_DATA`（覆盖用户数据目录）、`AGENT_CONSOLE_NODE_BIN`（覆盖内置 Node 路径，仅 prepare 脚本）、`AGENT_CONSOLE_NODE_SHA256`（覆盖 Node 归档校验值）、`AGENT_CONSOLE_FORCE_UPDATER=1`（debug 构建启用更新器）。

## 3. CI 与发版流程

仓库提供两个 GitHub Actions 工作流：

- **持续集成**（`.github/workflows/ci.yml`）：`push` 到 `master`/`main` 或提交 PR 时在 `ubuntu-latest` 上执行：安装 pnpm 12.18.0、Node 22、Rust stable 与 Linux WebKit/GTK 依赖 → `pnpm install --frozen-lockfile` → `pnpm typecheck` → `pnpm test`（含桌面端 18 个 `node:test` 与其余 361 个用例，共 379 个；host-agent 2 个既有时间敏感 local-sessions 用例受当前日期影响）→ `pnpm build` → `pnpm check:kernel` → `pnpm --filter @agent-console/desktop prepare:host` → `check:resources` → `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`（桌面 Rust 55 个测试）。Rust 构建缓存使用 `rust-cache`。macOS/Windows 的跨平台 CI 可按需在矩阵中追加 `macos-latest`/`windows-latest`（需对应的系统依赖与 node-pty 原生构建环境）。
- **桌面发版**（`.github/workflows/release-desktop.yml`）：推送 `v*` tag，或 `workflow_dispatch` 手动填写**必填** tag（必须形如 `v0.2.0`）→ 先解析并校验 tag，再执行 `set-version.mjs` 把 `vX.Y.Z` 的版本同步写入 `tauri.conf.json`、`Cargo.toml`、`package.json` → 矩阵在 `macos-15-intel`（x64）、`macos-15`（arm64）、`windows-latest`（x64）、`ubuntu-latest`（x64）上安装依赖、`pnpm build`、`prepare:host`、`check:resources`，再由 `tauri-apps/tauri-action@v0` 构建安装包（mac dmg/app、win NSIS/MSI、Linux deb/AppImage），创建/更新 GitHub Release 并上传全部安装包，同时生成 `latest.json` 与 `.sig`（需配置签名密钥，见下）→ 客户端定时检查该 `latest.json` 发现新版本后后台下载并提示重启安装，实现自动更新。

发版流程约定：**改版本号 → 打 `vX.Y.Z` tag → push**（或手动 dispatch 填 tag）。workflow 会以 tag 为准覆盖三个清单版本，保证安装包版本号与 `latest.json` 一致，避免客户端因本地版本号未更新而无法识别新版本。

发版工作流细节：

- 各 runner 使用原生架构，`prepare-host` 自动匹配对应平台的 Node 22.22.0（带 SHA256 校验）与 node-pty 原生模块；Linux 任务会安装 `libwebkit2gtk-4.1-dev` 等依赖，并在构建前强制校验 hooks 转发脚本、Node、node-pty `.node` 等资源。
- 未配置 `TAURI_SIGNING_PRIVATE_KEY` secret 时工作流通过 `GITHUB_ENV` 生成内联参数 `--config '{"bundle":{"createUpdaterArtifacts":false}}'`（不再在工作区生成临时配置文件），仍可发安装包，但不会产生 `latest.json`/`.sig`，客户端自动更新不会生效。
- 首次发版后检查 Release 附件与 `latest.json` 的 `platforms` 字段是否覆盖各平台。`latest.json` 由并行的 matrix 任务各自通过 `tauri-action` 更新同一 Release，存在并发写入/互相覆盖导致 `platforms` 缺失的风险；若出现缺失，可改为先统一收集产物再单 job 生成/上传 `latest.json`。
- 流程文件当前使用 `actions/checkout@v4`、`pnpm/action-setup@v4`、`actions/setup-node@v4`、`dtolnay/rust-toolchain@stable`、`tauri-apps/tauri-action@v0` 等浮动主版本标签；如需最高供应链可复现性，可改为固定 commit SHA。
- `macos-13`/`macos-14` runner 已于 2025/2026 年陆续退役，工作流已改用 `macos-15-intel`（x64）与 `macos-15`（arm64）；后续若再次退役按 GitHub 官方迁移指引调整。

### 生成并配置更新签名密钥

1. 生成密钥对（`pnpm --filter @agent-console/desktop exec tauri signer generate -w ~/.tauri/agent-console.key`，可设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 作为私钥密码）：

   ```bash
   pnpm --filter @agent-console/desktop exec tauri signer generate -w ~/.tauri/agent-console.key
   ```

   命令会输出公钥（形如 `dW50cnVzdGVkIGNvbW1lbnQ6...`）并写入私钥文件。
2. 将**公钥**填入 `apps/desktop/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`，替换占位符 `REPLACE_WITH_TAURI_SIGNER_PUBLIC_KEY` 并提交。
3. 在 GitHub 仓库 Settings → Secrets and variables → Actions 添加：
   - `TAURI_SIGNING_PRIVATE_KEY`：私钥**文件内容**（不是路径）；
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：私钥密码（生成时未设密码可留空/不添加）。
4. 确保 `apps/desktop/src-tauri/tauri.conf.json` 中 `bundle.createUpdaterArtifacts` 为 `true`（已配置），发布 tag 后由 CI 签名并生成 `latest.json`。
5. 私钥不要提交到仓库；更换密钥后旧版本客户端无法验证新签名，需要重新分发安装包。

本地打包签名可设置同名环境变量 `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 后执行 `tauri build`。

## 4. 打包体积

桌面版不含 Chromium/Node 运行时以外的框架：使用系统 WebView（macOS WKWebView、Windows WebView2、Linux WebKitGTK），安装包主要体积来自随包的 Node 22 单二进制（约 117.7MB 未压缩）与 Host/皮肤/SDK 资源，压缩后显著减小。

Linux（Ubuntu 22.04 x64，本云电脑实测 `tauri build --bundles deb,appimage`，关闭未签名更新产物）：

| 产物 | 路径（`apps/desktop/src-tauri/target/release/...`） | 实际大小 |
| --- | --- | --- |
| deb 安装包 | `bundle/deb/Agent Console_0.1.0_amd64.deb` | 66,950,874 字节（63.85 MiB），`dpkg-deb` Installed-Size 206,469 KB（约 201.6 MiB） |
| AppImage | `bundle/appimage/Agent Console_0.1.0_amd64.AppImage` | 138,258,936 字节（131.85 MiB） |
| Rust 可执行文件 | `agent-console-desktop` | 21,905,360 字节（20.9 MiB） |
| 内置 Node 单二进制（未压缩） | 包内 `resources/node/bin/node` | 123,405,064 字节（117.7 MiB） |
| Claude hooks 转发脚本 | 包内 `resources/scripts/claude-hook-forwarder.mjs` | 1,330 字节 |

deb 的 `Depends` 自动生成 `libayatana-appindicator3-1, libwebkit2gtk-4.1-0, libgtk-3-0`；`dpkg-deb -c` 核验包内 `resources/` 包含 `node/bin/node`（123,405,064 字节）、`host-agent/dist/main.js`（410,482 字节）与 `host-agent/package.json`、`scripts/claude-hook-forwarder.mjs`（1,330 字节）、`host-agent/node_modules/node-pty/build/Release/pty.node`（79,992 字节）、`skins/debug-web|mobile-web/public`、`packages/core-sdk/dist/browser/core-sdk.js`（88,878 字节）。AppImage 因内置压缩与运行时工具体积大于 deb。

对比 Electron 方案：Electron 需要随包附带完整 Chromium + Node.js（常见应用安装包约 70–150MB 且解压安装后数百 MB，同时常驻多个 Chromium 进程）；Tauri 复用系统 WebView，仅附带 Rust 可执行文件与 Node sidecar（本实测 deb 约 63.9MB、AppImage 约 131.9MB，其中 117.7MB 为未压缩 Node 单二进制在包内被压缩），安装后不包含 Chromium，无 Chromium 子进程常驻，安装占用主要由内置未压缩 Node 运行时构成。当前仓库已移除 Electron 依赖与配置，未在本地再构建 Electron 对照包，上述 Electron 体积为通用范围参考而非本项目实测值。

### Linux 冒烟实测（Xvfb，安装 deb 后）

本轮修复后重新打包并覆盖安装 deb（`dpkg -i "Agent Console_0.1.0_amd64.deb"` 成功，依赖满足），在 Xvfb 下验证：

- 内嵌控制台窗口（Xvfb `:7` 冒烟，debug 构建）：正常启动后仅显示 `Agent Console · 控制台` 窗口（1280×860 居中，主窗口隐藏），`desktop.log` 记录 `显示内嵌控制台 http://127.0.0.1:8787/`；截图确认 debug-web 页面已加载（会话创建、适配器探测列表、顶部在线状态），右下角注入「设置」按钮正常渲染，窗口 URL 不含 token；`curl /api/health` 返回 `ok:true`，说明内嵌 WebView 与 Host 同源鉴权链路正常。未在本轮 Xvfb 中逐项点击托盘与设置按钮（Rust 单测覆盖导航白名单/哨兵路径/自动显示策略，界面按钮接线由桌面 JS 测试覆盖）。
- 历史记录（内嵌控制台改造前，安装 deb 后）：启动与资源：`DISPLAY=:1 WEBKIT_DISABLE_COMPOSITING_MODE=1 AGENT_CONSOLE_DESKTOP_USER_DATA=/tmp/ac-smoke2 /usr/bin/agent-console-desktop` 进程存活；窗口 `Agent Console`（1040x780）正常渲染，显示在线状态、本地地址 `http://127.0.0.1:8787/`、Host ID、主机名、版本、PID/运行时长、配对码与倒计时、托盘不可用提示横幅与“复制地址”按钮；`desktop.log` 记录 `resources=/usr/lib/Agent Console/resources`、`Host Agent 已启动 pid=...`、`未检测到系统托盘宿主，关闭窗口将最小化到任务栏`；`host.log` 无 `未找到 Claude hooks` 错误，记录 `hostId`、本地地址、配对码与适配器探测（`claude` 可执行文件缺失、`pty` 可用，内置 Node 22.22.0）。
- 健康检查与配对：`curl http://127.0.0.1:8787/api/health` 返回 `ok:true, protocolVersion:1`；`<dataDir>/host-data/pairing.json` 含 6 位配对码与过期时间。
- 打开控制台（界面点击）：`desktop.log` 依次记录 `打开控制台 http://127.0.0.1:8787/` 与 `已通过 chromium 打开控制台`；本环境无 `xdg-open`、`gio open` 退出码 2，自动回退到 `/usr/bin/chromium --no-sandbox http://127.0.0.1:8787/` 并成功启动（日志与进程命令行中的 URL 均不含 token；Host 注入的 meta 由页面自动读取）。因执行环境为 root，Chromium 类自动加 `--no-sandbox`。
- 无托盘宿主关窗降级（:1）：该桌面 XFCE panel 未启用 systray/文泉托盘插件且无 StatusNotifierWatcher；向窗口发送 Alt+F4 后 `desktop.log` 记录 `未检测到系统托盘宿主，关闭窗口已最小化到任务栏`，窗口 `WM_STATE=Iconic`、`_NET_WM_STATE_HIDDEN`、`IsUnMapped`，桌面与 Host 进程均存活（没有隐身丢失）。
- 自动更新界面：未配置签名公钥时更新卡片整行对齐日志卡，状态显示「自动更新未启用（开发构建或未配置签名公钥）」；点击“检查更新”弹出同文案 toast（不再误报“已触发检查更新”）。
- 损坏配置恢复：预置非法 `desktop-config.json` 启动后，生成 `desktop-config.json.corrupt.<ms>` 备份并重写默认配置（mode=local、port=8787），`desktop.log` 记录读取失败、备份路径与重写完成。
- 退出清理：向桌面进程发送 `SIGTERM` 后桌面与 Host 均在 2 秒内退出，`host.lock.json` 已删除，`desktop.log` 记录「收到退出信号，停止 Host Agent」，`host.log` 记录 `[desktop] Host Agent 已停止 code=Some(0)`。
- 有托盘宿主关窗隐藏（隔离 Xvfb `:2` + xfwm4 + xfce4-panel systray 插件）：带 session DBus 时检测到 `org.kde.StatusNotifierWatcher`，启动日志无降级提示；点击 Alt+F4 后窗口 `WM_STATE=Withdrawn`、`IsUnMapped`，桌面与 Host 存活，panel 顶部托盘图标保持可见。点击托盘图标弹出菜单「显示主窗口 / 打开控制台 / 显示配对码 / 检查更新 / 退出」；点击“显示主窗口”窗口恢复 `IsViewable`；点击“退出”后桌面与 Host 正常退出并释放锁。取消 `DBUS_SESSION_BUS_ADDRESS` 时通过 X11 `_NET_SYSTEM_TRAY_S2` selection owner 判定宿主可用，XEmbed 托盘图标同样可显示、点击弹出菜单并恢复/退出窗口。
- 环境说明：`WEBKIT_DISABLE_COMPOSITING_MODE=1` 用于 Xvfb 软件渲染；测试中的临时进程与目录已清理。未在真实 GNOME/KDE 桌面、macOS/Windows 上验证托盘点击、自启与自动更新下载安装。

## 5. 已知限制

- **未签名安装包**：当前 CI 未配置 macOS Developer ID 签名/公证与 Windows 代码签名证书。macOS 首次打开需右键「打开」或在「系统设置 → 隐私与安全性」中允许（Gatekeeper 会提示未验证开发者）；Windows 可能触发 SmartScreen 提示。自动更新在 macOS 上通常要求应用已签名且公钥匹配，未签名时请优先手动下载安装；正式分发建议补充 `APPLE_CERTIFICATE`/`APPLE_ID` 等签名变量与 Windows 证书。
- **自动更新签名配置**：仓库默认 `pubkey` 为占位符，更新器默认禁用；需按第 3 节生成密钥并写入公钥与 GitHub Secrets 后发布首个带签名的版本，客户端才会检查/下载更新。AppImage 可直接自动更新；deb 安装由系统包管理器管理，更新时可能需手动重装新包；Windows 更新由 NSIS 安装器执行。
- **平台实测范围**：本次仅在 Linux（Ubuntu 22.04 x64）实际打包并冒烟，macOS/Windows 的构建与安装包由 GitHub Actions 在对应 runner 上完成，未在本环境实机运行验证；首次使用前建议在目标平台按第 2 节验证（重点为网关/托盘/自动启动与 node-pty 原生模块加载）。macOS 最低系统版本已上调为 11.0（`LSMinimumSystemVersion`），不支持 10.15/10.14；Windows 进程树清理使用 `taskkill /PID /T /F`，仅通过代码与编译检查，未在 Windows 实机验证子进程树回收。
- **Linux 依赖**：需要系统已安装 WebKitGTK 4.1（`libwebkit2gtk-4.1-0` 等，deb 会自动声明依赖，AppImage 依赖宿主 WebKitGTK/GTK 运行库）与 GLib/GTK3；部分无 GPU 或容器/远程桌面环境需设置 `WEBKIT_DISABLE_COMPOSITING_MODE=1` 或 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 才能显示窗口。
- **Linux 系统托盘限制**：桌面环境需提供 StatusNotifier/AppIndicator（SNI watcher）或传统 XEmbed 托盘宿主（`_NET_SYSTEM_TRAY_S{screen}` selection owner）。应用会探测这两者：存在宿主时关窗隐藏到托盘并确保托盘图标可见；不存在时（例如 XFCE 默认 panel 未添加 “Status Tray” 插件、精简窗口管理器或无 X11/DBus 会话）关窗改为最小化到任务栏，并在界面显示横幅提示，不会把窗口隐藏到无法找回，可通过页面“退出”按钮或任务栏关闭。若 tray 创建本身失败也会按无宿主处理。发现不了托盘图标时，请检查是否安装了 appindicator 扩展/Status Tray 插件，或将系统托盘加入桌面面板后重启应用。
- **Host 安全边界不变**：桌面版仅托管本机 Host（默认 `127.0.0.1:8787`）；网关模式仍需填写与云端一致的网关地址与 `ENROLL_SECRET`。ENROLL_SECRET 存放在用户配置目录的 `desktop-config.json`（Unix 0600），请勿分享该文件。
- **安装位置与用户数据**：默认按当前用户安装（Windows NSIS `currentUser`），数据与日志位于第 1 节所列用户目录；卸载不会自动清除数据目录，需要时手动删除。
- **CI 未在本地执行**：工作流依赖 GitHub Actions 多平台环境与 `tauri-apps/tauri-action`，本沙箱无 Docker/GitHub 远端运行条件，需在推送 tag 后由实际流水线验证；`tauri-action@v0`、`actions/*@v4` 等为浮动主版本标签（可改为固定 SHA）；多 matrix 并行更新同一 Release 的 `latest.json` 存在覆盖风险，发版后请检查 Release 附件与 `latest.json` 的 `platforms` 字段是否齐全。
- **打开控制台与内嵌窗口限制**：默认控制台在独立 WebView 窗口内加载回环 Host 页面，不绕开 local-token 鉴权（token 由 Host 注入的 meta 读取，不进入 URL），也不授予页面 Tauri IPC。控制台页面导航被限制为与当前 Host 同源及 `about:blank`，无法在窗口内跳转外站或网关页面；设置/配对码/日志/更新仍在程序内设置窗口（托盘左键/托盘「打开设置」或控制台右下角「设置」按钮打开/聚焦，单实例不重复开窗）。等待 Host 健康最多约 12 秒，超时或窗口创建失败会记录 `desktop.log` 并回退显示主窗口；若系统 WebView 异常（如 Linux 缺少 WebKitGTK 依赖或渲染问题）仍可用「在浏览器中打开」或托盘菜单的外部浏览器入口。外部浏览器降级仍依赖系统打开器（`xdg-open`/`gio open`/`open`/`cmd start` 等）或 PATH 中常见浏览器（chromium/chromium-browser/google-chrome/google-chrome-stable/chrome/microsoft-edge/firefox/firefox-esr/brave-browser/vivaldi/opera/epiphany/falkon）；若都不可用会提示用户手动复制地址打开。当前不读取用户自定义浏览器配置；以 root 运行时 Chromium 类会自动加 `--no-sandbox` 仅用于绕过容器/云桌面沙箱限制，普通桌面用户不建议以 root 运行。
- **配置与自启错误反馈**：保存配置覆盖写入失败时 Windows 会先备份旧文件（`.bak.<pid>`）并在失败时回滚，Unix 使用同目录临时文件 rename 原子替换并清理残留；损坏配置会备份为 `.corrupt.<ms>` 后重写默认配置。开机自启失败会在界面显示中文警告并写 `desktop.log`，但不会阻止应用启动。
