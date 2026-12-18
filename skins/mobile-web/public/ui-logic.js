export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const STATUS_LABELS = {
  starting: "启动中",
  idle: "空闲",
  running: "运行中",
  waiting_approval: "待审批",
  waiting_input: "待输入",
  done: "已完成",
  failed: "失败",
};

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? String(status ?? "未知");
}

export const APPROVAL_STATUS_LABELS = {
  pending: "待审批",
  approved: "已批准",
  rejected: "已拒绝",
  expired: "已过期",
  superseded: "已被替代",
};

export function approvalStatusLabel(status) {
  return APPROVAL_STATUS_LABELS[status] ?? String(status ?? "未知");
}

export const ALLOW_RULE_STATUS_LABELS = {
  active: "生效中",
  revoked: "已撤销",
  expired: "已过期",
};

export function allowRuleStatus(rule, now = Date.now()) {
  if (!rule) return "expired";
  if (rule.revokedAt) return "revoked";
  if (Number(rule.expiresAt) <= Number(now)) return "expired";
  return "active";
}

export function allowRuleStatusLabel(rule, now = Date.now()) {
  return ALLOW_RULE_STATUS_LABELS[allowRuleStatus(rule, now)] ?? "未知";
}

export function allowRulesHtml(rules, now = Date.now(), options = {}) {
  const esc = escapeHtml;
  const list = Array.isArray(rules) ? rules.filter((rule) => rule && rule.ruleId) : [];
  if (list.length === 0) return "";
  const rank = (rule) => (allowRuleStatus(rule, now) === "active" ? 0 : 1);
  const sorted = [...list].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0) ||
      String(a.ruleId).localeCompare(String(b.ruleId)),
  );
  const activeCount = sorted.filter((rule) => allowRuleStatus(rule, now) === "active").length;
  const items = sorted
    .map((rule) => {
      const status = allowRuleStatus(rule, now);
      const expiry = Number(rule.expiresAt);
      const expiryText = Number.isFinite(expiry) ? formatCountdown(expiry, now) : "";
      let timing;
      if (status === "revoked") {
        timing = `已撤销 ${esc(formatTime(rule.revokedAt))} · 到期 ${esc(formatTime(expiry))}`;
      } else if (status === "expired") {
        timing = `已过期 · 到期 <span data-expires-at="${esc(rule.expiresAt)}">${esc(expiryText)}</span>`;
      } else {
        timing = `到期 <span data-expires-at="${esc(rule.expiresAt)}">${esc(expiryText)}</span>`;
      }
      const sessionText =
        options.includeSession && rule.sessionId
          ? ` · 会话 ${esc(rule.sessionId)}`
          : "";
      const revokeButton =
        status === "active"
          ? `<button type="button" class="btn danger-outline small" data-action="revoke-allow" data-rule-id="${esc(rule.ruleId)}"${
              rule.sessionId ? ` data-session-id="${esc(rule.sessionId)}"` : ""
            }>撤销</button>`
          : "";
      return `<li class="allow-rule-item status-${esc(status)}" data-rule-id="${esc(rule.ruleId)}">
        <div class="allow-rule-head">
          <span class="tag">${esc(rule.tool ?? "工具")}</span>
          <span class="tag ${status === "active" ? "" : "warn"}">${esc(allowRuleStatusLabel(rule, now))}</span>
          <code class="allow-rule-pattern">${esc(rule.commandPattern ?? "")}</code>
        </div>
        <div class="allow-rule-meta muted">${esc(rule.ruleId)} · ${timing}${sessionText}</div>
        ${revokeButton}
      </li>`;
    })
    .join("");
  return `<details class="extras-card allow-rules-card" open>
    <summary>放行规则（${esc(activeCount)} 生效 / ${esc(sorted.length)}）</summary>
    <ul class="allow-rule-list">${items}</ul>
  </details>`;
}

const STATUS_PRIORITY = {
  waiting_approval: 0,
  waiting_input: 1,
  failed: 2,
  running: 3,
  starting: 3,
  idle: 4,
  done: 5,
};

export function sessionPriority(session) {
  if (!session) return 99;
  if (session.archivedAt) return 6;
  if (
    Array.isArray(session.pendingApprovals) &&
    session.pendingApprovals.length > 0 &&
    session.status !== "done" &&
    session.status !== "failed"
  ) {
    return 0;
  }
  return STATUS_PRIORITY[session.status] ?? 5;
}

export function sessionNeedsUser(session) {
  if (!session || session.archivedAt) return false;
  return ["waiting_approval", "waiting_input", "failed"].includes(session.status);
}

export function compareSessions(a, b) {
  const pa = sessionPriority(a);
  const pb = sessionPriority(b);
  if (pa !== pb) return pa - pb;
  const ua = Number(a?.updatedAt ?? 0);
  const ub = Number(b?.updatedAt ?? 0);
  if (ua !== ub) return ub - ua;
  const ra = Number(a?.unread ?? 0);
  const rb = Number(b?.unread ?? 0);
  if (ra !== rb) return rb - ra;
  return String(a?.title ?? "").localeCompare(String(b?.title ?? ""), "zh-CN");
}

export function sortSessions(sessions) {
  return Array.isArray(sessions) ? [...sessions].sort(compareSessions) : [];
}

const RISK_RANK = { high: 0, medium: 1, low: 2 };

export function sortApprovals(approvals) {
  return [...(approvals ?? [])].sort((a, b) => {
    const ra = RISK_RANK[a?.risk] ?? 3;
    const rb = RISK_RANK[b?.risk] ?? 3;
    if (ra !== rb) return ra - rb;
    const ca = Number(a?.createdAt ?? 0);
    const cb = Number(b?.createdAt ?? 0);
    if (ca !== cb) return ca - cb;
    return String(a?.approvalId ?? "").localeCompare(String(b?.approvalId ?? ""));
  });
}

export function pendingApprovalsForSession(state, sessionId) {
  const approvals = state?.approvals ?? {};
  return sortApprovals(
    Object.values(approvals).filter(
      (approval) => approval && approval.sessionId === sessionId && approval.status === "pending",
    ),
  );
}

export function hostPendingCount(state, sessions) {
  let count = 0;
  for (const session of sessions ?? []) {
    count += pendingApprovalsForSession(state, session?.sessionId).length;
  }
  return count;
}

export function buildHostList(state) {
  const hosts = state?.hosts ?? {};
  const sessionsMap = state?.sessions ?? {};
  const order =
    Array.isArray(state?.hostOrder) && state.hostOrder.length > 0
      ? state.hostOrder
      : Object.keys(hosts);
  const seen = new Set();
  const entries = [];
  for (const hostId of order) {
    if (seen.has(hostId)) continue;
    const host = hosts[hostId];
    if (!host) continue;
    seen.add(hostId);
    const merged = new Map();
    for (const session of host.sessions ?? []) {
      const current = sessionsMap[session?.sessionId] ?? session;
      if (current?.sessionId) merged.set(current.sessionId, current);
    }
    for (const [sid, session] of Object.entries(sessionsMap)) {
      if (session && session.hostId === hostId && !merged.has(sid)) merged.set(sid, session);
    }
    const sessions = sortSessions([...merged.values()]);
    const pendingCount = hostPendingCount(state, sessions);
    const priority = sessions.length > 0 ? Math.min(...sessions.map(sessionPriority)) : 7;
    entries.push({
      host,
      sessions,
      pendingCount,
      priority,
      online: host.status === "online",
    });
  }
  for (const hostId of Object.keys(hosts)) {
    if (seen.has(hostId)) continue;
    const host = hosts[hostId];
    const sessions = sortSessions(
      Object.values(sessionsMap).filter((session) => session?.hostId === hostId),
    );
    const pendingCount = hostPendingCount(state, sessions);
    const priority = sessions.length > 0 ? Math.min(...sessions.map(sessionPriority)) : 7;
    entries.push({ host, sessions, pendingCount, priority, online: host.status === "online" });
  }
  entries.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.online !== b.online) return Number(b.online) - Number(a.online);
    return (
      String(a.host?.name ?? "").localeCompare(String(b.host?.name ?? ""), "zh-CN") ||
      String(a.host?.hostId ?? "").localeCompare(String(b.host?.hostId ?? ""))
    );
  });
  return entries;
}

export function connectionInfo(status) {
  switch (status) {
    case "online":
      return { key: "online", label: "已连接", tone: "ok", canSend: true, hint: "实时同步中" };
    case "connecting":
      return { key: "connecting", label: "连接中…", tone: "info", canSend: false, hint: "正在连接网关" };
    case "reconnecting":
      return { key: "reconnecting", label: "重连中…", tone: "warn", canSend: false, hint: "连接中断，正在自动重连" };
    case "offline":
      return { key: "offline", label: "离线", tone: "danger", canSend: false, hint: "连接失败，可查看缓存并手动重试" };
    case "auth_required":
      return { key: "auth_required", label: "需要配对", tone: "danger", canSend: false, hint: "令牌已失效，请重新配对" };
    case "idle":
    default:
      return { key: "idle", label: "未连接", tone: "muted", canSend: false, hint: "尚未连接" };
  }
}

export function approvalRiskLabel(risk) {
  if (risk === "high") return "高危";
  if (risk === "medium") return "中风险";
  if (risk === "low") return "低风险";
  return "未知风险";
}

export function isApprovalExpired(approval, now = Date.now()) {
  if (!approval) return true;
  return Number(approval.expiresAt) <= Number(now);
}

export function formatCountdown(expiresAt, now = Date.now()) {
  const ms = Number(expiresAt) - Number(now);
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "已过期";
  const total = Math.ceil(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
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
    if (multi && selected.length > 0) {
      return [...selected, other].filter((v, i, arr) => arr.indexOf(v) === i).join(", ");
    }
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

function mobileAskQuestionsHtml(approvalId, questions) {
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

export function approvalButtons(approval, now = Date.now()) {
  if (!approval) return [];
  const disabled = approval.status !== "pending" || isApprovalExpired(approval, now);
  if (String(approval.tool ?? "").toLowerCase() === "askuserquestion") {
    return [
      { action: "submit-answers", label: "提交回答", kind: "primary", requiresLongPress: false, disabled },
      { action: "reject", label: "拒绝", kind: "danger-outline", requiresLongPress: false, disabled },
    ];
  }
  if (approval.risk === "high") {
    return [
      {
        action: "approve",
        label: "长按确认批准",
        kind: "danger",
        requiresLongPress: true,
        disabled,
      },
      {
        action: "reject",
        label: "拒绝",
        kind: "neutral",
        requiresLongPress: false,
        disabled,
      },
    ];
  }
  return [
    { action: "approve", label: "批准", kind: "primary", requiresLongPress: false, disabled },
    { action: "reject", label: "拒绝", kind: "danger-outline", requiresLongPress: false, disabled },
    { action: "always_allow", label: "总是允许", kind: "warn", requiresLongPress: false, disabled },
  ];
}

export function approvalCardHtml(approval, now = Date.now()) {
  if (!approval) return "";
  const esc = escapeHtml;
  const risk = approval.risk === "high" || approval.risk === "medium" ? approval.risk : approval.risk === "low" ? "low" : "unknown";
  const high = approval.risk === "high";
  const expired = isApprovalExpired(approval, now);
  const actionable = approval.status === "pending" && !expired;
  const ask = parseAskUserQuestion(approval);
  const stateText = !actionable
    ? `<div class="approval-state muted">${esc(expired && approval.status === "pending" ? "已过期" : approvalStatusLabel(approval.status))}</div>`
    : "";
  if (ask.isAsk) {
    const rejectHtml = `<button type="button" class="btn danger-outline" data-action="reject" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}"${actionable ? "" : " disabled"}>拒绝</button>`;
    const actions = ask.valid
      ? `<button type="button" class="btn primary" data-action="submit-answers" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}"${actionable ? "" : " disabled"}>提交回答</button>${rejectHtml}`
      : rejectHtml;
    const body = ask.valid
      ? mobileAskQuestionsHtml(approval.approvalId, ask.questions)
      : `<div class="ask-degraded">问题内容无法解析，无法生成答案；可拒绝该请求让会话继续处理。</div>`;
    return `<article class="approval-card ask-user-question risk-${esc(risk)}${expired ? " expired" : ""}" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}" data-risk="${esc(approval.risk ?? "")}">
      <div class="approval-head">
        <span class="risk-badge ${esc(risk)}">${esc(approvalRiskLabel(approval.risk))}</span>
        <span class="approval-tool">${esc(approval.tool ?? "工具")}</span>
        <span class="muted approval-rev">rev ${esc(approval.revision ?? 1)}</span>
      </div>
      ${body}
      <div class="approval-meta muted">剩余 <span data-expires-at="${esc(approval.expiresAt)}">${esc(formatCountdown(approval.expiresAt, now))}</span></div>
      ${actionable ? `<div class="approval-actions">${actions}</div>` : ""}
      ${stateText}
    </article>`;
  }
  const buttons = actionable ? approvalButtons(approval, now) : [];
  const actionsHtml = buttons
    .map((button) => {
      if (button.requiresLongPress) {
        return `<button type="button" class="btn danger" data-action="open-high-risk" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}" data-long-press="true">${esc(button.label)}</button>`;
      }
      return `<button type="button" class="btn ${esc(button.kind)}" data-action="${esc(button.action)}" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}"${button.disabled ? " disabled" : ""}>${esc(button.label)}</button>`;
    })
    .join("");
  const highNote = high && actionable
    ? `<div class="approval-note danger">高危命令不可自动放行，需全屏查看并长按确认。</div>`
    : "";
  return `<article class="approval-card risk-${esc(risk)}${high ? " high-risk" : ""}${expired ? " expired" : ""}" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}" data-risk="${esc(approval.risk ?? "")}">
    <div class="approval-head">
      <span class="risk-badge ${esc(risk)}">${esc(approvalRiskLabel(approval.risk))}</span>
      <span class="approval-tool">${esc(approval.tool ?? "工具")}</span>
      <span class="muted approval-rev">rev ${esc(approval.revision ?? 1)}</span>
    </div>
    <pre class="cmd-block">${esc(approval.command ?? "")}</pre>
    <div class="approval-meta muted">剩余 <span data-expires-at="${esc(approval.expiresAt)}">${esc(formatCountdown(approval.expiresAt, now))}</span></div>
    ${actionsHtml ? `<div class="approval-actions">${actionsHtml}</div>` : ""}
    ${stateText}
    ${highNote}
  </article>`;
}

export function highRiskModalHtml(approval, now = Date.now()) {
  if (!approval) return "";
  const esc = escapeHtml;
  return `<div class="modal-backdrop high-risk-backdrop" data-modal="high-risk">
    <div class="modal-card high-risk-modal" role="dialog" aria-modal="true" aria-label="高危操作确认">
      <div class="high-risk-head">
        <span class="risk-badge high">高危操作</span>
        <span class="muted">rev ${esc(approval.revision ?? 1)} · ${esc(approval.tool ?? "工具")}</span>
      </div>
      <p class="high-risk-warning">请确认以下命令。长按按钮 1.5 秒批准，松手即取消。</p>
      <pre class="cmd-block modal-cmd">${esc(approval.command ?? "")}</pre>
      <div class="modal-meta muted">审批 ${esc(approval.approvalId)} · 剩余 <span data-expires-at="${esc(approval.expiresAt)}">${esc(formatCountdown(approval.expiresAt, now))}</span></div>
      <div class="high-risk-actions">
        <button type="button" class="hold-btn danger" id="hold-approve-btn" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}" data-long-press="true">
          <span class="hold-ring" aria-hidden="true"></span>
          <span class="hold-label">按住 1.5 秒批准</span>
        </button>
        <div class="high-risk-secondary">
          <button type="button" class="btn danger" data-action="reject" data-approval-id="${esc(approval.approvalId)}" data-revision="${esc(approval.revision)}">拒绝</button>
          <button type="button" class="btn subtle" data-action="close-modal">取消</button>
        </div>
      </div>
    </div>
  </div>`;
}

export function createLongPressMachine({ durationMs = 1500 } = {}) {
  const duration = Math.max(1, Number(durationMs) || 1500);
  let startedAt = null;
  const activeResult = (progress) => ({ active: true, progress, completed: false });
  const idleResult = (completed = false) => ({ active: false, progress: completed ? 1 : 0, completed });
  return {
    get active() {
      return startedAt !== null;
    },
    start(now) {
      startedAt = Number(now);
      return activeResult(0);
    },
    update(now) {
      if (startedAt === null) return idleResult(false);
      const elapsed = Number(now) - startedAt;
      if (elapsed >= duration) {
        startedAt = null;
        return idleResult(true);
      }
      const progress = Math.max(0, Math.min(1, elapsed / duration));
      return activeResult(progress);
    },
    cancel() {
      startedAt = null;
      return idleResult(false);
    },
  };
}

export const FIDELITY_LABELS = {
  exact: "精确还原",
  structured: "结构化输出",
  rough: "近似输出",
};

export const APPROVAL_MODE_LABELS = {
  native: "原生审批",
  pty: "终端审批",
  none: "无审批拦截",
};

export const APPROVAL_SHAPE_LABELS = {
  binomial: "双按钮",
  trinomial: "三按钮",
};

export function capabilityEntriesFromCaps(caps = {}) {
  const c = caps ?? {};
  const fidelity = FIDELITY_LABELS[c.fidelity] ?? "未知";
  const approvalMode = APPROVAL_MODE_LABELS[c.approval] ?? "未知";
  const shape = APPROVAL_SHAPE_LABELS[c.approvalShape] ?? "未知";
  return [
    { key: "fidelity", label: `渲染：${fidelity}`, enabled: true },
    { key: "approval", label: `审批：${approvalMode}`, enabled: c.approval !== "none" && c.approval !== undefined },
    { key: "approvalShape", label: `审批按钮：${shape}`, enabled: c.approval !== "none" && c.approval !== undefined },
    { key: "spawn", label: "新建会话", enabled: Boolean(c.spawn) },
    { key: "attachExisting", label: "接管已有会话", enabled: Boolean(c.attachExisting) },
    { key: "diff", label: "Diff 预览", enabled: Boolean(c.diff) },
    { key: "tokenUsage", label: "Token 用量", enabled: Boolean(c.tokenUsage) },
    { key: "modelSwitch", label: "切换模型", enabled: Boolean(c.modelSwitch) },
    { key: "interrupt", label: "中断", enabled: Boolean(c.interrupt) },
    { key: "resume", label: "恢复会话", enabled: Boolean(c.resume) },
    { key: "subagents", label: "子代理", enabled: Boolean(c.subagents) },
  ];
}

export function capabilityEntries(session) {
  return capabilityEntriesFromCaps(session?.capabilities ?? {});
}

export function capabilitySummary(session) {
  return capabilityEntries(session)
    .filter((entry) => entry.enabled)
    .map((entry) => entry.label);
}

export function capabilityChipsHtml(session, limit = 6) {
  const esc = escapeHtml;
  const labels = capabilitySummary(session);
  if (labels.length === 0) return "";
  const shown = labels.slice(0, Math.max(1, limit));
  const rest = labels.length - shown.length;
  return (
    shown.map((label) => `<span class="chip">${esc(label)}</span>`).join("") +
    (rest > 0 ? `<span class="chip muted">+${esc(rest)}</span>` : "")
  );
}

export function adapterLabel(session) {
  const agent = session?.agent;
  return typeof agent === "string" && agent.trim() ? agent : "未知适配器";
}

export function resumeBlockedReason(session) {
  if (!session) return "";
  const caps = session.capabilities ?? {};
  if (!caps.resume && !caps.attachExisting) return "该适配器不支持恢复会话";
  if (
    session.status === "failed" &&
    !String(session.nativeKey ?? "").trim()
  ) {
    return "该会话没有 nativeKey（启动即失败），请修正后新建会话";
  }
  return "";
}

export function sessionActions(session, connection) {
  const online = connection === "online";
  if (!session) {
    return { canSend: false, canStop: false, canResume: false, canCreate: online };
  }
  const caps = session.capabilities ?? {};
  const blocked = ["auth_required", "login_expired", "subscription_expired"].includes(
    session.blockedReason,
  );
  const terminal = session.status === "done" || session.status === "failed";
  const active = ["starting", "running", "waiting_approval", "waiting_input"].includes(
    session.status,
  );
  return {
    canSend: online && !session.archivedAt && !terminal && !blocked,
    canStop: online && ["running", "waiting_approval", "waiting_input", "idle"].includes(session.status),
    canResume:
      online &&
      Boolean(caps.resume || caps.attachExisting) &&
      !active &&
      resumeBlockedReason(session) === "",
    canCreate: online,
  };
}

export function blockedReasonLabel(reason) {
  const labels = {
    auth_required: "需要重新登录 Agent",
    login_expired: "登录已过期",
    subscription_expired: "订阅已过期",
    quota_exhausted: "额度已用尽",
    model_unavailable: "模型不可用",
  };
  return labels[reason] ?? String(reason ?? "");
}

export function stepLabel(session) {
  const step = session?.step;
  if (!step) return "";
  if (step.kind === "approval") {
    return `等待审批${step.tool ? `：${step.tool}` : ""}`;
  }
  if (step.kind === "tool") {
    return `调用工具${step.tool ? `：${step.tool}` : ""}`;
  }
  if (step.kind === "thinking") return "思考中";
  return step.label || step.kind || "";
}

export function roleLabel(role) {
  if (role === "user") return "我";
  if (role === "system") return "系统";
  return "助手";
}

export function messageStatusLabel(message) {
  if (!message) return "";
  if (message.optimistic) {
    if (message.status === "confirmed") return "已送达";
    if (message.status === "failed") return "发送失败";
    return "发送中…";
  }
  if (!message.final) return "生成中…";
  if (message.interrupted) return "已中断";
  return "";
}

export function messageClassName(message) {
  const role = ["user", "assistant", "system"].includes(message?.role) ? message.role : "assistant";
  const classes = ["msg", `msg-${role}`];
  if (!message?.final && !message?.optimistic) classes.push("streaming");
  if (message?.interrupted) classes.push("interrupted");
  if (message?.optimistic) classes.push("optimistic");
  return classes.join(" ");
}

export function messageHtml(message) {
  const esc = escapeHtml;
  const role = ["user", "assistant", "system"].includes(message?.role) ? message.role : "assistant";
  const status = messageStatusLabel(message);
  const badge = status ? `<span class="msg-badge">${esc(status)}</span>` : "";
  const cursor = !message?.final && !message?.optimistic ? `<span class="msg-cursor" aria-hidden="true">▍</span>` : "";
  return `<article class="${messageClassName(message)}" data-message-key="${esc(message?.key ?? "")}"${message?.status ? ` data-status="${esc(message.status)}"` : ""}>
    <div class="msg-head">
      <span class="msg-role">${esc(roleLabel(role))}</span>
      ${badge}
    </div>
    <div class="msg-text"><span class="msg-content">${esc(message?.content ?? "")}</span>${cursor}</div>
  </article>`;
}

export const MESSAGE_FOLLOW_THRESHOLD_PX = 2;

export function isNearMessagesBottom(metrics, threshold = MESSAGE_FOLLOW_THRESHOLD_PX) {
  const scrollHeight = Number(metrics?.scrollHeight ?? 0);
  const scrollTop = Number(metrics?.scrollTop ?? 0);
  const clientHeight = Number(metrics?.clientHeight ?? 0);
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(scrollTop) || !Number.isFinite(clientHeight)) {
    return true;
  }
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

export function createFollowBottomController(options = {}) {
  const threshold = Math.max(0, Number(options.threshold ?? MESSAGE_FOLLOW_THRESHOLD_PX) || 0);
  let following = true;
  let touchStartY = null;
  return {
    get following() {
      return following;
    },
    get threshold() {
      return threshold;
    },
    reset() {
      following = true;
      touchStartY = null;
    },
    touchStart(clientY) {
      touchStartY = Number.isFinite(clientY) ? Number(clientY) : null;
    },
    touchMove(clientY) {
      if (touchStartY === null || !Number.isFinite(clientY)) return following;
      if (Number(clientY) - touchStartY > 4) following = false;
      return following;
    },
    touchEnd() {
      touchStartY = null;
    },
    wheel(deltaY) {
      if (Number.isFinite(deltaY) && Number(deltaY) < 0) following = false;
      return following;
    },
    scrollAway() {
      following = false;
      return following;
    },
    onScroll(metrics) {
      following = isNearMessagesBottom(metrics, threshold);
      return following;
    },
  };
}

export function formatDeviceTime(ts) {
  const value = Number(ts);
  if (!Number.isFinite(value) || value <= 0) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatTime(ts) {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

export function shortPath(value, max = 36) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  const keep = Math.max(4, max - 1);
  return `…${text.slice(-keep)}`;
}

export function hostStatusLabel(status) {
  if (status === "online") return "在线";
  if (status === "offline") return "离线";
  return String(status ?? "未知");
}

export function sessionCardHtml(session, options = {}) {
  const esc = escapeHtml;
  const status = session?.status ?? "unknown";
  const priority = sessionPriority(session);
  const pendingCount =
    options.pendingCount ??
    (Array.isArray(session?.pendingApprovals) ? session.pendingApprovals.length : 0);
  const chips = capabilityEntries(session)
    .filter((entry) => entry.enabled)
    .slice(0, 4)
    .map((entry) => `<span class="chip">${esc(entry.label)}</span>`)
    .join("");
  const step = stepLabel(session);
  const selected = options.selected ? " selected" : "";
  return `<article class="session-card status-${esc(status)} priority-${esc(priority)}${selected}" data-session-id="${esc(session?.sessionId ?? "")}" tabindex="0" role="button">
    <div class="session-card-head">
      <h3 class="session-title">${esc(session?.title || "未命名会话")}</h3>
      ${pendingCount > 0 ? `<span class="badge danger">${esc(pendingCount)} 待审批</span>` : ""}
      ${Number(session?.unread ?? 0) > 0 ? `<span class="badge info">${esc(session.unread)} 未读</span>` : ""}
    </div>
    <div class="session-tags">
      <span class="tag status-${esc(status)}">${esc(statusLabel(status))}</span>
      <span class="tag">${esc(adapterLabel(session))}</span>
      ${sessionNeedsUser(session) ? `<span class="tag warn">需处理</span>` : ""}
      ${session?.blockedReason ? `<span class="tag danger">${esc(blockedReasonLabel(session.blockedReason))}</span>` : ""}
      ${session?.dangerMode ? `<span class="tag danger">危险模式</span>` : ""}
      ${session?.gapAfterSnapshot ? `<span class="tag warn">历史不完整</span>` : ""}
    </div>
    ${step ? `<div class="session-step muted">${esc(step)}</div>` : ""}
    <div class="session-path muted">${esc(shortPath(session?.projectPath ?? ""))}</div>
    ${chips ? `<div class="session-chips">${chips}</div>` : ""}
    <div class="session-foot muted">
      <span>${esc(formatTime(session?.updatedAt))}</span>
      ${session?.model ? `<span>${esc(session.model)}</span>` : ""}
    </div>
  </article>`;
}
