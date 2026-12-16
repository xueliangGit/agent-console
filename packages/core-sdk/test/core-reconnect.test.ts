import { afterEach, describe, expect, it, vi } from "vitest";
import { createCore } from "../src/core.js";
import {
  ackEnvelope,
  createFakeFetch,
  createSocketRecorder,
  deltaEvent,
  envelope,
  flushMicrotasks,
  helloOkEnvelope,
  makeHost,
  snapshotPayload,
} from "./helpers.js";

interface Timed {
  core: ReturnType<typeof createCore>;
  recorder: ReturnType<typeof createSocketRecorder>;
  fetch: ReturnType<typeof createFakeFetch>;
  clock: { now: number };
  step(ms: number): Promise<void>;
  connectHello(payload?: Record<string, unknown>): Promise<void>;
}

function setupTimed(options: {
  reconnect?: Record<string, number>;
  helloTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  snapshot?: boolean;
  fetchResponder?: Parameters<typeof createFakeFetch>[0];
} = {}): Timed {
  vi.useFakeTimers();
  const clock = { now: 10_000 };
  const recorder = createSocketRecorder();
  const fetch = createFakeFetch(options.fetchResponder);
  const core = createCore({
    baseUrl: "https://gw.example.com",
    token: "tok-1",
    wsFactory: recorder.wsFactory,
    fetchImpl: fetch.fetchImpl,
    now: () => clock.now,
    random: () => 0.5,
    reconnect: {
      baseDelayMs: 100,
      maxDelayMs: 400,
      maxFailures: 5,
      jitter: 0,
      ...(options.reconnect ?? {}),
    },
    ...(options.helloTimeoutMs !== undefined ? { helloTimeoutMs: options.helloTimeoutMs } : {}),
    ...(options.heartbeatTimeoutMs !== undefined
      ? { heartbeatTimeoutMs: options.heartbeatTimeoutMs }
      : {}),
  });
  const step = async (ms: number) => {
    clock.now += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };
  const connectHello = async (payload: Record<string, unknown> = {}) => {
    const ws = recorder.latest();
    ws.open();
    ws.receive(
      helloOkEnvelope({
        ...(options.snapshot === false ? {} : { snapshot: snapshotPayload(makeHost()) }),
        ...payload,
      }),
    );
    await flushMicrotasks();
  };
  return { core, recorder, fetch, clock, step, connectHello };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Core reconnect", () => {
  it("reconnects with backoff, resume hello and current cursor", async () => {
    const t = setupTimed();
    t.core.connect();
    await t.connectHello();
    const ws1 = t.recorder.latest();
    ws1.receive(envelope("event", { events: [deltaEvent(1, "m1", "A")] }));
    await flushMicrotasks();
    expect(t.core.getState().lastSeq.s1).toBe(1);

    ws1.serverClose(1006, "网络掉线");
    await flushMicrotasks();
    expect(t.core.getState().connection).toBe("reconnecting");
    expect(t.core.getState().lastError?.code).toBe("network_error");
    expect(t.core.getState().lastError?.message).toContain("网络掉线");

    await t.step(99);
    expect(t.recorder.sockets).toHaveLength(1);
    await t.step(1);
    expect(t.recorder.sockets).toHaveLength(2);
    const ws2 = t.recorder.latest();
    ws2.open();
    const hello2 = ws2.lastHello();
    expect(hello2.payload.resume).toBe(true);
    expect(hello2.payload.lastSeq).toEqual({ s1: 1 });
    ws2.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    expect(t.core.getState().connection).toBe("online");
    expect(t.core.getState().lastError).toBeNull();
    expect(t.fetch.requests).toHaveLength(2);
    expect(t.fetch.requests[1]?.body).toEqual({ hostId: "*", afterSeq: { s1: 1 } });

    // failure counter reset after successful hello: next failure waits base delay again
    ws2.serverClose(1006);
    await flushMicrotasks();
    await t.step(99);
    expect(t.recorder.sockets).toHaveLength(2);
    await t.step(1);
    expect(t.recorder.sockets).toHaveLength(3);
  });

  it("backs off exponentially and goes offline after max failures, rejecting pending", async () => {
    const t = setupTimed({ reconnect: { maxFailures: 3, baseDelayMs: 100, maxDelayMs: 400 } });
    t.core.connect();
    await t.connectHello();
    const ws1 = t.recorder.latest();

    const promise = t.core.sendMessage({ sessionId: "s1", text: "pending" });
    const rejection = expect(promise).rejects.toMatchObject({ code: "offline" });
    ws1.serverClose(1006);
    await flushMicrotasks();

    await t.step(100);
    expect(t.recorder.sockets).toHaveLength(2);
    const ws2 = t.recorder.latest();
    ws2.serverClose(1006);
    await flushMicrotasks();

    await t.step(199);
    expect(t.recorder.sockets).toHaveLength(2);
    await t.step(1);
    expect(t.recorder.sockets).toHaveLength(3);
    const ws3 = t.recorder.latest();
    ws3.serverClose(1006);
    await flushMicrotasks();
    await rejection;

    const state = t.core.getState();
    expect(state.connection).toBe("offline");
    expect(state.lastError?.code).toBe("offline");
    expect(state.pending).toEqual({});
    expect(state.sessionData.s1?.messages ?? []).toHaveLength(0);

    await t.step(10_000);
    expect(t.recorder.sockets).toHaveLength(3);
    expect(t.core.getState().connection).toBe("offline");

    t.core.reconnect();
    expect(t.recorder.sockets).toHaveLength(4);
    await t.connectHello();
    expect(t.core.getState().connection).toBe("online");
    expect(t.core.getState().lastError).toBeNull();
  });

  it("caps backoff delay at maxDelayMs", async () => {
    const t = setupTimed({ reconnect: { maxFailures: 5, baseDelayMs: 100, maxDelayMs: 250 } });
    t.core.connect();
    await t.connectHello();
    let ws = t.recorder.latest();
    ws.serverClose(1006);
    await flushMicrotasks();
    await t.step(100);
    expect(t.recorder.sockets).toHaveLength(2);

    ws = t.recorder.latest();
    ws.serverClose(1006);
    await flushMicrotasks();
    await t.step(200);
    expect(t.recorder.sockets).toHaveLength(3);

    ws = t.recorder.latest();
    ws.serverClose(1006);
    await flushMicrotasks();
    await t.step(249);
    expect(t.recorder.sockets).toHaveLength(3);
    await t.step(1);
    expect(t.recorder.sockets).toHaveLength(4);
  });

  it("resends pending command after reconnect with same idempotencyKey and fresh ids", async () => {
    const t = setupTimed();
    t.core.connect();
    await t.connectHello();
    const ws1 = t.recorder.latest();

    const promise = t.core.sendMessage({ sessionId: "s1", text: "retry me" });
    const env1 = ws1.envelopes("command").slice(-1)[0];
    const cmd1 = env1.payload;
    const idem = cmd1.idempotencyKey;
    expect(t.core.getState().pending[idem]?.attempts).toBe(1);

    ws1.serverClose(1006);
    await flushMicrotasks();
    await t.step(100);
    const ws2 = t.recorder.latest();
    ws2.open();
    ws2.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();

    const env2 = ws2.envelopes("command").slice(-1)[0];
    expect(env2).toBeDefined();
    const cmd2 = env2.payload;
    expect(cmd2.idempotencyKey).toBe(idem);
    expect(cmd2.cmdId).not.toBe(cmd1.cmdId);
    expect(env2.id).not.toBe(env1.id);
    expect(cmd2.issuedAt).toBe(cmd1.issuedAt);
    expect(cmd2.args).toEqual(cmd1.args);
    expect(cmd2.action).toBe("send_message");

    const pending = t.core.getState().pending[idem];
    expect(pending?.attempts).toBe(2);
    expect(pending?.cmdId).toBe(cmd2.cmdId);
    expect(pending?.status).toBe("awaiting_ack");

    ws2.receive(
      ackEnvelope({
        command: { ...cmd2, status: "accepted", result: { sessionId: "s1" } },
      }),
    );
    await flushMicrotasks();
    const ack = await promise;
    expect(ack.status).toBe("accepted");
    expect(t.core.getState().pending).toEqual({});
    const messages = t.core.getState().sessionData.s1?.messages ?? [];
    expect(messages[0]?.status).toBe("confirmed");
  });

  it("hello timeout triggers reconnect and successful hello clears hello timer", async () => {
    const t = setupTimed({ helloTimeoutMs: 50, reconnect: { baseDelayMs: 100 } });
    t.core.connect();
    const ws1 = t.recorder.latest();
    ws1.open();
    await t.step(50);
    expect(ws1.closed.some((c) => c.code === 4001)).toBe(true);
    expect(t.core.getState().connection).toBe("reconnecting");
    expect(t.core.getState().lastError?.code).toBe("network_error");

    await t.step(100);
    expect(t.recorder.sockets).toHaveLength(2);
    await t.connectHello();
    expect(t.core.getState().connection).toBe("online");

    await t.step(10_000);
    expect(t.recorder.sockets).toHaveLength(2);
    expect(t.core.getState().connection).toBe("online");
  });

  it("heartbeat pings and times out when no pong arrives", async () => {
    const t = setupTimed({ heartbeatTimeoutMs: 2_500 });
    t.core.connect();
    await t.connectHello({ heartbeatIntervalMs: 1_000 });
    const ws1 = t.recorder.latest();

    await t.step(1_000);
    const pings = ws1.envelopes("ping");
    expect(pings).toHaveLength(1);
    expect(pings[0].payload.ts).toBe(11_000);

    await t.step(1_000);
    expect(ws1.envelopes("ping")).toHaveLength(2);

    await t.step(1_000);
    expect(ws1.closed.some((c) => c.code === 4000)).toBe(true);
    expect(t.core.getState().connection).toBe("reconnecting");
    expect(t.core.getState().lastError?.message).toContain("心跳超时");
    expect(t.core.getState().lastError?.code).toBe("network_error");

    await t.step(100);
    expect(t.recorder.sockets).toHaveLength(2);
  });

  it("heartbeat pong keeps connection alive", async () => {
    const t = setupTimed({ heartbeatTimeoutMs: 2_500 });
    t.core.connect();
    await t.connectHello({ heartbeatIntervalMs: 1_000 });
    const ws1 = t.recorder.latest();

    for (let i = 0; i < 4; i++) {
      await t.step(1_000);
      const pings = ws1.envelopes("ping");
      expect(pings.length).toBe(i + 1);
      ws1.receive(envelope("pong", { ts: t.clock.now }));
      await flushMicrotasks();
    }
    expect(t.core.getState().connection).toBe("online");
    expect(t.recorder.sockets).toHaveLength(1);
  });

  it("resume only reconnects from active states and manual reconnect replaces socket", async () => {
    const t = setupTimed();
    t.core.resume();
    expect(t.recorder.sockets).toHaveLength(0);
    expect(t.core.getState().connection).toBe("idle");

    t.core.connect();
    await t.connectHello();
    const ws1 = t.recorder.latest();
    t.core.resume();
    expect(t.recorder.sockets).toHaveLength(2);
    expect(ws1.closed.some((c) => c.code === 1000)).toBe(true);
    expect(t.core.getState().connection).toBe("reconnecting");
    await t.connectHello();
    expect(t.core.getState().connection).toBe("online");

    t.core.disconnect();
    expect(t.core.getState().connection).toBe("idle");
    const before = t.recorder.sockets.length;
    t.core.resume();
    expect(t.recorder.sockets).toHaveLength(before);
  });

  it("reconnect while offline resets failure counter and starts fresh", async () => {
    const t = setupTimed({ reconnect: { maxFailures: 1 } });
    t.core.connect();
    await t.connectHello();
    const ws1 = t.recorder.latest();
    ws1.serverClose(1006);
    await flushMicrotasks();
    expect(t.core.getState().connection).toBe("offline");
    expect(t.core.getState().lastError?.code).toBe("offline");

    t.core.reconnect();
    expect(t.recorder.sockets).toHaveLength(2);
    await t.connectHello();
    expect(t.core.getState().connection).toBe("online");
  });
});
