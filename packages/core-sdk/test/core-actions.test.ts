import { afterEach, describe, expect, it, vi } from "vitest";
import { createCore } from "../src/core.js";
import {
  ackEnvelope,
  createFakeFetch,
  createSocketRecorder,
  envelope,
  finalEvent,
  flushMicrotasks,
  helloOkEnvelope,
  makeHost,
  makeRule,
  makeSession,
  snapshotPayload,
} from "./helpers.js";

async function connectCore(options: {
  fetchResponder?: Parameters<typeof createFakeFetch>[0];
  now?: () => number;
  commandTimeoutMs?: number;
  withSnapshot?: boolean;
} = {}) {
  const recorder = createSocketRecorder();
  const fetch = createFakeFetch(options.fetchResponder);
  const core = createCore({
    baseUrl: "https://gw.example.com",
    token: "tok-1",
    wsFactory: recorder.wsFactory,
    fetchImpl: fetch.fetchImpl,
    now: options.now ?? (() => 5_000),
    commandTimeoutMs: options.commandTimeoutMs,
    reconnect: { baseDelayMs: 5, maxDelayMs: 10, maxFailures: 3, jitter: 0 },
  });
  core.connect();
  const ws = recorder.latest();
  ws.open();
  ws.receive(
    helloOkEnvelope({
      ...(options.withSnapshot !== false
        ? { snapshot: snapshotPayload(makeHost({ sessions: [makeSession({ status: "running" })] })) }
        : {}),
    }),
  );
  await flushMicrotasks();
  return { core, ws, recorder, fetch };
}

describe("Core optimistic send_message", () => {
  it("adds optimistic message, confirms ack, replaces on user final", async () => {
    const { core, ws } = await connectCore();
    const promise = core.sendMessage({ sessionId: "s1", text: "hello" });
    const state = core.getState();
    const pendingKeys = Object.keys(state.pending);
    expect(pendingKeys).toHaveLength(1);
    const pending = state.pending[pendingKeys[0]];
    expect(pending).toMatchObject({
      action: "send_message",
      hostId: "h1",
      sessionId: "s1",
      status: "awaiting_ack",
      attempts: 1,
    });

    let messages = state.sessionData.s1?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "user",
      content: "hello",
      final: true,
      optimistic: true,
      status: "sending",
    });

    const command = ws.lastCommand();
    expect(command.action).toBe("send_message");
    expect(command.hostId).toBe("h1");
    expect(command.sessionId).toBe("s1");
    expect(command.idempotencyKey).toBe(pending.idempotencyKey);
    expect(command.cmdId).toBe(pending.cmdId);
    expect(command.issuedBy).toBe("core-sdk");
    expect(command.args.text).toBe("hello");
    expect(typeof command.args.clientMessageId).toBe("string");
    const commandEnvelope = ws.envelopes("command").slice(-1)[0];
    expect(commandEnvelope.payload).toEqual(command);

    ws.receive(
      ackEnvelope({
        refId: commandEnvelope.id,
        command: { ...command, status: "accepted", result: { sessionId: "s1" } },
      }),
    );
    await flushMicrotasks();
    const ack = await promise;
    expect(ack.status).toBe("accepted");
    expect(ack.result).toEqual({ sessionId: "s1" });
    expect(Object.keys(core.getState().pending)).toHaveLength(0);
    messages = core.getState().sessionData.s1?.messages ?? [];
    expect(messages[0]?.status).toBe("confirmed");
    expect(messages[0]?.optimistic).toBe(true);

    ws.receive(
      envelope("event", {
        events: [finalEvent(1, "m-user", "hello", { role: "user" })],
      }),
    );
    await flushMicrotasks();
    messages = core.getState().sessionData.s1?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      messageId: "m-user",
      role: "user",
      content: "hello",
      final: true,
    });
    expect(messages[0]?.optimistic).toBeUndefined();
    expect(messages[0]?.status).toBeUndefined();
  });

  it("rolls back optimistic message on rejected ack", async () => {
    const { core, ws } = await connectCore();
    const promise = core.sendMessage({ sessionId: "s1", text: "will fail" });
    const assertion = expect(promise).rejects.toMatchObject({
      name: "CoreActionError",
      code: "host_offline",
      message: "主机离线",
    });
    const command = ws.lastCommand();
    ws.receive(
      ackEnvelope({
        command: {
          ...command,
          status: "rejected",
          error: { code: "host_offline", message: "主机离线" },
        },
      }),
    );
    await flushMicrotasks();
    await assertion;
    const state = core.getState();
    expect(state.sessionData.s1?.messages ?? []).toHaveLength(0);
    expect(Object.keys(state.pending)).toHaveLength(0);
    expect(state.lastError).toMatchObject({ code: "host_offline", message: "主机离线" });
  });

  it("resolves duplicate ack status", async () => {
    const { core, ws } = await connectCore();
    const promise = core.sendMessage({ sessionId: "s1", text: "dup" });
    const command = ws.lastCommand();
    ws.receive(
      ackEnvelope({
        command: { ...command, status: "duplicate", result: { deduped: true } },
      }),
    );
    await flushMicrotasks();
    const ack = await promise;
    expect(ack.status).toBe("duplicate");
    expect(ack.result).toEqual({ deduped: true });
    expect(core.getState().pending).toEqual({});
  });

  it("matches ack by refId envelope id when command is absent", async () => {
    const { core, ws } = await connectCore();
    const promise = core.sendMessage({ sessionId: "s1", text: "by-ref" });
    const commandEnvelope = ws.envelopes("command").slice(-1)[0];
    ws.receive(
      ackEnvelope({
        refId: commandEnvelope.id,
        command: {
          cmdId: commandEnvelope.payload.cmdId,
          idempotencyKey: commandEnvelope.payload.idempotencyKey,
          status: "accepted",
        },
      }),
    );
    await flushMicrotasks();
    await expect(promise).resolves.toMatchObject({ status: "accepted" });
  });

  it("rejects when command timeout elapses and rolls back", async () => {
    vi.useFakeTimers();
    try {
      const { core } = await connectCore({ commandTimeoutMs: 100 });
      const promise = core.sendMessage({ sessionId: "s1", text: "timeout" });
      const assertion = expect(promise).rejects.toMatchObject({ code: "timeout" });
      expect(Object.keys(core.getState().pending)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(core.getState().pending).toEqual({});
      expect(core.getState().sessionData.s1?.messages ?? []).toHaveLength(0);
      expect(core.getState().lastError?.code).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates input locally without sending command", async () => {
    const { core, ws } = await connectCore();
    await expect(core.sendMessage({ sessionId: "s1", text: "" })).rejects.toMatchObject({
      code: "invalid_command",
    });
    await expect(
      core.sendMessage({ sessionId: "s1", text: "x".repeat(20_001) }),
    ).rejects.toMatchObject({ code: "input_too_large" });
    await expect(core.sendMessage({ sessionId: "", text: "hi" })).rejects.toMatchObject({
      code: "invalid_command",
    });
    expect(ws.envelopes("command")).toHaveLength(0);
    expect(core.getState().pending).toEqual({});
    expect(core.getState().sessionData.s1?.messages ?? []).toHaveLength(0);
  });

  it("supports custom clientMessageId and attachments", async () => {
    const { core, ws } = await connectCore();
    const p = core.sendMessage({
      sessionId: "s1",
      text: "with attachments",
      clientMessageId: "cm-1",
      attachments: [{ id: "f1" }],
    });
    const cmd = ws.lastCommand();
    expect(cmd.args).toEqual({
      text: "with attachments",
      clientMessageId: "cm-1",
      attachments: [{ id: "f1" }],
    });
    expect(core.getState().sessionData.s1?.messages[0]?.clientMessageId).toBe("cm-1");
    ws.receive(ackEnvelope({ command: { ...cmd, status: "accepted" } }));
    await flushMicrotasks();
    await p;
  });

  it("starts a new idempotencyKey by default and reuses it only with explicit retry after timeout", async () => {
    vi.useFakeTimers();
    try {
      const { core, ws } = await connectCore({ commandTimeoutMs: 100 });
      const first = core.sendMessage({ sessionId: "s1", text: "retry after timeout" });
      const firstRejection = expect(first).rejects.toMatchObject({ code: "timeout" });
      const cmd1 = ws.lastCommand();
      await vi.advanceTimersByTimeAsync(100);
      await firstRejection;
      expect(core.getState().sessionData.s1?.messages ?? []).toHaveLength(0);

      const fresh = core.sendMessage({ sessionId: "s1", text: "retry after timeout" });
      const envFresh = ws.envelopes("command").slice(-1)[0];
      const cmdFresh = envFresh.payload;
      expect(cmdFresh.idempotencyKey).not.toBe(cmd1.idempotencyKey);
      expect(cmdFresh.args.clientMessageId).not.toBe(cmd1.args.clientMessageId);
      ws.receive(
        ackEnvelope({ command: { ...cmdFresh, status: "accepted", result: { sessionId: "s1" } } }),
      );
      await flushMicrotasks();
      await fresh;

      const timedOut = core.sendMessage({ sessionId: "s1", text: "explicit retry only" });
      const timedOutRejection = expect(timedOut).rejects.toMatchObject({ code: "timeout" });
      const cmd2 = ws.lastCommand();
      await vi.advanceTimersByTimeAsync(100);
      await timedOutRejection;

      const retried = core.sendMessage({
        sessionId: "s1",
        text: "explicit retry only",
        retry: true,
      });
      const env3 = ws.envelopes("command").slice(-1)[0];
      const cmd3 = env3.payload;
      expect(cmd3.idempotencyKey).toBe(cmd2.idempotencyKey);
      expect(cmd3.cmdId).not.toBe(cmd2.cmdId);
      expect(cmd3.args.clientMessageId).toBe(cmd2.args.clientMessageId);
      expect(core.getState().sessionData.s1?.messages.at(-1)).toMatchObject({
        content: "explicit retry only",
        status: "sending",
      });

      ws.receive(
        ackEnvelope({ refId: env3.id, command: { ...cmd3, status: "accepted", result: { sessionId: "s1" } } }),
      );
      await flushMicrotasks();
      await retried;

      const next = core.sendMessage({ sessionId: "s1", text: "explicit retry only" });
      const cmd4 = ws.lastCommand();
      expect(cmd4.idempotencyKey).not.toBe(cmd3.idempotencyKey);
      expect(cmd4.args.clientMessageId).not.toBe(cmd3.args.clientMessageId);
      ws.receive(ackEnvelope({ command: { ...cmd4, status: "accepted" } }));
      await flushMicrotasks();
      await next;
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears retry identity after rejection and expires it after the retry TTL", async () => {
    vi.useFakeTimers();
    try {
      const clock = { now: 5_000 };
      const { core, ws } = await connectCore({ commandTimeoutMs: 100, now: () => clock.now });
      const rejected = core.sendMessage({ sessionId: "s1", text: "reject then send" });
      const rejectedAssertion = expect(rejected).rejects.toMatchObject({ code: "host_offline" });
      const cmd1 = ws.lastCommand();
      ws.receive(
        ackEnvelope({
          command: { ...cmd1, status: "rejected", error: { code: "host_offline", message: "offline" } },
        }),
      );
      await flushMicrotasks();
      await rejectedAssertion;

      const fresh = core.sendMessage({ sessionId: "s1", text: "reject then send" });
      const cmd2 = ws.lastCommand();
      expect(cmd2.idempotencyKey).not.toBe(cmd1.idempotencyKey);
      expect(cmd2.args.clientMessageId).not.toBe(cmd1.args.clientMessageId);
      ws.receive(ackEnvelope({ command: { ...cmd2, status: "accepted" } }));
      await flushMicrotasks();
      await fresh;

      const timedOut = core.sendMessage({ sessionId: "s1", text: "ttl retry" });
      const timedOutAssertion = expect(timedOut).rejects.toMatchObject({ code: "timeout" });
      const cmd3 = ws.lastCommand();
      await vi.advanceTimersByTimeAsync(100);
      await timedOutAssertion;
      expect((core as any).retryFingerprints.size).toBe(1);

      clock.now += 120_001;
      const expired = core.sendMessage({ sessionId: "s1", text: "ttl retry", retry: true });
      const cmd4 = ws.lastCommand();
      expect(cmd4.idempotencyKey).not.toBe(cmd3.idempotencyKey);
      expect(cmd4.args.clientMessageId).not.toBe(cmd3.args.clientMessageId);
      expect((core as any).retryFingerprints.size).toBe(0);
      ws.receive(ackEnvelope({ command: { ...cmd4, status: "accepted" } }));
      await flushMicrotasks();
      await expired;
    } finally {
      vi.useRealTimers();
    }
  });

});

describe("Core session commands", () => {
  it("newSession validates and applies returned session", async () => {
    const { core, ws } = await connectCore();
    await expect(
      core.newSession({ agent: "", projectPath: "/tmp" }),
    ).rejects.toMatchObject({ code: "invalid_command" });
    await expect(
      core.newSession({ agent: "adapter-a", projectPath: "" }),
    ).rejects.toMatchObject({ code: "invalid_command" });

    const p = core.newSession({
      agent: "adapter-a",
      projectPath: "/tmp/new",
      title: "新会话",
      initialPrompt: "开始",
    });
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("new_session");
    expect(cmd.hostId).toBe("h1");
    expect(cmd.sessionId).toBeNull();
    expect(cmd.args).toEqual({
      agent: "adapter-a",
      projectPath: "/tmp/new",
      title: "新会话",
      initialPrompt: "开始",
    });
    const created = makeSession({
      sessionId: "s-new",
      hostId: "h1",
      projectPath: "/tmp/new",
      title: "新会话",
    });
    ws.receive(
      ackEnvelope({
        command: {
          ...cmd,
          status: "accepted",
          result: { sessionId: "s-new", session: created },
        },
      }),
    );
    await flushMicrotasks();
    await p;
    expect(core.getState().sessions["s-new"]?.title).toBe("新会话");
    expect(core.getState().hosts.h1?.sessions.some((s) => s.sessionId === "s-new")).toBe(true);
  });

  it("newSession forwards resumeNativeKey when importing a local session", async () => {
    const { core, ws } = await connectCore();
    const p = core.newSession({
      agent: "claude",
      projectPath: "/tmp/local",
      title: "Local session",
      resumeNativeKey: "claude:local-1",
    });
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("new_session");
    expect(cmd.args).toEqual({
      agent: "claude",
      projectPath: "/tmp/local",
      title: "Local session",
      resumeNativeKey: "claude:local-1",
    });
    ws.receive(
      ackEnvelope({
        command: {
          ...cmd,
          status: "accepted",
          result: { sessionId: "s-imported" },
        },
      }),
    );
    await flushMicrotasks();
    await expect(p).resolves.toMatchObject({ status: "accepted" });
  });

  it("newSession rejects when host cannot be resolved", async () => {
    const { core, ws } = await connectCore({ withSnapshot: false });
    await expect(
      core.newSession({ agent: "adapter-a", projectPath: "/tmp" }),
    ).rejects.toMatchObject({ code: "invalid_command", message: expect.stringContaining("主机") });
    expect(ws.envelopes("command")).toHaveLength(0);
  });

  it("does not merge identical newSession requests by default but reuses idempotencyKey with explicit retry", async () => {
    vi.useFakeTimers();
    try {
      const { core, ws } = await connectCore({ commandTimeoutMs: 100 });
      const input = { agent: "adapter-a", projectPath: "/tmp/same" };
      const first = core.newSession(input);
      const firstRejection = expect(first).rejects.toMatchObject({ code: "timeout" });
      const cmd1 = ws.lastCommand();
      await vi.advanceTimersByTimeAsync(100);
      await firstRejection;

      const second = core.newSession(input);
      const cmd2 = ws.lastCommand();
      expect(cmd2.idempotencyKey).not.toBe(cmd1.idempotencyKey);
      const secondRejection = expect(second).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(100);
      await secondRejection;

      const retried = core.newSession({ ...input, retry: true });
      const cmd3 = ws.lastCommand();
      expect(cmd3.idempotencyKey).toBe(cmd2.idempotencyKey);
      expect(cmd3.cmdId).not.toBe(cmd2.cmdId);
      ws.receive(
        ackEnvelope({
          command: { ...cmd3, status: "accepted", result: { sessionId: "s-new" } },
        }),
      );
      await flushMicrotasks();
      await retried;
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop includes expectedStatus only for stoppable statuses", async () => {
    const sessionRunning = makeSession({ status: "running" });
    const { core, ws } = await connectCore();
    const p1 = core.stop("s1");
    const cmd1 = ws.lastCommand();
    expect(cmd1.action).toBe("stop");
    expect(cmd1.args).toEqual({ expectedStatus: "running" });
    ws.receive(ackEnvelope({ command: { ...cmd1, status: "accepted" } }));
    await flushMicrotasks();
    await p1;
    expect(sessionRunning.status).toBe("running");

    // session transitions to done through snapshot update
    ws.receive(
      envelope("snapshot", {
        host: makeHost({ sessions: [makeSession({ status: "done" })] }),
        approvals: [],
      }),
    );
    await flushMicrotasks();
    const p2 = core.stop("s1");
    const cmd2 = ws.lastCommand();
    expect(cmd2.args).toEqual({});
    ws.receive(ackEnvelope({ command: { ...cmd2, status: "accepted" } }));
    await flushMicrotasks();
    await p2;

    await expect(core.stop("missing")).rejects.toMatchObject({ code: "session_not_found" });
  });

  it("resumeSession sends resume and rejects unknown session", async () => {
    const { core, ws } = await connectCore();
    const p = core.resumeSession("s1");
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("resume");
    expect(cmd.sessionId).toBe("s1");
    expect(cmd.args).toEqual({});
    ws.receive(
      ackEnvelope({
        command: { ...cmd, status: "accepted", result: { sessionId: "s1" } },
      }),
    );
    await flushMicrotasks();
    await p;
    await expect(core.resumeSession("missing")).rejects.toMatchObject({
      code: "session_not_found",
    });
  });

  it("revokeAllow resolves rule and validates existence", async () => {
    let resyncCall = 0;
    const rule = makeRule();
    const { core, ws } = await connectCore({
      fetchResponder: (req) => {
        if (req.url.endsWith("/api/resync")) {
          resyncCall += 1;
          if (resyncCall === 1) {
            return {
              data: { mode: "delta", events: [], lastSeq: {}, omittedCount: 0, serverTs: 1 },
            };
          }
          return {
            data: {
              mode: "delta",
              events: [
                {
                  seq: 1,
                  sessionId: "s1",
                  ts: 2,
                  type: "allow.list",
                  payload: { rules: [rule] },
                },
              ],
              lastSeq: { s1: 1 },
              omittedCount: 0,
              serverTs: 2,
            },
          };
        }
        return { status: 404, data: {} };
      },
    });
    await core.resync();
    expect(core.getState().allowRules).toEqual([rule]);

    await expect(core.revokeAllow("")).rejects.toMatchObject({ code: "invalid_command" });
    await expect(core.revokeAllow("missing")).rejects.toMatchObject({ code: "invalid_command" });
    const p = core.revokeAllow("r1");
    const cmd = ws.lastCommand();
    expect(cmd.action).toBe("revoke_allow");
    expect(cmd.args).toEqual({ ruleId: "r1" });
    expect(cmd.hostId).toBe("h1");
    expect(cmd.sessionId).toBe("s1");
    ws.receive(ackEnvelope({ command: { ...cmd, status: "accepted" } }));
    await flushMicrotasks();
    await p;
  });
});

describe("Core can* helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("exposes send and approval permission checks", async () => {
    const { core } = await connectCore();
    expect(core.canSendMessage("s1")).toBe(true);
    expect(core.canSendMessage("missing")).toBe(false);
    expect(core.canApprove("missing")).toBe(false);
    expect(core.canAlwaysAllow("missing")).toBe(false);
  });

  it("disconnect rejects pending and clears connection", async () => {
    const { core, ws, recorder } = await connectCore();
    const p = core.sendMessage({ sessionId: "s1", text: "pending" });
    const assertion = expect(p).rejects.toMatchObject({ code: "offline" });
    core.disconnect();
    await assertion;
    expect(core.getState().connection).toBe("idle");
    expect(core.getState().pending).toEqual({});
    expect(core.getState().sessionData.s1?.messages ?? []).toHaveLength(0);
    expect(ws.closed.some((c) => c.code === 1000)).toBe(true);
    const count = recorder.sockets.length;
    ws.serverClose(1006);
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 20));
    expect(recorder.sockets).toHaveLength(count);
    expect(core.getState().connection).toBe("idle");
  });
});
