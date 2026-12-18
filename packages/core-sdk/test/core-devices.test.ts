import { describe, expect, it, vi } from "vitest";
import { createCore } from "../src/core.js";
import { pairDevice } from "../src/pair.js";
import {
  createFakeFetch,
  createSocketRecorder,
  flushMicrotasks,
  helloOkEnvelope,
  snapshotPayload,
  makeHost,
} from "./helpers.js";

function setup(overrides: Record<string, unknown> = {}, responder?: Parameters<typeof createFakeFetch>[0]) {
  const recorder = createSocketRecorder();
  const fetch = createFakeFetch(responder);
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

describe("Core device credentials", () => {
  it("pairDevice parses deviceId and device info", async () => {
    const fetch = createFakeFetch((req) => {
      if (req.url.endsWith("/api/pair")) {
        return {
          data: {
            token: "tok-paired",
            clientId: "cid-1",
            hostIds: ["h1"],
            expiresAt: 12345,
            deviceId: "dev_abc",
            device: {
              deviceId: "dev_abc",
              clientId: "cid-1",
              clientName: "iPhone",
              pairedAt: 1000,
              lastSeenAt: 1000,
              expiresAt: 12345,
              online: false,
              hostIds: ["h1"],
            },
          },
        };
      }
      return { status: 404, data: {} };
    });
    const result = await pairDevice({
      baseUrl: "https://gw.example.com",
      code: "PAIR-CODE",
      clientName: "iPhone",
      fetchImpl: fetch.fetchImpl,
    });
    expect(result.token).toBe("tok-paired");
    expect(result.deviceId).toBe("dev_abc");
    expect(result.device).toMatchObject({
      deviceId: "dev_abc",
      clientId: "cid-1",
      clientName: "iPhone",
      pairedAt: 1000,
      lastSeenAt: 1000,
      expiresAt: 12345,
      online: false,
      hostIds: ["h1"],
    });
  });

  it("setCredentials stores device fields and clearCredentials removes them", () => {
    const { core } = setup();
    core.setCredentials({
      token: "tok-2",
      clientId: "c2",
      hostIds: ["h1"],
      tokenExpiresAt: 999,
      deviceId: "dev_1",
      pairedAt: 100,
      lastSeenAt: 200,
    });
    expect(core.getState().me).toMatchObject({
      clientId: "c2",
      tokenExpiresAt: 999,
      deviceId: "dev_1",
      pairedAt: 100,
      lastSeenAt: 200,
    });
    core.clearCredentials();
    expect(core.getState().me.deviceId).toBeUndefined();
    expect(core.getState().me.pairedAt).toBeUndefined();
    expect(core.getState().me.lastSeenAt).toBeUndefined();
  });

  it("hello.ok device payload updates me and expiresAt", async () => {
    const { core, recorder } = setup();
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(
      helloOkEnvelope({
        snapshot: snapshotPayload(makeHost()),
        device: {
          deviceId: "dev_hello",
          clientId: "cid-hello",
          clientName: "Mac",
          pairedAt: 500,
          lastSeenAt: 600,
          expiresAt: 7777,
        },
      }),
    );
    await flushMicrotasks();
    expect(core.getState().me).toMatchObject({
      deviceId: "dev_hello",
      clientId: "cid-hello",
      clientName: "Mac",
      pairedAt: 500,
      lastSeenAt: 600,
      tokenExpiresAt: 7777,
    });
  });

  it("refreshSession posts to /api/auth/refresh and updates device state", async () => {
    const { core, fetch } = setup({}, (req) => {
      if (req.url.endsWith("/api/auth/refresh")) {
        return {
          data: {
            ok: true,
            deviceId: "dev_1",
            expiresAt: 8888,
            device: {
              deviceId: "dev_1",
              clientId: "cid-1",
              clientName: "Pixel",
              pairedAt: 1000,
              lastSeenAt: 2000,
              expiresAt: 8888,
            },
          },
        };
      }
      return { status: 404, data: {} };
    });
    const device = await core.refreshSession();
    expect(device?.deviceId).toBe("dev_1");
    expect(fetch.requests).toHaveLength(1);
    expect(fetch.requests[0]).toMatchObject({
      url: "https://gw.example.com/api/auth/refresh",
      method: "POST",
    });
    expect(fetch.requests[0].headers.authorization).toBe("Bearer tok-1");
    expect(core.getState().me).toMatchObject({
      deviceId: "dev_1",
      clientId: "cid-1",
      clientName: "Pixel",
      pairedAt: 1000,
      lastSeenAt: 2000,
      tokenExpiresAt: 8888,
    });
  });

  it("refreshSession marks auth_required on 401 and clears device fields", async () => {
    const onAuthRequired = vi.fn();
    const { core } = setup({ onAuthRequired }, (req) => {
      if (req.url.endsWith("/api/auth/refresh")) {
        return { status: 401, data: { error: { code: "auth_expired", message: "设备已失效" } } };
      }
      return { status: 404, data: {} };
    });
    core.setCredentials({ token: "tok-1", deviceId: "dev_1", pairedAt: 1000, lastSeenAt: 2000 });
    const device = await core.refreshSession();
    expect(device).toBeUndefined();
    expect(core.getState().authRequired).toBe(true);
    expect(core.getState().connection).toBe("auth_required");
    expect(core.getState().lastError?.message).toBe("设备已失效");
    expect(core.getState().me.deviceId).toBeUndefined();
    expect(core.getState().me.pairedAt).toBeUndefined();
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("refreshSession throws CoreActionError on non-auth failures", async () => {
    const { core } = setup({}, (req) => {
      if (req.url.endsWith("/api/auth/refresh")) {
        return { status: 500, data: { error: { code: "internal_error", message: "服务异常" } } };
      }
      return { status: 404, data: {} };
    });
    await expect(core.refreshSession()).rejects.toMatchObject({
      code: "internal_error",
      message: "服务异常",
    });
    expect(core.getState().authRequired).toBe(false);
  });

  it("revokeSession posts revoke, disconnects and clears credentials", async () => {
    const { core, recorder, fetch } = setup({}, (req) => {
      if (req.url.endsWith("/api/auth/revoke")) {
        return { data: { ok: true, deviceId: "dev_1", revokedAt: 3000 } };
      }
      return { status: 404, data: {} };
    });
    core.setCredentials({ token: "tok-1", deviceId: "dev_1", pairedAt: 1000, lastSeenAt: 2000 });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();

    await core.revokeSession();
    expect(fetch.requests.some((r) => r.url.endsWith("/api/auth/revoke") && r.method === "POST")).toBe(true);
    expect(core.getState().connection).toBe("idle");
    expect(core.getState().me.deviceId).toBeUndefined();
    expect(core.getState().me.tokenExpiresAt).toBeUndefined();
    expect(ws.closed.some((c) => c.code === 1000)).toBe(true);
  });

  it("revokeSession clears local credentials even when server revoke fails", async () => {
    const { core } = setup({}, (req) => {
      if (req.url.endsWith("/api/auth/revoke")) {
        return { status: 500, data: { error: { code: "internal_error", message: "撤销失败" } } };
      }
      return { status: 404, data: {} };
    });
    core.setCredentials({ token: "tok-1", deviceId: "dev_1", pairedAt: 1000, lastSeenAt: 2000 });
    await expect(core.revokeSession()).rejects.toMatchObject({
      code: "internal_error",
      message: "撤销失败",
    });
    expect(core.getState().me.deviceId).toBeUndefined();
    expect(core.getState().me.pairedAt).toBeUndefined();
    expect(core.getState().connection).toBe("idle");
  });

  it("4003 device revoked gives a clear removal message", async () => {
    const onAuthRequired = vi.fn();
    const { core, recorder } = setup({ onAuthRequired });
    core.setCredentials({ token: "tok-1", deviceId: "dev_1", pairedAt: 1000, lastSeenAt: 2000 });
    core.connect();
    const ws = recorder.latest();
    ws.open();
    ws.receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    ws.serverClose(4003, "device revoked");
    await flushMicrotasks();
    expect(core.getState().connection).toBe("auth_required");
    expect(core.getState().lastError?.code).toBe("auth_expired");
    expect(core.getState().lastError?.message).toBe("此设备已被移除，配对凭据已失效，请重新配对");
    expect(core.getState().me.deviceId).toBeUndefined();
    expect(onAuthRequired).toHaveBeenCalledTimes(1);
  });

  it("4003 token rotated and token expired give specific messages", async () => {
    const rotated = setup();
    rotated.core.connect();
    rotated.recorder.latest().open();
    rotated.recorder.latest().receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    rotated.recorder.latest().serverClose(4003, "token rotated");
    await flushMicrotasks();
    expect(rotated.core.getState().lastError?.message).toBe("配对凭据已被新的配对替换，请重新连接");

    const expired = setup();
    expired.core.connect();
    expired.recorder.latest().open();
    expired.recorder.latest().receive(helloOkEnvelope({ snapshot: snapshotPayload(makeHost()) }));
    await flushMicrotasks();
    expired.recorder.latest().serverClose(4003, "token expired");
    await flushMicrotasks();
    expect(expired.core.getState().lastError?.message).toBe("配对凭据已过期，请重新配对");
  });
});
