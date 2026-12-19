import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  OVERVIEW_PAGE_SIZE,
  applyMessageEvent,
  approvalAnswersText,
  approvalCanAlwaysAllow,
  approvalCardHtml,
  approvalResultLabel,
  approvalSummaryText,
  buildAskUserAnswers,
  buildDashboardActivity,
  buildEndedInfo,
  buildOverviewEntries,
  canResumeSession,
  createThrottler,
  endedInfoText,
  filterLocalSessions,
  filterOverviewEntries,
  finalizeOpenMessages,
  formatRelativeTime,
  localCliFilterOptionsHtml,
  localLoadMoreHtml,
  localSessionCardHtml,
  localSessionCounts,
  localStatusLabel,
  collectDashboardApprovals,
  messageStateLabel,
  overviewActivityHtml,
  overviewApprovalQueueHtml,
  overviewCliChartHtml,
  overviewCliOptionsHtml,
  overviewCliStats,
  overviewCommunicationHint,
  overviewCounts,
  overviewEntryCardHtml,
  overviewHostsHtml,
  overviewInfraStats,
  overviewStatusChartHtml,
  overviewStatusStats,
  overviewSummaryHtml,
  paginateOverviewEntries,
  parseAskUserQuestion,
  resolveAskAnswer,
  resumeBlockedReason,
  sendBlockedReason,
  sortDashboardApprovals,
  sortOverviewEntries,
} from "../public/ui-logic.js";

function ev(seq, type, payload, ts = 1000 + seq) {
  return { seq, sessionId: "s_test", type, payload, ts };
}

function finalEv(seq, payload) {
  return ev(seq, "message.final", payload);
}

describe("debug-web message store", () => {
  it("streams deltas into one record and finalizes it", () => {
    const messages = new Map();
    applyMessageEvent(messages, ev(1, "message.delta", { messageId: "m_1", delta: "he" }));
    applyMessageEvent(messages, ev(2, "message.delta", { messageId: "m_1", delta: "llo" }));
    let rec = messages.get("m_1");
    assert.equal(rec.content, "hello");
    assert.equal(rec.final, false);
    applyMessageEvent(messages, finalEv(3, { messageId: "m_1", content: "hello!", role: "assistant" }));
    rec = messages.get("m_1");
    assert.equal(messages.size, 1);
    assert.equal(rec.content, "hello!");
    assert.equal(rec.final, true);
  });

  it("keeps old history when a later event reuses a finalized messageId", () => {
    const messages = new Map();
    applyMessageEvent(messages, ev(1, "message.delta", { messageId: "m_s_1", delta: "old" }));
    applyMessageEvent(messages, finalEv(2, { messageId: "m_s_1", content: "old reply", role: "assistant" }));
    applyMessageEvent(messages, ev(3, "message.delta", { messageId: "m_s_1", delta: "new " }));
    applyMessageEvent(messages, ev(4, "message.delta", { messageId: "m_s_1", delta: "reply" }));
    applyMessageEvent(messages, finalEv(5, { messageId: "m_s_1", content: "new reply", role: "assistant" }));
    assert.equal(messages.size, 2);
    const records = [...messages.values()];
    assert.equal(records[0].content, "old reply");
    assert.equal(records[1].content, "new reply");
    assert.equal(records[1].key, "m_s_1#3");
    assert.ok(records[1].firstSeq > records[0].firstSeq);
  });

  it("stores user messages with role=user and keeps order by firstSeq", () => {
    const messages = new Map();
    applyMessageEvent(messages, finalEv(1, { messageId: "u_abc", content: "hi", role: "user" }));
    applyMessageEvent(messages, finalEv(2, { messageId: "m_x", content: "hello", role: "assistant" }));
    const sorted = [...messages.values()].sort((a, b) => a.firstSeq - b.firstSeq);
    assert.equal(sorted[0].role, "user");
    assert.equal(sorted[0].content, "hi");
    assert.equal(sorted[1].role, "assistant");
  });

  it("marks interrupted partial messages final and stops showing streaming", () => {
    const messages = new Map();
    applyMessageEvent(messages, ev(1, "message.delta", { messageId: "m_partial", delta: "cut " }));
    applyMessageEvent(messages, ev(2, "message.delta", { messageId: "m_partial", delta: "off" }));
    assert.equal(messageStateLabel(messages.get("m_partial")), "streaming");
    applyMessageEvent(
      messages,
      finalEv(3, {
        messageId: "m_partial",
        content: "cut off",
        role: "assistant",
        interrupted: true,
      }),
    );
    const rec = messages.get("m_partial");
    assert.equal(rec.final, true);
    assert.equal(rec.interrupted, true);
    assert.equal(rec.content, "cut off");
    assert.equal(messageStateLabel(rec), "interrupted");
  });

  it("finalizes open streaming messages on session end without touching finished ones", () => {
    const messages = new Map();
    applyMessageEvent(messages, finalEv(1, { messageId: "u_1", content: "ask", role: "user" }));
    applyMessageEvent(messages, ev(2, "message.delta", { messageId: "m_open", delta: "partial" }));
    const count = finalizeOpenMessages(messages, ev(3, "session.ended", { reason: "stopped" }));
    assert.equal(count, 1);
    const open = messages.get("m_open");
    assert.equal(open.final, true);
    assert.equal(open.interrupted, true);
    assert.equal(open.content, "partial");
    assert.equal(messageStateLabel(open), "interrupted");
    const user = messages.get("u_1");
    assert.equal(user.final, true);
    assert.equal(user.interrupted, false);
    assert.equal(messageStateLabel(user), "final");
  });
});

describe("debug-web session ended and resume state", () => {
  it("captures ended failure summary and reason details", () => {
    const ended = buildEndedInfo(ev(1, "session.ended", { reason: "error", summary: "spawn ENOENT" }));
    assert.equal(ended.failed, true);
    assert.equal(ended.summary, "spawn ENOENT");
    assert.equal(endedInfoText(ended), "error");

    const exited = buildEndedInfo(ev(2, "session.ended", { reason: "exit", exitCode: 2, summary: "boom" }));
    assert.equal(exited.failed, true);
    assert.equal(endedInfoText(exited), "exit / exit 2");

    const stopped = buildEndedInfo(ev(3, "session.ended", { reason: "stopped" }));
    assert.equal(stopped.failed, false);
  });

  it("blocks resume for failed sessions without nativeKey and explains why", () => {
    const failedNoKey = {
      status: "failed",
      capabilities: { resume: true, attachExisting: false },
    };
    assert.equal(
      resumeBlockedReason(failedNoKey),
      "该会话没有 nativeKey（启动即失败），请修正后新建会话",
    );
    assert.equal(canResumeSession(failedNoKey), false);

    const failedWithKey = {
      status: "failed",
      nativeKey: "claude:abc",
      capabilities: { resume: true, attachExisting: false },
    };
    assert.equal(resumeBlockedReason(failedWithKey), "");
    assert.equal(canResumeSession(failedWithKey), true);

    const noResumeCap = {
      status: "done",
      nativeKey: "claude:abc",
      capabilities: { resume: false, attachExisting: false },
    };
    assert.equal(canResumeSession(noResumeCap), false);

    const running = {
      status: "running",
      nativeKey: "claude:abc",
      capabilities: { resume: true },
    };
    assert.equal(canResumeSession(running), false);
  });
});

describe("debug-web page defaults and failure UX wiring", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

  it("leaves project path empty with placeholder and remembers last path", () => {
    assert.doesNotMatch(html, /value="\/data\/shared\/agent-console"/);
    assert.match(html, /id="new-project"[^>]*placeholder=/);
    assert.match(app, /localStorage/);
    assert.match(app, /请填写项目路径/);
  });

  it("shows ended summary and blocks nativeKey-less resume", () => {
    assert.match(app, /buildEndedInfo/);
    assert.match(app, /resumeBlockedReason/);
    assert.match(app, /ended-notice/);
    assert.match(app, /该会话没有 nativeKey（启动即失败），请修正后新建会话/);
  });

  it("wires the local sessions browser panel", () => {
    assert.match(html, /本机会话/);
    assert.match(html, /id="local-cli-filter"/);
    assert.match(html, /data-action="refresh-local"/);
    assert.match(html, /id="local-session-list"/);
    assert.match(app, /\/api\/local-sessions/);
    assert.match(app, /import-local/);
    assert.match(app, /resumeNativeKey/);
    assert.match(html, /id="local-load-more"/);
    assert.match(app, /load-more-local/);
    assert.match(app, /loadMoreLocalSessions/);
    assert.match(app, /\blimit\b/);
    assert.match(app, /\boffset\b/);
    assert.match(app, /params\.set\("cli"/);
    assert.match(app, /localSessionsFilter/);
    assert.match(app, /selectLocalCliFilter/);
    assert.match(app, /正在加载/);
    assert.match(app, /可继续加载/);
    assert.doesNotMatch(app, /discover=/);
  });

  it("renders a load-more button only when more local sessions exist", () => {
    const more = localLoadMoreHtml(100, 545, true);
    assert.match(more, /data-action="load-more-local"/);
    assert.match(more, /加载更多/);
    assert.match(more, /剩余 445/);
    assert.equal(localLoadMoreHtml(545, 545, false), "");
  });

  it("pauses timers while hidden and dedupes concurrent local-sessions requests", () => {
    assert.match(app, /function isPageVisible\(\)/);
    assert.match(app, /document\.addEventListener\("visibilitychange"/);
    assert.match(app, /LOCAL_REFRESH_INTERVAL_MS = 60_000/);
    assert.match(app, /function stopClockTimer\(\)/);
    assert.match(app, /window\.setInterval\(updateDashboardClock, 1000\)/);
    assert.match(app, /localSessionsInflight = new Map\(\)/);
    assert.match(app, /localSessionsInflight\.get\(key\)/);
    assert.match(app, /state\.pendingRender = true/);
    assert.doesNotMatch(app, /scheduleBootstrapSync/);
  });
});

describe("debug-web local session rendering", () => {
  const now = 2_000_000_000_000;

  it("labels statuses and highlights Claude waiting approval with hint", () => {
    assert.equal(localStatusLabel("waiting_approval"), "需要确认审批");
    assert.equal(localStatusLabel("running"), "运行中");
    assert.equal(localStatusLabel("waiting_input"), "等待输入");
    assert.equal(localStatusLabel("idle"), "空闲");
    assert.equal(localStatusLabel("unknown"), "未知");

    const session = {
      id: "claude:c1",
      cli: "claude",
      sessionId: "c1",
      title: "Fix <login>",
      projectPath: "/tmp/demo",
      status: "waiting_approval",
      statusSource: "claude-session-status",
      evidence: ["status-field", "pid-alive", "socket-exists", "waiting-for-permission"],
      approvalKnown: true,
      needsApproval: true,
      approvalHint: "permission prompt",
      stale: false,
      updatedAt: now - 5000,
      lastActivityAt: now - 5000,
      progress: { messageCount: 2, totalTokens: 15 },
      resumable: true,
      importBlockedReason: "该会话仍在终端中运行，无法直接接管",
    };
    const html = localSessionCardHtml(session, now);
    assert.match(html, /需要确认审批/);
    assert.match(html, /permission prompt/);
    assert.match(html, /needs-approval/);
    assert.match(html, /无法直接接管/);
    assert.doesNotMatch(html, /data-action="import-local"/);
    assert.match(html, /Fix &lt;login&gt;/);
    assert.match(html, /消息 2/);
    assert.match(html, /tokens 15/);
    assert.match(html, /进程存活/);
    assert.match(html, /claude-session-status/);
  });

  it("renders import action for idle resumable sessions and never leaks unknown fields", () => {
    const session = {
      id: "codex:x1",
      cli: "codex",
      sessionId: "x1",
      title: "Old task",
      projectPath: "/tmp/codex",
      status: "idle",
      statusSource: "sqlite-thread-updated",
      evidence: ["sqlite-thread-row", "updated"],
      approvalKnown: false,
      needsApproval: false,
      stale: false,
      updatedAt: now - 65_000,
      lastActivityAt: now - 65_000,
      progress: { stepCount: 3, estimatedCostUsd: 0.0123 },
      resumable: true,
      token: "super-secret-token",
      credentials: "should-not-render",
    };
    const html = localSessionCardHtml(session, now);
    assert.match(html, /data-action="import-local"/);
    assert.match(html, /data-local-id="codex:x1"/);
    assert.match(html, /导入\/续聊/);
    assert.match(html, /审批：无法从本地元数据判断/);
    assert.match(html, /步骤 3/);
    assert.match(html, /费用 \$0\.0123/);
    assert.match(html, /1 分钟前/);
    assert.doesNotMatch(html, /super-secret-token/);
    assert.doesNotMatch(html, /should-not-render/);
  });

  it("marks stale residuals and explains why they are not active", () => {
    const html = localSessionCardHtml(
      {
        id: "cbc:s1",
        cli: "cbc",
        sessionId: "s1",
        title: "Stale",
        status: "idle",
        statusSource: "stale-session-file",
        evidence: ["pid-dead", "heartbeat-stale", "file-mtime"],
        approvalKnown: false,
        needsApproval: false,
        stale: true,
        updatedAt: now - 3_600_000,
        lastActivityAt: now - 3_600_000,
        resumable: false,
        importBlockedReason: "缺少项目路径或会话 ID，无法续聊",
      },
      now,
    );
    assert.match(html, /残留/);
    assert.match(html, /不计为运行中或待审批/);
    assert.match(html, /进程已退出/);
    assert.match(html, /缺少项目路径或会话 ID/);
    assert.doesNotMatch(html, /data-action="import-local"/);
  });

  it("filters, counts and formats relative times", () => {
    const sessions = [
      { id: "a", cli: "claude", status: "idle", updatedAt: 1 },
      { id: "b", cli: "codex", status: "running", updatedAt: 2 },
      { id: "c", cli: "claude", status: "waiting_approval", updatedAt: 3 },
    ];
    const sorted = filterLocalSessions(sessions, "all");
    assert.equal(sorted[0].id, "c");
    assert.equal(sorted[1].id, "b");
    const onlyClaude = filterLocalSessions(sessions, "claude");
    assert.deepEqual(onlyClaude.map((s) => s.id), ["c", "a"]);
    const counts = localSessionCounts(sessions);
    assert.equal(counts.total, 3);
    assert.equal(counts.claude, 2);
    assert.equal(counts.codex, 1);
    assert.equal(counts.gemini, 0);
    const options = localCliFilterOptionsHtml("claude", counts);
    assert.match(options, /<option value="all">全部 CLI \(3\)<\/option>/);
    assert.match(options, /<option value="claude" selected>Claude Code \(2\)<\/option>/);
    assert.equal(formatRelativeTime(now - 10_000, now), "刚刚");
    assert.equal(formatRelativeTime(now - 120_000, now), "2 分钟前");
    assert.equal(formatRelativeTime(now - 7_200_000, now), "2 小时前");
    assert.equal(formatRelativeTime(undefined, now), "");
  });
});

describe("debug-web approval rendering", () => {
  const base = {
    approvalId: "a_1",
    tool: "Bash",
    command: "ls -la",
    risk: "low",
    status: "pending",
    revision: 1,
    expiresAt: Date.now() + 60_000,
  };

  it("allows always_allow for low/medium risk and renders the button", () => {
    assert.equal(approvalCanAlwaysAllow(base), true);
    const html = approvalCardHtml(base);
    assert.match(html, /data-action="always_allow"/);
    assert.doesNotMatch(html, /高危命令不可自动放行/);
  });

  it("hides always_allow for high risk and explains why", () => {
    const high = { ...base, risk: "high", command: "rm -rf /tmp/demo" };
    assert.equal(approvalCanAlwaysAllow(high), false);
    const html = approvalCardHtml(high);
    assert.doesNotMatch(html, /data-action="always_allow"/);
    assert.match(html, /高危命令不可自动放行/);
    assert.match(html, /data-action="approve"/);
    assert.match(html, /data-action="reject"/);
  });

  it("wires session id and reject reason input into approval cards", () => {
    const html = approvalCardHtml({ ...base, sessionId: "s_ext<1>" });
    assert.match(html, /data-approval-card="a_1"/);
    assert.match(html, /data-action="approve"[^>]*data-session-id="s_ext&lt;1&gt;"/);
    assert.match(html, /data-action="reject"[^>]*data-session-id="s_ext&lt;1&gt;"/);
    assert.match(html, /class="reject-reason-input"/);
    assert.match(html, /拒绝原因/);
    assert.equal(approvalResultLabel({ status: "approved" }), "已批准");
    assert.equal(approvalResultLabel({ status: "approved", decidedOn: "allow_rule" }), "已自动允许");
    assert.equal(approvalResultLabel({ status: "rejected" }), "已拒绝");
    assert.equal(approvalResultLabel({ status: "expired" }), "已过期 / 等待超时");
    assert.equal(approvalResultLabel({ status: "pending" }), "待审批");
  });
});

describe("debug-web external terminal sessions", () => {
  const now = 2_000_000_000_000;
  const external = {
    id: "claude:ext-1",
    cli: "claude",
    sessionId: "ext-1",
    title: "Deploy <prod>",
    projectPath: "/tmp/ext",
    origin: "external-terminal",
    hostSessionId: "s_ext",
    status: "waiting_approval",
    statusSource: "external-hook",
    evidence: ["external-hook", "external-hook-approval"],
    approvalKnown: true,
    needsApproval: true,
    approvalHint: "Bash: rm -rf /tmp/x",
    stale: false,
    updatedAt: now - 1000,
    lastActivityAt: now - 1000,
    resumable: false,
    importBlockedReason: "外部终端会话由终端进程管理，无法直接导入",
    pendingApprovals: [
      {
        approvalId: "a_ext",
        tool: "Bash",
        command: "echo <danger>",
        risk: "high",
        status: "pending",
        revision: 2,
        expiresAt: now + 60_000,
      },
    ],
  };

  it("renders external terminal badge, approval card and source note without import", () => {
    const html = localSessionCardHtml(external, now, [
      { ...external.pendingApprovals[0], revision: 3 },
    ]);
    assert.match(html, /external-terminal/);
    assert.match(html, /data-host-session-id="s_ext"/);
    assert.match(html, /外部终端/);
    assert.match(html, /来源：外部终端会话/);
    assert.match(html, /data-approval-card="a_ext"/);
    assert.match(html, /data-session-id="s_ext"/);
    assert.match(html, /data-revision="3"/);
    assert.match(html, /echo &lt;danger&gt;/);
    assert.match(html, /Deploy &lt;prod&gt;/);
    assert.match(html, /外部 hook 审批/);
    assert.doesNotMatch(html, /data-action="import-local"/);
    assert.match(html, /无法直接导入/);
  });

  it("shows rejected reason and expired fallback for external approvals", () => {
    const rejected = localSessionCardHtml(
      {
        ...external,
        status: "running",
        needsApproval: false,
        pendingApprovals: [],
        lastApproval: {
          approvalId: "a_ext",
          tool: "Bash",
          status: "rejected",
          reason: "命令 <危险>",
        },
      },
      now,
    );
    assert.match(rejected, /最近审批（Bash）：已拒绝 · 原因 命令 &lt;危险&gt;/);

    const expired = localSessionCardHtml(
      {
        ...external,
        status: "running",
        needsApproval: false,
        pendingApprovals: [],
        lastApproval: { approvalId: "a_ext", tool: "Write", status: "expired", reason: "" },
      },
      now,
    );
    assert.match(expired, /最近审批（Write）：已过期 \/ 等待超时/);
    assert.match(expired, /已回落终端权限弹窗/);
  });

  it("renders the fallback terminal approval text when no approval card data is present", () => {
    const html = localSessionCardHtml(
      {
        id: "claude:legacy",
        cli: "claude",
        sessionId: "legacy",
        title: "Legacy",
        origin: "external-terminal",
        status: "waiting_approval",
        statusSource: "external-hook",
        evidence: ["external-hook-approval"],
        approvalKnown: true,
        needsApproval: true,
        approvalHint: "permission prompt",
        stale: false,
        updatedAt: now - 1000,
        lastActivityAt: now - 1000,
        resumable: false,
      },
      now,
    );
    assert.match(html, /需要确认审批/);
    assert.match(html, /permission prompt/);
    assert.match(html, /来源：外部终端会话/);
  });

  it("wires app.js approval actions for external sessions", () => {
    const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    assert.match(app, /scheduleLocalSessionsRefresh/);
    assert.match(app, /target\.dataset\.sessionId/);
    assert.match(app, /\.reject-reason-input/);
    assert.match(app, /rejected from debug-web/);
    assert.match(app, /refreshLocalSessions\(false\)/);
  });
});

describe("debug-web throttler", () => {
  function fakeTimers() {
    let nextId = 0;
    const pending = new Map();
    return {
      pending,
      timers: {
        setTimeout(cb, ms) {
          const id = ++nextId;
          pending.set(id, { cb, ms, cleared: false });
          return id;
        },
        clearTimeout(id) {
          const t = pending.get(id);
          if (t) t.cleared = true;
        },
      },
      fire(id) {
        const t = pending.get(id);
        pending.delete(id);
        t.cb();
      },
    };
  }

  it("does not clear an already scheduled refresh on repeated schedules", () => {
    const ft = fakeTimers();
    let calls = 0;
    const throttler = createThrottler(() => calls++, 50, ft.timers);
    throttler.schedule();
    throttler.schedule();
    throttler.schedule();
    assert.equal(ft.pending.size, 1);
    const [[id, entry]] = [...ft.pending.entries()];
    assert.equal(entry.cleared, false);
    assert.equal(entry.ms, 50);
    ft.fire(id);
    assert.equal(calls, 1);
    // next schedule after fire creates a fresh timer
    throttler.schedule();
    assert.equal(ft.pending.size, 1);
  });

  it("flushes immediately for final/status events and cancels pending throttle", () => {
    const ft = fakeTimers();
    let calls = 0;
    const throttler = createThrottler(() => calls++, 50, ft.timers);
    throttler.schedule();
    throttler.schedule(true);
    assert.equal(calls, 1);
    assert.equal(ft.pending.size, 1);
    assert.equal([...ft.pending.values()][0].cleared, true);
  });
});

describe("debug-web AskUserQuestion rendering", () => {
  const now = 2_000_000_000_000;
  const askApproval = (over = {}) => ({
    approvalId: "a_ask",
    sessionId: "s_ask",
    tool: "AskUserQuestion",
    command: JSON.stringify({
      questions: [{ question: "选择部署环境？", options: [{ label: "测试环境" }] }],
    }),
    risk: "low",
    status: "pending",
    revision: 1,
    expiresAt: now + 60_000,
    createdAt: now,
    questions: [
      {
        question: "选择部署环境？",
        header: "部署",
        multiSelect: false,
        options: [
          { label: "测试环境", description: "staging" },
          { label: "生产环境", description: "production" },
        ],
      },
      {
        question: "需要哪些检查？",
        header: "检查",
        multiSelect: true,
        options: [{ label: "lint", description: "静态检查" }, { label: "test", description: "" }],
      },
    ],
    ...over,
  });

  it("parses structured questions and renders option UI without raw JSON", () => {
    const approval = askApproval();
    const parsed = parseAskUserQuestion(approval);
    assert.equal(parsed.isAsk, true);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.questions.length, 2);
    assert.equal(parsed.questions[1].multiSelect, true);

    const html = approvalCardHtml(approval);
    assert.match(html, /\[?部署\]?/);
    assert.match(html, /选择部署环境？/);
    assert.match(html, /测试环境/);
    assert.match(html, /staging/);
    assert.match(html, /type="radio"/);
    assert.match(html, /type="checkbox"/);
    assert.match(html, /多选/);
    assert.match(html, /ask-other-input/);
    assert.match(html, /data-action="submit-answers"/);
    assert.match(html, /data-action="reject"/);
    assert.doesNotMatch(html, /always_allow/);
    assert.doesNotMatch(html, /"questions"/);
    assert.equal(approvalCanAlwaysAllow(approval), false);
  });

  it("falls back to JSON command parsing and degrades malformed JSON safely", () => {
    const legacy = parseAskUserQuestion({
      tool: "AskUserQuestion",
      command: JSON.stringify({
        questions: [{ question: "旧格式问题", options: [{ label: "A" }] }],
      }),
    });
    assert.equal(legacy.valid, true);
    assert.equal(legacy.questions[0].question, "旧格式问题");
    const legacyHtml = approvalCardHtml({
      approvalId: "a_old",
      sessionId: "s_old",
      tool: "AskUserQuestion",
      command: JSON.stringify({ questions: [{ question: "旧格式问题" }] }),
      risk: "low",
      status: "pending",
      revision: 1,
      expiresAt: now + 60_000,
    });
    assert.match(legacyHtml, /旧格式问题/);
    assert.doesNotMatch(legacyHtml, /"questions"/);

    const broken = askApproval({
      approvalId: "a_broken",
      questions: undefined,
      command: '{"questions": [broken',
    });
    const brokenParsed = parseAskUserQuestion(broken);
    assert.equal(brokenParsed.valid, false);
    const brokenHtml = approvalCardHtml(broken);
    assert.match(brokenHtml, /ask-degraded/);
    assert.match(brokenHtml, /问题内容无法解析/);
    assert.match(brokenHtml, /data-action="reject"/);
    assert.doesNotMatch(brokenHtml, /submit-answers/);
    assert.doesNotMatch(brokenHtml, /"questions"|\[broken/);
    assert.doesNotMatch(brokenHtml, /always_allow/);
  });

  it("builds answers for single, multi-select and custom free text", () => {
    const parsed = parseAskUserQuestion(askApproval());
    const single = buildAskUserAnswers(parsed.questions, [
      { selected: ["测试环境"], other: "" },
      { selected: ["lint", "test"], other: "" },
    ]);
    assert.equal(single.ok, true);
    assert.deepEqual(single.answers, {
      "选择部署环境？": "测试环境",
      "需要哪些检查？": "lint, test",
    });

    const other = resolveAskAnswer(
      { question: "Q", options: [{ label: "A" }], multiSelect: true },
      ["A"],
      "自定义",
    );
    assert.equal(other, "A, 自定义");
    const singleOther = resolveAskAnswer(
      { question: "Q", options: [{ label: "A" }], multiSelect: false },
      ["A"],
      "自己填写",
    );
    assert.equal(singleOther, "自己填写");

    const missing = buildAskUserAnswers(parsed.questions, [
      { selected: [], other: "" },
      { selected: ["lint"], other: "" },
    ]);
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.missing, [0]);
  });

  it("summarizes approval history with questions and answers instead of raw JSON", () => {
    const approval = askApproval();
    const summary = approvalSummaryText(approval);
    assert.match(summary, /选择部署环境？/);
    assert.match(summary, /测试环境/);
    assert.match(summary, /多选/);
    assert.doesNotMatch(summary, /"questions"/);
    const answersText = approvalAnswersText({
      ...approval,
      status: "approved",
      answers: { "选择部署环境？": "生产环境", "需要哪些检查？": "lint, 手工验收" },
    });
    assert.match(answersText, /选择部署环境？ → 生产环境/);
    assert.match(answersText, /需要哪些检查？ → lint, 手工验收/);
    assert.equal(
      approvalSummaryText({ tool: "AskUserQuestion", command: "{bad", questions: undefined }),
      "问题内容无法解析",
    );
  });
});

describe("debug-web send blocking reasons", () => {
  it("blocks external terminal and read-only sessions with clear reasons", () => {
    assert.equal(
      sendBlockedReason({
        status: "running",
        extra: { source: "external-terminal" },
        capabilities: {},
      }),
      "外部终端会话不在控制台托管，不能发消息，仅转发审批",
    );
    assert.equal(
      sendBlockedReason({
        status: "idle",
        extra: { readOnly: true },
        capabilities: {},
      }),
      "本机发现会话为只读，不能直接发送消息，请先导入/续聊",
    );
    assert.equal(
      sendBlockedReason({ status: "idle", extra: { source: "local-discovery" }, capabilities: {} }),
      "本机发现会话为只读，不能直接发送消息，请先导入/续聊",
    );
    assert.match(
      sendBlockedReason({ status: "failed", nativeKey: "", capabilities: {} }),
      /没有 nativeKey/,
    );
    assert.match(sendBlockedReason({ status: "done", capabilities: {} }), /已结束/);
    assert.match(sendBlockedReason({ status: "idle", archivedAt: 1, capabilities: {} }), /已归档/);
    assert.match(
      sendBlockedReason({ status: "idle", blockedReason: "quota_exhausted", capabilities: {} }),
      /会话受限/,
    );
    assert.equal(
      sendBlockedReason({
        status: "idle",
        capabilities: { approval: "none", spawn: false, attachExisting: false },
      }),
      "该会话为只读记录，不能发送消息",
    );
    assert.equal(sendBlockedReason({ status: "idle", capabilities: {} }), "");
  });
});

describe("debug-web overview aggregation", () => {
  const now = 2_000_000_000_000;
  const hostSessions = [
    {
      sessionId: "s_wait",
      agent: "claude",
      title: "等待审批任务",
      projectPath: "/tmp/wait",
      status: "waiting_approval",
      updatedAt: now - 5000,
      lastSeq: 12,
      step: { kind: "approval", tool: "Bash", label: "rm -rf build" },
    },
    {
      sessionId: "s_run",
      agent: "codex",
      title: "运行任务",
      projectPath: "/tmp/run",
      status: "running",
      updatedAt: now - 1000,
      lastSeq: 7,
    },
    {
      sessionId: "s_ext_host",
      agent: "claude",
      title: "外部终端 host 重复",
      projectPath: "/tmp/ext",
      status: "running",
      updatedAt: now - 2000,
      extra: { source: "external-terminal" },
    },
  ];
  const approvals = new Map([
    [
      "a_wait",
      {
        approvalId: "a_wait",
        sessionId: "s_wait",
        tool: "Bash",
        command: "rm -rf build",
        risk: "high",
        status: "pending",
        revision: 1,
        expiresAt: now + 60_000,
      },
    ],
  ]);
  const localSessions = [
    {
      id: "claude:ext-1",
      cli: "claude",
      sessionId: "ext-1",
      hostSessionId: "s_ext_host",
      origin: "external-terminal",
      title: "外部终端 · deploy",
      projectPath: "/tmp/deploy",
      status: "waiting_approval",
      stale: false,
      updatedAt: now - 3000,
      pendingApprovals: [
        {
          approvalId: "a_local_ask",
          sessionId: "s_ext_host",
          tool: "AskUserQuestion",
          command: "问答：选择环境",
          risk: "low",
          status: "pending",
          revision: 1,
          expiresAt: now + 60_000,
          questions: [
            {
              question: "选择环境？",
              options: [{ label: "测试" }, { label: "生产" }],
              multiSelect: false,
            },
          ],
        },
      ],
    },
    {
      id: "codex:stale-1",
      cli: "codex",
      sessionId: "stale-1",
      title: "残留任务",
      cwd: "/tmp/stale",
      status: "idle",
      stale: true,
      updatedAt: now - 90_000,
      pendingApprovals: [],
    },
  ];

  it("merges host, local discovery and external sessions and dedupes host overlays", () => {
    const entries = buildOverviewEntries({ hostSessions, approvals, localSessions });
    assert.equal(entries.length, 4);
    assert.equal(entries.some((e) => e.key === "host:s_ext_host"), false);
    const external = entries.find((e) => e.key === "local:claude:ext-1");
    assert.equal(external.kind, "external");
    assert.equal(external.sourceLabel, "外部终端");
    assert.equal(external.pendingApprovals.length, 1);
    assert.equal(external.status, "waiting_approval");
    const host = entries.find((e) => e.key === "host:s_wait");
    assert.equal(host.pendingApprovals.length, 1);

    const counts = overviewCounts(entries);
    assert.equal(counts.total, 4);
    assert.equal(counts.waiting_approval, 2);
    assert.equal(counts.running, 1);
    assert.equal(counts.stale, 1);
    assert.equal(counts.external, 1);
    assert.equal(counts.byCli.claude, 2);
    assert.equal(counts.byCli.codex, 2);
  });

  it("sorts waiting approvals then running then recent activity and filters", () => {
    const entries = buildOverviewEntries({ hostSessions, approvals, localSessions });
    const sorted = sortOverviewEntries(entries);
    assert.equal(sorted[0].status, "waiting_approval");
    assert.equal(sorted[1].status, "waiting_approval");
    assert.ok(sorted[0].updatedAt >= sorted[1].updatedAt);
    assert.equal(sorted[2].status, "running");
    assert.equal(sorted[3].status, "stale");

    const waiting = filterOverviewEntries(entries, { status: "waiting_approval" });
    assert.equal(waiting.length, 2);
    const cli = filterOverviewEntries(entries, { cli: "codex" });
    assert.equal(cli.length, 2);
    const search = filterOverviewEntries(entries, { search: "/tmp/deploy" });
    assert.equal(search.length, 1);
    assert.equal(search[0].localId, "claude:ext-1");
    const titleSearch = filterOverviewEntries(entries, { search: "残留" });
    assert.equal(titleSearch.length, 1);
  });

  it("paginates overview entries in pages of 50 and renders summary/card details", () => {
    assert.equal(OVERVIEW_PAGE_SIZE, 50);
    const many = Array.from({ length: 120 }, (_, i) => ({
      key: `host:s_${i}`,
      kind: "host",
      status: i % 3 === 0 ? "running" : "idle",
      updatedAt: now - i,
    }));
    const first = paginateOverviewEntries(many, OVERVIEW_PAGE_SIZE);
    assert.equal(first.items.length, 50);
    assert.equal(first.hasMore, true);
    const second = paginateOverviewEntries(many, 100);
    assert.equal(second.items.length, 100);
    assert.equal(second.hasMore, true);
    const all = paginateOverviewEntries(many, 120);
    assert.equal(all.hasMore, false);
    assert.equal(all.remaining, 0);

    const counts = overviewCounts(buildOverviewEntries({ hostSessions, approvals, localSessions }));
    const summary = overviewSummaryHtml(counts);
    assert.match(summary, /总会话数/);
    assert.match(summary, /等待审批/);
    assert.match(summary, /运行中/);
    assert.match(summary, /失败\/异常/);
    assert.match(summary, /残留/);
    assert.match(summary, /highlight alert/);
    assert.match(summary, /外部终端 1/);
    const cliOptions = overviewCliOptionsHtml(counts, "claude");
    assert.match(cliOptions, /Claude Code \(2\)/);
    assert.match(cliOptions, /value="claude" selected/);

    const entries = buildOverviewEntries({ hostSessions, approvals, localSessions });
    const external = entries.find((e) => e.key === "local:claude:ext-1");
    const card = overviewEntryCardHtml(external, now);
    assert.match(card, /cli-icon cli-claude/);
    assert.match(card, /Claude Code/);
    assert.match(card, /外部终端/);
    assert.match(card, /外部终端 · deploy/);
    assert.match(card, /\/tmp\/deploy/);
    assert.match(card, /待审批 1/);
    assert.match(card, /data-action="submit-answers"/);
    assert.match(card, /data-action="open-overview"/);
    assert.match(card, /data-overview-kind="external"/);
    assert.doesNotMatch(card, /"questions"/);

    const host = entries.find((e) => e.key === "host:s_run");
    const hostCard = overviewEntryCardHtml(host, now);
    assert.match(hostCard, /Host 会话/);
    assert.match(hostCard, /进入对话/);
    assert.match(hostCard, /seq 7/);
  });
});

describe("debug-web dashboard stats and ordering", () => {
  const now = 2_000_000_000_000;

  it("computes status and CLI distributions and renders CSS visualizations", () => {
    const counts = {
      total: 4,
      waiting_approval: 1,
      running: 1,
      idle: 1,
      failed: 1,
      unknown: 0,
      stale: 0,
      byCli: { claude: 3, codex: 1 },
    };
    const status = overviewStatusStats(counts);
    assert.equal(status.total, 4);
    const waiting = status.items.find((item) => item.key === "waiting_approval");
    assert.equal(waiting.count, 1);
    assert.equal(waiting.share, 25);
    const statusHtml = overviewStatusChartHtml(counts);
    assert.match(statusHtml, /conic-gradient/);
    assert.match(statusHtml, /data-status="waiting_approval"/);
    assert.match(statusHtml, /25\.0%/);
    assert.match(statusHtml, /会话总数/);

    const cli = overviewCliStats(counts);
    assert.equal(cli.length, 2);
    assert.equal(cli[0].cli, "claude");
    assert.equal(cli[0].count, 3);
    assert.equal(cli[0].width, 100);
    assert.equal(cli[0].share, 75);
    const cliHtml = overviewCliChartHtml(counts);
    assert.match(cliHtml, /data-cli="claude"/);
    assert.match(cliHtml, /Claude Code/);
    assert.match(cliHtml, /width:100\.0%/);
    assert.match(overviewCliChartHtml({ byCli: {} }), /暂无 CLI 分布数据/);
  });

  it("sorts and dedupes the prominent approval queue including AskUserQuestion", () => {
    const entries = [
      {
        key: "host:s1",
        kind: "host",
        sessionId: "s1",
        hostSessionId: "s1",
        title: "高优任务",
        cli: "claude",
        pendingApprovals: [
          {
            approvalId: "a_low",
            sessionId: "s1",
            tool: "Bash",
            command: "ls",
            risk: "low",
            status: "pending",
            revision: 1,
            expiresAt: now + 9000,
            createdAt: now - 1000,
          },
        ],
      },
      {
        key: "local:ext",
        kind: "external",
        sessionId: "s_ext",
        hostSessionId: "s_ext",
        title: "外部问答",
        cli: "codex",
        pendingApprovals: [
          {
            approvalId: "a_ask",
            sessionId: "s_ext",
            tool: "AskUserQuestion",
            command: "选择环境？",
            risk: "high",
            status: "pending",
            revision: 2,
            expiresAt: now + 12000,
            createdAt: now - 500,
            questions: [{ question: "环境？", options: [{ label: "测试" }], multiSelect: false }],
          },
          {
            approvalId: "a_medium",
            sessionId: "s_ext",
            tool: "Write",
            command: "write file",
            risk: "medium",
            status: "pending",
            revision: 1,
            expiresAt: now + 3000,
            createdAt: now - 800,
          },
          {
            approvalId: "a_low",
            sessionId: "s_ext",
            tool: "Bash",
            command: "dup",
            risk: "low",
            status: "pending",
            revision: 1,
            expiresAt: now + 1000,
            createdAt: now - 100,
          },
        ],
      },
    ];
    const sorted = sortDashboardApprovals(entries[0].pendingApprovals.concat(entries[1].pendingApprovals));
    assert.deepEqual(
      sorted.map((item) => item.approvalId),
      ["a_ask", "a_medium", "a_low"],
    );
    const queue = collectDashboardApprovals(entries);
    assert.equal(queue.length, 3);
    assert.equal(queue[0].approvalId, "a_ask");
    assert.equal(queue[0].entryTitle, "外部问答");
    const html = overviewApprovalQueueHtml(entries, now);
    assert.match(html, /data-approval-queue-item="a_ask"/);
    assert.match(html, /risk-high/);
    assert.match(html, /data-action="submit-answers"/);
    assert.match(html, /data-session-id="s_ext"/);
    assert.match(html, /外部问答/);
    assert.match(overviewApprovalQueueHtml([], now), /当前无待审批/);
  });

  it("aggregates host and device online status and renders both lists", () => {
    const hosts = [
      {
        hostId: "h1",
        name: "build-1",
        status: "online",
        os: "linux",
        arch: "x64",
        lastSeenAt: now - 1000,
        sessions: [{ sessionId: "s1" }],
      },
      { hostId: "h2", name: "build-2", status: "offline", os: "darwin", arch: "arm64", sessions: [] },
    ];
    const devices = [
      { deviceId: "d1", clientName: "Phone", online: true, lastSeenAt: now - 2000 },
      { deviceId: "d2", clientId: "ipad", online: false, lastSeenAt: now - 60000 },
    ];
    const stats = overviewInfraStats({ hosts, devices, connected: true });
    assert.equal(stats.totalHosts, 2);
    assert.equal(stats.onlineHosts, 1);
    assert.equal(stats.totalDevices, 2);
    assert.equal(stats.onlineDevices, 1);
    const html = overviewHostsHtml({ hosts, devices, now });
    assert.match(html, /data-host-id="h1"/);
    assert.match(html, /build-1/);
    assert.match(html, /linux\/x64/);
    assert.match(html, /1 \/ 2 在线/);
    assert.match(html, /Phone/);
    assert.match(html, /data-device-id="d2"/);
    const emptyDevices = overviewHostsHtml({ hosts, devices: [], devicesError: "未连接云网关，暂无远程设备", now });
    assert.match(emptyDevices, /未连接云网关/);
  });

  it("builds recent activity from cross-session events and falls back to session updates", () => {
    const entries = [
      {
        key: "host:s1",
        kind: "host",
        sessionId: "s1",
        hostSessionId: "s1",
        title: "alpha",
        cli: "claude",
        status: "running",
        updatedAt: now - 5000,
      },
      {
        key: "local:l1",
        kind: "local",
        sessionId: "l1",
        localId: "l1",
        title: "beta",
        cli: "codex",
        status: "idle",
        updatedAt: now - 100,
      },
    ];
    const events = new Map([
      [
        "s1",
        [
          { seq: 2, sessionId: "s1", type: "approval.requested", ts: now - 1000, payload: { approval: { tool: "Bash" } } },
          { seq: 1, sessionId: "s1", type: "session.status", ts: now - 3000, payload: { status: "running" } },
        ],
      ],
      [
        "s2",
        [{ seq: 5, sessionId: "s2", type: "message.final", ts: now - 500, payload: { content: "done result" } }],
      ],
    ]);
    const activity = buildDashboardActivity({ entries, events, limit: 2 });
    assert.equal(activity.length, 2);
    assert.equal(activity[0].sessionId, "s2");
    assert.match(activity[0].text, /消息完成：done result/);
    assert.equal(activity[1].sessionId, "s1");
    assert.equal(activity[1].title, "alpha");
    assert.match(activity[1].text, /请求审批：Bash/);
    const html = overviewActivityHtml(activity, now);
    assert.match(html, /data-action="open-overview"/);
    assert.match(html, /data-overview-kind="host"/);
    assert.match(html, /消息完成/);

    const fallback = buildDashboardActivity({ entries, events: new Map(), limit: 5 });
    assert.equal(fallback[0].sessionId, "l1");
    assert.match(fallback[0].text, /状态：空闲/);
    assert.match(overviewActivityHtml([], now), /暂无会话活动/);
  });
});

describe("debug-web overview UI wiring", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

  it("adds default overview tab and keeps session view entries", () => {
    assert.match(html, /data-action="switch-view" data-view="overview">中控台/);
    assert.match(html, /data-action="switch-view" data-view="session">单会话/);
    assert.match(html, /id="overview-view"/);
    assert.match(html, /id="overview-summary"/);
    assert.match(html, /id="overview-status-filter"/);
    assert.match(html, /id="overview-cli-filter"/);
    assert.match(html, /id="overview-search"/);
    assert.match(html, /id="overview-list"/);
    assert.match(html, /id="overview-load-more"/);
    assert.match(html, /data-action="refresh-overview"/);
    assert.match(html, /<main class="layout hidden" id="session-view">/);
    assert.match(html, /id="local-cli-filter"/);
    assert.match(html, /id="new-session-form"/);
    assert.match(app, /view: "overview"/);
    assert.match(app, /switch-view/);
    assert.match(app, /refresh-overview/);
    assert.match(app, /load-more-overview/);
    assert.match(app, /open-overview/);
    assert.match(app, /overviewLocalStatusCounts/);
    assert.match(app, /overview-search/);
    assert.match(app, /overview-status-filter/);
    assert.match(app, /overview-cli-filter/);
    assert.match(app, /submit-answers/);
    assert.match(app, /buildAskUserAnswers/);
    assert.match(app, /parseAskUserQuestion/);
    assert.match(app, /findApprovalById/);
  });

  it("renders the full-screen dashboard shell with charts, hosts, approvals and live activity", () => {
    assert.match(html, /class="dashboard-title">中控大屏/);
    assert.match(html, /id="dashboard-online-hosts"/);
    assert.match(html, /id="dashboard-device-online"/);
    assert.match(html, /id="dashboard-clock"/);
    assert.match(html, /id="dashboard-date"/);
    assert.match(html, /id="dashboard-fullscreen-toggle"/);
    assert.match(html, /data-action="toggle-fullscreen"/);
    assert.match(html, /id="overview-status-chart"/);
    assert.match(html, /id="overview-cli-chart"/);
    assert.match(html, /id="overview-approval-queue"/);
    assert.match(html, /id="overview-hosts"/);
    assert.match(html, /id="overview-activity"/);
    assert.match(html, /Host \/ 设备在线/);
    assert.match(html, /待审批队列/);
    assert.match(html, /实时会话流水/);
    assert.match(app, /overviewStatusChartHtml/);
    assert.match(app, /overviewCliChartHtml/);
    assert.match(app, /overviewApprovalQueueHtml/);
    assert.match(app, /overviewHostsHtml/);
    assert.match(app, /overviewInfraStats/);
    assert.match(app, /overviewActivityHtml/);
    assert.match(app, /buildDashboardActivity/);
    assert.match(app, /refreshDevices/);
    assert.match(app, /\/api\/devices/);
    assert.match(app, /updateDashboardClock/);
    assert.match(app, /setInterval\(updateDashboardClock, 1000\)/);
    assert.match(app, /requestFullscreen/);
    assert.match(app, /exitFullscreen/);
    assert.match(app, /fullscreenchange/);
    assert.match(app, /toggle-fullscreen/);
    assert.match(app, /showApprovals: false/);
    assert.match(css, /\.dashboard-header/);
    assert.match(css, /\.dashboard-grid/);
    assert.match(css, /\.dashboard-panel/);
    assert.match(css, /\.status-donut/);
    assert.match(css, /\.status-legend/);
    assert.match(css, /\.cli-bar-track/);
    assert.match(css, /\.approval-queue-item/);
    assert.match(css, /\.infra-row/);
    assert.match(css, /\.activity-feed/);
    assert.match(css, /html\.dashboard-fullscreen/);
    assert.match(css, /min-width: 2000px/);
    assert.match(css, /max-width: 900px/);
  });

  it("disables send UI with reason and cleans approval history JSON", () => {
    assert.match(app, /sendBlockedReason\(s\)/);
    assert.match(app, /sendBlockedReason\(selectedSession\)/);
    assert.match(app, /send-disabled-note/);
    assert.match(app, /placeholder="\$\{[\s\S]*sendReason/);
    assert.match(app, /approvalSummaryText\(a\)/);
    assert.match(app, /approvalAnswersText\(a\)/);
    assert.match(app, /approval-history-summary/);
    assert.doesNotMatch(app, /a\.command\.slice\(0, 80\)/);
    assert.match(css, /\.send-disabled-note/);
    assert.match(css, /\.overview-card/);
    assert.match(css, /\.summary-card\.highlight\.alert/);
    assert.match(css, /\.ask-options/);
    assert.match(css, /\.ask-degraded/);
  });
});

describe("debug-web overview communication hints", () => {
  const now = 2_000_000_000_000;

  it("explains approval-only external, import-resume local, read-only and host channels", () => {
    const external = overviewCommunicationHint({
      kind: "external",
      source: "external-terminal",
    });
    assert.equal(external.channel, "approval-only");
    assert.equal(external.canSend, false);
    assert.equal(external.canImport, false);
    assert.match(external.label, /仅转发审批/);
    assert.match(external.detail, /未启用本地 socket 注入/);
    assert.match(external.detail, /替代：在此直接审批\/回答，或回原终端操作/);

    const importable = overviewCommunicationHint({
      kind: "local",
      source: "local",
      local: { resumable: true },
    });
    assert.equal(importable.channel, "import-resume");
    assert.equal(importable.canImport, true);
    assert.match(importable.label, /导入\/续聊后可发消息/);

    const readOnly = overviewCommunicationHint({
      kind: "local",
      source: "local",
      local: { resumable: false, importBlockedReason: "缺少项目路径或会话 ID，无法续聊" },
    });
    assert.equal(readOnly.channel, "read-only");
    assert.equal(readOnly.canImport, false);
    assert.match(readOnly.detail, /缺少项目路径或会话 ID/);

    const host = overviewCommunicationHint({ kind: "host", source: "host" });
    assert.equal(host.channel, "host");
    assert.equal(host.canSend, true);
  });

  it("renders communication hint in local session cards and overview cards", () => {
    const external = {
      id: "claude:ext-1",
      cli: "claude",
      sessionId: "ext-1",
      title: "External",
      projectPath: "/tmp/ext",
      origin: "external-terminal",
      hostSessionId: "s_ext",
      status: "waiting_approval",
      stale: false,
      updatedAt: now - 1000,
      resumable: false,
      importBlockedReason: "外部终端会话由终端进程管理，无法直接导入",
    };
    const localHtml = localSessionCardHtml(external, now);
    assert.match(localHtml, /comm-approval-only/);
    assert.match(localHtml, /仅转发审批/);
    assert.match(localHtml, /未启用本地 socket 注入/);

    const resumableSession = { ...external, origin: undefined, resumable: true, importBlockedReason: "" };
    const resumableHtml = localSessionCardHtml(resumableSession, now);
    assert.match(resumableHtml, /comm-import-resume/);
    assert.match(resumableHtml, /导入\/续聊后可发消息/);

    const entry = {
      key: "local:claude:ext-1",
      kind: "external",
      source: "external-terminal",
      sourceLabel: "外部终端",
      cli: "claude",
      title: "External",
      cwd: "/tmp/ext",
      status: "waiting_approval",
      updatedAt: now - 1000,
      pendingApprovals: [],
      pendingCountHint: 2,
    };
    const cardHtml = overviewEntryCardHtml(entry, now);
    assert.match(cardHtml, /comm-approval-only/);
    assert.match(cardHtml, /仅转发审批/);
    assert.match(cardHtml, /待审批 2/);
    assert.match(cardHtml, /待审批数据尚未同步/);

    const localEntry = {
      ...entry,
      key: "local:codex:old-1",
      kind: "local",
      source: "local",
      sourceLabel: "本机发现",
      cli: "codex",
      local: { resumable: true },
    };
    const localCardHtml = overviewEntryCardHtml(localEntry, now);
    assert.match(localCardHtml, /comm-import-resume/);
    assert.match(localCardHtml, /导入并续聊/);
  });

  it("wires communication hints into detail view and styles", () => {
    const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
    const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
    assert.match(app, /overviewCommunicationHint/);
    assert.match(app, /comm-\$\{esc\(comm\.channel\)\}/);
    assert.match(css, /\.overview-comm/);
    assert.match(css, /\.comm-approval-only/);
    assert.match(css, /\.comm-import-resume/);
    assert.match(css, /\.comm-read-only/);
  });
});
