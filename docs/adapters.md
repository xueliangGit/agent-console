# Agent 适配器说明

## 接口约定

`AgentAdapter`（`host-agent/src/adapters/types.ts`）由以下能力组成：

| 方法 | 职责 |
| --- | --- |
| `probe()` | 探测可执行文件/版本，返回 `available`、`version`、`binary`、`fidelity`、`approval` |
| `discover()` | 发现本机已有的 Agent 原生会话（返回 `nativeKey`、`projectPath`、`updatedAt`） |
| `attach(session, sink, services)` | 重新附着已有原生会话（resume/attach） |
| `spawn(opts)` | 启动新会话进程，返回 `AdapterSession`（`alive`、`send`、`control`、`dispose`） |
| `send(sessionId, text)` | 向指定会话注入一条用户消息 |
| `control(sessionId, action)` | `stop` / `interrupt` 等控制动作 |

每个适配器必须声明 `capabilities`（`CapabilitiesSchema`）：

- `fidelity`: `exact` / `structured` / `rough`
- `approval`: `native` / `pty` / `none`
- `approvalShape`: `binomial` / `trinomial` / `none`
- `attachExisting`、`spawn`、`diff`、`tokenUsage`、`modelSwitch`、`interrupt`、`resume`、`subagents`

适配器通过 `SignalSink` 上报**原始信号**（`status`、`message.delta/final`、`tool.requested/result`、`diff.updated`、`approval.requested`、`session.ended`、`usage`、`meta`、`message.rejected` 等），由 Host Agent 的统一 reducer（`host-agent/src/state/reducer.ts`）唯一推导会话状态与事件流；适配器不得直接改写 `Session` 状态。用户文本由 Host 调用适配器 `send` 成功后才写入 `role:"user"` 的 `message.final` 并更新标题/元信息，发送失败不落用户消息而记录 `message.rejected`。若会话在流式输出中途被 stop 或进程退出，Host 会在写入 `session.ended` 前自动把未完成的 streaming 消息收敛为 `message.final`（`interrupted:true`，内容为已累积文本），适配器无需补发，但每次进程世代应使用不冲突的 messageId。

审批请求通过 `RuntimeServices.requestApproval({ tool, command, input?, risk? })` 交给 Host 的 `ApprovalManager`，返回 `"approve" | "reject" | "always_allow"`。`always_allow` 对非高危请求生成 24 小时放行规则；规则的会话作用域固定为审批所属会话（`sessionId = approval.sessionId`），工具与命令按字面完全匹配（`tool === approval.tool`、`commandPattern === approval.command`，不按正则/通配解释，旧的非字面量规则不再匹配），并忽略客户端传入的 scope/sessionId 等范围字段；高危命令会被 Host 拒绝 `always_allow`。

## Claude Code CLI 适配器（`claude`）

实现文件：`host-agent/src/adapters/claude.ts`，用于专用接入。

- 使用长驻子进程：`claude -p --output-format stream-json --input-format stream-json --verbose --include-partial-messages --settings <临时 settings.json>`，可选 `--resume <nativeId>`、`--model`、`--dangerously-skip-permissions`（当 `CLAUDE_DANGEROUS_MODE=1`）。
- Hooks：Host 启动本地 `127.0.0.1` 临时 HTTP 桥（随机 token），临时 `settings.json` 在 `PreToolUse` / `PermissionRequest`（以及 `SessionStart`、`Stop`）挂 `scripts/claude-hook-forwarder.mjs`。forwarder 把 hook stdin JSON POST 回 Host；Host 调 `requestApproval` 等待用户在 debug-web 处理，再返回 `allow` / `deny` 给 PermissionDecision。桥接失败时默认 `deny`（fail-closed）。
- 输出解析：`system/init` 更新 `nativeKey=claude:<session_id>`、`model`，并上报 `status:"idle"`（首次启动和 `resume` 重新附着一律回到 idle，不残留 running/thinking）；`stream_event/content_block_delta` → `message.delta`；`assistant` → `message.final` / `tool.requested`；`user/tool_result` → `tool.result`（Write/Edit 额外合成 `diff.updated`）；`result` → `usage` 和回合结束 `idle`。
- messageId 与恢复：`ClaudeRuntime` 每次启动/附着生成 8 位随机 generation，assistant messageId 为 `m_<sessionId>_<generation>_<turn>`（同轮后续消息追加 `_<n>`），因此 `resume` 后新回复不会与旧消息 ID 冲突；`nativeKey` 保持 `claude:<native_session_id>` 不变，作为 `--resume` 的稳定句柄。
- 输入：向 stdin 写一行 JSON `{type:"user", session_id, parent_tool_use_id:null, message:{role:"user", content:[{type:"text", text}]}}`。
- 停止：`SIGTERM`，2 秒后升级 `SIGKILL`；`interrupt` 写 `control_request`。
- 退出：stopped → `done`; 退出码 0 → `completed`/`done`; 其它 → `failed`，并带上 stderr 末 20 行摘要。
- 二进制定位：默认 `claude`，可用 `CLAUDE_BIN` 覆盖；若路径以 `.mjs/.cjs/.js` 结尾则用当前 `node` 运行（mock CLI 即走此路径）。
- 客户端尚未在真实 CLI 上验证（当前云电脑未安装 `claude`）；若真实 CLI 的 stream-json/hook 字段与 mock 不一致，应在 `claude.ts` 的解析与 settings 生成处适配，而不是改动内核。

## 多 CLI 适配器总览

以下适配器已按用户 Mac 本机只读 `--help` 探测结果接入，默认注册顺序为 `claude`、`cbc`、`qodercli`、`agy`、`dsh`、`opencode`、`codex`、`gemini`、`pty`（`pty` 为 fallback）。云电脑未安装这些 CLI，全部通过 `host-agent/scripts/mock-*.mjs` 在单元/集成测试中验证；真实 CLI 的 stream-json/NDJSON 字段如与假设不一致，应在对应适配器解析处修正，不改内核。

| 适配器 | displayName | 用户 Mac 实测版本 | 二进制环境变量 / 探测顺序 | 运行模式 | fidelity | approval | diff | tokenUsage | modelSwitch | interrupt | resume |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `claude` | Claude Code | pnpm 2.1.335 / npm-global 2.1.351 | `CLAUDE_BIN`，默认 `claude` | 长驻 stream-json + hooks | structured | native/trinomial | true | true | true | true | true |
| `cbc` | CodeBuddy Code (cbc) | 2.191.3 | `CBC_BIN`，`cbc` / `codebuddy` / `codebuddy-code` | 长驻 stream-json + hooks（`--settings`） | structured | native/trinomial | true | true | false | true | true |
| `qodercli` | Qoder CLI (qodercli) | 1.1.103 | `QODERCLI_BIN`，`qodercli` | 长驻 stream-json + hooks（`--settings`） | structured | native/trinomial | true | true | false | true | true |
| `agy` | Agy (agy) | 1.5.28 | `AGY_BIN`，`agy` | 长驻 stream-json（无 hooks） | structured | none | false | false | false | false | true |
| `dsh` | DeepSeek Harness (dsh) | 0.2.1-rc.2 / App 0.3.0-rc.1 | `DSH_BIN`，`dsh` | 逐轮 `dsh headless --json` NDJSON | structured | none | false | false | false | false | true |
| `opencode` | OpenCode (opencode) | 1.16.2 | `OPENCODE_BIN`，`opencode` | 逐轮 `opencode run --format json` | structured | none | false | false | true | false | true |
| `codex` | Codex CLI (codex) | 0.145.0 | `CODEX_BIN`，`codex` | 逐轮 `codex exec --json` JSONL | structured | none | false | true | false | false | true |
| `gemini` | Gemini CLI (gemini) | 0.73.0 | `GEMINI_BIN`，`gemini` | 逐轮 `gemini -p ... -o stream-json` | structured | none | false | true | false | false | true |
| `pty` | PTY 兜底 | — | `AGENT_CONSOLE_PTY_CMD` / `$SHELL` | 交互式 PTY | rough | pty/binomial | false | false | false | true | false |

所有新增适配器的 `attachExisting`、`spawn` 均为 `true`，`subagents` 均为 `false`；`claude` 保持原有声明不变。

### 二进制定位与环境变量

新增适配器统一通过 `host-agent/src/adapters/binary.ts` 定位 CLI：

- 优先使用环境变量 `<TOOL>_BIN`（如 `CBC_BIN`、`DSH_BIN`、`OPENCODE_BIN`、`CODEX_BIN`、`GEMINI_BIN`、`QODERCLI_BIN`、`AGY_BIN`）；值以 `.js` / `.mjs` / `.cjs` 结尾时由当前 Node 运行（mock 脚本走此路径）。
- 未设置时依次查找 PATH 以及常见安装目录：`~/Library/pnpm`、`~/.npm-global/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.local/share/pnpm`。`cbc` 还会尝试别名 `codebuddy`、`codebuddy-code`。
- 探测执行 `<bin> --version`，成功即 `available=true`，版本号正则支持预发布后缀（如 `0.2.1-rc.2`）；失败返回 `available=false` 与原因。

桌面 APP sidecar 启动 Host 时在 Unix PATH 末尾追加 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/Library/pnpm`、`~/.npm-global/bin`、`~/.local/share/pnpm`，使非交互 login shell 下也可探测到 pnpm / npm-global 安装的 CLI（仍建议用 `<TOOL>_BIN` 显式覆盖）。

### Claude 同构适配器（`claude-compat.ts`）

`cbc`、`qodercli`、`agy` 复用参数化的 `ClaudeCompatAdapter`，保持与 `claude.ts` 相同的长驻进程、`system/init`、`stream_event/content_block_delta`、`assistant`（文本 / `tool_use` / thinking）、`user/tool_result`、`result` 解析，以及每次启动/附着生成新 generation 的 messageId 规则（`m_<sessionId>_<8位generation>_<turn>`），`resume` 使用 `--resume <nativeId>` 且 `nativeKey` 保持 `<prefix>:<native_id>`。

- **cbc**：`cbc -p --output-format stream-json --input-format stream-json --include-partial-messages [--settings <file>] [--resume <id>]`，`CBC_DANGEROUS_MODE=1` 追加 `--dangerously-skip-permissions` 并在 `meta` 中标记 `dangerMode=true` / `approval:"none"`。`--settings` 按 Claude Code 的 hooks 结构生成（`PreToolUse` / `PermissionRequest` / `SessionStart` / `Stop` 挂 `claude-hook-forwarder.mjs`），用于原生 trinomial 审批与 diff；**真实 cbc 对 Claude hooks 字段的兼容性未在真机验证**，若 hooks 不生效需按实际设置格式调整 `claude-compat.ts` 的 settings 生成。
- **qodercli**：`qodercli -p --output-format stream-json --input-format stream-json [--settings <file>] [--resume <id>]`，`QODERCLI_DANGEROUS_MODE=1` 追加 `--dangerously-skip-permissions`。同样使用 hooks 桥与 `--settings`，审批/diff/usage 解析与 cbc 相同；hooks 兼容性未真机验证。未传 `--model`（探测参数未列出，`modelSwitch=false`）。
- **agy**：`agy -p --output-format stream-json --input-format stream-json [--resume <id>]`，`AGY_DANGEROUS_MODE=1` 追加 `--dangerously-skip-permissions`。help 未列出 `--settings`，因此不注入 hook 桥，**声明 `approval:"none"`**，不创建 Host 审批记录也不解析 diff/tokenUsage（`diff=false`、`tokenUsage=false`、`interrupt=false`）。默认权限模式下 agy 可能在自身交互流程中等待确认；需要无人值守时由用户设置 `AGY_DANGEROUS_MODE=1` 显式跳过权限检查。`stream-json` 事件字段按 Claude 同构假设解析，未真机验证。
- 三个适配器均未实现原生会话目录 `discover()`（返回空数组），仅支持本系统创建的会话通过 `nativeKey` 重新附着；`qodercli` / `cbc` / `agy` 的 `--session-id`、`--fork-session`、`--acp`、`--serve` 等能力未启用。

### 逐轮进程适配器（`turn-based.ts`）

`dsh`、`opencode`、`codex`、`gemini` 的运行方式为**每个用户回合启动一个非交互子进程**：`spawn` 创建立即 `idle` 的会话句柄（不预先常驻 CLI 进程），`send` 启动子进程并写入/passed 提示词，解析 stdout 事件后结束该轮；退出码 0 回到 `idle` 并保留会话供下一轮继续，非 0 上报 `session.ended`（`reason:"exit"`，带 stderr 末 20 行与适配器记录的 error 事件）使会话 `failed`。`stop` 在回合中向当前子进程发 `SIGTERM`（2 秒后 `SIGKILL`）并结束会话 `stopped`，空闲时直接结束；`resume` 按 `nativeKey` 重新创建句柄并在下一轮带恢复参数。四个适配器均声明 `approval:"none"`、`diff:false`、`interrupt:false`（不支持 `interrupt` 控制，`stop` 正常），**不会伪造审批事件**。

- **dsh**：`dsh headless --json --session-id <id>`，从 stdin 读取任务文本；`nativeSessionId` 在 `spawn` 时生成并作为 `nativeKey=dsh:<id>`，每轮复用。按 NDJSON 解析：`session/session_id`（更新 nativeKey）、`message.delta`/`delta` 字段（流式）、`message`/`assistant`/`text`（最终文本）、`tool_use`/`tool_call`/`tool` 与 `tool_result`（工具调用与结果）、`result`/`final`/`done`（最终文本、usage、error）、`error`。不使用 `dsh acp` / `tui` / `web`；help 未提供审批/权限参数，因此无 Host 审批，工具是否执行由 dsh 自身策略决定。NDJSON 事件 schema 为保守推断，未真机验证。
- **opencode**：`opencode run --format json [-s <id>] [--model <provider/model>] [--dangerously-skip-permissions] <message>`，`OPENCODE_DANGEROUS_MODE=1` 才追加 skip-permissions；新会话首轮不带 `-s`，从事件中的 `sessionID`/`session_id`/`sessionId` 获取并写入 `nativeKey=opencode:<id>`，后续轮与 `resume` 使用 `-s <id>`。stdout 支持逐行 JSON 与整段 JSON 数组（缓冲后解析）：`text.delta`/`delta`（流式）、`text`/`message`/`assistant` 或 `part.type=text`（最终文本）、`tool`/`tool_use`/`part.type=tool` 与 `tool_result`、`result`/`step_finish`（error/usage）、`error`。未启用 `serve`/`acp`/`export`；`tokenUsage=false`（事件用量字段未确认，仍会尝试解析但不在能力上宣称），审批由 opencode 自身配置决定，无 Host 审批。事件 schema 未真机验证。
- **codex**：`codex exec --json --skip-git-repo-check -C <projectPath> ...`；非 danger 模式在顶层传 `-a never` 并在 exec 传 `-s <sandbox>`（`CODEX_SANDBOX` 可覆盖，默认 `workspace-write`），`CODEX_DANGEROUS_MODE=1` 改为顶层 `--dangerously-bypass-approvals-and-sandbox`。`resume` 使用 `codex exec resume <thread_id> --json --skip-git-repo-check -C <projectPath> ...`；`nativeKey` 来自 `thread.started.thread_id`，首轮后写入 `codex:<thread_id>`。解析 JSONL：`thread.started`、`item.started`/`item.updated`/`item.completed`（`agent_message` 文本流/最终、`command_execution`/`mcp_tool_call`/`file_change`/`function_call` 映射为 `tool.requested` 与 `tool.result`）、`turn.completed.usage`、`turn.failed`/`error`。无 Host 审批（`-a never` 或跳过审批/沙箱），不获取 diff；`--ask-for-approval` 仅固定为 `never`，不提供用户审批桥。事件 schema 与 resume 参数顺序按 help/惯例推断，未真机验证。
- **gemini**：`gemini -p <prompt> -o stream-json`；新会话传 `--session-id <id>`（spawn 时生成），后续轮与 `resume` 传 `--resume <id>`。审批通过环境变量配置：`GEMINI_APPROVAL_MODE`（透传 `--approval-mode default|auto_edit|yolo|plan`），`GEMINI_DANGEROUS_MODE=1` 使用 `--approval-mode yolo`，`GEMINI_SANDBOX` 非 `0` 时追加 `--sandbox`；Host 不创建审批记录。解析 `init`（session_id）、`message`（`role=assistant`，`delta:true` 为流式，否则最终）、`tool_use`/`tool_call` 与 `tool_result`、`result`（`stats` 支持平铺 `input_tokens/output_tokens/total_tokens` 或 `stats.models.*` 聚合）、`error`。未启用 `acp`；不传 model（`modelSwitch=false`）。事件 schema 未真机验证。

### 测试与 mock 脚本

- `host-agent/scripts/mock-claude-compat-cli.mjs`：cbc / qodercli / agy 共用的 stream-json + hooks mock（`MOCK_VERSION`、`MOCK_CLI_PREFIX`、`MOCK_CLI_NAME` 可调）。
- `host-agent/scripts/mock-dsh-cli.mjs`、`mock-opencode-cli.mjs`、`mock-codex-cli.mjs`、`mock-gemini-cli.mjs`：分别模拟 headless NDJSON、run JSON、exec JSONL、stream-json 输出与工具事件、失败退出（`!exit 1`）、软错误（`!soft-error`）。
- `host-agent/test/adapters-extended.test.ts` 覆盖全部新增适配器的探测/版本/capabilities、启动会话、流式消息、工具调用、hooks 审批（cbc/qodercli）与无审批工具（agy 及逐轮适配器）、非 0 退出失败、stop/resume 与 messageId 唯一性。

## PTY 兜底适配器（`pty`）

实现文件：`host-agent/src/adapters/pty.ts`，注册为 fallback（列表最后）。

- 后端优先级：`node-pty` 原生 PTY；不可用时回退到 `tmux`（`new-session` + 200ms 轮询 `capture-pane` + `send-keys`），二者都不可用则 `probe.available=false`。
- 能力声明：`fidelity: "rough"`、`approval: "pty"`、`approvalShape: "binomial"`，`diff/tokenUsage/modelSwitch/resume/subagents=false`，`spawn/attachExisting/interrupt=true`。
- 状态推导：`PtySignalAnalyzer` 去掉 ANSI 后按行粗略判定：`(y/n)`、`[y/N]`、`Allow tool ...?` → `waiting_approval`；行尾 `?`、`Password:`、`Enter ...:` → `waiting_input`；行尾提示符（`>`、`$`、`#`、`❯`）→ `idle`；其它 → `running`。输出以 `message.delta` 写入事件流，messageId 为 `pty_<sessionId>_<8位generation>`（每次启动/附着生成新 generation，避免 resume/重附着后与已终结消息冲突）。
- 审批为二项（y/n）语义，由用户通过 `send_message` 在原终端输入 `y` / `n` 完成；Host 不做工具语义解析，也不生成放行规则。`waiting_approval`/`waiting_input` 仅是文本输出推断状态，不会创建正式 Approval 记录，也没有审批命令或 diff；`approval:"pty"`/`approvalShape:"binomial"` 仅为 UI 能力声明。
- 启动命令：默认 `$SHELL`；设置 `AGENT_CONSOLE_PTY_CMD` 可运行任意命令，例如：
  ```bash
  AGENT_CONSOLE_PTY_CMD="/usr/bin/node /data/shared/agent-console/host-agent/scripts/mock-claude-cli.mjs --plain" pnpm host
  ```
- 接入新 Agent：先确认目标 CLI 是否可交互运行；短期直接把 `AGENT_CONSOLE_PTY_CMD` 指向它即可获得粗略会话与终端消息能力（resume 依赖 tmux 会话名为 `ac_<sessionId>`，专用 ATTACH 见 `PtyAdapter.attach`）。若该 CLI 提供 stream-json/headless 事件流，按 `AgentAdapter` 六方法新增独立适配器文件并在 `adapters/register-defaults.ts` 注册；`dsh` 已按 `dsh headless --json` 提供专用适配器，PTY 继续作为通用兜底（例如未做结构化对接的 ACP/TUI 交互）。
- 云电脑检查结论（2026-12-16）：云电脑未安装 `dsh` 及其他新增 CLI，新增适配器均通过 mock 脚本验证；用户 Mac 只读探测到上述 CLI 与参数，已据此实现保守对接，真实 CLI 协议字段与 hooks 兼容性仍需在已登录 CLI 的机器上按 README「真机验证步骤」复核。

## 内核纯净约束

`scripts/check-kernel-purity.mjs` 扫描 `state/executor/uplink/storage/core` 等内核目录，禁止出现特定 Agent 名（`claude|codex|gemini|pty` 等适配器标识）。适配器名称与专用逻辑只允许存在于 `adapters/` 与 `register-defaults.ts`。
