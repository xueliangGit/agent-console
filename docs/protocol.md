# Protocol v1（M0 契约）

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
