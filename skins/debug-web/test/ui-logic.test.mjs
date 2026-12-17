import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  applyMessageEvent,
  approvalCanAlwaysAllow,
  approvalCardHtml,
  buildEndedInfo,
  canResumeSession,
  createThrottler,
  endedInfoText,
  finalizeOpenMessages,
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
