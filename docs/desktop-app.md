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
│   ├── prepare-host.mjs      # 打包 Host + 复制 node-pty/皮肤/SDK + 下载 Node 22 二进制
│   └── check.mjs             # 语法检查、Tauri 配置/图标/界面元素引用检查
├── test/format.test.mjs      # node:test 前端逻辑与配置测试
└── src-tauri/
    ├── Cargo.toml            # tauri 2 + single-instance/autostart/opener/updater
    ├── tauri.conf.json       # 窗口、CSP、bundle、资源、updater 配置
    ├── capabilities/default.json
    ├── icons/                # png/ico/icns 全平台图标
    └── src/
        ├── main.rs / lib.rs  # 插件、托盘、命令、窗口/退出清理、单实例
        ├── paths.rs          # 平台用户数据目录（可用 AGENT_CONSOLE_DESKTOP_USER_DATA 覆盖）
        ├── config.rs         # desktop-config.json 读写/校验、Host 环境变量映射
        ├── logs.rs           # host/desktop/update 日志追加与截取
        ├── health.rs         # 通过 TcpStream 读取 Host /api/health 与 pairing.json
        ├── sidecar.rs        # 启动/停止 Host sidecar（内置 Node + 进程组清理）
        └── update.rs         # 更新状态机、检查/下载/安装、定时调度
```

随包资源（`apps/desktop/src-tauri/resources/`，由 `prepare-host` 生成，已 gitignore）：

- `node/bin/node`（Windows 为 `node/node.exe`）：官方 Node 22.22.0 单二进制；
- `host-agent/dist/main.js`：esbuild 打包的 Host Agent（`node-pty` 保持外部依赖）；
- `host-agent/node_modules/node-pty`（含 `build/Release/*.node` 原生模块与 `node-addon-api`）；
- `skins/debug-web/public`、`skins/mobile-web/public`：Host 本地托管的调试台与移动端 PWA；
- `packages/core-sdk/dist/browser/core-sdk.js`：浏览器 SDK 产物。

`prepare-host` 按 `process.platform`/`process.arch`（可用 `AGENT_CONSOLE_TARGET_PLATFORM` / `AGENT_CONSOLE_TARGET_ARCH` 覆盖）从 `https://nodejs.org/dist/v22.22.0/` 下载对应 Node 压缩包，缓存到 `apps/desktop/.cache/`（已 gitignore）；也可用 `AGENT_CONSOLE_NODE_BIN` 指定本地 Node 可执行文件。

### 运行时行为

- 启动时确保用户数据目录与 `desktop-config.json` 存在（默认 `%APPDATA%/agent-console`、`~/Library/Application Support/agent-console`、`$XDG_CONFIG_HOME/agent-console` 或 `~/.config/agent-console`），Host 数据在 `<root>/host-data`，日志在 `<root>/logs/`。
- 通过 `std::process::Command` 启动内置 Node 运行 `resources/host-agent/dist/main.js`，注入 `AGENT_CONSOLE_DATA_DIR`、`AGENT_CONSOLE_PORT`、`AGENT_CONSOLE_HOST=127.0.0.1`、`AGENT_CONSOLE_AUTOSTART=1`、主机名，以及网关模式下的 `AGENT_CONSOLE_GATEWAY_URL`/`AGENT_CONSOLE_ENROLL_SECRET`；清空继承的 `AGENT_CONSOLE_*`、`NODE_OPTIONS`、`NODE_PATH`、`ELECTRON_RUN_AS_NODE` 避免串环境。stdout/stderr 追加到 `<logs>/host.log`。
- 停止时先 SIGTERM（Unix）或直接 kill，最多等待 5s；退出、重启、安装更新前均停止 sidecar，保证 `host.lock.json` 释放。Unix 下接管 SIGTERM/SIGINT，应用退出事件兜底清理。
- 单实例由 `tauri-plugin-single-instance` 保证；第二次启动会唤起已有窗口。
- 关闭窗口在系统托盘可用时隐藏到托盘；托盘菜单：打开控制台、显示配对码、检查更新、退出。托盘/DBus 不可用的环境（如部分无桌面会话、精简 Linux）自动降级为关闭即退出，不阻断应用启动。
- 开机自启使用 `tauri-plugin-autostart`（macOS LaunchAgent 传 `--hidden`，带参数时启动只驻留托盘）。
- 界面每 1.5s 轮询 `get_desktop_state` 展示 Host 状态、本地地址、配对码与剩余时间、运行时长、网关摘要、更新状态、日志与数据目录；可切换本地/网关模式并保存网关地址与 `ENROLL_SECRET`（原子写入配置，Unix 下 0600）、打开控制台（默认浏览器）、重启 Host、检查更新/重启安装更新、退出。

### 自动更新

- `tauri-plugin-updater`，endpoint 指向 `https://github.com/xueliangGit/agent-console/releases/latest/download/latest.json`。
- 启动后默认延迟 20s 检查一次，之后每 6h 检查（调试可用 `AGENT_CONSOLE_UPDATE_INITIAL_DELAY_MS` / `AGENT_CONSOLE_UPDATE_INTERVAL_MS` 覆盖）；设置中可开关自动更新。
- 发现新版本后后台下载（带进度），下载完成显示「重启并安装更新」，用户确认后停止 Host 再安装/重启（Windows 由 updater 拉起 NSIS 安装器）。
- 仅在打包构建且 `plugins.updater.pubkey` 已替换为真实公钥时启用；debug 构建默认禁用（可用 `AGENT_CONSOLE_FORCE_UPDATER=1` 强制测试）。占位公钥 `REPLACE_WITH_TAURI_SIGNER_PUBLIC_KEY` 会被视为未配置，更新状态显示禁用且不会报错。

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

也可一次执行 `pnpm --filter @agent-console/desktop desktop:build`（prepare-host + tauri build；若启用更新签名需配置下方环境变量）。

检查与测试：

```bash
pnpm --filter @agent-console/desktop typecheck   # 语法/Tauri 配置/图标/界面元素引用检查
pnpm --filter @agent-console/desktop test        # 前端逻辑与配置测试
pnpm --filter @agent-console/desktop test:rust   # Rust 单元测试
```

调试用环境变量：`AGENT_CONSOLE_DESKTOP_USER_DATA`（覆盖用户数据目录）、`AGENT_CONSOLE_NODE_BIN`（覆盖内置 Node 路径，仅 prepare 脚本）、`AGENT_CONSOLE_FORCE_UPDATER=1`（debug 构建启用更新器）。

## 3. CI 与发版流程

仓库提供两个 GitHub Actions 工作流：

- **持续集成**（`.github/workflows/ci.yml`）：`push` 到 `master`/`main` 或提交 PR 时在 `ubuntu-latest` 上执行：安装 pnpm 12.18.0、Node 22、Rust stable 与 Linux WebKit/GTK 依赖 → `pnpm install --frozen-lockfile` → `pnpm typecheck` → `pnpm test`（含桌面端前端 10 个测试与原有 251 个用例）→ `pnpm build` → `pnpm check:kernel` → `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`（桌面 Rust 31 个测试）。Rust 构建缓存使用 `rust-cache`。macOS/Windows 的跨平台 CI 可按需在矩阵中追加 `macos-latest`/`windows-latest`（需对应的系统依赖与 node-pty 原生构建环境）。
- **桌面发版**（`.github/workflows/release-desktop.yml`）：推送 `v*` tag（或 `workflow_dispatch`，可填 tag，留空生成 `v<run_number>`）→ 矩阵在 `macos-13`（x64）、`macos-14`（arm64）、`windows-latest`（x64）、`ubuntu-latest`（x64）上安装依赖、`pnpm build`、`pnpm --filter @agent-console/desktop prepare:host`，再由 `tauri-apps/tauri-action@v0` 构建三平台安装包（mac dmg/app、win NSIS/MSI、Linux deb/AppImage），创建/更新 GitHub Release 并上传全部安装包，同时生成 `latest.json` 与 `.sig`（需配置签名密钥，见下）→ 客户端定时检查该 `latest.json` 发现新版本后后台下载并提示重启安装，实现自动更新。

发版工作流细节：

- 各 runner 使用原生架构，`prepare-host` 自动匹配对应平台的 Node 22.22.0 与 node-pty 原生模块；Linux 任务会安装 `libwebkit2gtk-4.1-dev` 等依赖。
- 未配置 `TAURI_SIGNING_PRIVATE_KEY` secret 时工作流自动以 `--config` 关闭更新产物签名（`createUpdaterArtifacts: false`），仍可发安装包，但不会产生 `latest.json`/`.sig`，客户端自动更新不会生效。
- 首次发版后请检查 Release 附件与 `latest.json` 的 `platforms` 字段是否覆盖各平台；`latest.json` 的合并由 `tauri-action` 在矩阵任务中完成。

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
| deb 安装包 | `bundle/deb/Agent Console_0.1.0_amd64.deb` | 66,940,694 字节（63.84 MiB），`dpkg-deb` 显示安装后约 201.6 MiB |
| AppImage | `bundle/appimage/Agent Console_0.1.0_amd64.AppImage` | 138,246,648 字节（131.84 MiB） |
| Rust 可执行文件 | `agent-console-desktop` | 21,892,808 字节（20.9 MiB） |
| 内置 Node 单二进制（未压缩） | 包内 `resources/node/bin/node` | 123,405,064 字节（117.7 MiB） |

deb 的 `Depends` 自动生成 `libayatana-appindicator3-1, libwebkit2gtk-4.1-0, libgtk-3-0`；包内 `resources/` 布局与 `prepare-host` 一致（Node、Host 打包产物、node-pty `pty.node`、皮肤与 SDK 均在位）。AppImage 因内置压缩与运行时工具体积大于 deb。

对比 Electron 方案：Electron 需要随包附带完整 Chromium + Node.js（常见应用安装包约 70–150MB 且解压安装后数百 MB，同时常驻多个 Chromium 进程）；Tauri 复用系统 WebView，仅附带 Rust 可执行文件与 Node sidecar（本实测 deb 约 64MB、AppImage 约 132MB，其中 117.7MB 为未压缩 Node 单二进制在包内被压缩），安装后不包含 Chromium，内存与磁盘增量明显更小。当前仓库已移除 Electron 依赖与配置，未在本地再构建 Electron 对照包，上述 Electron 体积为通用范围参考而非本项目实测值。

### Linux 冒烟实测（Xvfb，安装 deb 后）

- 安装：`dpkg -i "Agent Console_0.1.0_amd64.deb"` 成功（依赖满足）。
- 启动：`DISPLAY=:1 WEBKIT_DISABLE_COMPOSITING_MODE=1 AGENT_CONSOLE_DESKTOP_USER_DATA=/tmp/ac-desktop-smoke /usr/bin/agent-console-desktop`，进程存活；`xwininfo`/`xdotool` 可查到窗口 `Agent Console`（1040x780）；截屏确认界面渲染正常，显示在线状态、本地地址 `http://127.0.0.1:8787/`、Host ID、主机名、版本、PID/运行时长与配对码及倒计时。
- 日志与资源：`<dataDir>/logs/desktop.log` 记录 `resources=/usr/lib/Agent Console/resources` 与 `Host Agent 已启动 pid=...`；Host 由 `/usr/lib/Agent Console/resources/node/bin/node /usr/lib/Agent Console/resources/host-agent/dist/main.js` 运行，`<dataDir>/logs/host.log` 输出 hostId、本地地址、配对码与适配器探测（`claude` 不可用、`pty` 可用，内置 Node 22.22.0）。
- 健康检查与配对：`curl http://127.0.0.1:8787/api/health` 返回 `{"ok":true,"hostId":"...","protocolVersion":1,...}`；`<dataDir>/host-data/pairing.json` 含 6 位配对码与过期时间（界面显示配对码与剩余时间一致）。
- 退出清理：向桌面进程发送 `SIGTERM` 后，桌面进程与 Host 子进程均在 3 秒内退出；`<dataDir>/host-data/` 中 `host.lock.json` 已删除；`desktop.log` 记录「收到退出信号，停止 Host Agent」，`host.log` 记录 `[desktop] Host Agent 已停止 code=Some(0)`。
- 环境说明：该云电脑无系统托盘 DBus 守护进程，托盘创建按设计降级记录日志且不阻断窗口/Host；带 `WEBKIT_DISABLE_COMPOSITING_MODE=1` 以便 Xvfb 软件渲染。未在真实桌面（GNOME/KDE/macOS/Windows）验证托盘点击、自启与自动更新安装。

## 5. 已知限制

- **未签名安装包**：当前 CI 未配置 macOS Developer ID 签名/公证与 Windows 代码签名证书。macOS 首次打开需右键「打开」或在「系统设置 → 隐私与安全性」中允许（Gatekeeper 会提示未验证开发者）；Windows 可能触发 SmartScreen 提示。自动更新在 macOS 上通常要求应用已签名且公钥匹配，未签名时请优先手动下载安装；正式分发建议补充 `APPLE_CERTIFICATE`/`APPLE_ID` 等签名变量与 Windows 证书。
- **自动更新签名配置**：仓库默认 `pubkey` 为占位符，更新器默认禁用；需按第 3 节生成密钥并写入公钥与 GitHub Secrets 后发布首个带签名的版本，客户端才会检查/下载更新。AppImage 可直接自动更新；deb 安装由系统包管理器管理，更新时可能需手动重装新包；Windows 更新由 NSIS 安装器执行。
- **平台实测范围**：本次仅在 Linux（Ubuntu 22.04 x64）实际打包并冒烟，macOS/Windows 的构建与安装包由 GitHub Actions 在对应 runner 上完成，未在本环境实机运行验证；首次使用前建议在目标平台按第 2 节验证（重点为网关/托盘/自动启动与 node-pty 原生模块加载）。
- **Linux 依赖**：需要系统已安装 WebKitGTK 4.1（`libwebkit2gtk-4.1-0` 等，deb 会自动声明依赖，AppImage 依赖宿主 WebKitGTK/GTK 运行库）与 GLib/GTK3；部分无 GPU 或容器/远程桌面环境需设置 `WEBKIT_DISABLE_COMPOSITING_MODE=1` 或 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 才能显示窗口。
- **系统托盘**：需要桌面环境提供 StatusNotifier/AppIndicator 或传统托盘；无 DBus/托盘守护进程时应用会降级为关窗即退出，托盘菜单不可用，但不影响主窗口与 Host 管理。
- **Host 安全边界不变**：桌面版仅托管本机 Host（默认 `127.0.0.1:8787`）；网关模式仍需填写与云端一致的网关地址与 `ENROLL_SECRET`。ENROLL_SECRET 存放在用户配置目录的 `desktop-config.json`（Unix 0600），请勿分享该文件。
- **安装位置与用户数据**：默认按当前用户安装（Windows NSIS `currentUser`），数据与日志位于第 1 节所列用户目录；卸载不会自动清除数据目录，需要时手动删除。
- **CI 未在本地执行**：工作流依赖 GitHub Actions 多平台环境与 `tauri-apps/tauri-action`，本沙箱无 Docker/GitHub 远端运行条件，需在推送 tag 后由实际流水线验证；mac arm64/x64 的 `latest.json` 合并由 tauri-action 完成，首次发版请检查 Release 附件与 `latest.json` 的 `platforms` 字段是否齐全。
