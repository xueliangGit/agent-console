import { describe, expect, it } from "vitest";
import { normalizeBaseUrl } from "../src/url.js";
import { pairDevice } from "../src/pair.js";
import {
  canAlwaysAllowApproval,
  canDecideApproval,
  canResumeSession,
  canRevokeAllowRule,
  canSendToSession,
  canStopSession,
  isHostOnline,
} from "../src/derived.js";
import { CoreActionError } from "../src/types.js";
import {
  createFakeFetch,
  jsonResponse,
  makeApproval,
  makeRule,
  makeSession,
} from "./helpers.js";

describe("normalizeBaseUrl", () => {
  it("normalizes http/https hosts", () => {
    expect(normalizeBaseUrl("https://gw.example.com")).toEqual({
      httpBase: "https://gw.example.com",
      wsUrl: "wss://gw.example.com/ws",
    });
    expect(normalizeBaseUrl("http://127.0.0.1:8787/")).toEqual({
      httpBase: "http://127.0.0.1:8787",
      wsUrl: "ws://127.0.0.1:8787/ws",
    });
  });

  it("strips trailing /ws and path prefixes", () => {
    expect(normalizeBaseUrl("https://gw.example.com/prefix/ws")).toEqual({
      httpBase: "https://gw.example.com/prefix",
      wsUrl: "wss://gw.example.com/prefix/ws",
    });
    expect(normalizeBaseUrl("wss://gw.example.com/ws/")).toEqual({
      httpBase: "https://gw.example.com",
      wsUrl: "wss://gw.example.com/ws",
    });
  });

  it("adds http scheme when missing and handles protocol relative", () => {
    expect(normalizeBaseUrl("localhost:8787")).toEqual({
      httpBase: "http://localhost:8787",
      wsUrl: "ws://localhost:8787/ws",
    });
    expect(normalizeBaseUrl("//example.com")).toEqual({
      httpBase: "http://example.com",
      wsUrl: "ws://example.com/ws",
    });
  });

  it("rejects empty and unsupported schemes", () => {
    expect(() => normalizeBaseUrl("")).toThrow();
    expect(() => normalizeBaseUrl("ftp://example.com")).toThrow();
  });
});

describe("pairDevice", () => {
  it("posts pairing code and returns parsed response", async () => {
    const fetch = createFakeFetch((req) => {
      if (req.url.endsWith("/api/pair")) {
        return {
          data: {
            token: "tok-abc",
            tokenType: "Bearer",
            clientId: "client-1",
            hostIds: ["h1", "h2"],
            expiresAt: 123456,
            host: { hostId: "h1" },
          },
        };
      }
      return { status: 404, data: {} };
    });
    const res = await pairDevice({
      baseUrl: "https://gw.example.com/ws",
      code: "123456",
      clientName: "手机",
      clientId: "client-1",
      fetchImpl: fetch.fetchImpl,
    });
    expect(res.token).toBe("tok-abc");
    expect(res.tokenType).toBe("Bearer");
    expect(res.hostIds).toEqual(["h1", "h2"]);
    expect(res.expiresAt).toBe(123456);
    expect(res.host).toEqual({ hostId: "h1" });
    expect(fetch.requests).toHaveLength(1);
    const req = fetch.requests[0];
    expect(req.url).toBe("https://gw.example.com/api/pair");
    expect(req.method).toBe("POST");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.body).toEqual({ code: "123456", clientName: "手机", clientId: "client-1" });
    expect(req.headers.authorization).toBeUndefined();
  });

  it("passes existing bearer token when rotating", async () => {
    const fetch = createFakeFetch();
    await pairDevice({
      baseUrl: "http://localhost:8787",
      code: "000000",
      token: "old-token",
      fetchImpl: fetch.fetchImpl,
    });
    expect(fetch.requests[0].headers.authorization).toBe("Bearer old-token");
  });

  it("throws CoreActionError with server error code", async () => {
    const fetch = createFakeFetch((req) => {
      if (req.url.endsWith("/api/pair")) {
        return { status: 429, data: { error: { code: "rate_limited", message: "太频繁" } } };
      }
      return { status: 404, data: {} };
    });
    await expect(
      pairDevice({ baseUrl: "http://localhost:8787", code: "111111", fetchImpl: fetch.fetchImpl }),
    ).rejects.toMatchObject({ name: "CoreActionError", code: "rate_limited", message: "太频繁" });
  });

  it("maps network failures and invalid bodies", async () => {
    await expect(
      pairDevice({
        baseUrl: "http://localhost:8787",
        code: "111111",
        fetchImpl: async () => {
          throw new Error("boom");
        },
      }),
    ).rejects.toMatchObject({ code: "network_error" });
    await expect(
      pairDevice({
        baseUrl: "http://localhost:8787",
        code: "111111",
        fetchImpl: async () => jsonResponse(200, { nope: true }),
      }),
    ).rejects.toMatchObject({ code: "internal_error" });
  });
});

describe("derived helpers", () => {
  it("canDecideApproval requires pending and unexpired", () => {
    const pending = makeApproval({ expiresAt: 1000 });
    expect(canDecideApproval(pending, 999)).toBe(true);
    expect(canDecideApproval(pending, 1000)).toBe(false);
    expect(canDecideApproval(makeApproval({ status: "approved" }), 1)).toBe(false);
    expect(canDecideApproval(undefined, 1)).toBe(false);
  });

  it("canAlwaysAllowApproval blocks high risk", () => {
    expect(canAlwaysAllowApproval(makeApproval({ risk: "low" }), 1)).toBe(true);
    expect(canAlwaysAllowApproval(makeApproval({ risk: "medium" }), 1)).toBe(true);
    expect(canAlwaysAllowApproval(makeApproval({ risk: "high" }), 1)).toBe(false);
    expect(
      canAlwaysAllowApproval(makeApproval({ tool: "AskUserQuestion", risk: "low" }), 1),
    ).toBe(false);
  });

  it("stop and resume permissions use status and capabilities", () => {
    expect(canStopSession(makeSession({ status: "running" }))).toBe(true);
    expect(canStopSession(makeSession({ status: "done" }))).toBe(false);
    expect(canResumeSession(makeSession({ status: "done" }))).toBe(true);
    expect(canResumeSession(makeSession({ status: "running" }))).toBe(false);
    expect(
      canResumeSession(
        makeSession({
          status: "done",
          capabilities: { ...makeSession().capabilities, resume: false, attachExisting: false },
        }),
      ),
    ).toBe(false);
    expect(
      canResumeSession(
        makeSession({
          status: "done",
          capabilities: { ...makeSession().capabilities, resume: false, attachExisting: true },
        }),
      ),
    ).toBe(true);
  });

  it("send permission checks connection, archive, terminal status and auth blocks", () => {
    const online = makeSession({ status: "running" });
    expect(canSendToSession(online, "online")).toBe(true);
    expect(canSendToSession(online, "reconnecting")).toBe(false);
    expect(canSendToSession(makeSession({ archivedAt: 5 }), "online")).toBe(false);
    expect(canSendToSession(makeSession({ status: "done" }), "online")).toBe(false);
    expect(canSendToSession(makeSession({ status: "failed" }), "online")).toBe(false);
    expect(canSendToSession(makeSession({ blockedReason: "auth_required" }), "online")).toBe(false);
    expect(canSendToSession(makeSession({ blockedReason: "quota_exhausted" }), "online")).toBe(true);
    expect(
      canSendToSession(
        makeSession({
          status: "running",
          extra: { source: "external-terminal", externalSessionId: "ext-1" },
        }),
        "online",
      ),
    ).toBe(false);
    expect(
      canSendToSession(
        makeSession({ status: "idle", extra: { readOnly: true, source: "local-discovery" } }),
        "online",
      ),
    ).toBe(false);
  });

  it("revoke allow rule and host online helpers", () => {
    expect(canRevokeAllowRule(makeRule(), 1)).toBe(true);
    expect(canRevokeAllowRule(makeRule({ revokedAt: 10 }), 1)).toBe(false);
    expect(canRevokeAllowRule(makeRule({ expiresAt: 1 }), 2)).toBe(false);
    expect(isHostOnline("online")).toBe(true);
    expect(isHostOnline("offline")).toBe(false);
    expect(isHostOnline(undefined)).toBe(false);
  });

  it("CoreActionError exposes code and details", () => {
    const err = new CoreActionError("invalid_command", "坏命令", { x: 1 });
    expect(err.name).toBe("CoreActionError");
    expect(err.code).toBe("invalid_command");
    expect(err.details).toEqual({ x: 1 });
  });
});
