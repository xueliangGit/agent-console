import { describe, expect, it, vi } from "vitest";
import { createCore } from "../src/core.js";
import {
  ackEnvelope,
  createFakeFetch,
  createSocketRecorder,
  deltaEvent,
  envelope,
  errorEnvelope,
  finalEvent,
  flushMicrotasks,
  helloOkEnvelope,
  makeApproval,
  makeEvent,
  makeHost,
  makeSession,
  snapshotPayload,
  snapshotPayload as snap,
} from "./helpers.js";

function setup(overrides: Record<string, unknown> = {}) {
  const recorder = createSocketRecorder();
  const fetch = createFakeFetch();
  const core = createCore({
    baseUrl: "https://gw.example.com",
    token: "tok-1",
    wsFactory: recorder.wsFactory,
    fetchImpl: fetch.fetchImpl,
    reconnect: { baseDelayMs: 5, maxDelayMs: 10, maxFailures: 3, jitter: 0 },
    ...overrides,
  });
  return { core, recorder, fetch };
}

describe("Core connection and bootstrap", () => {
  it("cloud connect sends client hello with bearer token over wss", async () => {
    const { core, recorder, fetch } = setup();
    expect(core.getState().connection).toBe("idle");
    core.connect();
    expect(core.getState().connection).toBe("connecting");
    expect(recorder.lastUrl).toBe("wss://gw.example.com/ws");
    const ws = recorder.latest();
    ws.open();
    const hello = ws.lastHello();
    expect(hello.type).toBe("hello");
    expect(hello.v).toBe(1);
    expect(hello.payload.role).toBe("client");
    expect(hello.payload.token).toBe("tok-1");
    expect(hello.payload.lastSeq).toEqual({});
    expect(hello.payload.resume).toBe(false);

    ws.receive(
      helloOkEnvelope({
        push: "webpush",
        snapshot: snapshotPayload(makeHost(), [makeApproval()]),
      }),
    );
    await flushMicrotasks();

    const state = core.getState();
    expect(state.connection).toBe("online");
    expect(state.hosts.h1?.name).toBe("主机一");
    expect(state.hostOrder).toEqual(["h1"]);
    expect(state.sessions.s1?.sessionId).toBe("s1");
    expect(state.approvals.a1?.status).toBe("pending");
    expect(state.push).toBe("webpush");
    expect(state.me.hostIds).toEqual(["h1"]);
    expect(state.cached).toBe(false);
    expect(state.resyncInFlight).toBe(false);

    expect(fetch.requests).toHaveLength(1);
    const resyncReq = fetch.requests[0];
    expect(resyncReq.url).toBe("https://gw.example.com/api/resync");
    expect(resyncReq.method).toBe("POST");
    expect(resyncReq.headers.authorization).toBe("Bearer tok-1");
    expect(resyncReq.body).toEqual({ hostId: "*", afterSeq: { s1: 0 } });
  });

  it("applies host localSessions from bootstrap and updates them from snapshot messages", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    const baseReport = {
      generatedAt: 1234,
      sessions: [
        {
          id: "claude:ls1",
          cli: "claude",
          sessionId: "ls1",
          title: "Local discovery",
          projectPath: "/tmp/ls",
          status: "waiting_approval",
          statusSource: "file-mtime",
          evidence: ["session-jsonl"],
          resumable: true,
          updatedAt: 1200,
          lastActivityAt: 1200,
        },
      ],
      counts: { claude: 1, total: 1 },
      total: 1,
    };
    ws.receive(
      helloOkEnvelope({
        snapshot: snapshotPayload(makeHost(), [], {
          localSessions: [{ hostId: "h1", ...baseReport }],
        }),
      }),
    );
    await flushMicrotasks();
    expect(core.getState().localSessions.h1).toMatchObject({
      hostId: "h1",
      generatedAt: 1234,
      total: 1,
    });
    expect(core.getState().localSessions.h1?.sessions[0]?.id).toBe("claude:ls1");

    ws.receive(
      envelope("snapshot", {
        host: makeHost(),
        localSessions: {
          ...baseReport,
          generatedAt: 5678,
          sessions: [{ ...baseReport.sessions[0], status: "idle" }],
        },
      }),
    );
    await flushMicrotasks();
    expect(core.getState().localSessions.h1?.generatedAt).toBe(5678);
    expect(core.getState().localSessions.h1?.sessions[0]?.status).toBe("idle");
  });

  it("local mode connects without token and omits token in hello", async () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const core = createCore({
      baseUrl: "http://127.0.0.1:8787",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
    });
    expect(core.getState().mode).toBe("local");
    core.connect();
    expect(recorder.lastUrl).toBe("ws://127.0.0.1:8787/ws");
    const ws = recorder.latest();
    ws.open();
    expect(ws.lastHello().payload.token).toBeUndefined();
    ws.receive(helloOkEnvelope({ snapshot: snap(makeHost()) }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("online");
    expect(core.getState().mode).toBe("local");
  });

  it("local mode connects with token as ws query and hello credentials", async () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const token = "local tok/+&";
    const core = createCore({
      baseUrl: "http://127.0.0.1:8787",
      token,
      mode: "local",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
    });
    expect(core.getState().mode).toBe("local");
    core.connect();
    expect(recorder.lastUrl).toBe(`ws://127.0.0.1:8787/ws?token=${encodeURIComponent(token)}`);
    const ws = recorder.latest();
    ws.open();
    expect(ws.lastHello().payload.token).toBe(token);
    ws.receive(helloOkEnvelope({ snapshot: snap(makeHost()) }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("online");
    expect(core.getState().mode).toBe("local");
    expect(fetch.requests[0]?.headers.authorization).toBe(`Bearer ${token}`);
  });

  it("setCredentials updates tokenExpiresAt in state", () => {
    const { core } = setup();
    core.setCredentials({
      token: "tok-2",
      clientId: "c2",
      hostIds: ["h1"],
      tokenExpiresAt: 123_456,
    });
    expect(core.getState().me).toMatchObject({
      clientId: "c2",
      hostIds: ["h1"],
      tokenExpiresAt: 123_456,
    });
    core.clearCredentials();
    expect(core.getState().me.tokenExpiresAt).toBeUndefined();
  });

  it("hydrates messages through resync delta after bootstrap", async () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch((req) => {
      if (req.url.endsWith("/api/resync")) {
        return {
          data: {
            mode: "delta",
            events: [
              deltaEvent(1, "m1", "你"),
              deltaEvent(2, "m1", "好"),
              finalEvent(3, "m1", "你好"),
            ],
            lastSeq: { s1: 3 },
            omittedCount: 0,
            serverTs: 6000,
          },
        };
      }
      return { status: 404, data: {} };
    });
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
    });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();

    const state = core.getState();
    expect(state.connection).toBe("online");
    expect(state.lastSeq.s1).toBe(3);
    expect(state.serverTs).toBe(6000);
    const msgs = state.sessionData.s1?.messages ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ messageId: "m1", content: "你好", final: true, role: "assistant" });
    expect(msgs[0]?.firstSeq).toBe(1);
    expect(msgs[0]?.lastSeq).toBe(3);
    expect(state.sessions.s1?.lastSeq).toBe(3);
  });

  it("bootstrap without snapshot still connects and resyncs", async () => {
    const { core, recorder, fetch } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope());
    await flushMicrotasks();
    expect(core.getState().connection).toBe("online");
    expect(core.getState().sessions).toEqual({});
    expect(fetch.requests[0]?.body).toEqual({ hostId: "*", afterSeq: {} });
  });

  it("applies session.update ack result from local gateway", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();

    const updated = makeSession({ status: "running", title: "改名了", updatedAt: 2000 });
    ws.receive(ackEnvelope({ result: { kind: "session.update", session: updated } }));
    await flushMicrotasks();
    expect(core.getState().sessions.s1?.status).toBe("running");
    expect(core.getState().sessions.s1?.title).toBe("改名了");
    expect(core.getState().hosts.h1?.sessions[0]?.title).toBe("改名了");
  });

  it("applies snapshot WS messages and adds hosts in order", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();

    const s2 = makeSession({ sessionId: "s2", hostId: "h2", title: "第二台" });
    const host2 = makeHost({ hostId: "h2", name: "主机二", sessions: [s2] });
    const a2 = makeApproval({ approvalId: "a2", sessionId: "s2", tool: "edit" });
    ws.receive(envelope("snapshot", { host: host2, approvals: [a2] }));
    await flushMicrotasks();

    const state = core.getState();
    expect(state.hostOrder).toEqual(["h1", "h2"]);
    expect(state.hosts.h2?.name).toBe("主机二");
    expect(state.sessions.s2?.hostId).toBe("h2");
    expect(state.approvals.a2?.approvalId).toBe("a2");
    expect(state.me.hostIds).toContain("h2");
  });

  it("applies host.status event without touching session seq", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();

    ws.receive(
      envelope("event", {
        events: [
          makeEvent(
            1,
            "host.status",
            { hostId: "h1", status: "offline", lastSeenAt: 4242, clockSkewMs: 15 },
            { sessionId: "host:h1" },
          ),
        ],
      }),
    );
    await flushMicrotasks();
    expect(core.getState().hosts.h1?.status).toBe("offline");
    expect(core.getState().hosts.h1?.lastSeenAt).toBe(4242);
    expect(core.getState().hosts.h1?.clockSkewMs).toBe(15);
    expect(core.getState().lastSeq["host:h1"]).toBeUndefined();
  });

  it("answers server ping with pong echoTs", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();

    ws.receive(envelope("ping", { ts: 98765 }));
    await flushMicrotasks();
    const pongs = ws.envelopes("pong");
    expect(pongs).toHaveLength(1);
    expect(pongs[0].payload.echoTs).toBe(98765);
    expect(typeof pongs[0].payload.ts).toBe("number");
  });

  it("ignores malformed wire messages", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    const before = core.getState();

    ws.receiveRaw("not json");
    ws.receiveRaw("42");
    ws.receive({ v: 2, type: "event", id: "x", ts: 1, payload: { events: [] } });
    ws.receive({ v: 1, type: "event", id: "x", ts: 1, payload: null });
    ws.receive(envelope("unknown.type", { a: 1 }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("online");
    expect(core.getState().lastSeq).toEqual(before.lastSeq);
    expect(core.getState().lastError).toBeNull();
  });

  it("parses ArrayBuffer messages", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    const text = JSON.stringify(envelope("ping", { ts: 321 }));
    ws.receiveRaw(new TextEncoder().encode(text).buffer);
    await flushMicrotasks();
    expect(ws.envelopes("pong")[0]?.payload.echoTs).toBe(321);
  });

  it("throws offline errors before any connection", async () => {
    const { core } = setup();
    await expect(
      core.sendMessage({ sessionId: "s1", text: "hi" }),
    ).rejects.toMatchObject({ code: "offline" });
    expect(core.getState().connection).toBe("idle");
  });
});

describe("Core auth handling", () => {
  it("requires pairing when cloud token missing", () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const onAuthRequired = vi.fn();
    const core = createCore({
      mode: "cloud",
      baseUrl: "https://gw.example.com",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
      onAuthRequired,
    });
    core.connect();
    expect(recorder.sockets).toHaveLength(0);
    const state = core.getState();
    expect(state.connection).toBe("auth_required");
    expect(state.authRequired).toBe(true);
    expect(state.lastError?.code).toBe("auth_expired");
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(onAuthRequired.mock.calls[0][0].code).toBe("auth_expired");
  });

  it("auth_expired error envelope clears token and marks auth_required", async () => {
    const onAuthRequired = vi.fn();
    const { core, recorder, fetch } = setup({ onAuthRequired });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("online");

    ws.receive(errorEnvelope("auth_expired", "令牌已过期"));
    await flushMicrotasks();
    const state = core.getState();
    expect(state.connection).toBe("auth_required");
    expect(state.authRequired).toBe(true);
    expect(state.lastError?.code).toBe("auth_expired");
    expect(state.resyncInFlight).toBe(false);
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
    expect(ws.closed.some((c) => c.code === 4003)).toBe(true);

    core.connect();
    core.reconnect();
    expect(recorder.sockets).toHaveLength(1);

    core.setCredentials({ token: "tok-2", clientId: "c2", hostIds: ["h1"] });
    expect(core.getState().authRequired).toBe(false);
    expect(core.getState().connection).toBe("idle");
    expect(core.getState().me.clientId).toBe("c2");
    core.connect();
    expect(recorder.sockets).toHaveLength(2);
    expect(recorder.latest().readyState).toBe(0);
    recorder.latest().open();
    expect(recorder.latest().lastHello().payload.token).toBe("tok-2");
    await flushMicrotasks();
    expect(fetch.requests.length).toBeGreaterThanOrEqual(1);
  });

  it("websocket close 4003 triggers auth_required without reconnect", async () => {
    const onAuthRequired = vi.fn();
    const { core, recorder } = setup({ onAuthRequired });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    ws.serverClose(4003, "token revoked");
    await flushMicrotasks();
    expect(core.getState().connection).toBe("auth_required");
    expect(core.getState().authRequired).toBe(true);
    expect(core.getState().lastError?.code).toBe("auth_expired");
    expect(core.getState().lastError?.message).toContain("token revoked");
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("websocket close 4003 host revoked preserves the token and skips auth_required", async () => {
    const onAuthRequired = vi.fn();
    const { core, recorder } = setup({ onAuthRequired });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    ws.receive(errorEnvelope("host_revoked", "主机已被吊销", { hostId: "h1" }));
    ws.serverClose(4003, "host revoked");
    await flushMicrotasks();
    const state = core.getState();
    expect(state.connection).toBe("offline");
    expect(state.authRequired).toBe(false);
    expect(state.lastError?.code).toBe("host_revoked");
    expect(state.lastError?.details).toEqual({ hostId: "h1" });
    expect(onAuthRequired).not.toHaveBeenCalled();

    core.connect();
    expect(recorder.sockets).toHaveLength(2);
    recorder.latest().open();
    expect(recorder.latest().lastHello().payload.token).toBe("tok-1");
  });

  it("resync HTTP 401 during hello triggers auth_required", async () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch((req) => {
      if (req.url.endsWith("/api/resync")) {
        return { status: 401, data: { error: { code: "auth_expired", message: "未授权" } } };
      }
      return { status: 404, data: {} };
    });
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
    });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("auth_required");
    expect(core.getState().lastError?.code).toBe("auth_expired");
    expect(ws.closed.some((c) => c.code === 4003)).toBe(true);
  });

  it("resync HTTP 401 with empty body also maps to auth_expired", async () => {
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch((req) => {
      if (req.url.endsWith("/api/resync")) {
        return { status: 401, data: null };
      }
      return { status: 404, data: {} };
    });
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
    });
    core.connect();
    recorder.latest().open();
    recorder.latest().receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("auth_required");
  });

  it("protocol mismatch hello.ok goes offline and stops", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ protocolVersion: 2 }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("offline");
    expect(core.getState().lastError?.code).toBe("protocol_mismatch");
    expect(ws.closed.some((c) => c.code === 4002)).toBe(true);
  });
});
