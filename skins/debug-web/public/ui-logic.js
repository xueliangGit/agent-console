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
  const actions = [
    `<button class="primary" data-action="approve" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}">批准</button>`,
    `<button class="danger" data-action="reject" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}">拒绝</button>`,
  ];
  if (approvalCanAlwaysAllow(a)) {
    actions.push(
      `<button class="warn" data-action="always_allow" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}">总是允许(24h)</button>`,
    );
  }
  const note = approvalCanAlwaysAllow(a)
    ? ""
    : `<div class="note">高危命令不可自动放行，仅支持批准或拒绝。</div>`;
  return `<div class="approval-card ${a.risk === "high" ? "high" : ""}">
      <div><strong>待审批</strong> · ${esc(a.tool)} · 风险 <span class="badge">${esc(a.risk)}</span> · rev ${esc(a.revision)} · ${esc(a.approvalId)}</div>
      <div class="cmd">${esc(a.command)}</div>
      <div class="muted">过期时间 ${esc(new Date(a.expiresAt).toLocaleTimeString())}</div>
      <div class="actions">${actions.join("")}</div>
      ${note}
    </div>`;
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
