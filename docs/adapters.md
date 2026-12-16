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
- 接入新 Agent（例如 DeepSeek Harness / `dsh`）：先确认目标 CLI 是否可交互运行；短期直接把 `AGENT_CONSOLE_PTY_CMD` 指向它即可获得粗略会话与终端消息能力（resume 依赖 tmux 会话名为 `ac_<sessionId>`，专用 ATTACH 见 `PtyAdapter.attach`）。长期若该 CLI 提供 stream-json/hooks（或等价事件流），应按 `AgentAdapter` 六方法新增独立适配器文件并在 `adapters/register-defaults.ts` 注册（唯一允许出现 Agent 名称的位置）。
- 云电脑检查结论（2026-12-16）：未发现 `dsh`、`deepseek`、`deepseek-harness` 可执行文件，无 `~/.dsh` / `~/.deepseek` 配置目录，npm 全局包与常见环境变量中也没有相关入口；因此未编写 dsh 专用适配器，仅保留上述 PTY 兜底接入方式。若后续安装了 `dsh`，可用 `AGENT_CONSOLE_PTY_CMD` 先行验证其交互式启动、权限确认和退出行为。

## 内核纯净约束

`scripts/check-kernel-purity.mjs` 扫描 `state/executor/uplink/storage/core` 等内核目录，禁止出现特定 Agent 名（`claude|codex|gemini|pty` 等适配器标识）。适配器名称与专用逻辑只允许存在于 `adapters/` 与 `register-defaults.ts`。
