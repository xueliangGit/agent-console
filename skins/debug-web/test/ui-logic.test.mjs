import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  applyMessageEvent,
  approvalCanAlwaysAllow,
  approvalCardHtml,
  approvalResultLabel,
  buildEndedInfo,
  canResumeSession,
  createThrottler,
  endedInfoText,
  filterLocalSessions,
  finalizeOpenMessages,
  formatRelativeTime,
  localCliFilterOptionsHtml,
  localLoadMoreHtml,
  localSessionCardHtml,
  localSessionCounts,
  localStatusLabel,
  messageStateLabel,
  resumeBlockedReason,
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
