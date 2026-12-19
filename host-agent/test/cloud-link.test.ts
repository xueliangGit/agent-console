import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeMessage, type Event } from "@agent-console/protocol";
import type { HostCore } from "../src/core.js";
import type { LocalSessionScanResult } from "../src/local-sessions/types.js";
import { HostCloudLink, HostCloudRequestError } from "../src/uplink/cloud-link.js";
import { cleanupDir, tempDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) cleanupDir(dirs.pop()!);
});

function setup() {
  const dir = tempDir();
  dirs.push(dir);
  const logs: string[] = [];
  const link = new HostCloudLink({
    core: {} as HostCore,
    gatewayUrl: "http://127.0.0.1:1",
    dataDir: dir,
    agentVersion: "0.1.0",
    channel: "stable",
    log: (message) => logs.push(message),
  });
  const internals = link as unknown as {
    outbox: Map<string, Event[]>;
    handleAck(payload: Record<string, unknown>): void;
  };
  return { internals, logs };
}

const batch = [
  { seq: 1, sessionId: "s1", ts: 1, type: "message.delta", payload: { messageId: "m1", delta: "a" } },
  { seq: 2, sessionId: "s1", ts: 2, type: "message.delta", payload: { messageId: "m1", delta: "b" } },
] as Event[];

describe("HostCloudLink event outbox ack handling", () => {
  it("logs unsettled success ack, drops batches with invalid events, and clears settled batches", () => {
    const { internals, logs } = setup();
    internals.outbox.set("b1", batch);
    internals.handleAck({ refId: "b1", ok: true, result: { accepted: 1, deduped: 0 } });
    expect(internals.outbox.has("b1")).toBe(true);
    expect(logs.some((line) => line.includes("未完全确认事件批"))).toBe(true);

    internals.handleAck({ refId: "b1", ok: true, result: { accepted: 1, deduped: 0, invalid: 1 } });
    expect(internals.outbox.has("b1")).toBe(false);
    expect(logs.some((line) => line.includes("无效事件"))).toBe(true);

    internals.outbox.set("b2", batch);
    internals.handleAck({ refId: "b2", ok: true, result: { accepted: 1, deduped: 1 } });
    expect(internals.outbox.has("b2")).toBe(false);
  });
});

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(status: number, data: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  } as unknown as Response;
}

function createLinkWithFetch(
  dir: string,
  responses: Array<Response | ((call: FetchCall) => Response)>,
  options: { enrollSecret?: string; hostTokenInFile?: string } = {},
) {
  const calls: FetchCall[] = [];
  if (options.hostTokenInFile) {
    writeFileSync(
      path.join(dir, "cloud-credentials.json"),
      JSON.stringify({
        gatewayUrl: "http://127.0.0.1:8787",
        hostId: "h_test",
        hostToken: options.hostTokenInFile,
      }),
    );
  }
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: (init?.headers as Record<string, string>) ?? {},
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const entry = responses.shift();
    if (!entry) throw new Error(`unexpected fetch ${call.method} ${call.url}`);
    return typeof entry === "function" ? entry(call) : entry;
  }) as typeof fetch;
  const core = {
    hostId: "h_test",
    store: {
      hostInfo: () => ({
        hostId: "h_test",
        name: "Test Host",
        os: "linux",
        arch: "x64",
        tags: [],
      }),
    },
  } as unknown as HostCore;
  const link = new HostCloudLink({
    core,
    gatewayUrl: "http://127.0.0.1:8787",
    dataDir: dir,
    agentVersion: "0.1.0",
    channel: "stable",
    fetchImpl,
    ...(options.enrollSecret ? { enrollSecret: options.enrollSecret } : {}),
    log: () => {},
  });
  return { link, calls };
}

describe("HostCloudLink device management", () => {
  it("listDevices fetches /api/host/devices and normalizes entries", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const { link, calls } = createLinkWithFetch(
      dir,
      [
        jsonResponse(200, {
          devices: [
            {
              deviceId: "dev_1",
              clientId: "cid-1",
              clientName: "iPhone",
              pairedAt: 100,
              lastSeenAt: 200,
              expiresAt: 300,
              online: true,
            },
            { deviceId: "dev_2" },
            { clientId: "missing-id" },
            null,
          ],
        }),
      ],
      { hostTokenInFile: "host-tok" },
    );
    const devices = await link.listDevices();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "http://127.0.0.1:8787/api/host/devices",
      method: "GET",
    });
    expect(calls[0].headers.authorization).toBe("Bearer host-tok");
    expect(devices).toEqual([
      {
        deviceId: "dev_1",
        clientId: "cid-1",
        clientName: "iPhone",
        pairedAt: 100,
        lastSeenAt: 200,
        expiresAt: 300,
        online: true,
      },
      {
        deviceId: "dev_2",
        clientId: "",
        clientName: null,
        pairedAt: 0,
        lastSeenAt: 0,
        expiresAt: 0,
        online: false,
      },
    ]);
  });

  it("listDevices retries once after 401 by re-registering the host", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const { link, calls } = createLinkWithFetch(
      dir,
      [
        jsonResponse(401, { error: { code: "auth_expired", message: "host token expired" } }),
        jsonResponse(200, { hostToken: "new-host-tok", hostId: "h_test" }),
        jsonResponse(200, { devices: [] }),
      ],
      { hostTokenInFile: "stale-tok", enrollSecret: "sec" },
    );
    const devices = await link.listDevices();
    expect(devices).toEqual([]);
    expect(calls).toHaveLength(3);
    expect(calls[0].headers.authorization).toBe("Bearer stale-tok");
    expect(calls[1]).toMatchObject({
      url: "http://127.0.0.1:8787/api/host/register",
      method: "POST",
    });
    expect(calls[1].headers["x-enroll-secret"]).toBe("sec");
    expect(calls[1].body).toMatchObject({ hostId: "h_test", enrollSecret: "sec" });
    expect(calls[2].headers.authorization).toBe("Bearer new-host-tok");
  });

  it("revokeDevice sends encoded DELETE and throws HostCloudRequestError on non-2xx", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const success = createLinkWithFetch(
      dir,
      [jsonResponse(200, { ok: true, deviceId: "dev_x/1", revokedAt: 123 })],
      { hostTokenInFile: "host-tok" },
    );
    const result = await success.link.revokeDevice(" dev_x/1 ");
    expect(result).toEqual({ ok: true, deviceId: "dev_x/1", revokedAt: 123 });
    expect(success.calls[0]).toMatchObject({
      url: "http://127.0.0.1:8787/api/host/devices/dev_x%2F1",
      method: "DELETE",
    });
    expect(success.calls[0].headers.authorization).toBe("Bearer host-tok");

    const dir2 = tempDir();
    dirs.push(dir2);
    const failure = createLinkWithFetch(
      dir2,
      [jsonResponse(404, { error: { code: "invalid_command", message: "设备不存在" } })],
      { hostTokenInFile: "host-tok" },
    );
    await expect(failure.link.revokeDevice("dev_missing")).rejects.toMatchObject({
      name: "HostCloudRequestError",
      status: 404,
      message: "设备不存在",
    });
    await expect(failure.link.revokeDevice("   ")).rejects.toMatchObject({
      status: 400,
      message: "缺少 deviceId",
    });
    expect(failure.calls).toHaveLength(1);
    await expect(
      (async () => {
        throw new HostCloudRequestError(502, "x");
      })(),
    ).rejects.toBeInstanceOf(HostCloudRequestError);
  });
});

describe("HostCloudLink local sessions snapshots", () => {
  function makeLocalSessionsReport(title: string, generatedAt: number): LocalSessionScanResult {
    return {
      generatedAt,
      sessions: [
        {
          id: "claude:local-1",
          cli: "claude",
          sessionId: "local-1",
          title,
          projectPath: "/tmp/local",
          status: "running",
          statusSource: "file-mtime",
          evidence: ["session-jsonl"],
          approvalKnown: false,
          needsApproval: false,
          stale: false,
          updatedAt: 990,
          lastActivityAt: 990,
          resumable: true,
        },
      ],
      errors: [],
      counts: { claude: 1, total: 1 },
      statusCounts: {
        total: 1,
        running: 1,
        waiting_approval: 0,
        waiting_input: 0,
        idle: 0,
        unknown: 0,
        stale: 0,
        external: 0,
      },
      partial: false,
      total: 1,
      returned: 1,
      offset: 0,
      limit: 0,
      truncated: false,
      hasMore: false,
    };
  }

  it("refreshes localSessions on hello.ok and includes them in the host snapshot", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const fakeWs = {
      readyState: 1,
      send(raw: string) {
        sent.push(JSON.parse(raw));
      },
      removeAllListeners() {},
      close() {},
    };
    const core = {
      hostId: "h_test",
      store: {
        hostInfo: () => ({
          hostId: "h_test",
          name: "Test Host",
          os: "linux",
          arch: "x64",
          tags: [],
          channel: "stable",
          status: "online",
          lastSeenAt: 1,
          agentVersion: "0.1.0",
          sessions: [],
        }),
        listApprovals: () => [],
        listAllowRules: () => [],
        lastSeqMap: () => ({}),
      },
    } as unknown as HostCore;
    let providerCalls = 0;
    const link = new HostCloudLink({
      core,
      gatewayUrl: "http://127.0.0.1:8787",
      dataDir: dir,
      agentVersion: "0.1.0",
      channel: "stable",
      localSessionsProvider: async () => {
        providerCalls += 1;
        return {
          generatedAt: 999,
          sessions: [
            {
              id: "claude:local-1",
              cli: "claude",
              sessionId: "local-1",
              title: "Local session",
              projectPath: "/tmp/local",
              status: "running",
              statusSource: "file-mtime",
              evidence: ["session-jsonl"],
              approvalKnown: false,
              needsApproval: false,
              stale: false,
              updatedAt: 990,
              lastActivityAt: 990,
              resumable: true,
            },
          ],
          errors: [],
          counts: { claude: 1, total: 1 },
          statusCounts: {
            total: 1,
            running: 1,
            waiting_approval: 0,
            waiting_input: 0,
            idle: 0,
            unknown: 0,
            stale: 0,
            external: 0,
          },
          partial: false,
          total: 1,
          returned: 1,
          offset: 0,
          limit: 0,
          truncated: false,
          hasMore: false,
        };
      },
      log: () => {},
    });
    const internals = link as unknown as {
      ws: unknown;
      handleMessage(message: unknown): Promise<void>;
    };
    internals.ws = fakeWs;
    try {
      await internals.handleMessage(
        makeMessage("hello.ok", {
          protocolVersion: 1,
          connectionId: "conn-1",
          heartbeatIntervalMs: 60_000,
          heartbeatJitterMs: 0,
          push: "none",
        }),
      );
      expect(providerCalls).toBe(1);
      const snapshot = sent.find((m) => m.type === "snapshot");
      expect(snapshot).toBeTruthy();
      expect(snapshot?.payload.localSessions).toMatchObject({
        generatedAt: 999,
        total: 1,
        sessions: [{ id: "claude:local-1", cli: "claude" }],
      });
      expect(snapshot?.payload.host).toMatchObject({ hostId: "h_test" });
    } finally {
      await link.stop();
    }
  });

  it("dedupes unchanged snapshots and only attaches localSessions when their content changes", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const fakeWs = {
      readyState: 1,
      send(raw: string) {
        sent.push(JSON.parse(raw));
      },
      removeAllListeners() {},
      close() {},
    };
    const hostInfo = {
      hostId: "h_test",
      name: "Test Host",
      os: "linux",
      arch: "x64",
      tags: [],
      channel: "stable",
      status: "online",
      lastSeenAt: 1,
      agentVersion: "0.1.0",
      sessions: [],
    };
    const core = {
      hostId: "h_test",
      store: {
        hostInfo: () => ({ ...hostInfo }),
        listApprovals: () => [],
        listAllowRules: () => [],
        lastSeqMap: () => ({}),
      },
    } as unknown as HostCore;
    let title = "Local session";
    let generatedAt = 999;
    const link = new HostCloudLink({
      core,
      gatewayUrl: "http://127.0.0.1:8787",
      dataDir: dir,
      agentVersion: "0.1.0",
      channel: "stable",
      localSessionsProvider: async () => makeLocalSessionsReport(title, generatedAt),
      log: () => {},
    });
    const internals = link as unknown as {
      ws: unknown;
      handleMessage(message: unknown): Promise<void>;
      refreshLocalSessions(): Promise<void>;
      sendSnapshot(): void;
    };
    internals.ws = fakeWs;
    const snapshots = () => sent.filter((m) => m.type === "snapshot");
    try {
      await internals.handleMessage(
        makeMessage("hello.ok", {
          protocolVersion: 1,
          connectionId: "conn-1",
          heartbeatIntervalMs: 60_000,
          heartbeatJitterMs: 0,
          push: "none",
        }),
      );
      expect(snapshots()).toHaveLength(1);
      expect(snapshots()[0].payload.localSessions).toMatchObject({
        generatedAt: 999,
        sessions: [{ title: "Local session" }],
      });

      generatedAt = 1000;
      hostInfo.lastSeenAt = 12345;
      await internals.refreshLocalSessions();
      internals.sendSnapshot();
      expect(snapshots()).toHaveLength(1);

      hostInfo.name = "Renamed Host";
      internals.sendSnapshot();
      expect(snapshots()).toHaveLength(2);
      expect(snapshots()[1].payload.host).toMatchObject({ name: "Renamed Host" });
      expect(snapshots()[1].payload.localSessions).toBeUndefined();

      title = "Updated session";
      await internals.refreshLocalSessions();
      internals.sendSnapshot();
      expect(snapshots()).toHaveLength(3);
      expect(snapshots()[2].payload.localSessions).toMatchObject({
        sessions: [{ title: "Updated session" }],
      });
    } finally {
      await link.stop();
    }
  });
});
