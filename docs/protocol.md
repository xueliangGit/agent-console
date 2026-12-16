# Protocol v1（M0 契约，M2/M4 实现补充）

共享包：`@agent-console/protocol`（zod schema + TypeScript 类型，三端共用）。

## 1. 数据模型

| 模型 | 关键字段 |
| --- | --- |
| Host | hostId、name、os、arch、agentVersion、status(online/offline)、lastSeenAt、ownerId、tags、channel、revokedAt、clockSkewMs、sessions |
| Session | sessionId、hostId、agent、title、projectPath、projectId、remoteOrigin、status、step、model、contextUsage、startedAt、updatedAt、lastSeq、unread、pendingApprovals、threadId、nativeKey、parentSessionId、titleSource、archivedAt、capabilities、localUser、dangerMode、blockedReason、gapAfterSnapshot、usage、extra |
| Event | seq、sessionId、type、payload、ts、receivedAt? |
| Command | cmdId、idempotencyKey、hostId、sessionId、action、args、issuedBy、issuedAt |
| Approval | approvalId、sessionId、tool、command、risk、status、expiresAt、createdAt、revision、decidedOn、decidedBy、reason |
| AllowRule | ruleId、sessionId、tool、commandPattern、sourceApprovalId、createdAt、expiresAt、revokedAt |

会话七状态：`starting → idle | running | failed`；`idle → running | done`；`running → waiting_approval | waiting_input | idle | done | failed`；`waiting_approval / waiting_input → running | ...`；`done`、`failed` 终态。`offline` 仅属于 Host。

Event 类型（13）：`message.delta`、`message.final`、`tool.requested`、`tool.result`、`diff.updated`、`approval.requested`、`approval.resolved`、`session.status`、`session.ended`、`host.status`（仅云端/网关产生）、`subagent.spawned`、`message.rejected`、`allow.list`。seq 在单会话内从 1 单调递增，由 Host Agent 生成。

- `message.final` 的 `role` 为 `assistant | user | system`。Host 在把用户文本转发给适配器前，先写入一条 `role:"user"` 的 `message.final`（messageId 使用 `u_` 前缀），用于持久化用户消息并支持 bootstrap/resync 与多端回放；适配器随后产生 assistant 的 `message.delta` / `message.final`。
- `message.final.payload.interrupted?: boolean` 为可选终态标记。会话在流式输出中途被 `stop` 或进程退出（`session.ended`）时，Host 会在写入 `session.ended` 前，为所有未完成的 streaming 消息补发一条 `message.final`：`messageId` 与原流一致、`content` 为已累积内容、`role` 保持原值、`interrupted:true`，seq 位于 `session.ended` 之前；reducer 与客户端收到 `session.ended`（或 done/failed 状态）时也应对仍 open 的消息做终态收敛。debug-web 对 `interrupted` 消息显示 `interrupted` 标签而非 `streaming`，resume 后保持终态。
- `messageId` 必须在会话内全局唯一，适配器重建/恢复进程后不得复用旧 ID（结构化适配器应在 ID 中包含进程世代信息；Claude 适配器见 `docs/adapters.md`）。客户端保存消息历史时不能简单按 `messageId` 覆盖旧消息，应以 `seq` 或带 `seq` 的不冲突键区分同 ID 的不同事件。

Command 动作（8，含评审新增 `revoke_allow`）：`send_message`、`approve`、`reject`、`always_allow`、`stop`、`new_session`、`resume`、`revoke_allow`。`approve/reject/always_allow` 可带 `expectedRevision`；`stop` 可带 `expectedStatus`。Host 保留最近 100 条 `idempotencyKey` 去重。

## 2. 统一信封

`{ v: 1, type, id, ts, payload }`，type：`hello`、`hello.ok`、`event`、`command`、`ack`、`ping`、`pong`、`error`。版本不符返回 `protocol_mismatch`（带 `requiredVersion`），不静默降级。

错误码：`auth_expired`、`host_offline`、`session_not_found`、`approval_expired`、`duplicate_command`、`rate_limited`、`protocol_mismatch`、`approval_conflict`、`upstream_throttled`、`agent_auth_unavailable`、`host_revoked`、`input_too_large`、`invalid_command`、`unsupported_capability`、`internal_error`。

## 3. 同步三段式

1. `GET /api/bootstrap`（或 hello.ok 内 snapshot）：全量 host / hosts（内嵌 sessions）/ approvals / lastSeq / push / focusSessionId。
2. client-link 从当前 `now` 接收 `event` 增量（单调 seq）。
3. 重连带本地 seq 调 `POST /api/resync` `{ hostId, afterSeq }`；主机环形缓冲可覆盖时返回 `mode: "delta"` + 缺失事件，取不到返回 `mode: "needSnapshot"`，客户端回退 bootstrap。

常量：审批 TTL 8 分钟；always_allow 默认 24 小时；心跳 20s ±5s；在线 TTL 60s；会话事件环形缓冲 200 条；幂等窗口 100 条。

## 4. 标识

- sessionId：`s_` + 8 位 base32（时间戳前缀 + 随机）。
- user messageId：`u_` + 10 位 base32（时间戳后缀 4 位 + 随机 6 位），由 `generateUserMessageId` 生成。
- assistant messageId（结构化适配器）：建议包含会话、进程世代与轮次；Claude 适配器格式为 `m_<sessionId>_<8位随机generation>_<turn>`，同轮后续消息追加 `_<n>`。
- projectId：优先 `git remote get-url origin` 归一化后 sha256（去 `.git`、`user@`、scheme、host 小写），失败退回归一化路径 sha256；`normalizePath` 展开 `~`、折叠分隔符与 `..`、去尾斜杠，不解析软链。
- 标题优先级：用户显式命名 → 首条用户消息截 30 字 → 「项目名 · 月日 时:分」。

## 5. 契约测试

`pnpm --filter @agent-console/protocol test` 覆盖上述模型、默认值、状态迁移、全部 Event/Command/信封类型往返、非法输入拒绝、bootstrap/resync 与标识函数。

## 6. 云端网关 / 本地网关接口（M2 实现）

### 6.1 云端网关 HTTP 接口（`packages/gateway`，默认 `:8788`）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/healthz` | 无 | `{ok, protocolVersion, serverTs, stateBackend, persistentBackend, hostsConnected, clientsConnected}` |
| `POST` | `/api/host/register` | `x-enroll-secret` 头或 body `enrollSecret`（仅当配置 `GATEWAY_ENROLL_SECRET`） | Host 注册，返回 `{hostToken, hostId, createdAt}`；重复注册更新主机信息并轮换 token |
| `PUT` | `/api/host/pairing-code` | Host `Authorization: Bearer <hostToken>` | 上报 6 位配对码 `{code, expiresAt}`；TTL 受 `GATEWAY_PAIRING_TTL_MS` 限制；冲突返回 409 |
| `POST` | `/api/pair` | 无（按 IP 限流 `GATEWAY_PAIR_RATE_MAX`/窗口） | 手机配对 `{code, clientId?, clientName?}`，消费一次性配对码，返回 `{token, tokenType:"Bearer", clientId, hostIds, expiresAt, host}`；已带有效令牌可合并 hostIds |
| `GET` | `/api/me` | 客户端 Bearer | 当前令牌信息与可访问主机摘要 |
| `POST` | `/api/auth/revoke` | 客户端 Bearer | 撤销当前令牌并断开该令牌的 WS 连接 |
| `GET` | `/api/bootstrap` | 客户端 Bearer | 全量同步快照，支持 `hostId`、`focusSessionId`、`focusApprovalId` 查询参数 |
| `POST` | `/api/resync` | 客户端 Bearer | body `{hostId, afterSeq}`；调用 `ResyncRequestSchema`，返回 `{mode:"delta", events}` 或 `{mode:"needSnapshot"}` |
| `GET` | `/api/hosts` | 客户端 Bearer | 当前令牌可访问的主机及内嵌会话 |
| `GET` | `/ws` | WS `hello` 必须携带对应 token | Host/Client WebSocket 通道（对 `/ws` 升级，其他路径拒绝） |
| `GET` | `/sdk/core-sdk.js` | 无 | 构建后的浏览器 IIFE `CoreSDK`（`GATEWAY_SDK_BUNDLE`，`cache-control: no-cache`） |
| `GET` | `/*` | 无 | 移动端 PWA 静态资源（`GATEWAY_STATIC_DIR`，默认 `skins/mobile-web/public`）；SPA 无扩展名路径回退 `index.html`，防目录穿越；`/favicon.ico` 返回 204 |

鉴权失败统一返回错误信封/JSON，错误码沿用第 2 节（`auth_expired`、`host_revoked`、`rate_limited` 等）。`GATEWAY_TRUST_PROXY=1` 时从 `X-Forwarded-For` 取客户端 IP。持久化后端 `memory | sqlite | postgres` 保存 hosts/sessions/approvals/audit_logs；状态后端 `memory | redis` 保存配对码、客户端令牌、在线存在、会话快照、事件环与限流计数。多网关实例通过共享 Redis 的 `GATEWAY_RELAY_CHANNEL`（默认 `ac:relay`）转发跨实例命令。

### 6.2 WebSocket 角色与消息

- **Host**：`hello {role:"host", hostId, token, name, os, arch, agentVersion, channel, lastSeq, resume:true}` → 网关校验 hostToken/吊销状态 → `hello.ok`。随后 Host 发送 `snapshot {host, approvals}`、`event {events:[...]}` 批量事件（200ms 合批，等待 `ack` 确认，断线未确认事件回退重发），并处理网关下发的 `command` 后返回 `ack {refId, ok, command, error?}`。
- **Client（手机/PWA）**：`hello {role:"client", token?}` → `hello.ok` 携带 `snapshot`（bootstrap 形状）与 `heartbeatIntervalMs`/`heartbeatJitterMs`/`push`。`push` 当前固定为 `"none"`（未实现 Web Push）；本地网关 `hello` 只需要 `role:"client"`（无 token，仅绑定 127.0.0.1）。
- 心跳：网关周期发送 `ping`，客户端回 `pong`；静默超过 3 个周期断开。`hello` 超时 5s 断开。网关对已离线主机返回 `host_offline`，对已吊销主机发 `host_revoked` 并关闭连接（4003），令牌失效返回 `auth_expired`。
- Host 事件按会话内单调 `seq` 上报；网关为客户端重排/缓冲并维护每会话事件环（默认 200 条 / 10 分钟），用于 delta resync。

### 6.3 命令幂等、审批竞态与重试约定

- 每个逻辑命令生成稳定 `idempotencyKey`；网络超时或重连后重试必须复用同一 `idempotencyKey`，但生成新的 `cmdId` 与新信封 `id`（信封 `id` 用于 ack 的 `refId` 关联；Host 以 `idempotencyKey` 在最近 100 条内去重并返回既有结果，避免重复执行）。Core SDK 的重试遵循该约定。
- `approve/reject/always_allow` 携带 `expectedRevision`；revision 不匹配返回 `approval_conflict` 并附带权威审批状态，客户端应采纳权威状态并提示重新核对。高危命令不允许 `always_allow`（Host 规则拒绝，移动端也不展示该按钮）。
- 客户端重连后携带各会话本地 `lastSeq` 调 `/api/resync`：`delta` 时只补缺失事件并保持 seq 连续性，出现缺口或 `needSnapshot` 时回退 `/api/bootstrap` 全量快照并标记 `gapAfterSnapshot`（会话状态中供 UI 提示）。
- `packages/core-sdk` 封装连接/重试/断线重连、16ms 微批渲染、乐观用户消息（失败时清理并展示 `message.rejected`）、IndexedDB 离线缓存适配器（`cache` 选项）与状态派生 `canSendMessage/canApprove/canAlwaysAllow`。

### 6.4 本地 Host 网关接口（`host-agent/src/uplink/local-gateway.ts`，默认 `127.0.0.1:8787`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 主机信息、协议版本、已注册适配器摘要 |
| `GET` | `/api/probes` | `{adapters:[{id, displayName, capabilities, probe, discovered}]}`，移动端新建会话据此展示适配器能力（不硬编码名称） |
| `GET` | `/api/bootstrap`、`POST /api/resync` | 与云端同形状的同步接口 |
| `GET` | `/sdk/core-sdk.js` | 读取 `AGENT_CONSOLE_SDK_BUNDLE`（默认 `packages/core-sdk/dist/browser/core-sdk.js`），未构建返回 404 文案 |
| `GET` | `/ws` | 本地客户端 WebSocket（无 token 鉴权，仅限本机/可信环境） |
| `GET` | `/*` | `AGENT_CONSOLE_STATIC_DIR` 静态目录（默认 debug-web，可切移动端 PWA），无扩展名回退 `index.html`，防目录穿越 |

本地网关通过 WS 推送 `event` 与 `ack refId:"session.update"`（会话状态增量），与云端协议兼容。
