import { afterEach, describe, expect, it, vi } from "vitest";
import { createCore } from "../src/core.js";
import type { CoreCacheAdapter, CoreCacheData } from "../src/types.js";
import {
  createFakeFetch,
  createSocketRecorder,
  flushMicrotasks,
  helloOkEnvelope,
  makeApproval,
  makeHost,
  makeRule,
  makeSession,
  snapshotPayload,
} from "./helpers.js";

function createMemoryCache(initial: unknown = null) {
  const saves: CoreCacheData[] = [];
  let data: unknown = initial;
  let loadError: Error | null = null;
  let failSave = false;
  const adapter: CoreCacheAdapter = {
    load() {
      if (loadError) throw loadError;
      return data as CoreCacheData | null;
    },
    save(next) {
      if (failSave) throw new Error("保存失败");
      saves.push(next);
      data = next;
    },
    clear() {
      data = null;
    },
  };
  return {
    adapter,
    saves,
    setData(next: unknown) {
      data = next;
    },
    setLoadError(err: Error | null) {
      loadError = err;
    },
    setFailSave(flag: boolean) {
      failSave = flag;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Core cache", () => {
  it("flushCache persists state but excludes optimistic messages and approvals", async () => {
    const cache = createMemoryCache();
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const host = makeHost({ sessions: [makeSession({ status: "waiting_approval", pendingApprovals: ["a1"] })] });
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      clientId: "client-1",
      clientName: "手机",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
      cache: cache.adapter,
      now: () => 5_000,
    });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(
      helloOkEnvelope({
        push: "webpush",
        snapshot: snapshotPayload(
          host,
          [
            makeApproval({ approvalId: "a1", risk: "low" }),
            makeApproval({ approvalId: "a2", risk: "high", expiresAt: 200_000 }),
          ],
          {
            localSessions: [
              {
                hostId: "h1",
                generatedAt: 4321,
                sessions: [{ id: "claude:cached-local", cli: "claude" }],
                total: 1,
              },
            ],
          },
        ),
      }),
    );
    await flushMicrotasks();

    const approvePromise = core.approve("a1");
    approvePromise.catch(() => {});
    const sendPromise = core.sendMessage({ sessionId: "s1", text: "optimistic" });
    sendPromise.catch(() => {});
    expect(core.getState().approvals.a1?.optimistic).toBe(true);
    expect(core.getState().sessionData.s1?.messages).toHaveLength(1);

    await core.flushCache();
    expect(cache.saves).toHaveLength(1);
    const saved = cache.saves[0];
    expect(saved.version).toBe(1);
    expect(saved.savedAt).toBe(5_000);
    expect(saved.hosts.h1?.hostId).toBe("h1");
    expect(saved.hostOrder).toEqual(["h1"]);
    expect(saved.sessions.s1?.sessionId).toBe("s1");
    expect(saved.approvals.a1).toBeUndefined();
    expect(saved.approvals.a2?.approvalId).toBe("a2");
    expect(saved.sessionData.s1?.messages).toHaveLength(0);
    expect(saved.localSessions?.h1?.generatedAt).toBe(4321);
    expect(saved.localSessions?.h1?.sessions[0]?.id).toBe("claude:cached-local");
    expect(saved.push).toBe("webpush");
    expect(saved.me).toMatchObject({
      mode: "cloud",
      baseUrl: "https://gw.example.com",
      clientId: "client-1",
      clientName: "手机",
    });
    expect((saved.me as Record<string, unknown>).token).toBeUndefined();

    ws.receive(
      helloOkEnvelope({
        snapshot: snapshotPayload(host, [makeApproval({ approvalId: "a1" })]),
      }),
    );
    core.dispose();
  });

  it("restoreCache hydrates state and reconnect resync uses cached cursor", async () => {
    const cache = createMemoryCache({
      version: 1,
      savedAt: 4_000,
      hosts: { h1: makeHost({ sessions: [makeSession({ lastSeq: 5 })] }) },
      hostOrder: ["h1"],
      sessions: { s1: makeSession({ lastSeq: 5, status: "running" }) },
      sessionData: {
        s1: {
          messages: [
            {
              key: "m-old",
              messageId: "m-old",
              role: "assistant",
              content: "缓存里的消息",
              final: true,
              interrupted: false,
              firstSeq: 4,
              lastSeq: 5,
              updatedAt: 3_000,
              ordinal: 1,
            },
          ],
          tools: [],
          diff: null,
          subagents: [],
          rejectedMessages: [],
          ended: null,
        },
      },
      approvals: { a1: { ...makeApproval({ status: "approved", revision: 2 }) } },
      allowRules: [makeRule()],
      localSessions: {
        h1: {
          generatedAt: 77,
          sessions: [{ id: "codex:cache-restore", cli: "codex", status: "idle" }],
          total: 1,
        },
      },
      lastSeq: { s1: 5 },
      serverLastSeq: { s1: 6 },
      me: { clientId: "cached-client", hostIds: ["h1"], tokenExpiresAt: 99_999 },
      push: "webpush",
    });
    const recorder = createSocketRecorder();
    const fetch = createFakeFetch();
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      wsFactory: recorder.wsFactory,
      fetchImpl: fetch.fetchImpl,
      cache: cache.adapter,
      now: () => 5_000,
    });
    expect(await core.restoreCache()).toBe(true);
    const state = core.getState();
    expect(state.cached).toBe(true);
    expect(state.connection).toBe("idle");
    expect(state.hosts.h1?.hostId).toBe("h1");
    expect(state.hostOrder).toEqual(["h1"]);
    expect(state.sessions.s1?.status).toBe("running");
    expect(state.sessionData.s1?.messages[0]?.content).toBe("缓存里的消息");
    expect(state.approvals.a1?.status).toBe("approved");
    expect(state.allowRules).toHaveLength(1);
    expect(state.localSessions.h1?.generatedAt).toBe(77);
    expect(state.localSessions.h1?.sessions[0]?.id).toBe("codex:cache-restore");
    expect(state.lastSeq).toEqual({ s1: 5 });
    expect(state.serverLastSeq).toEqual({ s1: 6 });
    expect(state.push).toBe("webpush");
    expect(state.me).toMatchObject({
      mode: "cloud",
      baseUrl: "https://gw.example.com",
      clientId: "cached-client",
      hostIds: ["h1"],
      tokenExpiresAt: 99_999,
    });

    core.connect();
    const ws = recorder.latest();
    ws.open();
    expect(ws.lastHello().payload.lastSeq).toEqual({ s1: 5 });
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    expect(core.getState().connection).toBe("online");
    expect(core.getState().cached).toBe(false);
    expect(fetch.requests[0]?.body).toEqual({ hostId: "*", afterSeq: { s1: 5 } });
  });

  it("restoreCache returns false for missing, invalid or failing cache", async () => {
    const fetch = createFakeFetch();
    const noCache = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      fetchImpl: fetch.fetchImpl,
    });
    expect(await noCache.restoreCache()).toBe(false);

    const throwing = createMemoryCache();
    throwing.setLoadError(new Error("磁盘错误"));
    const coreThrowing = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      fetchImpl: fetch.fetchImpl,
      cache: throwing.adapter,
    });
    expect(await coreThrowing.restoreCache()).toBe(false);
    expect(coreThrowing.getState().cached).toBe(false);

    const wrongVersion = createMemoryCache({ version: 2, savedAt: 1 });
    const coreWrong = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      fetchImpl: fetch.fetchImpl,
      cache: wrongVersion.adapter,
    });
    expect(await coreWrong.restoreCache()).toBe(false);
    expect(coreWrong.getState().cached).toBe(false);
  });

  it("debounces cache saves after state changes", async () => {
    vi.useFakeTimers();
    const cache = createMemoryCache();
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      clientId: "c1",
      cache: cache.adapter,
    });
    try {
      core.setCredentials({ token: "tok-2", clientId: "c2" });
      core.setCredentials({ token: "tok-3", clientId: "c3" });
      expect(cache.saves).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(199);
      await flushMicrotasks();
      expect(cache.saves).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(cache.saves).toHaveLength(1);
      expect(cache.saves[0].me.clientId).toBe("c3");
    } finally {
      core.dispose();
    }
  });

  it("cache save failures are swallowed and dispose clears timers", async () => {
    const cache = createMemoryCache();
    cache.setFailSave(true);
    const core = createCore({
      baseUrl: "https://gw.example.com",
      token: "tok-1",
      cache: cache.adapter,
    });
    await expect(core.flushCache()).resolves.toBeUndefined();
    expect(cache.saves).toHaveLength(0);
    const listener = vi.fn();
    core.subscribe(listener);
    core.dispose();
    core.setCredentials({ token: "tok-2" });
    await new Promise((r) => setTimeout(r, 250));
    expect(listener).not.toHaveBeenCalled();
  });
});
