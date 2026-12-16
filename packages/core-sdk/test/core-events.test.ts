import { afterEach, describe, expect, it, vi } from "vitest";
import { createCore } from "../src/core.js";
import {
  ackEnvelope,
  approvalRequestedEvent,
  createFakeFetch,
  createSocketRecorder,
  deltaEvent,
  envelope,
  finalEvent,
  flushMicrotasks,
  helloOkEnvelope,
  makeApproval,
  makeEvent,
  makeHost,
  makeRule,
  makeSession,
  snapshotPayload,
  statusEvent,
} from "./helpers.js";

async function connectCore(options: {
  fetchResponder?: Parameters<typeof createFakeFetch>[0];
  snapshotHost?: ReturnType<typeof makeHost>;
  snapshotExtra?: Record<string, unknown>;
  session?: ReturnType<typeof makeSession>;
  requests?: number;
} = {}) {
  const recorder = createSocketRecorder();
  const fetch = createFakeFetch(options.fetchResponder);
  const session = options.session ?? makeSession();
  const host = options.snapshotHost ?? makeHost({ sessions: [session] });
  const core = createCore({
    baseUrl: "https://gw.example.com",
    token: "tok-1",
    wsFactory: recorder.wsFactory,
    fetchImpl: fetch.fetchImpl,
    reconnect: { baseDelayMs: 5, maxDelayMs: 10, maxFailures: 3, jitter: 0 },
  });
  core.connect();
  const ws = recorder.latest();
  ws.open();
  ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(host, [], options.snapshotExtra ?? {}) }));
  await flushMicrotasks();
  return { core, ws, recorder, fetch };
}

describe("Core event seq continuity", () => {
  it("applies sequential deltas and final message", async () => {
    const { core, ws, fetch } = await connectCore();
    ws.receive(
      envelope("event", {
        events: [
          deltaEvent(1, "m1", "Hel"),
          deltaEvent(2, "m1", "lo "),
          finalEvent(3, "m1", "Hello world"),
        ],
      }),
    );
    await flushMicrotasks();
    const state = core.getState();
    expect(state.lastSeq.s1).toBe(3);
    const messages = state.sessionData.s1?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      key: "m1",
      messageId: "m1",
      content: "Hello world",
      final: true,
      interrupted: false,
      firstSeq: 1,
      lastSeq: 3,
    });
    expect(fetch.requests).toHaveLength(1);
  });

  it("ignores duplicate and stale seq events", async () => {
    const { core, ws, fetch } = await connectCore();
    ws.receive(envelope("event", { events: [deltaEvent(1, "m1", "A")] }));
    await flushMicrotasks();
    ws.receive(envelope("event", { events: [deltaEvent(1, "m1", "DUP"), deltaEvent(0 as any, "m1", "OLD")] }));
    await flushMicrotasks();
    const state = core.getState();
    expect(state.lastSeq.s1).toBe(1);
    expect(state.sessionData.s1?.messages).toHaveLength(1);
    expect(state.sessionData.s1?.messages[0]?.content).toBe("A");
    expect(fetch.requests).toHaveLength(1);
  });

  it("buffers out-of-order events and resyncs from local cursor", async () => {
    let resyncCall = 0;
    const { core, ws, fetch } = await connectCore({
      fetchResponder: (req) => {
        if (req.url.endsWith("/api/resync")) {
          resyncCall += 1;
          if (resyncCall === 1) {
            return {
              data: { mode: "delta", events: [], lastSeq: {}, omittedCount: 0, serverTs: 100 },
            };
          }
          return {
            data: {
              mode: "delta",
              events: [deltaEvent(1, "m1", "A"), deltaEvent(2, "m1", "B")],
              lastSeq: { s1: 2 },
              omittedCount: 0,
              serverTs: 101,
            },
          };
        }
        return { status: 404, data: {} };
      },
    });

    ws.receive(envelope("event", { events: [deltaEvent(3, "m1", "C")] }));
    await flushMicrotasks();
    const state = core.getState();
    expect(state.lastSeq.s1).toBe(3);
    expect(state.sessionData.s1?.messages[0]?.content).toBe("ABC");
    expect(state.lastError).toBeNull();
    expect(fetch.requests).toHaveLength(2);
    expect(fetch.requests[1]?.body).toEqual({ hostId: "*", afterSeq: { s1: 0 } });
  });

  it("reports gap error when resync cannot fill the hole", async () => {
    const { core, ws, fetch } = await connectCore();
    ws.receive(envelope("event", { events: [deltaEvent(5, "m1", "X")] }));
    await flushMicrotasks();
    const state = core.getState();
    expect(state.lastSeq.s1).toBeUndefined();
    expect(state.sessionData.s1?.messages ?? []).toHaveLength(0);
    expect(state.lastError?.code).toBe("internal_error");
    expect(state.lastError?.message).toContain("缺口");
    expect(state.resyncInFlight).toBe(false);
    expect(fetch.requests.length).toBe(3);
  });

  it("applies needSnapshot resync result and marks gap", async () => {
    let resyncCall = 0;
    const { core, ws } = await connectCore({
      fetchResponder: (req) => {
        if (req.url.endsWith("/api/resync")) {
          resyncCall += 1;
          if (resyncCall === 1) {
            return {
              data: { mode: "delta", events: [], lastSeq: {}, omittedCount: 0, serverTs: 100 },
            };
          }
          return {
            data: {
              mode: "needSnapshot",
              sessions: [
                makeSession({ status: "running", lastSeq: 10, title: "快照会话" }),
              ],
              approvals: [makeApproval({ approvalId: "a-snap", status: "pending" })],
              lastSeq: { s1: 10 },
              omittedCount: 3,
              serverTs: 200,
            },
          };
        }
        return { status: 404, data: {} };
      },
    });

    ws.receive(envelope("event", { events: [deltaEvent(8, "m1", "gap")] }));
    await flushMicrotasks();
    const state = core.getState();
    expect(state.lastSeq.s1).toBe(10);
    expect(state.sessions.s1?.status).toBe("running");
    expect(state.sessions.s1?.title).toBe("快照会话");
    expect(state.sessions.s1?.gapAfterSnapshot).toBe(true);
    expect(state.approvals["a-snap"]?.status).toBe("pending");
    expect(state.serverTs).toBe(200);
    expect(state.lastError).toBeNull();

    ws.receive(envelope("event", { events: [deltaEvent(11, "m1", "after")] }));
    await flushMicrotasks();
    expect(core.getState().lastSeq.s1).toBe(11);
    expect(core.getState().sessionData.s1?.messages[0]?.content).toBe("after");
  });

  it("manual resync sends current cursor and applies delta", async () => {
    let resyncCall = 0;
    const { core, ws, fetch } = await connectCore({
      fetchResponder: (req) => {
        if (req.url.endsWith("/api/resync")) {
          resyncCall += 1;
          if (resyncCall === 1) {
            return { data: { mode: "delta", events: [], lastSeq: {}, omittedCount: 0, serverTs: 100 } };
          }
          return {
            data: {
              mode: "delta",
              events: [deltaEvent(1, "m1", "x")],
              lastSeq: { s1: 1 },
              omittedCount: 0,
              serverTs: 102,
            },
          };
        }
        return { status: 404, data: {} };
      },
    });
    ws.receive(envelope("event", { events: [deltaEvent(1, "m1", "y")] }));
    await flushMicrotasks();
    await core.resync();
    expect(fetch.requests).toHaveLength(2);
    expect(fetch.requests[1]?.body).toEqual({ hostId: "*", afterSeq: { s1: 1 } });
    expect(core.getState().lastSeq.s1).toBe(1);
    expect(core.getState().sessionData.s1?.messages[0]?.content).toBe("y");
  });

  it("manual resync HTTP errors set lastError and clear in-flight", async () => {
    let failMode: "http" | "throw" | "shape" = "http";
    const { core } = await connectCore({
      fetchResponder: (req) => {
        if (req.url.endsWith("/api/resync")) {
          if (failMode === "throw") throw new Error("网络断了");
          if (failMode === "shape") return { data: { nope: true } };
          return { status: 500, data: { error: { code: "internal_error", message: "服务端炸了" } } };
        }
        return { status: 404, data: {} };
      },
    });
    // initial hello resync already failed with 500
    expect(core.getState().lastError?.code).toBe("internal_error");
    expect(core.getState().lastError?.message).toBe("服务端炸了");
    expect(core.getState().resyncInFlight).toBe(false);

    failMode = "throw";
    await core.resync();
    expect(core.getState().lastError?.code).toBe("network_error");
    expect(core.getState().resyncInFlight).toBe(false);

    failMode = "shape";
    await core.resync();
    expect(core.getState().lastError?.code).toBe("internal_error");
    expect(core.getState().lastError?.message).toContain("格式无效");
    expect(core.getState().resyncInFlight).toBe(false);
  });
});

describe("Core message projection", () => {
  it("final overwrites accumulated deltas", async () => {
    const { core, ws } = await connectCore();
    ws.receive(
      envelope("event", {
        events: [deltaEvent(1, "m1", "Hel"), deltaEvent(2, "m1", "lo"), finalEvent(3, "m1", "Final")],
      }),
    );
    await flushMicrotasks();
    const messages = core.getState().sessionData.s1?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ messageId: "m1", content: "Final", final: true });
  });

  it("preserves earlier messages when same messageId appears with later seq", async () => {
    const { core, ws } = await connectCore();
    ws.receive(
      envelope("event", {
        events: [
          finalEvent(1, "m1", "first"),
          finalEvent(2, "m1", "second"),
          deltaEvent(3, "m1", "part"),
          finalEvent(4, "m1", "combined"),
        ],
      }),
    );
    await flushMicrotasks();
    const messages = core.getState().sessionData.s1?.messages ?? [];
    expect(messages).toHaveLength(3);
    expect(messages.map((m) => m.content)).toEqual(["first", "second", "combined"]);
    expect(new Set(messages.map((m) => m.key)).size).toBe(3);
    expect(messages[1]?.key).toBe("m1#2");
    expect(messages[2]?.final).toBe(true);
  });

  it("ignores late deltas after a message has already been finalized", async () => {
    const { core, ws } = await connectCore();
    ws.receive(envelope("event", { events: [deltaEvent(1, "m1", "Hel"), finalEvent(2, "m1", "Hello")] }));
    await flushMicrotasks();
    ws.receive(envelope("event", { events: [deltaEvent(3, "m1", " late")] }));
    await flushMicrotasks();
    const state = core.getState();
    const messages = state.sessionData.s1?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ messageId: "m1", content: "Hello", final: true });
    expect(state.lastSeq.s1).toBe(3);
  });

  it("matches a user final to the optimistic message by clientMessageId before content", async () => {
    const { core, ws } = await connectCore();
    const pending = core.sendMessage({ sessionId: "s1", text: "optimistic text" });
    const commandEnvelope = ws.envelopes("command").slice(-1)[0];
    const command = commandEnvelope.payload;
    const clientMessageId = command.args.clientMessageId as string;
    ws.receive(
      ackEnvelope({
        refId: commandEnvelope.id,
        command: { ...command, status: "accepted", result: { sessionId: "s1" } },
      }),
    );
    await flushMicrotasks();
    await pending;

    ws.receive(
      envelope("event", {
        events: [
          makeEvent(1, "message.final", {
            messageId: "m-user",
            role: "user",
            content: "normalized by host",
            clientMessageId,
          }),
        ],
      }),
    );
    await flushMicrotasks();
    const messages = core.getState().sessionData.s1?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      messageId: "m-user",
      role: "user",
      content: "normalized by host",
      final: true,
      clientMessageId,
    });
    expect(messages[0]?.optimistic).toBeUndefined();
  });

  it("keeps bootstrap server lastSeq separate from the applied cursor", async () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
      reconnect: { baseDelayMs: 5, maxDelayMs: 10, maxFailures: 3, jitter: 0 },
    });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(
      helloOkEnvelope({
        snapshot: snapshotPayload(makeHost({ sessions: [makeSession({ lastSeq: 5 })] }), [], {
          lastSeq: { s1: 5 },
        }),
      }),
    );
    await flushMicrotasks();
    expect(core.getState().serverLastSeq.s1).toBe(5);
    expect(core.getState().lastSeq.s1).toBeUndefined();

    ws.receive(
      helloOkEnvelope({
        snapshot: snapshotPayload(makeHost({ sessions: [makeSession({ lastSeq: 3 })] }), [], {
          lastSeq: { s1: 3 },
        }),
      }),
    );
    await flushMicrotasks();
    expect(core.getState().serverLastSeq.s1).toBe(5);
    expect(core.getState().lastSeq.s1).toBeUndefined();
  });

  it("resyncs from the applied cursor when reconnect snapshot is newer", async () => {
    let resyncCall = 0;
    const { core, ws, fetch } = await connectCore({
      fetchResponder: (req) => {
        if (req.url.endsWith("/api/resync")) {
          resyncCall += 1;
          if (resyncCall === 1) {
            return {
              data: {
                mode: "delta",
                events: [deltaEvent(1, "m1", "已"), finalEvent(2, "m1", "已同步")],
                lastSeq: { s1: 2 },
                omittedCount: 0,
                serverTs: 100,
              },
            };
          }
          return {
            data: {
              mode: "delta",
              events: [
                deltaEvent(3, "m2", "断"),
                deltaEvent(4, "m2", "网"),
                finalEvent(5, "m2", "断网补齐"),
              ],
              lastSeq: { s1: 5 },
              omittedCount: 0,
              serverTs: 200,
            },
          };
        }
        return { status: 404, data: {} };
      },
    });
    expect(core.getState().lastSeq.s1).toBe(2);
    expect(core.getState().serverLastSeq.s1).toBe(2);

    ws.receive(
      helloOkEnvelope({
        snapshot: snapshotPayload(makeHost({ sessions: [makeSession({ lastSeq: 5 })] }), [], {
          lastSeq: { s1: 5 },
        }),
      }),
    );
    await flushMicrotasks();
    expect(fetch.requests[1]?.body).toEqual({ hostId: "*", afterSeq: { s1: 2 } });
    const state = core.getState();
    expect(state.lastSeq.s1).toBe(5);
    expect(state.serverLastSeq.s1).toBe(5);
    expect(state.sessionData.s1?.messages.map((m) => m.content)).toEqual(["已同步", "断网补齐"]);
  });

  it("finalizes open messages as interrupted on session done/failed and ended", async () => {
    const { core, ws } = await connectCore();
    ws.receive(
      envelope("event", {
        events: [
          approvalRequestedEvent(1, makeApproval({ approvalId: "ap1" })),
          deltaEvent(2, "m1", "partial"),
          statusEvent(3, "done"),
        ],
      }),
    );
    await flushMicrotasks();
    const state = core.getState();
    expect(state.sessions.s1?.status).toBe("done");
    expect(state.sessions.s1?.pendingApprovals).toEqual([]);
    expect(state.sessions.s1?.unread).toBe(1);
    const msg = state.sessionData.s1?.messages.find((m) => m.messageId === "m1");
    expect(msg?.final).toBe(true);
    expect(msg?.interrupted).toBe(true);

    ws.receive(envelope("event", { events: [deltaEvent(4, "m2", "partial2"), statusEvent(5, "failed")] }));
    await flushMicrotasks();
    const state2 = core.getState();
    expect(state2.sessions.s1?.status).toBe("failed");
    const m2 = state2.sessionData.s1?.messages.find((m) => m.messageId === "m2");
    expect(m2?.final).toBe(true);
    expect(m2?.interrupted).toBe(true);
  });

  it("session.ended marks failure based on reason and exit code", async () => {
    const { core, ws } = await connectCore();
    ws.receive(
      envelope("event", {
        events: [
          deltaEvent(1, "m1", "partial"),
          makeEvent(2, "session.ended", { reason: "exit", exitCode: 3 }),
        ],
      }),
    );
    await flushMicrotasks();
    const state = core.getState();
    expect(state.sessions.s1?.status).toBe("failed");
    expect(state.sessions.s1?.unread).toBe(1);
    expect(state.sessionData.s1?.ended).toMatchObject({ reason: "exit", exitCode: 3 });
    expect(state.sessionData.s1?.messages[0]?.interrupted).toBe(true);
  });

  it("session.ended stopped with nonzero exit code counts as done", async () => {
    const { core, ws } = await connectCore();
    ws.receive(
      envelope("event", {
        events: [
          makeEvent(1, "session.ended", {
            reason: "stopped",
            exitCode: 143,
            signal: "SIGTERM",
            summary: "用户停止",
          }),
        ],
      }),
    );
    await flushMicrotasks();
    const state = core.getState();
    expect(state.sessions.s1?.status).toBe("done");
    expect(state.sessionData.s1?.ended).toMatchObject({
      reason: "stopped",
      exitCode: 143,
      signal: "SIGTERM",
      summary: "用户停止",
    });
  });

  it("projects tools, diff, subagents, rejected messages and allow list", async () => {
    const { core, ws } = await connectCore();
    const rule = makeRule();
    ws.receive(
      envelope("event", {
        events: [
          makeEvent(1, "tool.requested", {
            toolCallId: "t1",
            tool: "shell",
            command: "ls",
            input: { x: 1 },
          }),
          makeEvent(2, "tool.result", { toolCallId: "t1", ok: true, output: "out" }),
          makeEvent(3, "diff.updated", {
            files: [{ path: "a.ts", additions: 2, deletions: 1 }],
            summary: "changes",
          }),
          makeEvent(4, "subagent.spawned", {
            childSessionId: "child-1",
            parentSessionId: "s1",
            title: "子会话",
          }),
          makeEvent(5, "message.rejected", {
            messageId: "m-rej",
            reason: "input_too_large",
            actualLength: 21000,
            limit: 20000,
          }),
          makeEvent(6, "allow.list", { rules: [rule] }),
        ],
      }),
    );
    await flushMicrotasks();
    const data = core.getState().sessionData.s1!;
    expect(data.tools).toHaveLength(1);
    expect(data.tools[0]).toMatchObject({
      toolCallId: "t1",
      tool: "shell",
      command: "ls",
      status: "completed",
      ok: true,
      output: "out",
    });
    expect(data.diff?.files[0]?.path).toBe("a.ts");
    expect(data.diff?.summary).toBe("changes");
    expect(data.subagents[0]).toMatchObject({ childSessionId: "child-1", title: "子会话" });
    expect(data.rejectedMessages[0]).toMatchObject({
      messageId: "m-rej",
      reason: "input_too_large",
      actualLength: 21000,
      limit: 20000,
    });
    expect(core.getState().lastError?.code).toBe("input_too_large");
    expect(core.getState().allowRules).toEqual([rule]);
    expect(data.messages).toHaveLength(0);
  });

  it("restores allow rules from bootstrap, resync and host snapshots", async () => {
    const r1 = makeRule({ ruleId: "r1", createdAt: 1_000 });
    const r2 = makeRule({ ruleId: "r2", createdAt: 2_000, revokedAt: 3_000 });
    let resyncCall = 0;
    const { core, ws } = await connectCore({
      fetchResponder: (req) => {
        if (req.url.endsWith("/api/resync")) {
          resyncCall += 1;
          if (resyncCall === 2) {
            return {
              data: {
                mode: "delta",
                events: [],
                lastSeq: {},
                omittedCount: 0,
                serverTs: 2,
                allowRules: [r2],
              },
            };
          }
          return { data: { mode: "delta", events: [], lastSeq: {}, omittedCount: 0, serverTs: 1 } };
        }
        return { status: 404, data: {} };
      },
      snapshotExtra: {
        allowRules: [r1],
      },
    });
    expect(core.getState().allowRules).toEqual([r1]);
    await core.resync();
    expect(core.getState().allowRules).toEqual([r2]);
    expect(core.getState().allowRules[0]?.revokedAt).toBe(3_000);

    const r3 = makeRule({ ruleId: "r3", createdAt: 3_000 });
    ws.receive(envelope("snapshot", { host: makeHost(), approvals: [], allowRules: [r1, r3] }));
    await flushMicrotasks();
    expect(core.getState().allowRules.map((r) => r.ruleId)).toEqual(["r1", "r2", "r3"]);

    const r2Revoked = makeRule({ ruleId: "r2", createdAt: 2_000, revokedAt: 4_000 });
    ws.receive(envelope("snapshot", { host: makeHost(), approvals: [], allowRules: [r2Revoked, r3] }));
    await flushMicrotasks();
    expect(core.getState().allowRules.find((r) => r.ruleId === "r2")?.revokedAt).toBe(4_000);
  });

  it("maps agent_auth_unavailable rejection and session blockedReason", async () => {
    const { core, ws } = await connectCore();
    ws.receive(
      envelope("event", {
        events: [
          makeEvent(1, "message.rejected", { reason: "agent_auth_unavailable" }),
          statusEvent(2, "idle", { blockedReason: "login_expired", step: null }),
        ],
      }),
    );
    await flushMicrotasks();
    const state = core.getState();
    expect(state.lastError?.code).toBe("agent_auth_unavailable");
    expect(state.sessions.s1?.blockedReason).toBe("login_expired");
    expect(core.canSendMessage("s1")).toBe(false);
  });

  it("approval requested/resolved updates session and approval state", async () => {
    const { core, ws } = await connectCore();
    const approval = makeApproval({ approvalId: "ap1", revision: 1 });
    ws.receive(envelope("event", { events: [approvalRequestedEvent(1, approval)] }));
    await flushMicrotasks();
    let state = core.getState();
    expect(state.approvals.ap1?.status).toBe("pending");
    expect(state.sessions.s1?.status).toBe("waiting_approval");
    expect(state.sessions.s1?.pendingApprovals).toEqual(["ap1"]);
    expect(state.sessions.s1?.step?.kind).toBe("approval");

    ws.receive(
      envelope("event", {
        events: [
          makeEvent(2, "approval.resolved", {
            approvalId: "ap1",
            status: "approved",
            revision: 2,
            decidedOn: "approve",
            decidedBy: "client-1",
          }),
        ],
      }),
    );
    await flushMicrotasks();
    state = core.getState();
    expect(state.approvals.ap1).toMatchObject({
      status: "approved",
      revision: 2,
      decidedBy: "client-1",
    });
    expect(state.sessions.s1?.status).toBe("running");
    expect(state.sessions.s1?.pendingApprovals).toEqual([]);
    expect(state.sessions.s1?.step).toEqual({ kind: "thinking" });
  });

  it("ignores stale approval.resolved revision", async () => {
    const { core, ws } = await connectCore();
    const approval = makeApproval({ approvalId: "ap1", revision: 3, status: "pending" });
    ws.receive(envelope("event", { events: [approvalRequestedEvent(1, approval)] }));
    await flushMicrotasks();
    ws.receive(
      envelope("event", {
        events: [
          makeEvent(2, "approval.resolved", {
            approvalId: "ap1",
            status: "rejected",
            revision: 2,
          }),
        ],
      }),
    );
    await flushMicrotasks();
    expect(core.getState().approvals.ap1?.status).toBe("pending");
    expect(core.getState().approvals.ap1?.revision).toBe(3);
  });
});

describe("Core subscription batching", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces updates within 16ms into one listener call", async () => {
    vi.useFakeTimers();
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
      reconnect: { baseDelayMs: 5, maxDelayMs: 10, maxFailures: 3, jitter: 0 },
    });
    try {
      core.connect();
      const ws = recorder.latest();
      ws.open();
      ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
      await flushMicrotasks();
      const listener = vi.fn();
      core.subscribe(listener);

      ws.receive(
        envelope("event", {
          events: [deltaEvent(1, "m1", "A"), deltaEvent(2, "m1", "B")],
        }),
      );
      await flushMicrotasks();
      expect(listener).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15);
      expect(listener).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(listener).toHaveBeenCalledTimes(1);
      const snapshot = listener.mock.calls[0][0];
      expect(snapshot.sessionData.s1?.messages[0]?.content).toBe("AB");

      const second = vi.fn();
      const unsubscribe = core.subscribe(second);
      unsubscribe();
      ws.receive(envelope("event", { events: [deltaEvent(3, "m1", "C")] }));
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(20);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(second).not.toHaveBeenCalled();
    } finally {
      core.dispose();
    }
  });

  it("isolates listener exceptions", async () => {
    vi.useFakeTimers();
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
    });
    try {
      core.subscribe(() => {
        throw new Error("listener boom");
      });
      const ok = vi.fn();
      core.subscribe(ok);
      core.setCredentials({ token: "tok-1" });
      await vi.advanceTimersByTimeAsync(20);
      expect(ok).toHaveBeenCalledTimes(1);
    } finally {
      core.dispose();
    }
  });
});
