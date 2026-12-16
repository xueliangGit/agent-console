# Agent Console — AI Agent 多主机远程控制台

按技术方案从零搭建的 TypeScript 全栈工程。当前完成 **M0 协议层** 与 **M1 Host Agent 骨架**：协议模型与消息校验、统一状态 reducer、SQLite 本地存储、审批/放行规则、CommandRunner、Claude Code CLI 适配器（hooks + stream-json）、PTY 兜底适配器（node-pty / tmux）、本地 WebSocket/HTTP 网关以及 debug-web 调试页面（含节流流式渲染、用户消息气泡、高危审批保护与草稿保留）。

- 包管理：pnpm workspace；语言 TypeScript（Node 22，ESM）
- 数据校验：zod
- 存储：Node 内置 `node:sqlite`（DatabaseSync，WAL），未引入 PostgreSQL/Redis
- 进程附着：`node-pty`（原生编译），不可用时回退 `tmux`
- 默认监听：`127.0.0.1:8787`，仅本机调试暴露，未做云端配对鉴权

## 目录结构

```
/data/shared/agent-console
├── docs/
│   ├── protocol.md          # M0 协议说明（模型、消息、bootstrap/resync、命令与错误码）
│   └── adapters.md          # AgentAdapter 接口、Claude/PTY 适配器与 PTY 兜底接入说明
├── packages/
│   └── protocol/            # @agent-console/protocol
│       ├── src/
│       │   ├── models.ts    # Host/Session/Event/Command/Approval/AllowRule/Capabilities/错误码
│       │   ├── messages.ts  # 信封与 hello/hello.ok/event/command/ack/ping/pong/error
│       │   ├── identity.ts  # session/host/approval/rule ID、路径与 git remote 归一化、标题生成
│       │   └── index.ts
│       └── test/protocol.test.ts   # 19 个协议契约测试
├── host-agent/              # @agent-console/host-agent
│   ├── src/
│   │   ├── main.ts          # 启动入口：hostId、单实例锁、pairing.json、适配器探测
│   │   ├── config.ts        # 环境变量配置
│   │   ├── core.ts          # HostCore：Signal→Event 映射、命令处理装配
│   │   ├── state/
│   │   │   ├── reducer.ts   # 统一状态 reducer（会话状态/消息/工具/审批/diff 唯一推导）
│   │   │   └── session-store.ts  # 内存投影 + 200 事件环形缓冲 + SQLite 持久化 + resync
│   │   ├── executor/
│   │   │   ├── command-runner.ts # 8 个动作、幂等窗口 100、并发/冲突/能力校验
│   │   │   ├── approval-manager.ts # 审批 TTL、revision 冲突、always_allow 规则、撤销
│   │   │   └── risk.ts      # 命令本地风险分级（low/medium/high）
│   │   ├── adapters/
│   │   │   ├── types.ts     # AgentAdapter / AdapterSession / RawSignal / Capabilities
│   │   │   ├── registry.ts  # 适配器注册表（fallback 排在最后）
│   │   │   ├── claude.ts    # Claude Code CLI 适配器（stream-json + hooks 审批桥）
│   │   │   ├── pty.ts       # PTY 兜底适配器（node-pty / tmux + 粗略输出分析）
│   │   │   └── register-defaults.ts # 唯一出现具体适配器名称的装配处
│   │   ├── storage/db.ts    # SQLite 表结构（meta/hosts/sessions/events/approvals/allow_rules）
│   │   └── uplink/local-gateway.ts # HTTP API + WS /ws + debug-web 静态托管
│   ├── scripts/
│   │   ├── claude-hook-forwarder.mjs # Claude hook → Host 本地 HTTP 桥（失败默认 deny）
│   │   └── mock-claude-cli.mjs       # 可复现 hooks/stream-json 的 mock CLI（另含 --plain PTY 模式）
│   └── test/                # 32 个测试（reducer/runner/store/gateway/pty/e2e-claude）
├── skins/debug-web/         # 调试台：public/ index.html/styles.css/app.js/ui-logic.js；test/ 9 个 ui-logic 单测
├── scripts/check-kernel-purity.mjs # 内核目录禁止出现特定 Agent 名的 CI 扫描
├── package.json / pnpm-workspace.yaml / tsconfig.base.json / pnpm-lock.yaml
└── README.md
```

## 快速开始

环境：Node ≥ 22（使用了内置 `node:sqlite`；启动脚本已关闭 ExperimentalWarning）、pnpm 10+（实际验证 pnpm 12.18.0）、`git`；`tmux` 可选（PTY 回退用）。

```bash
cd /data/shared/agent-console
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm check:kernel
```

`pnpm test` 会运行协议包 19 个测试、host-agent 32 个测试、debug-web 的 9 个 `ui-logic` 单测，并对 debug-web 脚本做语法检查。

### 用 mock CLI 启动（当前云电脑推荐，无需登录）

```bash
cd /data/shared/agent-console
CLAUDE_BIN=/data/shared/agent-console/host-agent/scripts/mock-claude-cli.mjs pnpm host
```

启动日志会输出 hostId、debug-web 地址（默认 `http://127.0.0.1:8787/`）、WS 地址、数据目录、6 位本地 pairing code 以及适配器探测结果。浏览器打开 `http://127.0.0.1:8787/` 即可使用 debug-web：

1. 左侧底部「新建会话」选择适配器（`claude` 或 `pty`），填写项目绝对路径与可选初始消息；
2. 会话出现后，右侧可查看状态、消息流、工具调用、diff、审批卡片和放行规则；发送消息后，消息流以 `.msg.user` 气泡展示用户输入，并实时追加助手流式输出（50ms 节流，非 delta 事件立即刷新）；
3. 输入消息发送（`send_message`）；遇到工具调用时在「待审批」卡片点击批准 / 拒绝 / 总是允许(24h)；高危命令的卡片不显示「总是允许(24h)」按钮并提示仅支持批准/拒绝；规则区可撤销；
4. 顶部可 `stop` / `resume`，侧栏可刷新快照与重新探测适配器；会话结束后输入框禁用，输入草稿与焦点在重绘时保留；`resume` 后状态回到 `idle`，历史消息保留且新回复不复用旧 `messageId`。

mock CLI 的行为约定：消息包含 `no-tool` 时直接回复；否则默认发起 Bash `ls -la` 并触发 PreToolUse hook；包含 `danger` 时发起 `rm -rf /tmp/demo`（高危，不可 always_allow）；包含 `write` 时发起 Write `demo.txt`（产生 `diff.updated`）。

也可用 curl / WS 脚本直接验证：

```bash
curl -s http://127.0.0.1:8787/api/health
curl -s http://127.0.0.1:8787/api/probes
curl -s http://127.0.0.1:8787/api/bootstrap
curl -s -X POST http://127.0.0.1:8787/api/resync \
  -H 'content-type: application/json' -d '{"hostId":"*","afterSeq":{}}'
```

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGENT_CONSOLE_DATA_DIR` | `<repo>/.host-data` | 数据目录（SQLite、lock、pairing.json） |
| `AGENT_CONSOLE_PORT` | `8787` | HTTP/WS 端口 |
| `AGENT_CONSOLE_HOST` | `127.0.0.1` | 监听地址（仅本地调试请勿随意改为 0.0.0.0） |
| `AGENT_CONSOLE_DB` | `<dataDir>/host.sqlite` | SQLite 文件路径 |
| `AGENT_CONSOLE_STATIC_DIR` | `<repo>/skins/debug-web/public` | debug-web 静态目录 |
| `AGENT_CONSOLE_HOST_ID` | 首次生成并持久化 | 固定 hostId |
| `AGENT_CONSOLE_NAME` | 主机名 | 显示名称 |
| `AGENT_CONSOLE_CHANNEL` | `stable` | `stable` / `beta` |
| `AGENT_CONSOLE_MAX_SESSIONS` | `5` | 活跃会话上限 |
| `AGENT_CONSOLE_APPROVAL_TTL_MS` | 8 分钟 | 审批过期时间 |
| `AGENT_CONSOLE_HEARTBEAT_MS` | 20000 | WS 心跳间隔（静默 3 个周期断开） |
| `CLAUDE_BIN` | `claude` | Claude Code CLI 可执行文件；`.mjs/.js` 用当前 node 运行 |
| `CLAUDE_DANGEROUS_MODE` | 未设置 | 设为 `1` 时追加 `--dangerously-skip-permissions`，会话标记 `dangerMode=true`、`capabilities.approval=none` |
| `AGENT_CONSOLE_PTY_CMD` | `$SHELL` | PTY 适配器内启动的命令 |

## 真机验证步骤（安装 Claude Code CLI 后）

当前云电脑未安装 `claude`，因此真机链路尚未实测；以下步骤供在已安装且**由用户本人登录** Claude Code 的机器上验证。本工程不会也不应代为登录任何 Agent 账号。

1. 自行安装 Claude Code CLI 并完成登录（用户本人在终端执行 `claude` 按官方指引完成认证），确认 `claude --version` 正常，且 `claude -p "hi" --output-format stream-json --verbose` 可产出结果。
2. 启动 Host（不设置 `CLAUDE_BIN`，默认走 PATH 中的 `claude`）：
   ```bash
   cd /data/shared/agent-console
   pnpm host
   ```
   查看日志或打开 `http://127.0.0.1:8787/` 的适配器区域：`claude` 应显示 `available v<版本>`、`fidelity=structured`、`approval=native/trinomial`。
3. 在 debug-web 新建 `claude` 会话，项目路径填一个已 `git` 可识别的本地项目目录（不存在会自动用路径 hash 兜底 projectId）；观察 `session.status` 变为 `idle`，`nativeKey` 变为 `claude:<session_id>`，`model` 来自 init 事件。
4. 发送一条纯文本消息（例如「只回复 ok」）：应看到 `message.delta` 增量、`message.final`、`usage`，随后状态回到 `idle`。
5. 发送会触发工具的请求（例如「列出当前目录文件」）：`PreToolUse` hook 会经 `claude-hook-forwarder.mjs` 回到 Host 并产生审批卡片，状态为 `waiting_approval`；分别验证：
   - 批准：工具执行，出现 `tool.requested` / `tool.result`，最终回复并回到 `idle`；
   - 拒绝：模型收到 deny 后结束本轮，不执行工具；
   - 总是允许：生成 24h 规则，相同命令下一次请求自动 `decidedOn=allow_rule` 放行；`revoke_allow` 后恢复人工审批；
   - 高危命令（如 `rm -rf`）的 `always_allow` 被拒绝（`invalid_command`）。
6. 触发写文件工具（如「在项目里创建 `demo.txt`」）：批准后应出现 `diff.updated`（由 Write/Edit 工具结果合成）。
7. 验证 `stop`（进程被 SIGTERM，会话 `done`，`session.ended.reason=stopped`）与 `resume`（携带 `--resume <native_id>` 重新附着，可继续对话），以及异常退出（`failed` 并带 stderr 摘要）。
8. 可选：`CLAUDE_DANGEROUS_MODE=1 pnpm host` 新建会话，确认 session 标记 `dangerMode=true` 且 `capabilities.approval=none`。

若真实 CLI 的 stream-json 事件结构或 hooks 配置格式与 mock 有差异，按 `docs/adapters.md` 在 `host-agent/src/adapters/claude.ts` 的解析/settings 生成处适配即可，内核与协议层无需改动。

## 云电脑检查结果（2026-12-16）

- 运行时：Node v22.23.2、pnpm 12.18.0、git、sqlite3、tmux（`/usr/bin/tmux`）可用；`node-pty@1.1.0` 原生构建成功（`pnpm approve-builds --all` 已授权 esbuild/node-pty）。
- `claude`：未安装（`command -v claude` 无结果；无 `~/.claude` 登录态）。因此使用 `host-agent/scripts/mock-claude-cli.mjs` 跑端到端测试，真机步骤见上。
- DeepSeek Harness / `dsh`：未发现 `dsh`、`deepseek`、`deepseek-harness` 命令，无 `~/.dsh` / `~/.deepseek` 目录，npm 全局包与环境变量中也没有入口；未卡住主线，已在 `docs/adapters.md` 留出通过 `AGENT_CONSOLE_PTY_CMD` 以 PTY 适配器兜底接入的说明，后续如确认其提供 stream-json/hooks 接口再按 `AgentAdapter` 新增专用适配器。

## 当前验证结果与已知限制

已验证：

- 协议契约测试 19/19 通过；host-agent 测试 32/32 通过（reducer、CommandRunner 幂等/并发/审批生命周期、SQLite 持久化与 resync 环形缓冲、LocalGateway HTTP/WS/心跳/`/favicon.ico`、PTY 分析器与 tmux/node-pty 实跑、Claude mock 端到端含 hooks 审批/拒绝/always_allow/撤销/diff/stop/resume/dangerMode；resume 断言回到 `idle`、messageId 不复用，以及 stop 中断流式消息的 interrupted 收尾）；debug-web `ui-logic` 单测 9/9 通过（流式合并/final、重复 messageId 不覆盖历史、用户消息顺序、interrupted 终态与 session.ended 收尾、高危审批按钮、节流器不清除已排定定时器）。
- `pnpm typecheck`、`pnpm build`、`pnpm check:kernel` 通过（内核 `state/executor/uplink/storage/core` 无特定 Agent 名）。
- 修复后真实启动 Host（mock CLI，数据目录 `/tmp/ac-fix-data`，端口 8799）实测通过：`/favicon.ico` 返回 204、`/ui-logic.js` 返回 200 且 `app.js` 已引入；WS 完整走通 hello → new_session init `idle` → send_message 收到 `message.final role=user`（`u_` 前缀，先于助手 final）与助手流式/最终消息 → stop → resume 后 `session.status` 为 `idle`（step=null，等待 1.2s 未回退 running）→ 再次发送得到新的 generation 助手 messageId（如 `m_s_<sid>_<generation>_1`，与 resume 前不同）→ `POST /api/resync` 返回 delta 且包含 2 条用户 final 和 2 个不重复助手 messageId → 最后 stop 到 `done`。
- 浏览器实测报告中的 7 项问题均已修复：① 流式渲染改为 50ms 节流 + 非 delta 事件立即刷新，不再每次 delta 重置定时器；② Claude 适配器 assistant messageId 加入 8 位随机 generation（`m_<sessionId>_<generation>_<turn>`），`nativeKey` 仍稳定为 `claude:<nativeSessionId>` 作为 resume 句柄，前端消息以 `messageId` 或 `messageId#seq` 防冲突键保存并按 seq 排序；③ `system/init` 及 `resume` 附着一律上报 `idle`（step=null）；④ 高危审批卡仅保留批准/拒绝并显示原因说明；⑤ `/favicon.ico` 返回 204 且首页加 data URI favicon；⑥ `done` 后 textarea 禁用并保留草稿/焦点，发送失败恢复草稿；⑦ Host 在转发用户文本前写入 `message.final role="user"`（messageId `u_...`），前端渲染 `.msg.user` 气泡。协议版本未变。
- 二次回归 P3 修复（中断流式消息收尾）：长回复流式输出中途 `stop`/`session.ended` 时，Host 在写入 `session.ended` 前自动为该会话所有未完成 streaming 消息补发 `message.final`（保留已累积内容与 role，`interrupted:true`，seq 位于 `session.ended` 之前）；reducer 与 debug-web 在 `session.ended`（以及 `session.status` done/failed）时也对仍 open 的消息做终态兜底。debug-web 标签显示 `interrupted` 而非 `streaming`，`resume` 后保持终态。协议新增可选字段 `message.final.payload.interrupted`（v1 向后兼容，已同步 schema 与文档）；PTY 适配器 messageId 改为 `pty_<sessionId>_<generation>` 避免 resume 复用。新增协议 19、host-agent 32（reducer/runner/e2e-claude 覆盖真实 mock CLI 中途 stop 与 resume）及 debug-web 9 测试。
- **界面尚未由本角色做浏览器可视化复测**：当前执行角色无 Browser；上述界面逻辑由 `ui-logic` 单测与 host-agent 端到端测试覆盖（本轮中断收尾按要求未做浏览器操作），视觉与交互需由 Main 协调 ComputerUse 或用户在浏览器中回归（`CLAUDE_BIN=/data/shared/agent-console/host-agent/scripts/mock-claude-cli.mjs pnpm host`，打开 `http://127.0.0.1:8787/`）：连续流式输出期间文本应逐步增长而非 final 才整段出现；长回复中途 stop 后 partial 消息应显示 `interrupted` 而非 `streaming`，resume 后仍保持终态；stop → resume 后历史消息仍在、新回复独立显示、状态为 `idle`；高危命令审批卡无「总是允许(24h)」按钮且有提示；stop 后 textarea 禁用；发送后出现用户气泡；Console 无 `/favicon.ico` 404。

尚未实现/后续里程碑（M2+）：

- 云端 Uplink 配对鉴权、多主机聚合、Web Push/断线重连推送；当前 `pairing.json` 仅生成展示，本地 WS 不做 token 校验（仅绑定 127.0.0.1）。
- 附件/图片上传、模型切换 UI 命令、会话归档/搜索等完整协议动作（协议模型已留字段）。
- 真实 Claude Code CLI 兼容性尚未实测（本机未安装）；PTY 模式为粗略状态推断且审批为二元 y/n，不能生成放行规则或 diff。
- 未实现 Codex 适配器（按用户要求）；仅保留通用适配器接口供后续扩展。
