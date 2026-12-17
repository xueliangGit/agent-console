import { describe, expect, it, vi } from "vitest";
import { createCore } from "../src/core.js";
import {
  ackEnvelope,
  approvalRequestedEvent,
  createFakeFetch,
  createSocketRecorder,
  envelope,
  flushMicrotasks,
  helloOkEnvelope,
  makeApproval,
  makeEvent,
  makeHost,
  makeSession,
  snapshotPayload,
} from "./helpers.js";

async function connectApproval(options: {
  approval?: ReturnType<typeof makeApproval>;
  extraApprovals?: ReturnType<typeof makeApproval>[];
  now?: () => number;
  status?: ReturnType<typeof makeSession>["status"];
  commandTimeoutMs?: number;
} = {}) {
  const recorder = createSocketRecorder();
  const fetch = createFakeFetch();
  const approval = options.approval ?? makeApproval();
  const approvals = [approval, ...(options.extraApprovals ?? [])];
  const session = makeSession({
    status: options.status ?? "waiting_approval",
    pendingApprovals: [approval.approvalId],
  });
  const host = makeHost({ sessions: [session] });
  const core = createCore({
    baseUrl: "https://gw.example.com",
    token: "tok-1",
    wsFactory: recorder.wsFactory,
    fetchImpl: fetch.fetchImpl,
    now: options.now ?? (() => 5_000),
    ...(options.commandTimeoutMs !== undefined ? { commandTimeoutMs: options.commandTimeoutMs } : {}),
    reconnect: { baseDelayMs: 5, maxDelayMs: 10, maxFailures: 3, jitter: 0 },
  });
  core.connect();
  const ws = recorder.latest();
  ws.open();
  ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(host, approvals) }));
  await flushMicrotasks();
  return { core, ws, recorder, fetch, approval };
}

describe("Core approval decisions", () => {
  it("approve applies optimistic revision and expectedRevision then confirms with ack", async () => {
    const { core, ws, approval } = await connectApproval();
    expect(core.canApprove("a1")).toBe(true);
    expect(core.canAlwaysAllow("a1")).toBe(true);

    const p = core.approve("a1");
    let state = core.getState();
    expect(state.approvals.a1).toMatchObject({
      status: "approved",
      revision: 2,
      optimistic: true,
      decidedOn: "approve",
    });
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("approve");
    expect(cmd.sessionId).toBe("s1");
    expect(cmd.hostId).toBe("h1");
    expect(cmd.args).toEqual({ approvalId: "a1", expectedRevision: 1 });
    expect(Object.keys(state.pending)).toHaveLength(1);

    const authoritative = {
      ...approval,
      status: "approved",
      revision: 2,
      decidedOn: "approve",
      decidedBy: "core-sdk",
    };
    ws.receive(
      ackEnvelope({ command: { ...cmd, status: "accepted", result: { approval: authoritative } } }),
    );
    await flushMicrotasks();
    await p;
    state = core.getState();
    expect(state.approvals.a1).toMatchObject({
      status: "approved",
      revision: 2,
      decidedBy: "core-sdk",
    });
    expect(state.approvals.a1?.optimistic).toBeUndefined();
    expect(state.pending).toEqual({});
  });

  it("forwards AskUserQuestion answers through approve args", async () => {
    const askApproval = makeApproval({
      tool: "AskUserQuestion",
      command: "问答：选择环境",
      questions: [
        {
          question: "选择环境？",
          header: "部署",
          options: [{ label: "测试", description: "" }],
          multiSelect: false,
        },
      ],
    });
    const { core, ws } = await connectApproval({ approval: askApproval });
    expect(core.canAlwaysAllow("a1")).toBe(false);
    await expect(core.alwaysAllow("a1")).rejects.toMatchObject({ code: "invalid_command" });
    const p = core.approve("a1", { answers: { "选择环境？": "测试" } });
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("approve");
    expect(cmd.args).toEqual({
      approvalId: "a1",
      expectedRevision: 1,
      answers: { "选择环境？": "测试" },
    });
    ws.receive(
      ackEnvelope({
        command: {
          ...cmd,
          status: "accepted",
          result: {
            approval: {
              ...askApproval,
              status: "approved",
              revision: 2,
              decidedOn: "approve",
              answers: { "选择环境？": "测试" },
            },
          },
        },
      }),
    );
    await flushMicrotasks();
    await p;
    expect(core.getState().approvals.a1?.answers).toEqual({ "选择环境？": "测试" });
  });

  it("creates a fresh idempotencyKey when an approval decision times out", async () => {
    vi.useFakeTimers();
    try {
      const { core, ws, approval } = await connectApproval({ commandTimeoutMs: 100 });
      const first = core.approve("a1");
      const firstRejection = expect(first).rejects.toMatchObject({ code: "timeout" });
      const cmd1 = ws.lastCommand();
      await vi.advanceTimersByTimeAsync(100);
      await firstRejection;
      expect(core.getState().approvals.a1).toMatchObject({ status: "pending" });
      expect(core.getState().approvals.a1?.optimistic).toBeUndefined();

      const second = core.approve("a1");
      const cmd2 = ws.lastCommand();
      expect(cmd2.idempotencyKey).not.toBe(cmd1.idempotencyKey);
      expect(cmd2.args).toEqual(cmd1.args);
      expect(core.getState().approvals.a1).toMatchObject({ status: "approved", optimistic: true });
      ws.receive(
        ackEnvelope({
          command: {
            ...cmd2,
            status: "accepted",
            result: { approval: { ...approval, status: "approved", revision: 2 } },
          },
        }),
      );
      await flushMicrotasks();
      await second;
      expect(core.getState().approvals.a1?.status).toBe("approved");
      expect(core.getState().approvals.a1?.optimistic).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reject forwards reason and marks optimistic rejected", async () => {
    const { core, ws, approval } = await connectApproval();
    const p = core.reject("a1", "太危险");
    expect(core.getState().approvals.a1?.status).toBe("rejected");
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("reject");
    expect(cmd.args).toEqual({ approvalId: "a1", expectedRevision: 1, reason: "太危险" });
    ws.receive(
      ackEnvelope({
        command: {
          ...cmd,
          status: "accepted",
          result: { approval: { ...approval, status: "rejected", revision: 2 } },
        },
      }),
    );
    await flushMicrotasks();
    await p;
    expect(core.getState().approvals.a1?.status).toBe("rejected");
    expect(core.getState().approvals.a1?.optimistic).toBeUndefined();
  });

  it("alwaysAllow forwards scope for low/medium risk", async () => {
    const approval = makeApproval({ risk: "medium" });
    const { core, ws, approval: a } = await connectApproval({ approval });
    const p = core.alwaysAllow("a1", { tool: "shell", commandPattern: "ls *" });
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("always_allow");
    expect(cmd.args).toEqual({
      approvalId: "a1",
      expectedRevision: 1,
      scope: { tool: "shell", commandPattern: "ls *" },
    });
    ws.receive(
      ackEnvelope({
        command: {
          ...cmd,
          status: "accepted",
          result: { approval: { ...a, status: "approved", revision: 2, decidedOn: "always_allow" } },
        },
      }),
    );
    await flushMicrotasks();
    await p;
    expect(core.getState().approvals.a1?.status).toBe("approved");
  });

  it("rejects alwaysAllow for high risk locally", async () => {
    const { core, ws } = await connectApproval({ approval: makeApproval({ risk: "high" }) });
    expect(core.canApprove("a1")).toBe(true);
    expect(core.canAlwaysAllow("a1")).toBe(false);
    await expect(core.alwaysAllow("a1")).rejects.toMatchObject({ code: "invalid_command" });
    expect(ws.envelopes("command")).toHaveLength(0);
    expect(core.getState().approvals.a1?.status).toBe("pending");
    expect(core.getState().pending).toEqual({});
  });

  it("rejects missing, already-handled and expired approvals locally", async () => {
    const { core, ws } = await connectApproval();
    await expect(core.approve("missing")).rejects.toMatchObject({ code: "session_not_found" });

    ws.receive(
      envelope("snapshot", {
        host: makeHost({ sessions: [makeSession({ status: "idle", pendingApprovals: [] })] }),
        approvals: [makeApproval({ status: "approved", revision: 3 })],
      }),
    );
    await flushMicrotasks();
    await expect(core.approve("a1")).rejects.toMatchObject({
      code: "approval_conflict",
      details: expect.objectContaining({ approval: expect.objectContaining({ status: "approved" }) }),
    });
    expect(ws.envelopes("command")).toHaveLength(0);

    const expiredSetup = await connectApproval({
      approval: makeApproval({ expiresAt: 5_000 }),
      now: () => 5_000,
    });
    await expect(expiredSetup.core.approve("a1")).rejects.toMatchObject({
      code: "approval_expired",
    });
    expect(expiredSetup.core.getState().approvals.a1).toMatchObject({
      status: "expired",
      revision: 2,
      decidedOn: "expired",
      decidedBy: "host",
    });
    expect(expiredSetup.ws.envelopes("command")).toHaveLength(0);
  });

  it("rolls back optimistic approval when rejected without details", async () => {
    const { core, ws } = await connectApproval();
    const p = core.approve("a1");
    const assertion = expect(p).rejects.toMatchObject({ code: "approval_conflict" });
    const cmd = ws.lastCommand();
    ws.receive(
      ackEnvelope({
        command: {
          ...cmd,
          status: "rejected",
          error: { code: "approval_conflict", message: "已在别处处理" },
        },
      }),
    );
    await flushMicrotasks();
    await assertion;
    const state = core.getState();
    expect(state.approvals.a1).toMatchObject({
      status: "pending",
      revision: 1,
    });
    expect(state.approvals.a1?.optimistic).toBeUndefined();
    expect(state.lastError?.code).toBe("approval_conflict");
    expect(state.pending).toEqual({});
  });

  it("adopts authoritative approval from rejection details", async () => {
    const { core, ws, approval } = await connectApproval();
    const p = core.approve("a1");
    const assertion = expect(p).rejects.toMatchObject({ code: "approval_conflict" });
    const cmd = ws.lastCommand();
    const latest = {
      ...approval,
      status: "rejected",
      revision: 3,
      decidedOn: "reject",
      decidedBy: "other-client",
    };
    ws.receive(
      ackEnvelope({
        command: {
          ...cmd,
          status: "rejected",
          error: {
            code: "approval_conflict",
            message: "版本冲突",
            details: { approval: latest },
          },
        },
      }),
    );
    await flushMicrotasks();
    await assertion;
    const state = core.getState();
    expect(state.approvals.a1).toMatchObject({
      status: "rejected",
      revision: 3,
      decidedBy: "other-client",
    });
    expect(state.approvals.a1?.optimistic).toBeUndefined();
  });

  it("approval.resolved event with equal revision clears optimistic", async () => {
    const { core, ws } = await connectApproval();
    const p = core.approve("a1");
    const cmd = ws.lastCommand();
    expect(core.getState().approvals.a1?.optimistic).toBe(true);

    ws.receive(
      envelope("event", {
        events: [
          makeEvent(1, "approval.resolved", {
            approvalId: "a1",
            status: "approved",
            revision: 2,
            decidedOn: "approve",
            decidedBy: "other-client",
          }),
        ],
      }),
    );
    await flushMicrotasks();
    const current = core.getState().approvals.a1;
    expect(current?.status).toBe("approved");
    expect(current?.decidedBy).toBe("other-client");
    expect(current?.optimistic).toBeUndefined();

    ws.receive(ackEnvelope({ command: { ...cmd, status: "accepted" } }));
    await flushMicrotasks();
    await p;
    expect(core.getState().approvals.a1?.status).toBe("approved");
  });

  it("ignores stale snapshot approval and accepts newer revision", async () => {
    const { core, ws } = await connectApproval({
      approval: makeApproval({ status: "approved", revision: 3, decidedOn: "approve" }),
    });
    ws.receive(
      envelope("snapshot", {
        host: makeHost({ sessions: [makeSession({ status: "idle" })] }),
        approvals: [makeApproval({ status: "pending", revision: 2 })],
      }),
    );
    await flushMicrotasks();
    expect(core.getState().approvals.a1).toMatchObject({ status: "approved", revision: 3 });

    ws.receive(
      envelope("snapshot", {
        host: makeHost({ sessions: [makeSession({ status: "idle" })] }),
        approvals: [makeApproval({ status: "rejected", revision: 4, decidedOn: "reject" })],
      }),
    );
    await flushMicrotasks();
    expect(core.getState().approvals.a1).toMatchObject({ status: "rejected", revision: 4 });
  });

  it("keeps local optimistic approval when snapshot omits it", async () => {
    const { core, ws } = await connectApproval();
    const p = core.approve("a1");
    const cmd = ws.lastCommand();
    ws.receive(
      envelope("snapshot", {
        host: makeHost({ sessions: [makeSession({ status: "waiting_approval" })] }),
        approvals: [],
      }),
    );
    await flushMicrotasks();
    expect(core.getState().approvals.a1?.status).toBe("approved");
    expect(core.getState().approvals.a1?.optimistic).toBe(true);
    ws.receive(ackEnvelope({ command: { ...cmd, status: "accepted" } }));
    await flushMicrotasks();
    await p;
  });

  it("bootstrap snapshot merges approvals by revision", async () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
      now: () => 5_000,
    });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(
      helloOkEnvelope({
        snapshot: snapshotPayload(makeHost(), [makeApproval({ approvalId: "a1", revision: 2, status: "approved" })]),
      }),
    );
    await flushMicrotasks();
    const approval = makeApproval({ approvalId: "a1", revision: 1, status: "pending" });
    ws.receive(envelope("event", { events: [approvalRequestedEvent(1, approval)] }));
    await flushMicrotasks();
    expect(core.getState().approvals.a1).toMatchObject({ status: "approved", revision: 2 });
  });
});
