import { describe, expect, it } from "vitest";
import { EventSchema, SessionSchema, type Event, type Session } from "@agent-console/protocol";
import { createProjection, reduceEvent } from "../src/state/reducer.js";

function baseSession(over: Partial<Session> = {}): Session {
  return SessionSchema.parse({
    sessionId: "s_test1234",
    hostId: "h_test",
    agent: "fake",
    title: "demo",
    projectPath: "/tmp/demo",
    projectId: "p_test",
    status: "starting",
    startedAt: 1000,
    updatedAt: 1000,
    capabilities: {},
    ...over,
  });
}

function ev(seq: number, type: Event["type"], payload: unknown, ts = 1000 + seq): Event {
  return EventSchema.parse({ seq, sessionId: "s_test1234", type, payload, ts }) as Event;
}

describe("unified reducer", () => {
  it("reduces message deltas and final (final overrides deltas)", () => {
    let p = createProjection(baseSession());
    p = reduceEvent(p, ev(1, "session.status", { status: "running", step: { kind: "thinking" } }));
    p = reduceEvent(p, ev(2, "message.delta", { messageId: "m1", delta: "hel" }));
    p = reduceEvent(p, ev(3, "message.delta", { messageId: "m1", delta: "lo" }));
    expect(p.messages.m1.content).toBe("hello");
    expect(p.messages.m1.final).toBe(false);
    p = reduceEvent(p, ev(4, "message.final", { messageId: "m1", content: "hello world", role: "assistant" }));
    expect(p.messages.m1.content).toBe("hello world");
    expect(p.messages.m1.final).toBe(true);
    p = reduceEvent(p, ev(5, "message.delta", { messageId: "m1", delta: "late" }));
    expect(p.messages.m1.content).toBe("hello world");
    expect(p.session.lastSeq).toBe(5);
    expect(p.session.status).toBe("running");
  });

  it("marks in-flight streaming messages interrupted when session ends", () => {
    let p = createProjection(baseSession({ status: "running" }));
    p = reduceEvent(p, ev(1, "message.delta", { messageId: "m_partial", delta: "partial text" }));
    p = reduceEvent(p, ev(2, "session.ended", { reason: "stopped", exitCode: null, signal: "SIGTERM" }));
    expect(p.messages.m_partial.content).toBe("partial text");
    expect(p.messages.m_partial.final).toBe(true);
    expect(p.messages.m_partial.interrupted).toBe(true);
    expect(p.messages.m_partial.role).toBe("assistant");

    let q = createProjection(baseSession({ status: "running" }));
    q = reduceEvent(
      q,
      ev(1, "message.final", {
        messageId: "m_cut",
        content: "cut off",
        role: "assistant",
        interrupted: true,
      }),
    );
    expect(q.messages.m_cut.final).toBe(true);
    expect(q.messages.m_cut.interrupted).toBe(true);
  });

  it("tracks tool calls, tool results, diff and approvals", () => {
    let p = createProjection(baseSession({ status: "idle" }));
    p = reduceEvent(p, ev(1, "session.status", { status: "running" }));
    p = reduceEvent(p, ev(2, "tool.requested", { toolCallId: "t1", tool: "Bash", command: "ls -la" }));
    expect(p.toolCalls.t1.status).toBe("requested");
    expect(p.session.step?.kind).toBe("tool");
    p = reduceEvent(p, ev(3, "tool.result", { toolCallId: "t1", ok: true, output: "ok" }));
    expect(p.toolCalls.t1.status).toBe("completed");
    expect(p.toolCalls.t1.ok).toBe(true);

    p = reduceEvent(p, ev(4, "diff.updated", { files: [{ path: "a.ts", additions: 2, deletions: 1 }] }));
    expect(p.diff?.files[0].path).toBe("a.ts");

    p = reduceEvent(
      p,
      ev(5, "approval.requested", {
        approval: {
          approvalId: "a1",
          sessionId: "s_test1234",
          tool: "Bash",
          command: "rm -rf /tmp/x",
          risk: "high",
          status: "pending",
          expiresAt: 2000,
          createdAt: 1005,
          revision: 1,
        },
      }),
    );
    expect(p.session.status).toBe("waiting_approval");
    expect(p.session.pendingApprovals).toEqual(["a1"]);
    p = reduceEvent(p, ev(6, "approval.resolved", { approvalId: "a1", status: "approved", revision: 2 }));
    expect(p.session.status).toBe("running");
    expect(p.session.pendingApprovals).toEqual([]);
  });

  it("marks failed on non-zero exit and done on zero exit with unread bump", () => {
    let p = createProjection(baseSession({ status: "running" }));
    p = reduceEvent(p, ev(1, "session.ended", { reason: "exit", exitCode: 1, summary: "boom" }));
    expect(p.session.status).toBe("failed");
    expect(p.session.unread).toBe(1);
    expect(p.ended?.summary).toBe("boom");

    let q = createProjection(baseSession({ status: "running" }));
    q = reduceEvent(q, ev(1, "session.ended", { reason: "exit", exitCode: 0 }));
    expect(q.session.status).toBe("done");
    expect(q.session.unread).toBe(1);

    let r = createProjection(baseSession({ status: "running" }));
    r = reduceEvent(r, ev(1, "session.ended", { reason: "stopped", exitCode: 143, signal: "SIGTERM" }));
    expect(r.session.status).toBe("done");
  });

  it("detects seq gaps and duplicate seqs", () => {
    let p = createProjection(baseSession({ status: "running" }));
    p = reduceEvent(p, ev(1, "message.delta", { messageId: "m1", delta: "a" }));
    const same = reduceEvent(p, ev(1, "message.delta", { messageId: "m1", delta: "dup" }));
    expect(same.messages.m1.content).toBe("a");
    p = reduceEvent(p, ev(4, "message.delta", { messageId: "m1", delta: "b" }));
    expect(p.session.gapAfterSnapshot).toBe(true);
    expect(p.warnings.some((w) => w.includes("seq gap"))).toBe(true);
    expect(p.session.lastSeq).toBe(4);
  });

  it("records illegal transitions as warnings without crashing", () => {
    let p = createProjection(baseSession({ status: "done" }));
    p = reduceEvent(p, ev(1, "session.status", { status: "running" }));
    expect(p.session.status).toBe("running");
    expect(p.warnings.some((w) => w.includes("illegal transition"))).toBe(true);
  });

  it("handles subagent, rejected messages and allow.list", () => {
    let p = createProjection(baseSession({ status: "running" }));
    p = reduceEvent(p, ev(1, "subagent.spawned", { childSessionId: "s_child", parentSessionId: "s_test1234" }));
    p = reduceEvent(p, ev(2, "message.rejected", { reason: "input_too_large", actualLength: 30000, limit: 20000 }));
    p = reduceEvent(
      p,
      ev(3, "allow.list", {
        rules: [
          {
            ruleId: "r1",
            tool: "Bash",
            commandPattern: "ls -la",
            createdAt: 1,
            expiresAt: 2,
          },
        ],
      }),
    );
    expect(p.subagents).toHaveLength(1);
    expect(p.rejectedMessages[0].reason).toBe("input_too_large");
    expect(p.allowRules[0].ruleId).toBe("r1");
  });
});
