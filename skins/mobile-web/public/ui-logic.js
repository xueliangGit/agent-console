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

export function sendBlockedReason(session) {
  if (!session) return "未选择会话";
  const extra = session.extra && typeof session.extra === "object" ? session.extra : {};
  if (extra.source === "external-terminal") {
    return "外部终端会话由终端进程托管，控制台不能发送消息，仅转发审批";
  }
  if (
    extra.readOnly === true ||
    extra.source === "local-discovery" ||
    extra.origin === "local-discovery" ||
    extra.readOnly === "true"
  ) {
    return "本机发现会话为只读记录，不能直接发消息，请先导入/续聊";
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

export function sessionActions(session, connection) {
  const online = connection === "online";
  if (!session) {
    return { canSend: false, canStop: false, canResume: false, canCreate: online };
  }
  const caps = session.capabilities ?? {};
  const extra = session.extra && typeof session.extra === "object" ? session.extra : {};
  const blocked = ["auth_required", "login_expired", "subscription_expired"].includes(
    session.blockedReason,
  );
  const readOnlySource =
    extra.source === "external-terminal" ||
    extra.readOnly === true ||
    extra.source === "local-discovery" ||
    extra.origin === "local-discovery";
  const terminal = session.status === "done" || session.status === "failed";
  const active = ["starting", "running", "waiting_approval", "waiting_input"].includes(
    session.status,
  );
  return {
    canSend:
      online &&
      !session.archivedAt &&
      !terminal &&
      !blocked &&
      !readOnlySource,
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
  return (
    LOCAL_CLI_META[cli] ?? {
      name: String(cli || "CLI"),
      icon: String(cli || "?").slice(0, 2).toUpperCase(),
    }
  );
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

export function localSessionProgressText(session) {
  const p = session?.progress ?? {};
  const parts = [];
  if (typeof p.messageCount === "number" && p.messageCount > 0) parts.push(`消息 ${p.messageCount}`);
  if (
    typeof p.userMessageCount === "number" &&
    typeof p.assistantMessageCount === "number" &&
    p.userMessageCount + p.assistantMessageCount > 0
  ) {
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
  archived: "已归档",
  "event-recent": "近期事件",
  "session-updated-recent": "会话近期更新",
  "session-updated": "会话更新时间",
  "updated-recent": "近期更新",
  updated: "更新时间",
  "http-endpoint": "本地 HTTP 端点",
  "state-pid": "state 记录的进程",
  "process-matched": "匹配到 CLI 进程",
  "state-updatedAt-recent": "state 更新时间新鲜",
  "no-process-evidence": "无进程归属证据",
  "event-old": "事件已过期",
  "no-event-evidence": "无 event 记录",
  compacting: "正在压缩上下文",
  "external-hook": "外部 hook",
  "external-hook-approval": "外部 hook 审批",
};

export function localEvidenceText(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return "";
  return evidence.map((item) => EVIDENCE_LABELS[item] ?? String(item)).join(" / ");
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

export function flattenHostLocalSessions(reports) {
  const out = [];
  if (!reports) return out;
  const entries = Array.isArray(reports)
    ? reports.map((report) => [report?.hostId ?? "", report])
    : Object.entries(reports);
  for (const [key, report] of entries) {
    if (!report || typeof report !== "object") continue;
    const hostId = String(report.hostId || key || "");
    for (const session of Array.isArray(report.sessions) ? report.sessions : []) {
      if (!session || typeof session !== "object") continue;
      out.push({
        ...session,
        ...(session.hostId || !hostId ? {} : { hostId }),
      });
    }
  }
  return out;
}

export function aggregateHostLocalReports(reports) {
  const statusCounts = {
    total: 0,
    running: 0,
    waiting_approval: 0,
    waiting_input: 0,
    idle: 0,
    unknown: 0,
    stale: 0,
    external: 0,
  };
  const counts = {};
  const errors = [];
  let total = 0;
  let loaded = 0;
  let truncated = false;
  let hasMore = false;
  let generatedAt = 0;
  let localStatusSeen = false;
  const list = Array.isArray(reports) ? reports : Object.values(reports ?? {});
  for (const report of list) {
    if (!report || typeof report !== "object") continue;
    const sessions = Array.isArray(report.sessions) ? report.sessions : [];
    loaded += sessions.length;
    total += Number.isFinite(Number(report.total)) ? Number(report.total) : sessions.length;
    if (report.truncated) truncated = true;
    if (report.hasMore) hasMore = true;
    if (Number(report.generatedAt) > generatedAt) generatedAt = Number(report.generatedAt);
    if (Array.isArray(report.errors)) errors.push(...report.errors);
    if (report.counts && typeof report.counts === "object") {
      for (const [cli, value] of Object.entries(report.counts)) {
        if (typeof value === "number" && Number.isFinite(value)) {
          counts[cli] = (counts[cli] || 0) + value;
        }
      }
    }
    if (report.statusCounts && typeof report.statusCounts === "object") {
      localStatusSeen = true;
      for (const key of Object.keys(statusCounts)) {
        const value = Number(report.statusCounts[key]);
        if (Number.isFinite(value) && value > 0) statusCounts[key] += Math.floor(value);
      }
    }
  }
  return {
    statusCounts: localStatusSeen ? statusCounts : null,
    counts: Object.keys(counts).length > 0 ? counts : null,
    errors,
    total,
    loaded,
    truncated,
    hasMore,
    generatedAt,
  };
}

export function buildOverviewEntries({ hostSessions = [], approvals = [], localSessions = [] } = {}) {
  const approvalList = overviewApprovalList(approvals);
  const locals = Array.isArray(localSessions) ? localSessions.filter(Boolean) : [];
  const hosts = Array.isArray(hostSessions) ? hostSessions.filter(Boolean) : [];
  const overlayExact = new Set();
  const overlayBare = new Set();
  for (const local of locals) {
    if (local.origin !== "external-terminal" || !local.hostSessionId) continue;
    if (local.hostId) overlayExact.add(`${local.hostId}\u0000${local.hostSessionId}`);
    else overlayBare.add(String(local.hostSessionId));
  }

  const entries = [];
  for (const session of hosts) {
    if (!session?.sessionId) continue;
    const extra = session.extra && typeof session.extra === "object" ? session.extra : {};
    const isExternal = extra.source === "external-terminal";
    const hostId = session.hostId || null;
    if (
      isExternal &&
      (overlayExact.has(`${hostId || ""}\u0000${session.sessionId}`) ||
        overlayBare.has(String(session.sessionId)))
    ) {
      continue;
    }
    const pending = approvalList.filter(
      (a) => a.status === "pending" && a.sessionId === session.sessionId,
    );
    const status = normalizeOverviewStatus(session.status, pending.length, false);
    entries.push({
      key: `host:${session.sessionId}`,
      kind: "host",
      source: isExternal ? "external-terminal" : "host",
      sourceLabel: isExternal ? "外部终端" : "Host 会话",
      hostId,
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
    const hostId = session.hostId || null;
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
    const keyPrefix = hostId ? `${hostId}:` : "";
    entries.push({
      key: `local:${keyPrefix}${localId}`,
      kind: isExternal ? "external" : "local",
      source: isExternal ? "external-terminal" : "local",
      sourceLabel: isExternal ? "外部终端" : "本机发现",
      hostId,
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

export function buildMobileOverviewEntries(state, extraLocalSessions = null) {
  const hostSessions = Object.values(state?.sessions ?? {});
  const fallbackHostId =
    state?.hostOrder?.[0] ||
    Object.keys(state?.hosts ?? {})[0] ||
    Object.keys(state?.localSessions ?? {})[0] ||
    "";
  const sourceLocal = Array.isArray(extraLocalSessions)
    ? extraLocalSessions
    : flattenHostLocalSessions(state?.localSessions);
  const localSessions = fallbackHostId
    ? sourceLocal.map((session) =>
        session && !session.hostId ? { ...session, hostId: fallbackHostId } : session,
      )
    : sourceLocal;
  return buildOverviewEntries({
    hostSessions,
    approvals: state?.approvals,
    localSessions,
  });
}

export function synchronizeOverviewApprovals(entry, approvals) {
  if (!entry) return entry;
  const list = overviewApprovalList(approvals);
  const byId = new Map(list.map((a) => [a?.approvalId, a]).filter(([id]) => id));
  const matched = new Map();
  for (const hint of Array.isArray(entry.pendingApprovals) ? entry.pendingApprovals : []) {
    if (!hint?.approvalId) continue;
    const real = byId.get(hint.approvalId);
    if (real && real.status === "pending") matched.set(real.approvalId, real);
  }
  for (const real of list) {
    if (!real || real.status !== "pending") continue;
    if (
      real.sessionId &&
      (real.sessionId === entry.sessionId || real.sessionId === entry.hostSessionId)
    ) {
      matched.set(real.approvalId, real);
    }
  }
  const hintCount = Array.isArray(entry.pendingApprovals) ? entry.pendingApprovals.length : 0;
  return {
    ...entry,
    pendingApprovals: [...matched.values()],
    pendingCountHint: Math.max(hintCount, matched.size),
  };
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

export function computeOverviewCounts(entries, meta = null) {
  const list = Array.isArray(entries) ? entries : [];
  const hostCounts = overviewCounts(
    list.filter((entry) => entry && entry.kind === "host"),
  );
  const localStatus = meta?.statusCounts;
  if (!localStatus || typeof localStatus !== "object") return overviewCounts(list);
  const localCounts =
    meta?.counts && typeof meta.counts === "object" ? meta.counts : {};
  const byCli = { ...hostCounts.byCli };
  for (const [cli, value] of Object.entries(localCounts)) {
    if (cli === "total" || typeof value !== "number" || !Number.isFinite(value)) continue;
    byCli[cli] = (byCli[cli] || 0) + value;
  }
  const localNum = (key) => {
    const n = Number(localStatus[key]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  return {
    total: hostCounts.total + localNum("total"),
    running: hostCounts.running + localNum("running") + localNum("waiting_input"),
    waiting_approval: hostCounts.waiting_approval + localNum("waiting_approval"),
    idle: hostCounts.idle + localNum("idle"),
    failed: hostCounts.failed,
    unknown: hostCounts.unknown + localNum("unknown"),
    stale: hostCounts.stale + localNum("stale"),
    external: hostCounts.external + localNum("external"),
    byCli,
  };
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
  const external = e.kind === "external" || e.source === "external-terminal" || extra.source === "external-terminal";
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
  const unsynced = Math.max(0, pendingHint - pending.length);
  const comm = overviewCommunicationHint(e);
  const approvalsHtml = pending
    .map((a) =>
      approvalCardHtml(
        {
          ...a,
          sessionId: a.sessionId || e.hostSessionId || e.sessionId || "",
        },
        now,
      ),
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
          : "查看详情";
  const attrs = `data-action="open-overview" data-entry-id="${esc(e.key || "")}" data-overview-kind="${esc(e.kind || "")}"${e.hostId ? ` data-host-id="${esc(e.hostId)}"` : ""}${e.sessionId ? ` data-session-id="${esc(e.sessionId)}"` : ""}${e.localId ? ` data-local-id="${esc(e.localId)}"` : ""}${e.hostSessionId ? ` data-host-session-id="${esc(e.hostSessionId)}"` : ""}`;
  return `<article class="overview-card status-${esc(status)}${status === "waiting_approval" ? " needs-approval" : ""}${e.stale ? " stale" : ""}${comm.channel === "approval-only" ? " external-terminal" : ""}" data-overview-key="${esc(e.key || "")}">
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
          ${pendingHint > 0 ? `<span class="badge danger approval-count">待审批 ${esc(pendingHint)}</span>` : ""}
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
      ${comm.detail ? `<div class="overview-comm-detail muted">${esc(comm.detail)}</div>` : ""}
    </div>
    ${
      pending.length > 0
        ? `<div class="overview-approvals"><div class="local-approval"><span class="alert-mark">!</span>待审批 ${esc(pending.length)} 项</div>${approvalsHtml}</div>`
        : unsynced > 0
          ? `<div class="overview-approvals"><div class="local-note">待审批数据尚未同步，连接恢复后可在此审批。</div></div>`
          : ""
    }
    <div class="overview-card-actions">
      <button type="button" class="btn subtle small" ${attrs}>${esc(actionLabel)}</button>
    </div>
  </article>`;
}
