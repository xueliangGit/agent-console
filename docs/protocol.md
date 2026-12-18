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
| AllowRule | ruleId、sessionId、tool、commandPattern、sourceApprovalId、createdAt、expiresAt、revokedAt（`commandPattern` 按字面完整命令匹配，不按正则/通配解释） |
| Device | deviceId、clientId、clientName、pairedAt、lastSeenAt、expiresAt、online、hostIds（持久化设备记录另含 tokenHash、revokedAt、createdAt、updatedAt） |

会话七状态：`starting → idle | running | failed`；`idle → running | done`；`running → waiting_approval | waiting_input | idle | done | failed`；`waiting_approval / waiting_input → running | ...`；`done`、`failed` 终态。`offline` 仅属于 Host。

Event 类型（13）：`message.delta`、`message.final`、`tool.requested`、`tool.result`、`diff.updated`、`approval.requested`、`approval.resolved`、`session.status`、`session.ended`、`host.status`（仅云端/网关产生）、`subagent.spawned`、`message.rejected`、`allow.list`。seq 在单会话内从 1 单调递增，由 Host Agent 生成。

- `message.final` 的 `role` 为 `assistant | user | system`。Host 先把文本送入适配器 `send`，仅当发送成功后写入一条 `role:"user"` 的 `message.final`（messageId 使用 `u_` 前缀）并更新会话标题/元信息，用于持久化用户消息并支持 bootstrap/resync 与多端回放；发送失败时不落用户消息，而是发送 `message.rejected`。适配器随后产生 assistant 的 `message.delta` / `message.final`。
- `message.final.payload.interrupted?: boolean` 为可选终态标记。会话在流式输出中途被 `stop` 或进程退出（`session.ended`）时，Host 会在写入 `session.ended` 前，为所有未完成的 streaming 消息补发一条 `message.final`：`messageId` 与原流一致、`content` 为已累积内容、`role` 保持原值、`interrupted:true`，seq 位于 `session.ended` 之前；reducer 与客户端收到 `session.ended`（或 done/failed 状态）时也应对仍 open 的消息做终态收敛。debug-web 对 `interrupted` 消息显示 `interrupted` 标签而非 `streaming`，resume 后保持终态。
- `messageId` 必须在会话内全局唯一，适配器重建/恢复进程后不得复用旧 ID（结构化适配器应在 ID 中包含进程世代信息；Claude 适配器见 `docs/adapters.md`）。Host reducer 以 `messageId` 为 map 键，同 ID 的 `message.final` 会覆盖当前消息且不保留历史，因此适配器不得复用 ID；Core SDK 在客户端投影中做更宽松的兼容：未完成 streaming 被 final 替换、已存在 final 后迟到的 delta 被忽略、同 ID 出现新的 final 时以 `messageId#seq` 作为不冲突 key 保留历史、用户消息 final 优先按 `clientMessageId` 匹配并替换乐观消息（否则按内容匹配，仍替换单条）；`finalizeOpenMessages` 在会话结束/停止/快照失效时把未完成消息标记 `final+interrupted`。

Command 动作（8，含评审新增 `revoke_allow`）：`send_message`、`approve`、`reject`、`always_allow`、`stop`、`new_session`、`resume`、`revoke_allow`。`approve/reject/always_allow` 可带 `expectedRevision`；`stop` 可带 `expectedStatus`。`approve` 可携带 `answers: Record<questionText,string>` 用于回答 `AskUserQuestion`（审批上保存 `questions`/`answers`；`AskUserQuestion` 强制 low 风险、跳过 allow rule 且禁止 `always_allow`，缺少或无效答案拒绝该类审批；多选答案以 `", "` 连接标签，其他自由文本直接作为答案值）。Host 保留最近 100 条 `idempotencyKey` 去重并持久化到 SQLite `command_idempotency` 表（重启后可命中），并发同 key 请求通过 `inFlight` Promise 合并并复用既有 ack。

## 2. 统一信封

`{ v: 1, type, id, ts, payload }`，type：`hello`、`hello.ok`、`event`、`command`、`ack`、`ping`、`pong`、`error`。版本不符返回 `protocol_mismatch`（带 `requiredVersion`），不静默降级。

错误码：`auth_expired`、`host_offline`、`session_not_found`、`approval_expired`、`duplicate_command`、`rate_limited`、`protocol_mismatch`、`approval_conflict`、`upstream_throttled`、`agent_auth_unavailable`、`host_revoked`、`input_too_large`、`invalid_command`、`unsupported_capability`、`internal_error`、`seq_gap`。

## 3. 同步三段式

1. `GET /api/bootstrap`（或 hello.ok 内 snapshot）：全量 host / hosts（内嵌 sessions）/ approvals / allowRules / lastSeq / push / focusSessionId。`lastSeq` 取 `Math.max(base.lastSeq, ring.lastSeq)`；审批最多返回 200 条（pending 优先，resolved 保留最近），过期 pending 被过滤；allowRules 汇总持久化与各主机快照/状态中的规则并去重（按 ruleId）。
2. client-link 从当前 `now` 接收 `event` 增量（单调 seq）。
3. 重连带本地 seq 调 `POST /api/resync` `{ hostId, afterSeq }`；若令牌当前没有任何未吊销主机（如 `hostId:"*"` 且全部主机已吊销），直接返回空 delta `{mode:"delta", events:[], allowRules:[], lastSeq:{}, omittedCount:0}`，不查询也不泄露其他主机的数据；事件环可覆盖时返回 `mode: "delta"` + 缺失事件，取不到返回 `mode: "needSnapshot"`（含 sessions/approvals/allowRules/lastSeq/omittedCount）；判定规则：对每个会话取 `after = afterSeq[sid] ?? 0`、`seq = max(base.lastSeq, ring.lastSeq)`，若 `after > seq`，或 `seq > after` 且（`ring.earliestSeq === null` 或 `ring.earliestSeq > after + 1`）存在无法补齐的缺口，则 `needSnapshot` 并累计 `omittedCount += max(0, seq - after - ring.events.length)`；`after === seq` 时返回空 delta 不触发 `needSnapshot`；否则返回去重排序后的 delta 事件。客户端回退 bootstrap 并标记 `gapAfterSnapshot`。事件环仅保留短期内存/Redis 缓冲（200 条/10 分钟 TTL），不提供持久事件历史与分页。
4. Host 重连 `hello` 时上报各会话 `lastSeq`；若某会话 Host 侧 seq 高于网关事件环 `lastSeq`，`hello.ok` 返回 `resume:false` 与 `replay:{sessionId: ring.lastSeq}`，Host 用本地 SQLite/环事件补发；若本地环也无法覆盖缺口（`needSnapshot`），Host 记录含“无法覆盖网关缺口…降级”的日志并等待后续快照/resync。Host 事件上报后网关按会话 seq 去重 append：成功（含重复）时 `ack.payload.result` 返回 `{accepted, deduped}`（存在无法解析的无效事件时附带 `invalid` 计数）；若 seq 不连续（真实缺口）则网关不把跳号事件当 dedupe，返回 `ok:false`、`error.code:"seq_gap"`、`details:{gaps:[{sessionId, expectedSeq, gotSeq, lastSeq}]}` 且 `result` 含 `{accepted, deduped, invalid?, gaps}`，仍先广播已接受事件并通过 relay 转发；Host 收到 `seq_gap` 后删除该批 outbox 并按 `lastSeq` 从本地归档重放补齐（重放事件按会话 seq 在网关去重，不会重复生效/广播）；`ok` 且 `accepted + deduped + invalid >= batch.length` 时删除 outbox（`invalid > 0` 记录丢弃日志），`ok` 但未覆盖整批时记录日志并保留 outbox，其余非 ok ack 也保留 outbox 以便重连重发。
5. Host 快照（`snapshot {host, approvals, allowRules}`）中缺失的旧 pending 审批在网关侧标记为 `superseded`（revision 递增、decidedOn:"superseded"），并将更新后的 snapshot（含 allowRules）同步给客户端。

常量：审批 TTL 8 分钟；always_allow 默认 24 小时；心跳默认 20s、`HEARTBEAT_INTERVAL_MS=20000`、`HEARTBEAT_JITTER_MS=5000`（hello.ok 下发 `heartbeatIntervalMs`/`heartbeatJitterMs`，Host cloud-link 按 ±5s 抖动发送 ping，连接静默超过 3 个周期断开）；在线 TTL 60s；会话事件环形缓冲 200 条 / TTL 10 分钟；幂等窗口 100 条；网关会话快照 TTL `GATEWAY_SESSION_TTL_MS` 默认 300000。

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
| `POST` | `/api/pair` | 无（按 IP 限流 `GATEWAY_PAIR_RATE_MAX`/窗口） | 手机配对 `{code, clientId?, clientName?}`。顺序：IP 限流 → 校验参数 → peek 配对码 → 查询持久化 host（不存在 404 `host_offline` / 已吊销 403 `host_revoked`）→ 一次性消费配对码（无效/过期 401 `auth_expired`）→ 创建或合并已有 `hostIds` 的设备凭据并持久化到 `devices` 表，返回 `{token, tokenType:"Bearer", clientId, hostIds, expiresAt, deviceId, device, host}`；已带有效令牌可合并 hostIds 并替换旧设备令牌（旧连接 4003 `token rotated`） |
| `GET` | `/api/me` | 客户端 Bearer | 当前设备/令牌信息与可访问主机摘要（更新 `lastSeenAt`） |
| `POST` | `/api/auth/refresh` | 客户端 Bearer | 滑动续期当前设备凭据（重算 `expiresAt`，回写 `lastSeenAt`），返回 `{ok, deviceId, expiresAt, device}`；旧 state 令牌会在此迁移到持久 `devices` 表，否则 401 `auth_expired` |
| `POST` | `/api/auth/revoke` | 客户端 Bearer | 撤销当前设备凭据并断开该设备 WS 连接（关闭码 4003 reason `device revoked`） |
| `GET` | `/api/host/devices` | Host Bearer `hostToken` | 列出该主机下未撤销且未过期的已连接设备（`{devices:[{deviceId, clientId, clientName, pairedAt, lastSeenAt, expiresAt, online}]}`，按最近活跃排序） |
| `DELETE` | `/api/host/devices/:deviceId` | Host Bearer `hostToken` | 移除/撤销设备：立即持久化 `revoked_at`、删除令牌映射、以 `device revoked`（4003）断开在线连接并通知移动端明确文案、通过 relay 广播 `device_revoked`；已撤销时返回 200 `{ok:true, deviceId, revokedAt, alreadyRevoked:true}`，不存在 404 `invalid_command`「设备不存在」 |
| `POST` | `/api/hosts/:hostId/revoke` | 管理员 Bearer `GATEWAY_ADMIN_TOKEN` | 吊销主机：未配置该环境变量返回 403 `invalid_command`，缺少/错误凭证返回 401 `auth_expired`，主机不存在 404 `host_offline`；成功 200 `{ok:true, hostId, revokedAt}`。运行时立即生效无需重启：持久化 `hosts.revoked_at`、关闭 Host 连接（4003）并发送 `host_revoked`、向持有该主机的客户端连接发送 `host_revoked`（details.hostId），若该令牌已无剩余 active 主机则关闭连接（4003）；同时通过 relay 广播 `host_revoked`，其他网关实例收到后向本地持有该主机的客户端发送同样通知并按需关闭。`/api/me`、`/api/hosts`、bootstrap/resync 与命令路由过滤已吊销主机，新配对 403 `host_revoked`，Host 侧停止重试进入 `auth_error`。绕过 API 直接更新数据库 `hosts.revoked_at` 也无需重启：各网关在 Host 消息与心跳 tick 中检查 `revokedAt`，最迟一个心跳周期内断开该 Host 并通知/广播，客户端在 API/命令/重连时同样被过滤收敛 |
| `GET` | `/api/bootstrap` | 客户端 Bearer | 全量同步快照，支持 `hostId`、`focusSessionId`、`focusApprovalId` 查询参数；`localSessions` 为各未吊销主机上报的本机扫描报告（每项带 `hostId`，缺省为空数组） |
| `POST` | `/api/resync` | 客户端 Bearer | body `{hostId, afterSeq}`；调用 `ResyncRequestSchema`，返回 `{mode:"delta", events, lastSeq, ...}` 或 `{mode:"needSnapshot", events:[], sessions, approvals, allowRules, lastSeq, omittedCount, ...}` |
| `GET` | `/api/hosts` | 客户端 Bearer | 当前令牌可访问的主机及内嵌会话（已吊销主机不返回） |
| `GET` | `/ws` | WS `hello` 必须携带对应 token | Host/Client WebSocket 通道（对 `/ws` 升级，其他路径拒绝） |
| `GET` | `/sdk/core-sdk.js` | 无 | 构建后的浏览器 IIFE `CoreSDK`（`GATEWAY_SDK_BUNDLE`，`cache-control: no-cache`） |
| `GET` | `/*` | 无 | 移动端 PWA 静态资源（`GATEWAY_STATIC_DIR`，默认 `skins/mobile-web/public`）；SPA 无扩展名路径回退 `index.html`，防目录穿越；`/favicon.ico` 返回 204 |

鉴权失败统一返回错误信封/JSON，错误码沿用第 2 节（`auth_expired`、`host_revoked`、`rate_limited` 等）。`GATEWAY_TRUST_PROXY=1` 时从 `X-Forwarded-For` 取客户端 IP。持久化后端 `memory | sqlite | postgres` 保存 hosts/sessions/approvals/allow_rules/devices/audit_logs；设备凭据默认 TTL `GATEWAY_DEVICE_TTL_MS=7776000000`（90 天，滑动续期），`GATEWAY_CLIENT_TOKEN_TTL_MS` 仅作为未设置新变量时的回退值；旧版存于状态后端的客户端令牌会在首次鉴权时自动迁移到持久 `devices` 表。状态后端 `memory | redis` 保存配对码、旧版客户端令牌（待迁移）、在线存在、会话快照、事件环、限流计数与 relay 频道；仅当 `GATEWAY_STATE=redis` 时才连接 `REDIS_URL`，`memory` 模式即使配置了 `REDIS_URL` 也不会使用 Redis。多网关实例通过共享 Redis 的 `GATEWAY_RELAY_CHANNEL`（默认 `ac:relay`）转发跨实例命令/事件/快照/主机状态与主机/设备吊销通知（`host_revoked`/`device_revoked`）。审计 `audit_logs` 非 append-only/防篡改存储，memory 后端最多 5000 条，写入失败仅记录 `console.error` 不阻断协议处理，无独立对外查询 API。

### 6.2 WebSocket 角色与消息

- **Host**：`hello {role:"host", hostId, token, name, os, arch, agentVersion, channel, lastSeq, resume:true}` → 网关校验 hostToken/吊销状态 → `hello.ok`（含 `heartbeatIntervalMs`、`heartbeatJitterMs`，若需补发则带 `resume:false` 与 `replay` 映射）。随后 Host 发送 `snapshot {host, approvals, allowRules, localSessions?}`、`event {events:[...]}` 批量事件（200ms 合批，等待 `ack` 确认；成功 `ack.payload.result` 含 `{accepted, deduped}`，有无效事件时含 `invalid`；真实缺口返回 `ok:false`、`error.code:"seq_gap"`、`details:{gaps}` 与 `result:{accepted,deduped,invalid?,gaps}`，网关仍先广播已接受事件，Host 删除该批并按 gap 的 `lastSeq` 从本地重放，重放按会话 seq 去重；`ok` 且 `accepted + deduped + invalid` 覆盖整批才删除 outbox（`invalid>0` 记录丢弃日志），`ok` 未完全确认记录日志并保留 outbox，其余非 ok 也保留 outbox 以便断线重连重发），并处理网关下发的 `command` 后返回 `ack {refId, ok, command, error?}`。Host 可在 `hello.ok` 后与周期性地在 `snapshot` 中携带本机扫描 `localSessions`（结构同 `/api/local-sessions`），网关按 `hostId` 存储并广播/relay 透传。
- **Client（手机/PWA）**：`hello {role:"client", token?}` → `hello.ok` 携带 `snapshot`（bootstrap 形状，含 allowRules）、`device`（当前设备名称/ID/配对时间/最近活跃/有效期）与 `heartbeatIntervalMs`/`heartbeatJitterMs`/`push`；WS `hello` 会滑动续期设备凭据的 `expiresAt`。`push` 当前固定为 `"none"`（未实现 Web Push）。云端模式必须携带 Bearer token；本地网关 `hello` 可通过 `?token=`、`Authorization: Bearer` 或 `x-agent-console-token` 携带本地 token（从页面 meta `agent-console-local-token` 读取）。
- 心跳：网关周期发送 `ping`，客户端回 `pong`；静默超过 3 个周期断开。Host cloud-link 按 `HEARTBEAT_INTERVAL_MS ± HEARTBEAT_JITTER_MS`（默认 20s ±5s）发送 ping/pong，`hello` 超时 5s 断开。网关对已离线主机返回 `host_offline`，对已吊销主机发 `host_revoked` 并关闭连接（4003，reason 为 `host revoked`），设备凭据失效/被移除/被替换分别以 4003 reason `token expired`/`device revoked`/`token rotated` 关闭并返回 `auth_expired` 错误。Core SDK 在收到 4003 且 reason 为 `host revoked` 时保留当前 token、不触发 `auth_required`/`onAuthRequired`，保留或设置 `host_revoked` 的 `lastError`（含 details），以 `host_revoked` 拒绝 pending 命令并进入 offline；`device revoked` 会给出「此设备已被移除，配对凭据已失效，请重新配对」；其他 4003（token 失效/过期/鉴权失败等）仍标记 `auth_expired`/`auth_required` 并清理本地 token 与设备字段。
- Host 事件按会话内单调 `seq` 上报；网关为客户端重排/缓冲并维护每会话事件环（默认 200 条 / 10 分钟），用于 delta resync；`snapshot` 中缺失的旧 pending 审批由网关标记为 `superseded` 并同步给客户端。

### 6.3 命令幂等、审批竞态与重试约定

- 每个逻辑命令生成稳定 `idempotencyKey`；网络重连自动重发尚未确认的 pending 命令时复用同一 `idempotencyKey`（并生成新的 `cmdId` 与新信封 `id`；信封 `id` 用于 ack 的 `refId` 关联；Host 以 `idempotencyKey` 在最近 100 条内去重并返回既有结果，同时通过 SQLite `command_idempotency` 持久化、并用 `inFlight` Promise 合并并发同 key 请求，避免重复执行）。Core SDK 的重试遵循以下约定：命令默认 15s 超时（`commandTimeoutMs` 可配，`connectApproval` 等支持选项）；超时后仅对 `send_message`/`new_session` 记录 action/host/session/args 指纹（排除 clientMessageId），保留 120s（`COMMAND_RETRY_TTL_MS`）并清理过期指纹。用户默认再次发送同参数消息/新建会话会生成新的 `idempotencyKey` 与 `clientMessageId`，不会误合并；仅显式传入 `retry:true` 时在 120s 内复用超时指纹的原 `idempotencyKey` 并生成新 `cmdId`/信封 id。成功、非超时失败会清理指纹；审批决定（approve/reject/always_allow）超时后不保留指纹、重试生成新 key。
- `approve/reject/always_allow` 携带 `expectedRevision`；revision 不匹配返回 `approval_conflict` 并附带权威审批状态，客户端应采纳权威状态并提示重新核对。高危命令不允许 `always_allow`（Host 规则拒绝，移动端也不展示该按钮）；`always_allow` 的规则由 Host 固定为审批所属会话（`sessionId = approval.sessionId`）、工具与命令字面完全匹配（`tool === approval.tool`、`commandPattern === approval.command`，不按正则或通配解释，旧库中的非字面量规则不再匹配），忽略客户端传入的 scope/sessionId 等范围字段，防止客户端扩大放行范围。
- 客户端重连后携带各会话本地 `lastSeq`（已应用事件游标，只由实际应用的事件推进）调 `/api/resync`：`delta` 时只补缺失事件并保持 seq 连续性，出现缺口或 `needSnapshot` 时回退 `/api/bootstrap` 全量快照并标记 `gapAfterSnapshot`（会话状态中供 UI 提示）。bootstrap 不推进已应用游标 `lastSeq`（只由实际应用的事件推进），快照响应中的 `lastSeq` 与各会话 `lastSeq` 表示服务器最新进度，客户端另存 `serverLastSeq`（取 `Math.max` 合并不回退）。allowRules 在 bootstrap 全量权威替换、`snapshot` 消息按 ruleId 合并、resync `needSnapshot` 时替换，确保刷新/重连后已放行规则仍可见。
- 本地 Host 网关接口鉴权：启动时使用 `AGENT_CONSOLE_LOCAL_TOKEN` 或随机生成 token；无论固定值还是随机值，启动时都会把当前 token 写入 `<dataDir>/local-token`（mode `0600`），其中固定值不自动轮换，随机值每次重启变化；并在所有返回的 HTML（含 SPA 回退）注入同值的 `<meta name="agent-console-local-token" content="...">`，属性值转义 `& " ' < >`；`/api/probes`、`/api/local-sessions`、`/api/bootstrap`、`/api/resync`、`/api/devices`（含 `/api/devices/:deviceId`）与 `/ws` 必须携带 Bearer、`x-agent-console-token` 或 `?token=`，否则 401/拒绝升级；`/api/health`、`/favicon.ico`、静态资源与 `/sdk/core-sdk.js` 无需 token。所有 HTTP 与 WS 升级校验 Host 头与 Origin（同源或配置的 allowed origins），Host 头仅信任 `localhost`/`127.0.0.1`/`::1`/绑定地址（忽略 `0.0.0.0`/`::`）以及 `AGENT_CONSOLE_ALLOWED_ORIGINS` 中的主机名，不再信任任意 IP；经 HTTPS 反代访问需配置 `AGENT_CONSOLE_ALLOWED_ORIGINS`，不满足返回 403；CORS 仅对可信 Origin 返回允许头。
- `packages/core-sdk` 封装连接/重试/断线重连、16ms 微批渲染、乐观用户消息（失败时清理并展示 `message.rejected`）、IndexedDB 离线缓存适配器（`cache` 选项）与状态派生 `canSendMessage/canApprove/canAlwaysAllow`。

### 6.4 本地 Host 网关接口（`host-agent/src/uplink/local-gateway.ts`，默认 `127.0.0.1:8787`）

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/health` | 无 | 主机信息、协议版本、已注册适配器摘要（仍需可信 Host/Origin） |
| `GET` | `/api/devices` | 本地 token | 代理云端 `GET /api/host/devices`，返回 `{devices}`；未配置网关链路（`remoteDevices`）时 503；上游错误透传 HTTP 状态码 |
| `DELETE` | `/api/devices/:deviceId` | 本地 token | 代理云端 `DELETE /api/host/devices/:deviceId`，移除设备并返回 `{ok, deviceId, revokedAt}`；未配置网关链路 503，缺少 deviceId 400，上游错误透传状态码 |
| `GET` | `/api/probes` | 本地 token | `{adapters:[{id, displayName, capabilities, probe, discovered}]}`，移动端新建会话据此展示适配器能力（不硬编码名称） |
| `GET` | `/api/bootstrap`、`POST /api/resync` | 本地 token | 与云端同形状的同步接口；本地 `/api/bootstrap` 在启用本机会话注入时可携带 `localSessions`（结构同 `/api/local-sessions`） |
| `GET` | `/api/local-sessions` | 本地 token | 只读发现本机 8 个 CLI（claude、cbc、qodercli、agy、dsh、opencode、codex、gemini）已有/运行中会话；支持 `cli`（逗号分隔筛选）、`refresh`（`1`/`true`/`yes` 跳过 2s 缓存）、`limit`（每页条数，默认 100，最大 5000）与 `offset`（跳过条数，默认 0）；返回 `{generatedAt, sessions, errors, counts, statusCounts, partial, total, returned, offset, limit, truncated, hasMore}`，其中 `counts` 为分页前各 CLI 及 `counts.total` 的总发现数、`statusCounts` 为分页前各状态（含 Host 侧 overlay 状态调整）汇总，`sessions` 为当前页，`truncated`/`hasMore` 表示 `offset + returned < total`；与 Host 自身会话区分；仅元数据（无正文），`waiting_approval`/`needsApproval` 仅在有明确证据时设置（如 Claude `sessions/<pid>.json` 的 `waiting`+`waitingFor` 权限且 pid 存活、socket 存在），残留会话标记 `stale`；外部 hooks 入口登记的会话会合并覆盖 `origin:"external-terminal"`、`hostSessionId`、`pendingApprovals`、`lastApproval`、`approvalKnown`/`needsApproval`/`approvalHint`、`statusSource:"external-hook"`、`evidence:["external-hook","external-hook-approval"]`、`resumable:false` 与 `importBlockedReason`，未匹配到本机扫描结果的外部会话在 `offset=0` 时以合成条目追加并计入 `counts/total` |
| `GET` | `/sdk/core-sdk.js` | 无 | 读取 `AGENT_CONSOLE_SDK_BUNDLE`（默认 `packages/core-sdk/dist/browser/core-sdk.js`），未构建返回 404 文案 |
| `GET` | `/ws` | 本地 token（Bearer / `x-agent-console-token` / `?token=`） | 本地客户端 WebSocket，仍校验 Host/Origin |
| `GET` | `/*` | 无（HTML 注入本地 token meta） | `AGENT_CONSOLE_STATIC_DIR` 静态目录（默认 debug-web，可切移动端 PWA），无扩展名回退 `index.html`，防目录穿越 |

本地网关 token 可通过 `AGENT_CONSOLE_LOCAL_TOKEN` 固定；未设置时每次启动随机生成。无论固定或随机，启动时都会把当前 token 写入 `<dataDir>/local-token`（mode 0600）——固定值不自动轮换，随机值重启后变化——并在页面 HTML 注入同值 meta；页面/app.js 从 `<meta name="agent-console-local-token">` 读取并自动附加到 API/WS；`AGENT_CONSOLE_ALLOWED_ORIGINS` 可配置额外允许来源（其主机名同时用于 Host 头校验）。本地网关通过 WS 推送 `event` 与 `ack refId:"session.update"`（会话状态增量），与云端协议兼容。

### 6.5 外部终端 hooks 审批入口（`host-agent/src/external-hooks/server.ts`，仅 `127.0.0.1`）

Host 启动时额外创建一个仅监听回环地址的外部 hooks HTTP 服务（默认随机端口，`AGENT_CONSOLE_EXTERNAL_HOOK_PORT` 可指定 0–65535；非法值启动报错），用于审批中控台之外启动的 Claude 终端会话。数据目录 `<dataDir>` 下写入：

- `external-hooks.json`（mode `0600`，发现文件）：`{version:1, protocol:"agent-console-external-hooks-v1", url:"http://127.0.0.1:<port>/hook", tokenFile:"external-hooks-token", tokenPath:"<abs>", pid, startedAt, supportedEvents:["PermissionRequest","PreToolUse"]}`；不包含 token 明文。
- `external-hooks-token`（mode `0600`）：随机 token。token 不进入 Host 日志、发现文件或界面；退出/停止时清理发现与 token 文件，并让其登记会话的未决审批过期（`expired`）。

HTTP 契约（`POST /hook` 或 `/v1/hook`）：

- 鉴权：`x-agent-console-hook-token: <token>` 或 `Authorization: Bearer <token>`；缺失/错误返回 401。带 `Origin` 头的请求一律拒绝（403）。请求体上限 1MB（超出 413），非法 JSON 返回 400，仅接受 POST。
- 请求体为 Claude Code hook stdin JSON（`hook_event_name`、`session_id`、`cwd`、`tool_name`、`tool_input`、`permission_mode` 等）；未知事件返回 200 `{}`。
- `PreToolUse`：登记/更新外部会话元数据（`session_id`/cwd/脱敏后的工具摘要、标题），不创建审批、不输出决定；返回 200 `{}`。`AskUserQuestion` 在 Claude adapter 内部 PreToolUse bridge 中创建审批并以 `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":{...原 input, answers}}}` 回传答案（拒绝时 `permissionDecision:"deny"`）。
- `PermissionRequest`：调用 Host 审批管理器创建正式 Approval（归属该外部会话的 synthetic Host 会话，`approval.requested` 进入通用事件流，会话进入 `waiting_approval` 并同步 `pendingApprovals`；审批不结束会话，不发送 `session.ended`）。用户通过 debug-web 或移动端 `approve/reject/always_allow` 决定后：
  - 允许/总是允许：200，`{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`；`AskUserQuestion` 的允许输出附带 `updatedInput`（原 `questions` 加 `answers`），即 `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","updatedInput":{...}}}}`；
  - 拒绝：200，`{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"<原因>"}}}`；
  - 等待超时或 Host 关闭导致审批过期：204 无响应体（forwarder 不输出，Claude 回落终端权限弹窗）；会话随后回到运行状态，审批以 `expired` 记录。
- `approval.resolved` 事件载荷包含 `reason`（拒绝原因或规则说明）与 `decidedOn`（`"approve"`/`"reject"`/`"always_allow"`/`"allow_rule"`/`"expired"` 等），供本机会话列表与客户端展示最近审批结果；客户端将 `AskUserQuestion` 的 `command` 原始 JSON 清洗为可读问题/选项与答案。
- 内部 `PreToolUse` 的 hook 输出保持 `permissionDecision`（`allow`/`deny`），`PermissionRequest` 使用 `decision.behavior`；外部 forwarder 对不可达/缺失发现文件/鉴权失败/超时/204/非 200/响应解析失败均 exit 0 且 stdout 为空（fail-to-terminal），不阻塞外部终端。
