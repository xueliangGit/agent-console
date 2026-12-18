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

export function sendBlockedReason(session) {
  if (!session) return "未选择会话";
  const extra =
    session.extra && typeof session.extra === "object" ? session.extra : {};
  if (extra.source === "external-terminal") {
    return "外部终端会话不在控制台托管，不能发消息，仅转发审批";
  }
  if (
    extra.readOnly === true ||
    extra.source === "local-discovery" ||
    extra.origin === "local-discovery" ||
    extra.readOnly === "true"
  ) {
    return "本机发现会话为只读，不能直接发送消息，请先导入/续聊";
  }
  if (session.archivedAt) return "会话已归档，不能发送消息";
  if (session.status === "failed") {
    if (!String(session.nativeKey ?? "").trim()) {
      return "该会话没有 nativeKey（启动即失败），不能发送消息，请修正后新建会话";
    }
    return "会话已失败，不能发送消息，请先恢复会话";
  }
  if (session.status === "done") return "会话已结束，不能发送消息，请先恢复会话后再继续";
  if (session.blockedReason) {
    return `会话受限（${session.blockedReason}），不能发送消息`;
  }
  const caps = session.capabilities;
  if (caps && caps.approval === "none" && caps.spawn === false && caps.attachExisting === false) {
    return "该会话为只读记录，不能发送消息";
  }
  return "";
}

export function approvalCanAlwaysAllow(approval) {
  return (
    approval?.risk !== "high" &&
    String(approval?.tool ?? "").toLowerCase() !== "askuserquestion"
  );
}

export function normalizeAskQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const question = typeof item.question === "string" ? item.question.trim() : "";
    if (!question) continue;
    const options = [];
    if (Array.isArray(item.options)) {
      for (const rawOption of item.options.slice(0, 50)) {
        if (!rawOption || typeof rawOption !== "object") continue;
        const label = typeof rawOption.label === "string" ? rawOption.label.trim() : "";
        if (!label) continue;
        options.push({
          label,
          description: typeof rawOption.description === "string" ? rawOption.description.trim() : "",
        });
      }
    }
    out.push({
      question,
      header: typeof item.header === "string" ? item.header.trim() : "",
      options,
      multiSelect: item.multiSelect === true,
    });
  }
  return out;
}

export function parseAskUserQuestion(approval) {
  const isAsk = String(approval?.tool ?? "").toLowerCase() === "askuserquestion";
  if (!isAsk) return { isAsk: false, valid: false, questions: [] };
  let raw = approval?.questions;
  if (!Array.isArray(raw)) {
    const command = typeof approval?.command === "string" ? approval.command.trim() : "";
    if (command.startsWith("{") || command.startsWith("[")) {
      try {
        const parsed = JSON.parse(command);
        raw = Array.isArray(parsed?.questions)
          ? parsed.questions
          : Array.isArray(parsed)
            ? parsed
            : undefined;
      } catch {
        raw = undefined;
      }
    }
  }
  const questions = normalizeAskQuestions(raw);
  return { isAsk: true, valid: questions.length > 0, questions };
}

export function resolveAskAnswer(question, selectedLabels, otherText) {
  const multi = question?.multiSelect === true;
  const validLabels = new Set((question?.options ?? []).map((o) => o.label));
  const selected = [];
  for (const label of Array.isArray(selectedLabels) ? selectedLabels : []) {
    const value = String(label ?? "").trim();
    if (!value) continue;
    if (validLabels.size > 0 && !validLabels.has(value)) continue;
    if (!selected.includes(value)) selected.push(value);
  }
  const other = String(otherText ?? "").trim();
  if (other) {
    if (multi && selected.length > 0) return [...selected, other].filter((v, i, arr) => arr.indexOf(v) === i).join(", ");
    return other;
  }
  return selected.join(", ");
}

export function buildAskUserAnswers(questions, stateByIndex) {
  const answers = {};
  const missing = [];
  const list = Array.isArray(questions) ? questions : [];
  const readState = (index) => {
    if (Array.isArray(stateByIndex)) return stateByIndex[index] ?? {};
    if (!stateByIndex || typeof stateByIndex !== "object") return {};
    return stateByIndex[index] ?? stateByIndex[String(index)] ?? {};
  };
  list.forEach((question, index) => {
    const state = readState(index) ?? {};
    const selected = state.selected ?? state.selectedLabels ?? [];
    const other = state.other ?? state.otherText ?? "";
    const answer = resolveAskAnswer(question, selected, other);
    if (!answer) {
      missing.push(index);
      return;
    }
    answers[question.question] = answer;
  });
  return { ok: missing.length === 0 && list.length > 0, answers, missing };
}

function askQuestionsHtml(approvalId, questions) {
  const esc = escapeHtml;
  return `<div class="ask-questions">
    ${questions
      .map((q, index) => {
        const inputType = q.multiSelect ? "checkbox" : "radio";
        const optionsHtml = q.options.length
          ? `<div class="ask-options">${q.options
              .map(
                (option) => `<label class="ask-option">
                  <input type="${inputType}" class="ask-option-input" name="ask-${esc(approvalId)}-${index}" value="${esc(option.label)}" data-question-index="${index}" />
                  <span class="ask-option-text">
                    <span class="ask-option-label">${esc(option.label)}</span>
                    ${option.description ? `<span class="ask-option-desc muted">${esc(option.description)}</span>` : ""}
                  </span>
                </label>`,
              )
              .join("")}</div>`
          : `<div class="muted ask-no-options">未提供可选项，请在下方填写回答。</div>`;
        return `<div class="ask-question-item" data-question-index="${index}">
          ${q.header ? `<div class="ask-header">${esc(q.header)}</div>` : ""}
          <div class="ask-question">${esc(q.question)}${q.multiSelect ? ' <span class="badge">多选</span>' : ""}</div>
          ${optionsHtml}
          <label class="ask-other-label">其他回答
            <input type="text" class="ask-other-input" data-question-index="${index}" placeholder="输入自定义回答" />
          </label>
        </div>`;
      })
      .join("")}
  </div>`;
}

export function approvalCardHtml(a) {
  const esc = escapeHtml;
  const sessionAttr = a.sessionId ? ` data-session-id="${esc(a.sessionId)}"` : "";
  const ask = parseAskUserQuestion(a);
  const rejectButton = `<button class="danger" data-action="reject" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}"${sessionAttr}>拒绝</button>`;
  if (ask.isAsk) {
    const actions = ask.valid
      ? [
          `<button class="primary" data-action="submit-answers" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}"${sessionAttr}>提交回答</button>`,
          rejectButton,
        ]
      : [rejectButton];
    const body = ask.valid
      ? askQuestionsHtml(a.approvalId, ask.questions)
      : `<div class="ask-degraded">问题内容无法解析，无法生成答案；可拒绝该请求让会话继续处理。</div>`;
    return `<div class="approval-card ask-user-question ${a.risk === "high" ? "high" : ""}" data-approval-card="${esc(a.approvalId)}">
      <div><strong>待审批</strong> · ${esc(a.tool)} · 风险 <span class="badge">${esc(a.risk)}</span> · rev ${esc(a.revision)} · ${esc(a.approvalId)}</div>
      ${body}
      <div class="muted">过期时间 ${esc(new Date(a.expiresAt).toLocaleTimeString())}</div>
      <div class="actions">${actions.join("")}</div>
      <div class="reject-reason-row"><input type="text" class="reject-reason-input" data-reject-reason="${esc(a.approvalId)}" placeholder="拒绝原因（可选）" /></div>
    </div>`;
  }
  const actions = [
    `<button class="primary" data-action="approve" data-approval-id="${esc(a.approvalId)}" data-revision="${esc(a.revision)}"${sessionAttr}>批准</button>`,
    rejectButton,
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

export function approvalSummaryText(approval) {
  if (!approval) return "";
  const ask = parseAskUserQuestion(approval);
  if (ask.isAsk) {
    if (!ask.valid) return "问题内容无法解析";
    return ask.questions
      .map((q) => {
        const header = q.header ? `[${q.header}] ` : "";
        const options = q.options.length
          ? `（选项：${q.options.map((o) => o.label).join(" / ")}${q.multiSelect ? "，多选" : ""}）`
          : "（自由回答）";
        return `${header}${q.question}${options}`;
      })
      .join("；");
  }
  const command = String(approval.command ?? "");
  return command.length > 80 ? `${command.slice(0, 80)}…` : command;
}

export function approvalAnswersText(approval) {
  const answers = approval?.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return "";
  const entries = Object.entries(answers).filter(([, value]) => typeof value === "string" && value);
  if (entries.length === 0) return "";
  return entries.map(([question, answer]) => `${question} → ${answer}`).join("；");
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
  const comm = overviewCommunicationHint({
    kind: external ? "external" : "local",
    source: external ? "external-terminal" : "local",
    local: s,
    raw: s,
    cli: s.cli,
  });
  const commHtml = `<div class="overview-comm comm-${esc(comm.channel)}">
      <div class="overview-comm-label">${esc(comm.label)}</div>
      <div class="overview-comm-detail muted">${esc(comm.detail)}</div>
    </div>`;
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
    ${commHtml}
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

export const OVERVIEW_PAGE_SIZE = 50;

export const OVERVIEW_STATUS_LABELS = {
  waiting_approval: "等待审批",
  running: "运行中",
  idle: "空闲",
  failed: "失败",
  unknown: "未知",
  stale: "残留",
};

export function overviewStatusLabel(status) {
  return OVERVIEW_STATUS_LABELS[status] ?? String(status || "未知");
}

export function normalizeOverviewStatus(status, pendingCount = 0, stale = false) {
  if (pendingCount > 0) return "waiting_approval";
  if (stale) return "stale";
  switch (status) {
    case "waiting_approval":
      return "waiting_approval";
    case "running":
    case "starting":
    case "waiting_input":
      return "running";
    case "idle":
    case "done":
      return "idle";
    case "failed":
      return "failed";
    case "stale":
      return "stale";
    default:
      return "unknown";
  }
}

function overviewApprovalList(approvals) {
  if (!approvals) return [];
  if (Array.isArray(approvals)) return approvals.filter(Boolean);
  if (approvals instanceof Map) return [...approvals.values()].filter(Boolean);
  if (typeof approvals === "object") return Object.values(approvals).filter(Boolean);
  return [];
}

function hostProgressText(session) {
  const parts = [];
  if (typeof session.lastSeq === "number" && session.lastSeq > 0) parts.push(`seq ${session.lastSeq}`);
  const usage = session.usage;
  if (usage && typeof usage === "object") {
    const tokens =
      typeof usage.totalTokens === "number" && usage.totalTokens > 0
        ? usage.totalTokens
        : (Number(usage.inputTokens) || 0) + (Number(usage.outputTokens) || 0);
    if (tokens > 0) parts.push(`tokens ${tokens}`);
  }
  const step = session.step;
  if (step && typeof step === "object") {
    const label = step.label || step.tool || step.kind;
    if (label) parts.push(`step ${label}`);
  }
  if (session.model) parts.push(session.model);
  return parts.join(" · ");
}

export function buildOverviewEntries({ hostSessions = [], approvals = [], localSessions = [] } = {}) {
  const approvalList = overviewApprovalList(approvals);
  const locals = Array.isArray(localSessions) ? localSessions.filter(Boolean) : [];
  const hosts = Array.isArray(hostSessions) ? hostSessions.filter(Boolean) : [];
  const overlaidHostIds = new Set(
    locals
      .filter((s) => s.origin === "external-terminal" && s.hostSessionId)
      .map((s) => String(s.hostSessionId)),
  );

  const entries = [];
  for (const session of hosts) {
    if (!session?.sessionId) continue;
    const extra = session.extra && typeof session.extra === "object" ? session.extra : {};
    const isExternal = extra.source === "external-terminal";
    if (isExternal && overlaidHostIds.has(String(session.sessionId))) continue;
    const pending = approvalList.filter(
      (a) => a.status === "pending" && a.sessionId === session.sessionId,
    );
    const status = normalizeOverviewStatus(session.status, pending.length, false);
    entries.push({
      key: `host:${session.sessionId}`,
      kind: "host",
      source: isExternal ? "external-terminal" : "host",
      sourceLabel: isExternal ? "外部终端" : "Host 会话",
      sessionId: session.sessionId,
      hostSessionId: session.sessionId,
      localId: null,
      cli: session.agent || "unknown",
      title: session.title || session.sessionId,
      cwd: session.projectPath || "",
      status,
      stale: false,
      updatedAt: Number(session.updatedAt) || 0,
      progressText: hostProgressText(session),
      pendingApprovals: pending,
      local: null,
      raw: session,
    });
  }

  for (const session of locals) {
    const localId = session.id || `${session.cli || "cli"}:${session.sessionId || ""}`;
    const hostSessionId = session.hostSessionId || null;
    const approvalMap = new Map();
    for (const item of Array.isArray(session.pendingApprovals) ? session.pendingApprovals : []) {
      if (!item?.approvalId) continue;
      if ((item.status ?? "pending") !== "pending") continue;
      approvalMap.set(item.approvalId, {
        ...item,
        sessionId: item.sessionId || hostSessionId || localId,
      });
    }
    if (hostSessionId) {
      for (const item of approvalList) {
        if (!item?.approvalId || item.sessionId !== hostSessionId || item.status !== "pending") continue;
        approvalMap.set(item.approvalId, item);
      }
    }
    const pending = [...approvalMap.values()];
    const isExternal = session.origin === "external-terminal";
    const status = normalizeOverviewStatus(
      session.status,
      pending.length,
      session.stale === true,
    );
    entries.push({
      key: `local:${localId}`,
      kind: isExternal ? "external" : "local",
      source: isExternal ? "external-terminal" : "local",
      sourceLabel: isExternal ? "外部终端" : "本机发现",
      sessionId: hostSessionId || session.sessionId || localId,
      hostSessionId,
      localId,
      cli: session.cli || "unknown",
      title: session.title || session.sessionId || "未命名会话",
      cwd: session.projectPath || session.cwd || "",
      status,
      stale: session.stale === true,
      updatedAt: Number(session.lastActivityAt ?? session.updatedAt ?? 0) || 0,
      progressText: localSessionProgressText(session),
      pendingApprovals: pending,
      local: session,
      raw: session,
    });
  }
  return entries;
}

const OVERVIEW_STATUS_RANK = { waiting_approval: 0, running: 1 };

export function sortOverviewEntries(entries) {
  return [...(Array.isArray(entries) ? entries : [])].sort((a, b) => {
    const rankA = OVERVIEW_STATUS_RANK[a?.status] ?? 2;
    const rankB = OVERVIEW_STATUS_RANK[b?.status] ?? 2;
    if (rankA !== rankB) return rankA - rankB;
    const timeDiff = (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0);
    if (timeDiff !== 0) return timeDiff;
    return String(a?.key || "").localeCompare(String(b?.key || ""));
  });
}

export function filterOverviewEntries(entries, filters = {}) {
  const status = filters?.status && filters.status !== "all" ? filters.status : "";
  const cli = filters?.cli && filters.cli !== "all" ? filters.cli : "";
  const search = String(filters?.search ?? "").trim().toLowerCase();
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (!entry) return false;
    if (status && entry.status !== status) return false;
    if (cli && entry.cli !== cli) return false;
    if (search) {
      const hay = `${entry.title || ""}\n${entry.cwd || ""}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

export function overviewCounts(entries) {
  const counts = {
    total: 0,
    running: 0,
    waiting_approval: 0,
    idle: 0,
    failed: 0,
    unknown: 0,
    stale: 0,
    external: 0,
    byCli: {},
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    counts.total += 1;
    const status = entry.status in counts && entry.status !== "total" ? entry.status : "unknown";
    counts[status] = (counts[status] || 0) + 1;
    if (entry.source === "external-terminal") counts.external += 1;
    const cli = entry.cli || "unknown";
    counts.byCli[cli] = (counts.byCli[cli] || 0) + 1;
  }
  return counts;
}

export function paginateOverviewEntries(entries, visibleCount = OVERVIEW_PAGE_SIZE) {
  const list = Array.isArray(entries) ? entries : [];
  const n = Math.floor(Number(visibleCount));
  const visible = Number.isFinite(n) && n > 0 ? n : OVERVIEW_PAGE_SIZE;
  const items = list.slice(0, visible);
  const total = list.length;
  const hasMore = total > items.length;
  return { items, total, visible, hasMore, remaining: Math.max(0, total - items.length) };
}

export function overviewSummaryHtml(counts) {
  const esc = escapeHtml;
  const c = counts && typeof counts === "object" ? counts : {};
  const num = (key) => {
    const n = Number(c[key]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const waiting = num("waiting_approval");
  const failedAnomaly = num("failed") + num("unknown");
  const cards = [
    ["total", "总会话数", num("total"), ""],
    ["waiting_approval", "等待审批", waiting, waiting > 0 ? "highlight alert" : ""],
    ["running", "运行中", num("running"), ""],
    ["idle", "空闲", num("idle"), ""],
    ["failed_anomaly", "失败/异常", failedAnomaly, failedAnomaly > 0 ? "highlight failed" : ""],
    ["stale", "残留", num("stale"), ""],
  ];
  const cardsHtml = cards
    .map(
      ([key, label, value, extra]) => `<div class="summary-card ${extra}" data-summary="${esc(key)}">
        <div class="summary-label">${esc(label)}</div>
        <div class="summary-value">${esc(value)}</div>
      </div>`,
    )
    .join("");
  const byCli = c.byCli && typeof c.byCli === "object" ? c.byCli : {};
  const cliKeys = Object.keys(byCli).filter((key) => Number(byCli[key]) > 0);
  cliKeys.sort((a, b) => {
    const ia = LOCAL_CLI_ORDER.indexOf(a);
    const ib = LOCAL_CLI_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
  const chips = cliKeys.map(
    (cli) => `<span class="chip">${esc(localCliMeta(cli).name)} ${esc(byCli[cli])}</span>`,
  );
  if (num("external") > 0) {
    chips.push(`<span class="chip">外部终端 ${esc(num("external"))}</span>`);
  }
  const distribution = chips.length
    ? `<div class="overview-cli-dist muted">CLI 分布：${chips.join("")}</div>`
    : "";
  return `<div class="overview-summary-cards">${cardsHtml}</div>${distribution}`;
}

export function overviewCliOptionsHtml(counts, selected = "all") {
  const esc = escapeHtml;
  const current = selected && selected !== "all" ? String(selected) : "all";
  const byCli = counts?.byCli && typeof counts.byCli === "object" ? counts.byCli : {};
  const keys = [...LOCAL_CLI_ORDER];
  for (const key of Object.keys(byCli)) {
    if (!keys.includes(key)) keys.push(key);
  }
  const options = [
    `<option value="all"${current === "all" ? " selected" : ""}>全部 CLI${counts?.total ? ` (${esc(counts.total)})` : ""}</option>`,
  ];
  for (const cli of keys) {
    const count = Number(byCli[cli]) || 0;
    options.push(
      `<option value="${esc(cli)}"${current === cli ? " selected" : ""}>${esc(localCliMeta(cli).name)} (${esc(count)})</option>`,
    );
  }
  return options.join("");
}

export function overviewCommunicationHint(entry) {
  const e = entry || {};
  const raw = e.raw || e.local || {};
  const extra = raw.extra && typeof raw.extra === "object" ? raw.extra : {};
  const external =
    e.kind === "external" || e.source === "external-terminal" || extra.source === "external-terminal";
  if (external) {
    return {
      channel: "approval-only",
      canSend: false,
      canImport: false,
      label: "仅转发审批，不能在此发消息",
      detail:
        "原因：会话由外部终端进程托管，控制台不能注入输入（未启用本地 socket 注入）。替代：在此直接审批/回答，或回原终端操作；其他可续聊本机会话可导入后发消息。",
    };
  }
  if (
    e.kind === "local" ||
    extra.readOnly === true ||
    extra.source === "local-discovery" ||
    extra.origin === "local-discovery"
  ) {
    const local = e.local || raw;
    const resumable = Boolean(local?.resumable && !local?.importBlockedReason);
    if (resumable) {
      return {
        channel: "import-resume",
        canSend: false,
        canImport: true,
        label: "只读发现，导入/续聊后可发消息",
        detail: "本机发现会话未由控制台托管；点击“导入并续聊”恢复为 Host 会话后即可直接通信。",
      };
    }
    return {
      channel: "read-only",
      canSend: false,
      canImport: false,
      label: "只读发现，当前无法导入/续聊",
      detail: local?.importBlockedReason || "当前不可导入/续聊，请查看详情了解原因。",
    };
  }
  return {
    channel: "host",
    canSend: true,
    canImport: false,
    label: "Host 托管会话，可在此直接发消息",
    detail: "可在总览或对话中直接发送消息、审批和停止。",
  };
}

export function overviewEntryCardHtml(entry, now = Date.now()) {
  const esc = escapeHtml;
  const e = entry || {};
  const meta = localCliMeta(e.cli);
  const status = e.status || "unknown";
  const pending = (Array.isArray(e.pendingApprovals) ? e.pendingApprovals : []).filter(
    (a) => a && a.status === "pending",
  );
  const pendingHint = Math.max(Number(e.pendingCountHint) || 0, pending.length);
  const comm = overviewCommunicationHint(e);
  const approvalsHtml = pending
    .map((a) =>
      approvalCardHtml({
        ...a,
        sessionId: a.sessionId || e.hostSessionId || e.sessionId || "",
      }),
    )
    .join("");
  const progressText = e.progressText || "";
  const relative = formatRelativeTime(e.updatedAt, now);
  const actionLabel =
    e.kind === "host"
      ? "进入对话"
      : e.kind === "external"
        ? "查看详情"
        : comm.canImport
          ? "导入并续聊"
          : "查看";
  const attrs = `data-action="open-overview" data-entry-id="${esc(e.key || "")}" data-overview-kind="${esc(e.kind || "")}"${e.sessionId ? ` data-session-id="${esc(e.sessionId)}"` : ""}${e.localId ? ` data-local-id="${esc(e.localId)}"` : ""}${e.hostSessionId ? ` data-host-session-id="${esc(e.hostSessionId)}"` : ""}`;
  return `<article class="overview-card status-${esc(status)}${status === "waiting_approval" ? " needs-approval" : ""}${e.stale ? " stale" : ""}" data-overview-key="${esc(e.key || "")}">
    <div class="overview-card-main" role="button" tabindex="0" ${attrs}>
      <div class="overview-card-head">
        <div class="overview-card-id">
          <span class="cli-icon cli-${esc(e.cli)}">${esc(meta.icon)}</span>
          <span class="cli-name">${esc(meta.name)}</span>
          <span class="badge overview-source source-${esc(e.source || "")}">${esc(e.sourceLabel || e.source || "")}</span>
        </div>
        <div class="overview-card-badges">
          ${e.stale ? `<span class="badge local-stale">残留</span>` : ""}
          <span class="badge status-${esc(status)} overview-status">${esc(overviewStatusLabel(status))}</span>
          ${pendingHint > 0 ? `<span class="badge approval-count">待审批 ${esc(pendingHint)}</span>` : ""}
        </div>
      </div>
      <div class="overview-title">${esc(e.title || "未命名会话")}</div>
      ${e.cwd ? `<div class="sub muted overview-cwd" title="${esc(e.cwd)}">${esc(e.cwd)}</div>` : `<div class="sub muted">未记录项目路径</div>`}
      <div class="overview-meta muted">
        ${progressText ? `<span>进度：${esc(progressText)}</span>` : `<span>暂无进度计数</span>`}
        <span>最后活动 ${esc(relative || "未知")}</span>
      </div>
    </div>
    <div class="overview-comm comm-${esc(comm.channel)}">
      <div class="overview-comm-label">${esc(comm.label)}</div>
      <div class="overview-comm-detail muted">${esc(comm.detail)}</div>
    </div>
    ${pending.length > 0 ? `<div class="overview-approvals"><div class="local-approval"><span class="alert-mark">!</span>待审批 ${esc(pending.length)} 项</div>${approvalsHtml}</div>` : pendingHint > 0 ? `<div class="overview-approvals"><div class="local-note">待审批数据尚未同步，连接恢复后可在此审批。</div></div>` : ""}
    <div class="overview-card-actions">
      <button type="button" class="ghost" ${attrs}>${esc(actionLabel)}</button>
    </div>
  </article>`;
}
