export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildEndedInfo(event) {
  const p = event?.payload ?? {};
  const failed =
    p.reason === "error" ||
    (p.reason !== "stopped" && typeof p.exitCode === "number" && p.exitCode !== 0);
  return {
    failed,
    reason: typeof p.reason === "string" ? p.reason : "",
    exitCode: typeof p.exitCode === "number" ? p.exitCode : null,
    signal: typeof p.signal === "string" ? p.signal : null,
    summary: typeof p.summary === "string" ? p.summary : "",
    at: event?.ts ?? Date.now(),
  };
}

export function endedInfoText(ended) {
  if (!ended) return "";
  const parts = [];
  if (ended.reason) parts.push(ended.reason);
  if (typeof ended.exitCode === "number") parts.push(`exit ${ended.exitCode}`);
  if (ended.signal) parts.push(`signal ${ended.signal}`);
  return parts.join(" / ");
}

export function resumeBlockedReason(session) {
  if (!session) return "";
  const caps = session.capabilities ?? {};
  if (!caps.resume && !caps.attachExisting) return "该适配器不支持恢复会话";
  if (["starting", "running", "waiting_approval", "waiting_input"].includes(session.status)) {
    return "会话仍在运行，无需恢复";
  }
  if (session.status === "failed" && !String(session.nativeKey ?? "").trim()) {
    return "该会话没有 nativeKey（启动即失败），请修正后新建会话";
  }
  return "";
}

export function canResumeSession(session) {
  return Boolean(session) && resumeBlockedReason(session) === "";
}

export function approvalCanAlwaysAllow(approval) {
  return approval?.risk !== "high";
}

export function approvalCardHtml(a) {
  const esc = escapeHtml;
  const sessionAttr = a.sessionId ? ` data-session-id="${esc(a.sessionId)}"` : "";
  const actions = [
    `<button class="primary" data-action="approve" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}"${sessionAttr}>批准</button>`,
    `<button class="danger" data-action="reject" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}"${sessionAttr}>拒绝</button>`,
  ];
  if (approvalCanAlwaysAllow(a)) {
    actions.push(
      `<button class="warn" data-action="always_allow" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}"${sessionAttr}>总是允许(24h)</button>`,
    );
  }
  const note = approvalCanAlwaysAllow(a)
    ? ""
    : `<div class="note">高危命令不可自动放行，仅支持批准或拒绝。</div>`;
  return `<div class="approval-card ${a.risk === "high" ? "high" : ""}" data-approval-card="${esc(a.approvalId)}">
      <div><strong>待审批</strong> · ${esc(a.tool)} · 风险 <span class="badge">${esc(a.risk)}</span> · rev ${esc(a.revision)} · ${esc(a.approvalId)}</div>
      <div class="cmd">${esc(a.command)}</div>
      <div class="muted">过期时间 ${esc(new Date(a.expiresAt).toLocaleTimeString())}</div>
      <div class="actions">${actions.join("")}</div>
      <div class="reject-reason-row"><input type="text" class="reject-reason-input" data-reject-reason="${esc(a.approvalId)}" placeholder="拒绝原因（可选）" /></div>
      ${note}
    </div>`;
}

export function approvalResultLabel(info) {
  if (!info) return "";
  if (info.status === "approved") {
    return info.decidedOn === "allow_rule" ? "已自动允许" : "已批准";
  }
  if (info.status === "rejected") return "已拒绝";
  if (info.status === "expired") return "已过期 / 等待超时";
  if (info.status === "pending") return "待审批";
  return String(info.status || "未知");
}

function findOpenMessage(messages, messageId) {
  let found = null;
  for (const rec of messages.values()) {
    if (rec.messageId !== messageId || rec.final) continue;
    if (!found || (rec.firstSeq ?? 0) > (found.firstSeq ?? 0)) found = rec;
  }
  return found;
}

function hasMessageId(messages, messageId) {
  for (const rec of messages.values()) {
    if (rec.messageId === messageId) return true;
  }
  return false;
}

function createMessageRecord(messages, event, role, content, final) {
  const messageId = event.payload.messageId;
  const key = hasMessageId(messages, messageId) ? `${messageId}#${event.seq}` : messageId;
  const record = {
    key,
    messageId,
    role,
    content,
    final,
    interrupted: false,
    firstSeq: event.seq,
    lastSeq: event.seq,
    updatedAt: event.ts,
  };
  messages.set(key, record);
  return record;
}

export function messageStateLabel(record) {
  if (!record) return "streaming";
  if (record.interrupted) return "interrupted";
  return record.final ? "final" : "streaming";
}

export function finalizeOpenMessages(messages, event) {
  let finalized = 0;
  for (const record of messages.values()) {
    if (record.final) continue;
    record.final = true;
    record.interrupted = true;
    record.lastSeq = Math.max(record.lastSeq ?? 0, event?.seq ?? 0);
    record.updatedAt = Math.max(record.updatedAt ?? 0, event?.ts ?? 0);
    finalized += 1;
  }
  return finalized;
}

export function applyMessageEvent(messages, event) {
  if (event.type !== "message.delta" && event.type !== "message.final") return null;
  const messageId = event.payload.messageId;
  if (event.type === "message.delta") {
    let record = findOpenMessage(messages, messageId);
    if (!record) record = createMessageRecord(messages, event, "assistant", "", false);
    record.content += event.payload.delta;
    record.lastSeq = event.seq;
    record.updatedAt = event.ts;
    return record;
  }
  let record = findOpenMessage(messages, messageId);
  if (!record) {
    record = createMessageRecord(messages, event, event.payload.role || "assistant", "", true);
  }
  record.role = event.payload.role || record.role || "assistant";
  record.content = event.payload.content;
  record.final = true;
  record.interrupted = event.payload.interrupted === true;
  record.lastSeq = event.seq;
  record.updatedAt = event.ts;
  return record;
}

export function createThrottler(fn, delayMs = 50, timers = {}) {
  const setT = timers.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
  const clearT = timers.clearTimeout ?? ((id) => clearTimeout(id));
  let timer = null;
  return {
    schedule(immediate = false) {
      if (immediate) {
        if (timer !== null) {
          clearT(timer);
          timer = null;
        }
        fn();
        return;
      }
      if (timer !== null) return;
      timer = setT(() => {
        timer = null;
        fn();
      }, delayMs);
    },
    flush() {
      if (timer !== null) {
        clearT(timer);
        timer = null;
      }
      fn();
    },
    cancel() {
      if (timer !== null) {
        clearT(timer);
        timer = null;
      }
    },
  };
}

export const LOCAL_CLI_META = {
  claude: { name: "Claude Code", icon: "Cl" },
  cbc: { name: "CodeBuddy Code", icon: "Cb" },
  qodercli: { name: "Qoder CLI", icon: "Qd" },
  agy: { name: "Agy", icon: "Ag" },
  dsh: { name: "DeepSeek Harness", icon: "Ds" },
  opencode: { name: "OpenCode", icon: "Oc" },
  codex: { name: "Codex CLI", icon: "Cx" },
  gemini: { name: "Gemini CLI", icon: "Ge" },
};

export const LOCAL_CLI_ORDER = Object.keys(LOCAL_CLI_META);

export function localCliMeta(cli) {
  return LOCAL_CLI_META[cli] ?? { name: String(cli || "CLI"), icon: String(cli || "?").slice(0, 2).toUpperCase() };
}

export const LOCAL_STATUS_LABELS = {
  running: "运行中",
  waiting_approval: "需要确认审批",
  waiting_input: "等待输入",
  idle: "空闲",
  unknown: "未知",
};

export function localStatusLabel(status) {
  return LOCAL_STATUS_LABELS[status] ?? String(status || "未知");
}

const LOCAL_STATUS_PRIORITY = {
  waiting_approval: 0,
  running: 1,
  waiting_input: 2,
  unknown: 3,
  idle: 4,
};

export function sortLocalSessions(sessions) {
  return [...(sessions || [])].sort((a, b) => {
    const rankA = LOCAL_STATUS_PRIORITY[a?.status] ?? 9;
    const rankB = LOCAL_STATUS_PRIORITY[b?.status] ?? 9;
    if (rankA !== rankB) return rankA - rankB;
    if (Boolean(a?.stale) !== Boolean(b?.stale)) return a?.stale ? 1 : -1;
    return (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0);
  });
}

export function filterLocalSessions(sessions, cliFilter) {
  const list = sortLocalSessions(sessions);
  if (!cliFilter || cliFilter === "all") return list;
  return list.filter((s) => s?.cli === cliFilter);
}

export function localSessionCounts(sessions) {
  const counts = { total: 0 };
  for (const cli of LOCAL_CLI_ORDER) counts[cli] = 0;
  for (const s of sessions || []) {
    if (!s?.cli) continue;
    counts[s.cli] = (counts[s.cli] ?? 0) + 1;
    counts.total += 1;
  }
  return counts;
}

export function localCliFilterOptionsHtml(selected, counts = {}) {
  const esc = escapeHtml;
  const current = selected && selected !== "all" ? selected : "all";
  const options = [`<option value="all"${current === "all" ? " selected" : ""}>全部 CLI (${counts.total ?? 0})</option>`];
  for (const cli of LOCAL_CLI_ORDER) {
    const meta = localCliMeta(cli);
    options.push(
      `<option value="${esc(cli)}"${current === cli ? " selected" : ""}>${esc(meta.name)} (${counts[cli] ?? 0})</option>`,
    );
  }
  return options.join("");
}

export function localSessionProgressText(session) {
  const p = session?.progress ?? {};
  const parts = [];
  if (typeof p.messageCount === "number" && p.messageCount > 0) parts.push(`消息 ${p.messageCount}`);
  if (typeof p.userMessageCount === "number" && typeof p.assistantMessageCount === "number" && p.userMessageCount + p.assistantMessageCount > 0) {
    parts.push(`用户/助手 ${p.userMessageCount}/${p.assistantMessageCount}`);
  }
  if (typeof p.stepCount === "number" && p.stepCount > 0) parts.push(`步骤 ${p.stepCount}`);
  if (typeof p.toolCallCount === "number" && p.toolCallCount > 0) parts.push(`工具 ${p.toolCallCount}`);
  if (typeof p.totalTokens === "number" && p.totalTokens > 0) parts.push(`tokens ${p.totalTokens}`);
  if (typeof p.estimatedCostUsd === "number" && p.estimatedCostUsd > 0) {
    parts.push(`费用 $${p.estimatedCostUsd.toFixed(4)}`);
  }
  return parts.join(" · ");
}

export function formatRelativeTime(ts, now = Date.now()) {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const diff = Math.max(0, now - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 7) return `${day} 天前`;
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const EVIDENCE_LABELS = {
  "status-field": "状态字段",
  "pid-alive": "进程存活",
  "pid-dead": "进程已退出",
  "socket-exists": "socket 存在",
  "socket-missing": "socket 不存在",
  "heartbeat-fresh": "心跳新鲜",
  "heartbeat-stale": "心跳过期",
  "waiting-for-permission": "waitingFor 含权限确认",
  "waiting-for-other": "waitingFor 非权限确认",
  "file-mtime": "文件修改时间",
  "file-mtime-recent": "文件近期修改",
  "sqlite-status-field": "SQLite 状态字段",
  "sqlite-row": "SQLite 记录",
  "sqlite-session-row": "SQLite session 表",
  "sqlite-session-field": "SQLite session 字段",
  "sqlite-event": "SQLite event 表",
  "sqlite-thread-row": "SQLite threads 表",
  "sqlite-thread-field": "SQLite threads 字段",
  "sqlite-thread-updated": "threads.updated_at",
  "state-updatedAt": "Qoder state updatedAt",
  "zstd-session": "dsh zstd 会话文件",
  "session-jsonl": "会话 JSONL",
  "rollout-jsonl": "Codex rollout JSONL",
  "archived": "已归档",
  "event-recent": "近期事件",
  "session-updated-recent": "会话近期更新",
  "session-updated": "会话更新时间",
  "updated-recent": "近期更新",
  "updated": "更新时间",
  "http-endpoint": "本地 HTTP 端点",
  "state-pid": "state 记录的进程",
  "process-matched": "匹配到 CLI 进程",
  "state-updatedAt-recent": "state 更新时间新鲜",
  "no-process-evidence": "无进程归属证据",
  "event-old": "事件已过期",
  "no-event-evidence": "无 event 记录",
  "compacting": "正在压缩上下文",
  "external-hook": "外部 hook",
  "external-hook-approval": "外部 hook 审批",
};

export function localEvidenceText(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return "";
  return evidence.map((item) => EVIDENCE_LABELS[item] ?? String(item)).join(" / ");
}

export function localSessionCardHtml(session, now = Date.now(), approvals = []) {
  const esc = escapeHtml;
  const s = session || {};
  const meta = localCliMeta(s.cli);
  const status = s.status || "unknown";
  const statusLabel = localStatusLabel(status);
  const external = s.origin === "external-terminal";
  const mergedApprovals = new Map();
  for (const item of Array.isArray(s.pendingApprovals) ? s.pendingApprovals : []) {
    if (item?.approvalId) mergedApprovals.set(item.approvalId, item);
  }
  for (const item of Array.isArray(approvals) ? approvals : []) {
    if (item?.approvalId) mergedApprovals.set(item.approvalId, item);
  }
  const approvalList = [...mergedApprovals.values()];
  const pendingApprovals = approvalList.filter((a) => a.status === "pending");
  const lastApproval =
    approvalList.filter((a) => a.status !== "pending").slice(-1)[0] || s.lastApproval || null;
  const waitingApproval =
    pendingApprovals.length > 0 || (status === "waiting_approval" && s.needsApproval === true);
  const progressText = localSessionProgressText(s);
  const evidenceText = localEvidenceText(s.evidence);
  const cwd = s.projectPath || s.cwd || "";
  const relative = formatRelativeTime(s.lastActivityAt || s.updatedAt, now);
  const approvalLine =
    pendingApprovals.length > 0
      ? `<div class="local-approval"><span class="alert-mark">!</span>需要确认审批${pendingApprovals[0].tool ? ` · ${esc(pendingApprovals[0].tool)}` : ""}${s.approvalHint ? ` · ${esc(s.approvalHint)}` : ""}</div>
        ${pendingApprovals
          .map((a) =>
            approvalCardHtml({
              ...a,
              sessionId: a.sessionId || s.hostSessionId || "",
            }),
          )
          .join("")}`
      : waitingApproval
        ? `<div class="local-approval"><span class="alert-mark">!</span>需要确认审批${s.approvalHint ? ` · ${esc(s.approvalHint)}` : ""}</div>`
        : s.approvalKnown
          ? `<div class="local-note">审批：当前无待确认项</div>`
          : `<div class="local-note">审批：无法从本地元数据判断</div>`;
  const lastApprovalHtml =
    lastApproval && (external || lastApproval.status === "rejected" || lastApproval.status === "expired")
      ? `<div class="local-approval-result approval-status-${esc(lastApproval.status)}">最近审批（${esc(lastApproval.tool || "工具")}）：${esc(approvalResultLabel(lastApproval))}${lastApproval.reason ? ` · 原因 ${esc(lastApproval.reason)}` : ""}${lastApproval.status === "expired" ? " · 已回落终端权限弹窗" : ""}</div>`
      : "";
  const externalNote = external
    ? `<div class="local-note">来源：外部终端会话（由终端进程管理，权限请求经本机 hooks 转发）</div>`
    : "";
  const actionHtml =
    s.resumable && !s.importBlockedReason
      ? `<button type="button" class="primary local-import-btn" data-action="import-local" data-local-id="${esc(s.id)}">导入/续聊</button>`
      : `<div class="local-blocked">${esc(s.importBlockedReason || "当前无法导入/续聊")}</div>`;
  return `<div class="local-session-card ${waitingApproval ? "needs-approval" : ""} ${s.stale ? "stale" : ""} ${external ? "external-terminal" : ""}" data-local-id="${esc(s.id)}"${s.hostSessionId ? ` data-host-session-id="${esc(s.hostSessionId)}"` : ""}>
    <div class="row">
      <div class="local-cli">
        <span class="cli-icon cli-${esc(s.cli)}">${esc(meta.icon)}</span>
        <span class="cli-name">${esc(meta.name)}</span>
      </div>
      <div class="local-badges">
        ${external ? `<span class="badge local-origin-external">外部终端</span>` : ""}
        ${s.stale ? `<span class="badge local-stale">残留</span>` : ""}
        <span class="badge status-${esc(status)} local-status-${esc(status)}">${esc(statusLabel)}</span>
      </div>
    </div>
    <div class="local-title">${esc(s.title || s.sessionId || "未命名会话")}</div>
    ${cwd ? `<div class="sub local-cwd" title="${esc(cwd)}">${esc(cwd)}</div>` : `<div class="sub muted">未记录项目路径</div>`}
    ${progressText ? `<div class="sub">进度：${esc(progressText)}</div>` : `<div class="sub muted">暂无进度计数</div>`}
    ${externalNote}
    ${approvalLine}
    ${lastApprovalHtml}
    ${s.stale ? `<div class="local-note">残留记录：不计为运行中或待审批（${esc(evidenceText || "依据不足")}）</div>` : ""}
    <div class="sub muted">最后活动 ${esc(relative)} · 来源 ${esc(s.statusSource || "未知")}${evidenceText ? ` · 依据 ${esc(evidenceText)}` : ""}</div>
    <div class="local-actions">${actionHtml}</div>
  </div>`;
}

export function localLoadMoreHtml(loaded, total, hasMore) {
  if (!hasMore) return "";
  const remaining = Math.max(0, Number(total || 0) - Number(loaded || 0));
  return `<button type="button" class="ghost local-load-more" data-action="load-more-local">加载更多${remaining > 0 ? `（剩余 ${remaining}）` : ""}</button>`;
}
