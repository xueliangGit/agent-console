# Agent Console 实现报告（M0–M4）

## 1. 总体交付概览

本工程是一个 TypeScript 全栈的 AI Agent 多主机远程控制台：在个人电脑/服务器上运行 Host Agent，托管真实 Agent CLI（如 Claude Code，或 PTY 兜底）的交互会话；云端网关负责主机注册、配对鉴权、多主机聚合与消息路由；手机端通过可安装的移动端 PWA（HTTPS/WSS）查看主机/会话、流式聊天、处理审批（高危需长按确认）并控制停止/继续/新建会话；`core-sdk` 作为共享客户端核心封装状态、重连与重同步。

本次工作完成 **M0–M4 全部里程碑** 以及部署文档与实现文档：

| 里程碑 | 内容 | 状态 |
| --- | --- | --- |
| M0 | 协议 v1 模型、统一信封、bootstrap/resync、8 命令动作、审批/事件/错误码契约 | 已完成（21 契约测试） |
| M1 | Host Agent：状态 reducer、SQLite 存储、CommandRunner/审批/放行规则、Claude（hooks + stream-json）与 PTY 适配器、本地网关、debug-web | 已完成（110 测试） |
| M2 | 云端网关：Host 注册/配对鉴权、多主机聚合、命令路由与 relay、事件环/resync、memory/Redis 状态、SQLite/PostgreSQL 持久化、静态托管 PWA/SDK | 已完成（48 测试） |
| M3 | 移动端 PWA：连接/配对、主机/会话列表、流式聊天、审批卡片（高危长按）、停止/继续/新建、连接状态、适配器能力、PWA 安装、加密凭据 | 已完成（22 单测 + 静态托管冒烟） |
| M4 | `packages/core-sdk`：seq 连续性、final 覆盖 delta、乐观更新、16ms 微批、命令幂等键与重试、重连/resync、离线缓存；本地 Host 托管移动端静态与 SDK | 已完成（101 测试） |

其他交付：

- 部署资料：`.env.example`、`docker-compose.yml`、`packages/gateway/Dockerfile`、`.dockerignore`、`deploy/Caddyfile`、`deploy/nginx.conf`、`docs/deployment.md`（中文完整部署指南）。
- 文档更新：`README.md`（架构、目录、测试命令、验证结果与限制同步）、`docs/protocol.md`（补充云端/本地网关 HTTP/WS 接口、鉴权、幂等与重试约定）、本报告 `docs/implementation-report.md`。
- 根 script 增加 `pnpm gateway` / `pnpm dev:gateway`；`.gitignore` 增加 `.gateway-data/`；`host-agent` 支持 `dist/main.js` 直接作为进程入口，新增 `AGENT_CONSOLE_SDK_BUNDLE` 配置。
- 第二轮复核修复（A–L）：客户端 lastSeq 已应用游标与 `serverLastSeq` 分离；移动端流式输出时上滑查看历史不强制跟底；allowRules 在 protocol/host/gateway 持久化与 bootstrap/resync/snapshot 全链路同步，刷新后展示；`always_allow` 由 Host 固定工具/命令范围并忽略客户端 scope；网关 bootstrap/resync 统一审批上限 200；主机吊销运行时通知客户端 `host_revoked`、令牌/接口/命令过滤与仅剩吊销主机时关闭连接；Core SDK 重试语义（默认新 key、显式 `retry:true` 复用超时指纹、仅 `send_message`/`new_session` 记录指纹、审批超时不复用）；用户消息仅在适配器 `send` 成功后落 final；Host 单实例锁陈旧接管原子化；本地网关 Host 信任收敛与 local-token HTML 属性转义；Host 事件 seq 缺口返回 `seq_gap` 并按 lastSeq 重放。
- 第三轮定向复核修复（P1/P2/文档）：修复 SQLite/PostgreSQL `listApprovals([])`/`listAllowRules([])` 把空主机过滤当作全量查询导致的跨主机数据泄露（空数组返回 `[]`，非空按主机过滤），并在 `resyncForToken` 目标主机为空时直接返回安全空 delta；`host_revoked` 通过 relay 跨网关广播通知其他实例上的客户端；`always_allow` 规则固定审批所属会话、工具/命令字面完全匹配（忽略客户端 scope/sessionId，旧库正则规则不再匹配）；cloud-link `handleAck` 将 `invalid` 计入批次已处理数，`ok` 且 `accepted+deduped+invalid` 覆盖整批才删除 outbox（含无效事件丢弃日志），未完全确认的 `ok` 记录日志并保留 outbox；单实例锁恢复失败时保留 claim 副本（仅安全的 `EEXIST && !claimedAlive` 可删）；Core SDK 收到 4003 且 reason 为 `host revoked` 时保留令牌、不触发 `auth_required`/`onAuthRequired`、拒绝 pending 并离线；同步文档中的 resync 判定、bootstrap 游标、local-token 固定/随机写入与直接改库收敛语义。

## 2. 模块架构与实现要点

### 2.1 协议包 `packages/protocol`（`@agent-console/protocol`）

- `src/models.ts`：Host/Session/Event/Command/Approval/AllowRule/Capabilities/通知等 zod 模型；会话七状态迁移（starting/idle/running/waiting_approval/waiting_input/done/failed）与 Host online/offline；错误码全集；审批 TTL 默认 8 分钟、always_allow 24 小时、事件环 200 条等常量。
- `src/messages.ts`：统一信封 `{v:1,type,id,ts,payload}`，支持 `hello/hello.ok/event/command/ack/ping/pong/error/snapshot`；版本不符返回 `protocol_mismatch` 不静默降级；补充 `message.final.payload.interrupted`（流式消息被 stop/退出中断的终态标记）；`snapshot` 消息用于 Host 向网关上报主机与审批快照（含 allowRules）；`BootstrapSnapshotSchema`/`ResyncResponseSchema`/`SnapshotPayloadSchema` 均包含 allowRules；错误码新增 `seq_gap`。
- `src/identity.ts`：`sessionId`（`s_` + base32）、用户 `messageId`（`u_`）、projectId（git remote 归一化 sha256，失败回退路径）、路径归一化与标题生成。
- 契约测试 21 个，覆盖模型默认值、状态迁移、全部 Event/Command/信封往返、非法输入拒绝、bootstrap/resync 与标识函数、Approval questions/answers、AskUserQuestion 选项 schema 与 approve answers 命令。

### 2.2 Host Agent `host-agent`（`@agent-console/host-agent`）

- `src/core.ts` + `src/state/reducer.ts`：Signal→Event 映射，统一 reducer 从事件唯一推导会话状态、消息流（delta 累积、final 按 messageId 覆盖同一 ID 的当前消息、同 ID 不保留历史——协议要求适配器不复用 messageId；`session.ended` 时对未完成流式消息补发 interrupted 收尾）、工具调用、diff、审批、allow 规则、seq 缺口/重复检测；非法状态迁移记录 warning 不崩溃。
- `src/state/session-store.ts` + `src/storage/db.ts`：内存投影 + 每会话 200 事件环形缓冲 + SQLite（`node:sqlite` WAL）持久化；`bootstrapSnapshot` 与 `resync`（delta / needSnapshot，本地 SQLite 载入最近 200 条事件形成环）均返回 allowRules（来自持久化放行规则）；订阅推送会话更新与事件。
- `src/executor/command-runner.ts`：8 个命令动作（send_message/approve/reject/always_allow/stop/new_session/resume/revoke_allow），`idempotencyKey` 去重缓存最近 100 条并持久化到 SQLite `command_idempotency` 表（重启后仍可命中并返回既有 ack），`inFlight` Promise 合并并发同 key 请求；同项目+Agent 单活跃会话、最大并发、能力/状态校验、审批 revision 冲突、stop expectedStatus 校验；用户消息仅在适配器 `send` 成功后写入 `message.final role=user`（`u_` messageId）并更新标题/元信息，发送失败不残留用户消息并记录 `message.rejected`。
- `src/executor/approval-manager.ts` + `risk.ts`：审批 TTL、revision 递增与冲突、24h allow 规则、撤销；`always_allow` 由 Host 固定为审批所属会话（`sessionId = approval.sessionId`）、工具与命令字面完全匹配（`commandPattern === approval.command`，不按正则/通配解释，旧非字面量规则不再匹配），忽略客户端传入的 scope/sessionId 等字段；本地风险分级（low/medium/high），高危拒绝 `always_allow`；会话结束/停止时为未完成流式消息补发 `interrupted` 终态。
- `src/adapters/`：`AgentAdapter` 接口、注册表（fallback 最后）、Claude Code CLI 适配器（stream-json 解析 + PreToolUse hooks 审批桥 + Write/Edit diff 合成 + `--resume` + generation 化 messageId + `CLAUDE_DANGEROUS_MODE` 降级）、PTY 兜底（node-pty/tmux + 文本输出分析 + 二元审批能力声明）；`register-defaults.ts` 是唯一出现具体适配器名的地方；内核目录受 `scripts/check-kernel-purity.mjs` 约束，不出现具体 Agent 名。PTY 的 `waiting_approval`/`waiting_input`/`idle`/`running` 仅由 `analyzePtyLine` 基于文本输出推断，不会创建正式 Approval 记录，也不支持审批命令、放行规则或 diff；`capabilities.approval="pty"`、`approvalShape="binomial"` 仅是 UI 能力声明。
- `src/uplink/local-gateway.ts`：本地 HTTP `/api/health`、`/api/probes`、`/api/bootstrap`、`/api/resync`、`/sdk/core-sdk.js`、静态文件与 SPA 回退（防目录穿越）、`/ws` 客户端握手/命令/事件/session.update/心跳与静默断开；`/api/probes` 返回适配器 `{id,displayName,capabilities,probe,discovered}` 供移动端展示能力（不硬编码名称）；`sdkBundlePath` 可配置（默认 `packages/core-sdk/dist/browser/core-sdk.js`），未构建返回 404 文案。本地鉴权：使用 `AGENT_CONSOLE_LOCAL_TOKEN` 或每次启动随机生成 token；无论固定或随机，启动时都会把当前 token 写入 `<dataDir>/local-token`（mode 0600），固定值不自动轮换，随机值每次重启变化；HTML 页面注入同值 `<meta name="agent-console-local-token">`（属性值转义 `& " ' < >`），`/api/probes`、`/api/bootstrap`、`/api/resync`、`/ws` 校验 Bearer/`x-agent-console-token`/`?token=`，`/api/health` 与静态资源无需 token；所有请求校验 Host 头与 Origin：Host 头仅信任 `localhost`/`127.0.0.1`/`::1`/绑定地址（忽略 `0.0.0.0`/`::`）与 `AGENT_CONSOLE_ALLOWED_ORIGINS` 主机名（不再信任任意 IP），Origin 允许同源或 allowed origins，不满足 403；CORS 仅对可信 Origin 生效。
- `src/uplink/cloud-link.ts`（M3 新增）：Host 主动出站链路：`POST /api/host/register`（带 `x-enroll-secret`）换取 hostToken，mode 0600 保存到 `cloud-credentials.json`；WSS `/ws` hello（role=host, token, lastSeq, resume）；Host 事件 200ms 合批发送、等待网关 ack、断线未确认事件回退重发；`handleAck` 解析 `accepted`/`deduped`/`invalid`，仅当 `ok` 且 `accepted + deduped + invalid >= batch.length` 时删除 outbox（`invalid > 0` 记录“网关拒绝了 N 个无效事件，已丢弃该批 outbox”日志，`ok` 但未覆盖整批记录日志并保留 outbox 等待重发），收到 `seq_gap` 时删除该批并按 `error.details.gaps` 的 `lastSeq` 调用本地 `replayEvents` 重放（网关已先广播该批已接受事件，重放按会话 seq 去重；本地环无法覆盖时保留降级日志），其他非 ok 保留 outbox 以便重连重发；快照节流上报（host + approvals + allowRules）；每 10 秒及 hello 后主动上传 `pairing.json` 当前 6 位配对码（配对码仅在文件缺失/过期/hostId 变化时按需重新生成，不自动定时轮换）；心跳 ping/pong（默认 20s ±5s jitter，3 个周期静默超时）、指数退避重连（1s→60s 带抖动）、401 时强制重新注册、`host_revoked` 设置 revoked 标志后停止重连/心跳/上报并进入 `auth_error`；收到 `hello.ok.replay` 时调用本地 `getEvents(sessionId, afterSeq)` 补发，若本地事件环无法覆盖网关缺口则记录含“无法覆盖网关缺口…降级”的日志并等待后续快照/resync。
- `src/config.ts` / `main.ts`：单实例锁（host.lock.json 防重复启动；陈旧锁通过 rename 为唯一 claim 文件后校验内容/进程存活并原子恢复并发新锁，避免误删新锁；`linkSync` 恢复失败时记录日志并保留 claim 副本，仅安全的 `EEXIST && !claimedAlive` 才解除 claim，避免删除活跃锁副本；release 校验 pid/startedAt/hostId）、`pairing.json`（0600，5 分钟有效，按需生成不自动轮换）、hostId 持久化、适配器启动探测/日志；新增 `AGENT_CONSOLE_SDK_BUNDLE`、`AGENT_CONSOLE_LOCAL_TOKEN`、`AGENT_CONSOLE_ALLOWED_ORIGINS`、`AGENT_CONSOLE_CHANNEL`（stable|beta）、`AGENT_CONSOLE_HEARTBEAT_MS`、`AGENT_CONSOLE_DB`（默认 `<dataDir>/host.sqlite`）等配置；透传 `sdkBundlePath`；`dist/main.js` 可直接启动（支持 `pnpm build` 后由 systemd/LaunchAgent 以 Node 直接运行）。
- 测试 110 个：reducer 7、CommandRunner/审批 18（含 initialPrompt/send_message 投递失败不落用户消息、外部终端/本机只读会话 send_message 清晰拒绝、allow 规则按审批会话作用域且字面匹配/不解释旧正则）、SessionStore 2、LocalGateway 11（含移动端静态壳/SDK/探针/SPA 回退/防穿越、本地 token 鉴权、Host/Origin 严格校验与 token 属性转义、外部会话 overlay 合并/分页/CLI 过滤与 statusCounts 汇总一致）、PTY 4（含转义/控制字符清理）、mock CLI 端到端 11（含 thinking 忽略、delayed init 不提前 idle、stop 去重与 interrupted 收尾、AskUserQuestion PreToolUse updatedInput 答案往返与拒绝）、单实例锁 6（含并发恢复与 link 失败保留 claim 副本）、cloud-link 1（ack 未完全确认保留 outbox / invalid 丢弃 / 全覆盖删除）、local-sessions 14（8 个 CLI 只读扫描、8 个 CLI 的 statusCounts 汇总与分页一致）、ask-user-question 4（归一化/摘要/答案校验、禁止 always_allow 与畸形降级）、adapters-extended 15（覆盖 cbc/qodercli/agy/dsh/opencode/codex/gemini、流式 ID 对齐、参数与事件兼容、raw 诊断日志）、external-hooks 17（发现文件/token 0600、鉴权与 Origin 校验、PermissionRequest/PreToolUse 登记聚合、AskUserQuestion updatedInput 输出、允许/拒绝/always_allow、TTL 过期回落、overlays 合并，外部 forwarder 不可达/超时无输出、端到端决定、Ask updatedInput、settings 安装/合并/幂等/卸载与保留已有字段/权限/无效 JSON 不改写）。

### 2.3 云端网关 `packages/gateway`（`@agent-console/gateway`）

- `src/gateway.ts`：HTTP 服务 + WS（`/ws` 升级）+ 静态托管：
  - 鉴权：Host 注册（可选 `GATEWAY_ENROLL_SECRET` 常量时间比较，签发 `ac_host_` token，保存哈希）；配对码校验（6 位数字、一次性消费、TTL 5 分钟上限、同码冲突 409）；`POST /api/pair` 顺序为：IP 限流 → 校验参数 → peek 配对码 → 查询持久化 host（不存在 404 / 已吊销 403 `host_revoked`）→ 一次性消费配对码（无效/过期 401）→ 创建或合并已有 `hostIds` 的客户端令牌；客户端 Bearer token（`ac_cli_`，默认 TTL 2 小时，哈希存储）；`/api/auth/revoke` 删除令牌并立即断开同令牌 WS 连接；`GATEWAY_ADMIN_TOKEN` 启用 `POST /api/hosts/:hostId/revoke`（缺/错凭证 401、未配置 403 `invalid_command`、主机不存在 404、成功 200 `{ok,hostId,revokedAt}`），运行时立即生效无需重启：吊销持久化 `hosts.revoked_at`、关闭 host 连接（4003）并发送 `host_revoked`，host cloud-link 收到 `host_revoked` 后停止重试并进入 `auth_error`；向持有该主机的客户端连接发送 `host_revoked`（details 含 hostId），若令牌已无剩余 active 主机则关闭连接 4003，否则保留连接继续使用其他主机；同时通过 relay 广播 `host_revoked`，其他网关实例收到后向本地持有该主机的客户端发送通知并按需关闭；`/api/me`、`/api/hosts`、bootstrap/resync 与命令路由过滤已吊销主机，新配对返回 403 `host_revoked`；绕过 API 直接更新数据库 `hosts.revoked_at` 也无需重启：网关在 Host 消息与心跳 tick 检查 `revokedAt`，最迟一个心跳周期内断开该 Host 并广播/通知，主机已离线时客户端在后续 API/命令/重连时按持久化状态过滤收敛；连接级限流（配对 10 次/分钟/IP，可配 `GATEWAY_TRUST_PROXY=1` 取真实 IP；命令 120 次/分钟/客户端）。
  - 协议：Host/Client hello 鉴权与 5s 超时；心跳默认 20s（`HEARTBEAT_INTERVAL_MS`/`HEARTBEAT_JITTER_MS=5000`，hello.ok 下发 `heartbeatIntervalMs`/`heartbeatJitterMs`），网关周期 ping 并对静默超过 3 个周期的连接 terminate；Host 事件按会话严格 seq 连续性 append：状态存储 `appendEvent` 返回 `appended | duplicate | gap`（修复 lastSeq=0 跳号被接受），duplicate 计入 deduped，真实 gap 不再当作 dedupe，仍接受并广播已接受事件但 ack 返回 `ok:false`、`error.code:"seq_gap"`、`details:{gaps:[{sessionId,expectedSeq,gotSeq,lastSeq}]}` 与 `result:{accepted,deduped,invalid?,gaps}`，成功 ack 返回 `result:{accepted,deduped,invalid?}`（仍先广播已接受事件并通过 relay 转发）；事件环保留（默认 200 条/10 分钟 TTL）；Host 快照（host/approvals/allowRules）与审批同步（主机快照缺失的 pending 审批标记 `superseded`、revision 递增，更新 snapshot 含 allowRules）；客户端命令下发到目标 Host、pending 超时与错误 ack、按 cmdId 防重入、结果路由回发起客户端；主机离线扫描与 `host_offline`、`host_revoked` 处理。
  - 同步：`GET /api/bootstrap` 聚合令牌可访问（过滤已吊销）主机、会话、审批、allowRules（持久化 + 各主机快照/状态按 ruleId 去重）、lastSeq（`Math.max(base.lastSeq, ring.lastSeq)`）、push("none") 等；审批上限统一由 `limitApprovals` 处理为最多 200 条（pending 优先，resolved 保留最近）；`POST /api/resync` 对每会话取 `after = afterSeq[sid] ?? 0`、`seq = max(base.lastSeq, ring.lastSeq)`，若 `after > seq` 或 `seq > after && (ring.earliestSeq === null || ring.earliestSeq > after + 1)` 则 `needSnapshot` 并累计 `omittedCount += max(0, seq - after - ring.events.length)`（`after === seq` 返回空 delta 不触发 needSnapshot），否则返回去重排序后的 delta events；若令牌当前没有未吊销主机（如 `hostId:"*"` 且全部已吊销）直接返回空 delta（不查询、不泄露其他主机）；needSnapshot 同样返回 sessions/approvals（经 `limitApprovals`）/allowRules；`GET /api/me`、`/api/hosts`；`/healthz` 返回运行指标（stateBackend/persistentBackend/hostsConnected/clientsConnected 等）。事件环仅用于短期 delta resync（memory 重启即丢，Redis 持久但受 TTL 限制），不提供持久事件历史与分页。`hello` 时若 Host 上报的 `lastSeq` 高于网关事件环 `lastSeq`，`hello.ok` 返回 `resume:false` 与 `replay:{sessionId: ring.lastSeq}`，Host 尝试用本地 SQLite/环补发；无法覆盖时降级等待后续快照/resync。
  - 持久化周期写入（`GATEWAY_PERIODIC_PERSIST_MS`）hosts/sessions/approvals，allowRules 随快照/审批落盘至 allow_rules；审计日志记录注册、配对（成功/无效码/限流/吊销）、吊销令牌、主机吊销、连接错误等。`listApprovals`/`listAllowRules` 支持 hostIds 过滤，空数组返回空结果（避免被误当全量查询）；审计限制：`appendAudit` 失败只 `console.error` 不阻断协议处理；memory 后端最多 5000 条；SQLite/PostgreSQL 为普通追加表，无 append-only/防篡改保护，无独立对外查询 API（仅内部 `PersistentStore.listAudit`）。
  - 多实例 relay：启用时通过状态存储 pub/sub（Redis 频道）转发跨网关命令/事件/快照/主机状态与主机吊销通知（`host_revoked`），单网关也保持兼容；relay 失败不阻断本地处理，跨实例通知最终由后续 API/命令/心跳/重连收敛。
  - 静态托管：移动端 PWA（`GATEWAY_STATIC_DIR` 默认 `skins/mobile-web/public`）、`/sdk/core-sdk.js`（`GATEWAY_SDK_BUNDLE` 默认 core-sdk 浏览器包，no-cache）、SPA 回退、防路径穿越、MIME、缓存头、CORS、`/favicon.ico` 204。
- `src/storage/`：`GatewayStateStore`（配对码/令牌/在线/限流/快照/审批/事件环/relay pub-sub，事件 append 返回 `appended|duplicate|gap` 并保存 approved allowRules）实现 Memory 与 Redis（`memory-state.ts`/`redis-state.ts`，Redis Lua 脚本同步返回 duplicate/gap/appended）；`PersistentStore`（host/session/approval/allow_rules/audit）实现 Memory、SQLite（`node:sqlite`）、PostgreSQL（`pg` 连接池，`init()` 自动执行幂等 PG schema）；SQLite/PG 的 `listApprovals`/`listAllowRules` 严格区分 `undefined`（全量）与 `[]`（返回空结果）并支持按 host 过滤；`schema.ts`/`migrations/001_init.sql` 定义表结构（含 allow_rules 持久化）。
- `src/config.ts`：环境变量解析与默认值（端口、存储后端、`GATEWAY_ADMIN_TOKEN`、TTL、`GATEWAY_SESSION_TTL_MS`、限流、心跳、relay、trustProxy、静态与 SDK 路径）；仅当 `GATEWAY_STATE=redis` 才连接 `REDIS_URL`，`memory` 时忽略 `REDIS_URL`；`src/main.ts`：启动日志、SIGINT/SIGTERM 优雅停止。
- 部署：`packages/gateway/Dockerfile` 多阶段构建协议/core-sdk/gateway 并内置静态 PWA 与 SDK；根目录 `docker-compose.yml` 组合 gateway + redis + postgres + caddy（健康检查、卷、内部网络），`deploy/Caddyfile` 自动 TLS/WS，`deploy/nginx.conf` 备选。
- 测试 48 个：auth-storage 17（auth helpers/内存状态存储、SQLite 持久化与 PG schema 形状（含 allow_rules）、allowRules 持久化与空主机过滤/append 枚举等）、网关 HTTP/WS/鉴权/限流/审批/命令路由/本地鉴权配套/管理员吊销通知与多实例 relay 广播/空主机 resync 返空 delta 防泄露等 24、网关 + 真实 HostCloudLink 集成 7（出站注册/配对/bootstrap/命令/事件/审批、网关重启后重连/事件补发/凭证失效重新注册、管理员吊销后停止重连并进入 auth_error、无法覆盖网关缺口时的降级日志、连接中篡改网关状态制造 seq_gap 后 Host 按 lastSeq 重放补齐归档等）。

### 2.4 Core SDK `packages/core-sdk`（`@agent-console/core-sdk`）

- `src/core.ts`（Core 状态机与动作）+ `src/derived.ts` + `src/types.ts` + `src/index.ts`：
  - 连接：`connect()` 本地/云端模式（云端 hello 带 bearer token，本地自动从 HTML meta 读取本地 token 并在握手/请求携带）；WebSocket 消息解析（支持文本与 ArrayBuffer）、hello 超时、心跳 ping/pong 超时、断线指数退避重连、`reconnect()`/`resume()`/`disconnect()`/`dispose()`；`setCredentials()` 用于刷新客户端令牌与 `tokenExpiresAt`；`auth_expired`/其他 4003（令牌失效/过期/鉴权失败等）标记 `auth_required` 并回调 `onAuthRequired`，清理 token；但收到 4003 且 close reason 为 `host revoked` 时不清 token、不触发 `auth_required`/`onAuthRequired`，保留既有或设置 `host_revoked` 的 `lastError`（含 details），以 `host_revoked` 拒绝 pending 命令并进入 offline；协议不匹配离线停止。
  - 同步：bootstrap 快照（按 revision 合并审批、保留本地乐观状态、allowRules 全量权威替换）、`resync()` 基于各会话本地 `lastSeq` 请求 delta/needSnapshot，处理乱序缓冲、缺口标记 `gapAfterSnapshot`、seq 连续性；`lastSeq` 仅由实际应用事件推进，bootstrap 不推进已应用游标，另存 `serverLastSeq` 表示服务器最新；`snapshot` WS 消息按 ruleId 合并 allowRules、resync needSnapshot 时替换；`session.update` ack 与 `host.status` 事件。
  - 事件投影：message delta/final 合并与 interrupted 收尾、session.ended 状态推导、工具/diff/subagent/rejected/allow.list 投影。同 messageId 的未完成流式消息会被 final 替换；已存在 final 后到达的 delta 被忽略；同 messageId 出现新的 final 时以 `messageId#seq` 作为 key 保留历史；用户消息 final 优先按 `clientMessageId` 匹配并替换乐观消息（否则按内容匹配，内容不同仍替换单条）；`finalizeOpenMessages` 在会话结束/停止/快照失效时把未完成消息标记 `final+interrupted`。
  - 动作：`sendMessage()`（乐观用户消息、ack 确认/拒绝回滚、超时回滚、支持 clientMessageId/attachments/`retry?: boolean`、本地校验）、`approve()/reject()/alwaysAllow()`（乐观 revision、expectedRevision、冲突时采纳权威审批、高危本地拒绝 alwaysAllow、过期/已处理本地拒绝）、`stop()`（可停止状态才带 expectedStatus）、`resumeSession()`、`newSession()`（校验并应用 ack 返回 session，支持 `retry?: boolean`）、`revokeAllow(ruleId, sessionId?)`（校验规则存在且能定位 hostId，发送 `revoke_allow` 并等待 allow.list 更新）、`canSendMessage/canApprove/canAlwaysAllow` 派生权限。
  - 命令重试：pending 命令保留稳定 `idempotencyKey`，重连自动重发时生成新 `cmdId` 与新信封 id；`commandTimeoutMs` 默认 15s（`connectApproval` 等支持选项）。超时后仅对 `send_message`/`new_session` 把 action/host/session/args 指纹（排除 clientMessageId）写入 `retryFingerprints`，保留 120s（`COMMAND_RETRY_TTL_MS`），进入时及超时处理中清理过期指纹；用户默认再次发送同参数消息/新建会话会生成新的 `idempotencyKey` 与 `clientMessageId`，仅显式 `retry:true` 时复用超时指纹的原 `idempotencyKey`；成功或非超时失败清理指纹，审批决定超时后也生成新 key；ack 可按 refId、cmdId 或 idempotencyKey 关联。
  - 批处理：状态变更 16ms 微批合并通知，监听器异常隔离。
  - 缓存：`cache` 适配器（restore/flush/clear，过滤乐观消息/审批），恢复后重连 resync 使用缓存游标；防抖保存、失败吞掉、释放定时器。
- `src/url.ts` + `src/pair.ts`：`normalizeBaseUrl`（补协议、去 `/ws` 与尾斜杠）、`pairDevice`（POST `/api/pair`，可带旧令牌轮换，错误转换为 `CoreActionError`）。
- 构建：`scripts/build.mjs` 用 esbuild 输出浏览器 IIFE `dist/browser/core-sdk.js`（全局 `CoreSDK`，target es2020/safari15，带 sourcemap），供网关与本地 Host 直接托管。
- 测试 101 个（7 文件）：连接/鉴权 20（含 4003 `host revoked` 保留 token 与跳过 auth_required）、事件与批处理 23、动作/乐观更新 17、审批 13（含 approve 透传 answers 与 AskUserQuestion 禁止 always_allow）、重连/命令重试/心跳 9、缓存 5、工具函数 14（含 Ask canAlwaysAllow=false、外部终端/只读 canSend=false）。

### 2.5 移动端 PWA `skins/mobile-web`

- `public/ui-logic.js`：纯函数 UI 逻辑层，便于单元测试与复用：HTML 转义、状态/审批状态/风险/角色/步骤/消息状态中文标签、AskUserQuestion `normalizeAskQuestions`/`parseAskUserQuestion`/`resolveAskAnswer`/`buildAskUserAnswers`/`mobileAskQuestionsHtml`（问题/选项/多选/其他自由文本/畸形 JSON 降级）、会话优先级与排序（等待审批/等待输入优先，失败其次，运行/空闲/完成/归档靠后，存在 pending 审批直接提升到最前）、审批排序（high→medium→low 再时间）、主机列表构建与合并、连接状态信息、审批按钮生成（高危仅批准长按 + 拒绝；低/中风险批准/拒绝/总是允许；过期/已处理禁用）、审批卡片与高危全屏弹窗 HTML（内层 `role="dialog" aria-modal="true"`）、长按状态机 `createLongPressMachine`（默认 1500ms，start/update/cancel 进度与完成回调）、允许规则状态与渲染 `allowRuleStatus`/`allowRulesHtml`（active 优先、显示 tool/commandPattern/到期倒计时或已撤销/已过期、仅 active 提供撤销按钮、支持会话作用域与全局 view）、流式消息跟底逻辑 `messageClassName`/`isNearMessagesBottom`/`createFollowBottomController`（新消息时仅在接近底部或用户未上滑时自动滚底，上滑查看历史保持位置）、能力标签与摘要（从 capabilities/probes 推导，固定映射中文说明）、会话动作可用性、消息渲染（流式光标、interrupted、optimistic、`data-status`）、时间/短路径、主机状态、会话卡片（优先级、待办/未读徽标、标签、阻塞/危险/缺口、能力 chips、时间与模型）。
- `public/credential-store.js`：IndexedDB（`agent-console-mobile`）三 store（`keys`/`credentials`/`cache`）；WebCrypto AES-GCM 256 加密云端凭据，加密密钥为非导出 `CryptoKey` 存于 `keys`，随机 12 字节 IV；按归一化 baseUrl 存取/清除；`createCacheAdapter` 实现 core-sdk 缓存适配器；`localStorage` 仅保存非敏感设置（mode、cloudUrl、localUrl、clientName、clientId），不保存 token；`secureStorageAvailable()` 检测安全上下文与能力。
- `public/app.js`：应用控制器：
  - 启动：加载设置、生成 clientId、预填云端/本机地址（本地/回环默认本机模式）、读取 HTML meta 中的本地 token、注册 `/sw.js`（安全上下文）、core-sdk 缺失时明确提示 `pnpm build`、自动恢复加密云端凭据或上次本地模式，否则展示连接页。
  - 配对/连接：`pairDevice` 配对、加密保存凭据（失败退化为内存并提示）、启动 core（缓存恢复后根据凭据调用 `setCredentials` 写入 token 与 `tokenExpiresAt`，再 connect，避免被缓存 me 覆盖新过期时间）；本机模式加载 `/api/probes` 保存适配器能力；所有连接切换用 `connectionSeq` 防竞态，旧 core 先 flush cache、关闭弹窗/长按、dispose；连接表单输入变化时清除旧的连接错误提示。
  - 连接状态与安全：顶部状态胶囊 + 弹窗（状态、模式、地址、主机数、push、同步状态、令牌过期倒计时、lastError、立即重连、手动 resync、云端模式「解除配对并退出」/本机模式「断开连接」、全部允许规则与撤销）；离线/错误横幅（缓存/离线/重连中/错误提示与重试/关闭）；`auth_expired` 清除本地加密凭据并回连接页提示重新配对；`visibilitychange` 后台 ≥5 分钟自动锁定清除云端凭据，<5 分钟调用 `core.resume()` 重连/重同步。
  - 列表页：主机 tab（按需用户优先、在线优先、名称排序）、待办计数、新建会话按钮（需在线且有主机）、会话卡片与待办徽标。
  - 会话页：固定 100dvh 壳（`html/body/.app` 锁定高度、`overflow:hidden`、禁用回弹），顶部栏/告警/审批/规则/输入框固定，仅消息区 `flex:1;min-height:0` 滚动；增量 `syncMessages` 更新消息 DOM，配合跟底控制器（touch/wheel/scroll 监听）在接近底部时自动滚底，流式输出期间用户上滑查看历史时保持位置；标题/元信息/能力标签、停止/继续、告警（dangerMode/阻塞/缺口/主机离线/重连/离线/连接中/会话结束/被拒消息/待处理命令/`push none` 说明）、待审批区（排序与卡片）、消息流、diff/subagents 扩展信息、当前会话允许规则与撤销按钮（规则来自 bootstrap/resync/snapshot/allow.list，刷新后仍展示）、输入框（20000 字计数、自动增高、Ctrl/Cmd+Enter、发送乐观清空失败恢复、待处理提示）。
  - 审批：低/中风险按钮即点即发，校验在线/主机在线/pending/未过期/UI revision 与审批 revision 一致/`canApprove`/`canAlwaysAllow`；高危按钮打开全屏红色确认页 `role="dialog" aria-modal="true"`（不因点击遮罩关闭），命令原文换行完整展示，`bindHoldButton` 使用 long-press 状态机 + rAF 写入 `--hold-progress` 环形动画，pointerup/pointercancel/leave/lostpointercapture/键盘松开都会取消，完成后再次校验连接/主机/过期/revision 才调用 `core.approve`；modal 仅在同审批同 revision 时保持，不重绘打断长按，revision 变化强制提示重新核对，过期/已处理自动关闭。
  - 允许规则：会话页展示当前会话与全局规则，连接详情弹窗展示全部规则（含所属会话）；active 规则显示到期倒计时并可点击撤销，调用 `core.revokeAllow(ruleId, sessionId)`，有 `revokeBusy` 防重入，成功后 toast 并刷新 allow.list，已撤销/已过期规则仅展示不可撤销。
  - 新建会话：主机选择、适配器输入 + datalist 来自本地 probes 或现有会话 agent 值（不硬编码 Agent 名称）、能力 chips 展示已启用/未启用项、项目路径与可选首条消息、提交后跳转到新会话；草稿跨重绘保留。
  - 定时器：每秒更新过期倒计时、发现新过期 pending 审批触发刷新、无效高危 modal 关闭。
  - 全部动态文本经 `escapeHtml`/属性转义；事件统一委托；保留核心 d.ts 之外的浏览器兼容写法（无构建步骤，原生 ES module）。
- `public/index.html`、`public/styles.css`：移动优先深色界面、安全区适配、固定 100dvh 布局（html/body/.app 锁高、`overscroll-behavior:none`、各区域 max-height 内部滚动、消息区唯一滚动容器）、主机横向滚动 tab、优先级边框、审批卡片与全屏红色高危 modal（高对比红底、命令块自动换行防横向溢出）、长按光环按钮（`touch-action:none`、pointer capture）、流式光标闪烁、消息气泡 pre-wrap 换行、输入框 16px 防缩放、桌面最大宽度 720px、Toast、modal 卡片。
- PWA：`public/manifest.webmanifest`（standalone、竖屏、主题色、192/512 图标，512 maskable）、`public/icons/icon-192.png`/`icon-512.png`、`public/sw.js`（缓存外壳 `agent-console-shell-v1`，安装 skipWaiting、激活清理旧缓存 + clients.claim；不缓存 `/api/`、`/ws`、`/healthz`；`/sdk/` 网络优先回退缓存；导航网络优先回退 index；其余同源静态 cache-first）。
- 测试 24 个（`test/ui-logic.test.mjs`，node:test）：转义、会话优先级/排序/待办优先、主机列表、连接信息、审批风险/过期/倒计时、按钮组合（高危/低中/过期/状态）、审批卡片与高危 modal HTML 转义与 aria-modal、长按状态机（进度、取消、完成、边界）、允许规则状态/倒计时/撤销按钮渲染、流式消息跟底控制器（接近底部跟随、上滑保持、恢复底部）、能力标签/摘要/chips、会话动作、短路径、消息/会话卡片渲染、审批状态标签、固定 100dvh 布局与全屏红色高危 CSS/HTML 静态检查、AskUserQuestion 选项/多选/其他/畸形降级与 `core.approve` answers 提交接线、app.js 接线（本地 token/meta、setCredentials tokenExpiresAt、连接错误清理、撤销规则、滚动保持与跟底控制）。`pnpm --filter @agent-console/mobile-web test` 同时进行 `node --check` 语法检查。

### 2.6 调试台 `skins/debug-web`

保持 M1 的调试台功能（流式 50ms 节流渲染、用户消息气泡、草稿/焦点保留、高危审批保护、规则撤销、resume messageId 不复用、interrupted 终态等），34 个 `ui-logic`/静态接线单测通过；作为 Host 默认静态目录，不影响移动端 PWA。新建会话项目路径默认留空并带 placeholder、校验必填并记住上次成功使用的本机路径；会话 `session.ended` 的 reason/exitCode/summary 在详情与消息流展示；failed 且无 `nativeKey` 的会话禁用 resume 并提示「该会话没有 nativeKey（启动即失败），请修正后新建会话」。

- **AskUserQuestion 全链路**：debug-web 与移动端均解析 `AskUserQuestion` 的 `questions`（`question`/`header`/`options[].label/description`/`multiSelect`），渲染真实选项 UI 而非原始 JSON，支持单选、多选（labels 以 `", "` 连接）与「其他」自由文本，畸形 JSON 安全降级；批准时提交 `answers: Record<questionText,string>`，不支持「总是允许」。Host 审批管理器保存 questions/answers、强制 low 风险并跳过 allow rule；Claude PreToolUse hook 输出 `{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"allow",updatedInput}}`，外部终端 PermissionRequest 输出 `{hookSpecificOutput:{hookEventName:"PermissionRequest",decision:{behavior:"allow",updatedInput}}}`，`updatedInput` 保留原 `questions` 并附带 `answers`，拒绝路径与超时回落保持不变。最近审批记录清洗 raw JSON 为可读问题/选项与答案并展示拒绝原因。
- **默认中控台总览**：页面顶部 `中控台 | 单会话` 两个 Tab，默认进入中控台；汇总卡片展示总会话数、运行中、等待审批（高亮）、空闲、失败/异常、残留及 CLI/外部终端分布；合并 Host 会话、`/api/local-sessions` 本机发现（只读元数据）与外部终端 hook 会话并按待审批→运行中→最近活动排序；卡片展示 CLI 徽标、来源、标题、cwd、状态、进度、最后活动与待审批数量，支持直接审批与 AskUserQuestion 选项回答；点击 Host 条目进入会话、本机发现条目可导入/续聊、外部终端条目进入详情。支持状态/CLI/标题+cwd 搜索筛选、自动刷新不打断输入、手动刷新；本机会话千条规模使用服务端 `statusCounts` 保证汇总准确，每次按 50/100 分页加载更多。原有单会话视图与全部入口保留。
- **外部终端只读发送态**：外部终端会话详情禁用并隐藏发送输入与蓝色「发送 send_message」按钮，显示明确原因「外部终端会话不在控制台托管，不能发消息，仅转发审批」；本机发现只读会话提示先导入/续聊；`send_message` 服务端同样返回清晰 `invalid_command` 错误，Host 会话可正常发送不受影响。

## 3. 部署与运维交付

- `docs/deployment.md`：包含架构图与组件清单；2C4G 单机 Docker Compose（gateway+redis+postgres+caddy 自动 TLS）与裸机 Node（systemd + SQLite/memory）；域名/TLS（Caddy 自动证书、Nginx 示例）；`.env.example` 全变量说明（含 `GATEWAY_ADMIN_TOKEN`、`GATEWAY_SESSION_TTL_MS`、`AGENT_CONSOLE_LOCAL_TOKEN`/`ALLOWED_ORIGINS`/`CHANNEL`/`HEARTBEAT_MS`/`DB`）；SQLite 自动初始化、PostgreSQL 自动执行 schema/手动 `001_init.sql`、Redis 说明与 `GATEWAY_STATE=memory` 忽略 `REDIS_URL` 的说明；Host Agent 安装/配置/配对及 Linux systemd --user、macOS LaunchAgent、Windows WSL2 自启动；手机 HTTPS + PWA 安装步骤与安全说明（仅出站、无公网入站端口、本地 token 文件 `<dataDir>/local-token` mode 0600（固定/随机启动均写入当前 token，固定值不自动轮换、随机值重启变化，页面 meta 注入同值）、Host 信任收敛与 HTTPS 反代需配 allowed origins、密钥存储 0600/WebCrypto+IndexedDB、断线/自动锁/断开开关、管理员 host 吊销即时生效、跨实例 relay 广播与直接改库收敛语义、配对码不自动轮换说明、审批保护与允许规则管理（always_allow 固定审批会话且工具/命令字面匹配）、陈旧锁自动接管）；2–3 台 4C8G 网关扩容（共享 Redis + PostgreSQL + relay + LB）；备份/日志/监控（含审计限制）；升级/回滚；常见故障排查表。
- 部署模板文件：`.env.example`、`docker-compose.yml`、`packages/gateway/Dockerfile`、`.dockerignore`、`deploy/Caddyfile`、`deploy/nginx.conf`。

## 4. 测试覆盖与验证结果

在仓库根目录执行并通过：

```bash
pnpm typecheck       # 全部 7 个 workspace 包通过（tsc --noEmit 或 node --check）
pnpm test            # 355 用例全部通过（含桌面端 17 个 node:test；另有桌面 Rust 48 个单元测试）
pnpm build           # protocol / host-agent / gateway / core-sdk（含浏览器 IIFE）构建通过
pnpm check:kernel    # 内核 state/executor/uplink/storage/core 无特定 Agent 名称
```

测试计数明细：

| 包 | 测试数 | 覆盖重点 |
| --- | --- | --- |
| `@agent-console/protocol` | 21 | 模型/状态迁移/信封闭环/标识/同步契约（含 allowRules 快照/resync 与 seq_gap 错误码、Approval questions/answers、AskUserQuestion 选项 schema、approve answers） |
| `@agent-console/host-agent` | 110 | reducer、CommandRunner 幂等持久化/并发/审批与用户消息落盘时机/外部终端与只读会话 send_message 拒绝、allow 规则固定审批会话且命令字面匹配（不解释旧正则）、SessionStore 持久化与 200 环/allowRules、LocalGateway HTTP/WS/心跳/本地 token 与 Host/Origin 严格校验/token 转义/移动端静态与 SDK/probes/SPA/防穿越/外部会话 overlay 与 statusCounts、PTY、mock CLI 端到端（hooks/审批/拒绝/always_allow/撤销/diff/stop/resume/interrupted/dangerMode/AskUserQuestion updatedInput 往返）、单实例锁陈旧接管/并发恢复/link 失败保留 claim 副本、cloud-link ack/outbox 结算（含 invalid 与未完全确认）、local-sessions 8 CLI 只读扫描与 statusCounts、ask-user-question 归一化/答案校验/禁止 always_allow/畸形降级、新增 7 个 CLI 适配器、外部 hooks Ask updatedInput 与 forwarder |
| `@agent-console/gateway` | 48 | token/pairing 校验、MemoryStateStore 全能力（含 append 枚举）、SQLite 持久化与 PG schema 形状（含 allow_rules 与 listApprovals/listAllowRules 空主机过滤）、网关鉴权/配对/限流/撤销/管理员 host 吊销与跨实例 relay 客户端通知/空主机 resync 返空 delta 不泄露/WS/命令路由/审批/心跳/resync 与 replay/审批上限、HostCloudLink 出站注册-配对-bootstrap-命令-事件集成、断线重连与凭证恢复、缺口降级、seq_gap 重放补齐 |
| `@agent-console/core-sdk` | 101 | 连接/鉴权与本地 token、4003 `host revoked` 保留 token 且跳过 auth_required、seq 连续性/乱序缓冲/resync 缺口与 lastSeq/serverLastSeq 分离、消息投影（final 覆盖/interrupted/乐观替换）、16ms 微批、乐观更新与回滚、审批乐观/冲突/过期/Ask answers 透传与禁止 always_allow、外部终端/只读 canSend、重连退避/心跳/hello 超时、超时后显式 retry 复用幂等键与 120s 指纹/默认新 key/过期清理、allowRules 权威替换与合并、缓存恢复/保存、URL/pair 工具 |
| `@agent-console/mobile-web` | 24 | ui-logic 排序/优先级、审批按钮与风险、高危弹窗 HTML/aria-modal、长按状态机、允许规则展示与撤销、AskUserQuestion 选项/多选/其他/畸形降级与 answers 提交、流式消息上滑跟底控制器、能力标签、消息/会话卡片转义渲染、固定布局与全屏红屏 CSS 静态检查、app.js 接线；`node --check` |
| `@agent-console/debug-web` | 34 | 流式合并、历史保留、用户消息顺序、interrupted、审批按钮、节流器、ended 原因摘要、failed 无 nativeKey 禁 resume、项目路径空默认与 localStorage 记忆、失败原因渲染、AskUserQuestion 选项/多选/其他/畸形降级/审批历史清洗、外部终端只读发送禁用与原因、默认中控台总览聚合/排序/筛选/汇总/分页/卡片与 UI 接线；`node --check` |
| `@agent-console/desktop` | 17 | 前端格式化/校验（网关 URL 格式、更新禁用文案）、Tauri 配置（macOS 11.0）、界面元素引用、资源校验（含 hooks 转发脚本）、三清单版本同步（`set-version.mjs`）与 release workflow 结构；`apps/desktop/src-tauri` 另有 48 个 Rust 单元测试（路径/配置读写校验与损坏备份、日志截取、健康/配对码、sidecar 进程组清理/hooks 校验与 Host PATH 前置内置 Node 目录、更新状态机与禁用文案、打开控制台 fallback 链、托盘宿主检测与关窗策略、内嵌控制台导航与自动显示） |

额外真实进程冒烟（SQLite + memory 模式网关、Host + mock CLI、Host cloud-link、移动端静态目录 `skins/mobile-web/public`；以下为本地 token 鉴权改造前的记录，当前本地鉴权由 `host-agent/test/gateway.test.ts` 覆盖）：

- 网关 `/healthz` 返回 `ok:true, stateBackend:"memory", persistentBackend:"sqlite"`，随后 Host 主动注册并连接成功（`hostsConnected:1`）。
- 网关与本地 Host 的 `/`、`/sw.js`、`/manifest.webmanifest`、`/sdk/core-sdk.js` 均返回 200 且内容正确（SDK 82KB）；本地 `/api/probes` 返回 `claude, pty` 适配器（改造后需携带本地 token）。
- Host 上报的 6 位配对码在网关 `/api/pair` 成功换取 Bearer token（TTL 7200s）；`/api/bootstrap` 返回 1 台 online 主机；坏 token 返回 401；调用 `/api/auth/revoke` 后原 token 立即 401。

未在本环境执行的验证：浏览器/真机 UI 可视化与手势操作（移动端前两轮修复后待 Main 复测确认，重点为断网重连补齐、流式输出上滑保持、刷新后 allowRules 展示、AskUserQuestion 选项交互与答案提交；第三轮定向复核为后端修复，浏览器终测同样待 Main 执行确认；debug-web 默认中控台总览、外部终端详情禁用发送态与历史审批清洗同样待 Main 浏览器复核）、PWA 安装与 Service Worker 运行时；Redis/PostgreSQL/Docker 真实运行与多实例 relay 压测；真实 Claude Code CLI 真机链路（本环境未安装 `claude`）。

## 5. 已知限制与未完成项

1. **浏览器界面未由本角色复测**：本执行角色无 Browser。已根据两轮浏览器复测、代码复核修复 U1–U5 以及第二轮 A–L（lastSeq 游标分离、流式上滑跟底、allowRules 全链路与持久化、always_allow scope 忽略、审批上限统一、吊销通知过滤、重试指纹新语义、用户消息落盘时机、单实例锁原子接管、Host 校验收紧与 token 转义、seq_gap 检测与重放），并完成第三轮定向复核修复（SQLite/PG 空主机过滤与 resync 隔离、`host_revoked` relay 广播、allow 规则固定审批会话+字面匹配、cloud-link ack/outbox 结算、单实例锁恢复失败保留 claim 副本、Core SDK 4003 `host revoked` 保留 token），补充了对应 host/gateway/core-sdk 测试；修复后的真机/移动端浏览器终测仍需 Main 确认，重点验证断网重连补齐、流式输出上滑保持、刷新后 allowRules 展示、主机吊销/4003 流程。PWA 安装、SW 离线缓存、安全上下文凭据加密等仍需独立复核与浏览器/真机实测（`docs/deployment.md` 第 7 节提供步骤）。
2. **Redis / PostgreSQL / Docker 运行态未实跑**：本沙箱无 redis-server、postgres、docker。Memory 状态存储、Memory/SQLite 持久化、PG schema 与 SQLite 持久化已测试，Redis/PG 类已实现并类型检查通过；上线前需在部署环境验证 `docker compose up`、Redis pub/sub relay 与 PostgreSQL 持久化/迁移备份。
3. **Web Push 未实现**：`push` 字段固定 `"none"`，移动端无后台离线推送；依赖前台 WebSocket 与断线重连。需要推送时需实现 Web Push 订阅/发送与通知权限流程。
4. **云端适配器探测**：网关未聚合各主机 `/api/probes`，云端移动端新建会话候选来自现有会话的 agent/能力；本机模式已使用 `/api/probes`。后续可在协议/网关增加 adapter probes 聚合。
5. **协议预留能力未接入 UI**：附件/图片上传、模型切换 UI 命令、会话归档/搜索未实现（模型字段已预留）。
6. **PTY 兜底能力有限**：`waiting_approval`/`waiting_input`/`idle`/`running` 仅由 `analyzePtyLine` 基于文本输出推断，不是正式 Approval 记录，不支持审批命令、放行规则或 diff；`capabilities.approval="pty"`/`approvalShape="binomial"` 仅是能力声明。真实 Claude CLI 兼容性未在已安装环境验证（mock CLI 已覆盖端到端）；未实现 Codex 专用适配器（按任务要求未做）。
7. **本地模式安全边界**：本地 Host 网关已启用本地 token 鉴权（使用 `AGENT_CONSOLE_LOCAL_TOKEN` 固定或每次启动随机生成；无论固定或随机启动时都会把当前 token 写入 `<dataDir>/local-token` mode 0600，固定值不自动轮换，随机值重启变化，HTML 注入同值 meta 且属性转义，API/WS 需 Bearer/header/query token）并校验 Host 头（仅 localhost/回环/绑定地址/allowed origins 主机名，不信任任意 IP）与 Origin（可配 `AGENT_CONSOLE_ALLOWED_ORIGINS`，HTTPS 反代必须配置），`/api/health` 与静态资源无需 token；仍应绑定 `127.0.0.1`，HTTP 非安全上下文下 PWA 不注册 SW、凭据不落盘；不能把 8787 暴露公网，手机访问应走云端 HTTPS 域名。
8. **PWA 离线缓存与断开**：云端模式「解除配对并退出」/本机模式「断开连接」与自动锁定会清除加密令牌并重置模式，但 IndexedDB 中离线会话缓存仍保留，需清除站点数据才彻底移除；退出按钮不会自动调用服务端 `/api/auth/revoke`，后续可在 logout/lock 时同时清缓存并撤销服务端令牌。
9. **横向扩容**：2–3 台 4C8G 网关的共享 Redis/PostgreSQL/relay 配置已就绪并提供文档，跨实例 relay（含 `host_revoked` 广播）已通过共享内存状态的双实例测试覆盖，但未做真实 Redis 多实例部署与压测；暂无 Prometheus 指标端点（以 `/healthz`、结构化日志与 `audit_logs` 为主）。
10. **部署镜像构建未在本环境验证**：无 docker，`packages/gateway/Dockerfile` 与 `docker-compose.yml` 需在目标主机执行 `docker compose up -d --build` 验证（Dockerfile 依赖锁定版本 pnpm 安装与构建，需网络可访问 npm registry）。
11. **事件历史与审计限制**：网关事件环仅保留每会话最近 200 条/10 分钟 TTL 用于 delta resync，不提供持久事件历史、分页或回溯查询（memory 重启丢失，Redis 受 TTL 限制）；Host 本地仅载入最近 200 条环事件，缺口无法补发时降级等待快照/resync。审计 `audit_logs` 非 append-only/防篡改存储，memory 后端限 5000 条，写入失败仅记录日志，且无独立对外查询 API。
12. **协议消息 ID 约束**：Host reducer 按 `messageId` map 覆盖当前消息，同 ID 的 final 会覆盖旧内容而不保留历史（协议要求适配器每次生成 unique messageId；SDK 在自身投影中对同 ID 新 final 以 `messageId#seq` 保留历史，并忽略 final 后的迟到 delta）。

## 6. 后续建议

1. 由 Main 复测移动端前两轮修复并完成第三轮后端修复后的浏览器/真机终测（重点：断网重连/补齐事件与游标恢复、流式聊天时上滑查看历史保持位置、刷新页面后 allowRules 展示与撤销、主机吊销/4003 流程、连接表单旧错误清理、全屏红色高危确认与长按、低/中风险审批三按钮、revision 冲突、后台 5 分钟自动锁定、PWA 安装与离线壳）。
2. 在具备 Docker/Redis/PostgreSQL 的环境跑一次 `docker compose up --build` 端到端（网关健康检查、Host 注册、配对、移动端连接、重启持久化、备份恢复），验证 Redis/PG 实现。
3. 添加云端 `/api/probes` 聚合或在新会话协议中携带适配器能力，使云端新建会话展示更精确的能力摘要。
4. 实现 Web Push（VAPID 订阅、事件触发策略、锁屏敏感信息控制）与移动端通知权限流程。
5. 按需实现附件上传、模型切换、归档/搜索，以及真实 Claude Code CLI 真机回归与专用适配器扩展（保持内核不含具体 Agent 名）。

## 7. 桌面 APP（Tauri v2，替代 Electron）

范围：`apps/desktop`（Tauri v2 Rust 壳 + 静态轻量状态页 + 内置 Node 22 sidecar），`.github/workflows/ci.yml`、`.github/workflows/release-desktop.yml`，`docs/desktop-app.md` 与 README/部署文档入口。原 Electron 依赖与配置已清除。

实现要点：

- **Rust 壳（`apps/desktop/src-tauri`）**：
  - `sidecar.rs` 使用内置 `resources/node/bin/node` 运行 `resources/host-agent/dist/main.js`，启动前校验 hooks 转发脚本存在；注入 Host 配置环境变量、重定向日志；将内置 Node 所在目录置于 Host 子进程 PATH 最前并保留 Unix 下 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/Library/pnpm`、`~/.npm-global/bin`、`~/.local/share/pnpm` 追加（去重），使 pnpm/npm 包装脚本可调用 `node`；Unix 下以独立进程组启动并清理整组进程（超时 SIGKILL），Windows 使用 `taskkill /PID /T /F` 清理进程树；退出/重启/安装前停止并释放 `host.lock.json`。
  - `config.rs` 提供 `desktop-config.json` 原子写入/校验（Unix 0600）：网关 URL 校验要求 `http://`/`https://`、拒绝空白/控制字符、可解析且有有效主机名；损坏配置启动时重命名为 `.corrupt.<ms>` 后重写默认配置；Windows 覆盖保存失败时先备份旧文件、失败回滚恢复。
  - `health.rs` 读取 `/api/health` 与 `pairing.json` 计算配对码倒计时；`browser.rs` 打开控制台链路：`xdg-open`→`gio open`→探测常见浏览器（chromium/chrome/firefox/edge 等；root 下为 Chromium 类加 `--no-sandbox`），macOS 用 `open`、Windows 用 `cmd start`/`rundll32`；URL 固定回环 `http://127.0.0.1:{port}/`（不携带 token，由 Host 注入的 `agent-console-local-token` meta 与前端自动读取完成鉴权）；全部失败时返回中文友好提示「没找到默认浏览器，请手动打开 …」，技术细节只写日志，界面提供“复制地址/复制配对码”入口。
  - `tray_host.rs` 检测 Linux 真实托盘宿主（Session DBus 上 `org.kde.StatusNotifierWatcher`/`org.freedesktop.StatusNotifierWatcher` 或 X11 `_NET_SYSTEM_TRAY_S{screen}` selection owner）；`lib.rs` 保存 `TrayIcon` 句柄（避免构建返回值被释放）并以 `tray_ready = 托盘创建成功 && 宿主存在` 决策。有宿主时关窗隐藏到托盘（`set_visible(true)` 保持可见），托盘菜单含「显示主窗口/打开控制台/显示配对码/检查更新/退出」；无宿主时关窗仅最小化到任务栏并在界面提示，不把窗口藏到无法找回；退出仍通过应用按钮/菜单完整清理 Host。
  - `update.rs` 实现更新状态机、延迟+定时检查、后台下载进度与待安装流程；未启用时 `check_update` 返回精确文案「自动更新未启用（开发构建或未配置签名公钥）」，不再误报“已触发检查更新”。
  - `lib.rs` 注册单实例/自启/opener/updater 插件；开机自启应用失败时记录原始错误到日志并在界面展示中文警告；关闭策略按 `quitting/tray_ready` 决策；SIGTERM/SIGINT 与退出事件清理 sidecar。
- **界面（`apps/desktop/ui`）**：显示 Host 状态/地址/版本/PID/运行时长、配对码与剩余时间、复制配对码/复制地址/打开控制台/日志、本地/网关模式与网关地址+ENROLL_SECRET 设置（同步格式校验与启用时提示）、自动更新状态/进度/手动检查/重启安装（卡片整行对齐日志卡，检查更新如实反馈未启用/已开始）、日志查看、数据目录、托盘不可用提示与自启警告、退出；全部动态文本使用 `textContent`。
- **资源随包分发（`scripts/prepare-host.mjs` + `verify-resources.mjs`）**：esbuild 打包 Host（external `node-pty`），复制 `host-agent/scripts/claude-hook-forwarder.mjs` 到 `resources/scripts/`（`claude.ts` 解析 `../../scripts/...` 必需）、node-pty 原生模块与 `node-addon-api`、debug-web/mobile-web 皮肤与 core-sdk 浏览器包，下载对应平台官方 Node 22.22.0 单二进制并进行 SHA256 校验（内置五平台官方值，支持 `AGENT_CONSOLE_NODE_SHA256`/`SHASUMS256.txt` 回退）；末尾强制校验 Node、Host 入口、hooks 脚本、node-pty `.node` 与皮肤/SDK 资源，`check:resources` 可独立执行。
- **自动更新与 CI**：`plugins.updater` endpoint 指向 `https://github.com/xueliangGit/agent-console/releases/latest/download/latest.json`，pubkey 占位符待用户生成密钥后替换；release workflow 要求 tag 形如 `vX.Y.Z`，构建前用 `set-version.mjs` 同步 `tauri.conf.json`/`Cargo.toml`/`package.json` 版本（发版流程：改版本号→打 tag→push）；`ci.yml` 在 `pnpm build` 后执行 `prepare:host`/`check:resources` 再跑 Rust 测试；未配置签名时通过内联 `--config '{"bundle":{"createUpdaterArtifacts":false}}'` 关闭更新产物签名，不生成错误 cwd 的临时配置；`tauri-action@v0` 与 `actions/*@v4` 为浮动主版本（文档说明可 pin SHA），多 matrix 并行更新同一 Release/`latest.json` 的合并风险在 `docs/desktop-app.md` 说明；macOS runner 已随 GitHub 退役从 `macos-13`/`macos-14` 迁移为 `macos-15-intel`/`macos-15`。

测试：Rust 48 个单元测试（`paths`/`config`/`logs`/`health`/`sidecar`/`update`/`browser`/`tray_host`，含进程组子进程清理、hooks 缺失、Host PATH 前置内置 Node 目录并去重保留既有追加目录、损坏配置备份、URL 校验、打开链路 fallback、托盘宿主判定与关窗策略）；桌面端 17 个 `node:test`（前端格式化/校验、Tauri 配置、资源校验、版本同步、workflow 结构与界面元素引用）与 `scripts/check.mjs` 检查；全仓 JS/TS 用例共 355 个全部通过。

验证结果（本轮修复后重新打包）：Linux（Ubuntu 22.04 x64）本环境实测 `tauri build --bundles deb,appimage --config '{"bundle":{"createUpdaterArtifacts":false}}'` 成功，产物为 deb 66,950,874 字节（63.85 MiB，Installed-Size 206,469 KB ≈ 201.6 MiB）/ AppImage 138,258,936 字节（131.85 MiB）/ Rust 可执行文件 21,905,360 字节；`dpkg-deb -c` 核验包含 `resources/scripts/claude-hook-forwarder.mjs`、内置 Node 22.22.0、Host 入口、node-pty `pty.node`、皮肤与 SDK。安装 deb 后在 Xvfb 下冒烟：Host sidecar 启动、`/api/health` 与配对码正常；界面点击“打开控制台”经 fallback 由 `chromium --no-sandbox` 打开回环地址（URL 不含 token）；无托盘宿主的 `:1` 桌面关闭窗口最小化到任务栏并显示提示，不隐身；隔离 `:2` 带 systray 的桌面关闭窗口隐藏到托盘、托盘图标保持可见，托盘菜单可显示主窗口/退出并清理 Host；损坏配置备份并重写默认配置通过。未验证项：macOS/Windows 仅由 CI 配置构建，未在实机运行；自动更新签名密钥未配置，未实际执行远端下载/安装更新；真实 GNOME/KDE 桌面与开机自启未实测；详细步骤、大小与限制见 `docs/desktop-app.md`。
