import { mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  makeMessage,
  parseMessage,
  type Command,
  type ProtocolMessage,
} from "@agent-console/protocol";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type {
  LocalExternalSessionOverlay,
  LocalSessionScanOptions,
  LocalSessionScanResult,
} from "../src/local-sessions/types.js";
import { LocalGateway } from "../src/uplink/local-gateway.js";
import {
  FakeAdapter,
  TEST_HOST_ID,
  cleanupDir,
  createCore,
  makeCommand,
  tempDir,
  waitFor,
} from "./helpers.js";

const dirs: string[] = [];
const gateways: LocalGateway[] = [];
const sockets: WebSocket[] = [];
const cores: Array<{ dispose(): Promise<void> }> = [];

const debugWebDir = fileURLToPath(new URL("../../skins/debug-web/public", import.meta.url));

async function startGateway(
  heartbeatIntervalMs = 5000,
  opts?: {
    staticDir?: string;
    sdkBundlePath?: string;
    localToken?: string;
    host?: string;
    allowedOrigins?: string[];
    homeDir?: string;
    localSessionsScanner?: (options: LocalSessionScanOptions) => Promise<LocalSessionScanResult>;
    externalSessionOverlay?: () => LocalExternalSessionOverlay[];
    remoteDevices?: {
      listDevices: () => Promise<unknown[]>;
      revokeDevice: (deviceId: string) => Promise<{ ok: boolean; deviceId?: string; revokedAt?: number }>;
    };
  },
) {
  const adapter = new FakeAdapter();
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const { core, dir, db } = createCore({ registry });
  dirs.push(dir);
  cores.push(core);
  const gateway = new LocalGateway({
    core,
    host: opts?.host,
    port: 0,
    staticDir: opts?.staticDir ?? debugWebDir,
    sdkBundlePath: opts?.sdkBundlePath,
    localToken: opts?.localToken,
    allowedOrigins: opts?.allowedOrigins,
    heartbeatIntervalMs,
    heartbeatJitterMs: 0,
    homeDir: opts?.homeDir,
    localSessionsScanner: opts?.localSessionsScanner,
    externalSessionOverlay: opts?.externalSessionOverlay,
    remoteDevices: opts?.remoteDevices,
  });
  gateways.push(gateway);
  const info = await gateway.start();
  return { core, gateway, info, dir, db };
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...extra, authorization: `Bearer ${token}` };
}

function connect(url: string, options?: ConstructorParameters<typeof WebSocket>[2]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    sockets.push(ws);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function expectRejected(url: string, options?: ConstructorParameters<typeof WebSocket>[2]): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    sockets.push(ws);
    const timer = setTimeout(() => reject(new Error("websocket was not rejected")), 2000);
    ws.once("open", () => {
      clearTimeout(timer);
      reject(new Error("websocket unexpectedly opened"));
    });
    ws.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function connectAuthed(info: { wsUrl: string; token: string }, options?: ConstructorParameters<typeof WebSocket>[2]) {
  return connect(`${info.wsUrl}?token=${encodeURIComponent(info.token)}`, options);
}

function rawGet(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function nextMessage(ws: WebSocket, predicate?: (m: ProtocolMessage) => boolean, timeoutMs = 3000): Promise<ProtocolMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", handler);
      reject(new Error("timed out waiting for ws message"));
    }, timeoutMs);
    const handler = (data: Buffer) => {
      let msg: ProtocolMessage;
      try {
        msg = parseMessage(data.toString());
      } catch {
        return;
      }
      if (!predicate || predicate(msg)) {
        clearTimeout(timer);
        ws.off("message", handler);
        resolve(msg);
      }
    };
    ws.on("message", handler);
  });
}

async function sayHello(ws: WebSocket) {
  ws.send(JSON.stringify(makeMessage("hello", { role: "client" })));
  const msg = await nextMessage(ws, (m) => m.type === "hello.ok");
  return msg;
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  for (const g of gateways.splice(0)) await g.stop().catch(() => {});
  for (const c of cores.splice(0)) await c.dispose().catch(() => {});
  while (dirs.length) cleanupDir(dirs.pop()!);
});

describe("LocalGateway", () => {
  it("serves health, bootstrap, resync and static debug-web", async () => {
    const { info, core } = await startGateway();
    const health = await fetch(`${info.url}/api/health`).then((r) => r.json());
    expect(health.ok).toBe(true);
    expect(health.hostId).toBe(TEST_HOST_ID);
    expect(health.adapters[0].id).toBe("fake");

    const bootstrap = await fetch(`${info.url}/api/bootstrap`, {
      headers: authHeaders(info.token),
    }).then((r) => r.json());
    expect(bootstrap.host.hostId).toBe(TEST_HOST_ID);

    const resync = await fetch(`${info.url}/api/resync`, {
      method: "POST",
      headers: authHeaders(info.token, { "content-type": "application/json" }),
      body: JSON.stringify({ hostId: TEST_HOST_ID, afterSeq: {} }),
    }).then((r) => r.json());
    expect(resync.mode).toBe("delta");

    const html = await fetch(`${info.url}/`).then((r) => r.text());
    expect(html).toContain("Agent Console");
    expect(html).toContain(`name="agent-console-local-token" content="${info.token}"`);
    const favicon = await fetch(`${info.url}/favicon.ico`);
    expect(favicon.status).toBe(204);
    const traversal = await fetch(`${info.url}/..%2f..%2fpackage.json`);
    expect([403, 404]).toContain(traversal.status);

    // create a session and verify resync delta
    await core.handleCommand(makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p" } }));
    const sessions = core.store.listSessions();
    expect(sessions).toHaveLength(1);
    const resync2 = await fetch(`${info.url}/api/resync`, {
      method: "POST",
      headers: authHeaders(info.token, { "content-type": "application/json" }),
      body: JSON.stringify({ hostId: TEST_HOST_ID, afterSeq: { [sessions[0].sessionId]: 0 } }),
    }).then((r) => r.json());
    expect(resync2.mode).toBe("delta");
    expect(Array.isArray(resync2.events)).toBe(true);
  });

  it("serves /api/local-sessions with cli filter, refresh and pagination query", async () => {
    const calls: LocalSessionScanOptions[] = [];
    const { info } = await startGateway(5000, {
      homeDir: "/tmp/fake-home-for-local-sessions",
      localSessionsScanner: async (options) => {
        calls.push(options);
        return {
          generatedAt: 123456,
          sessions: [],
          errors: [],
          counts: { total: 0 },
          partial: false,
          total: 0,
          returned: 0,
          offset: options.offset ?? 0,
          limit: options.limit ?? 0,
          truncated: false,
          hasMore: false,
        };
      },
    });
    const filtered = await fetch(
      `${info.url}/api/local-sessions?cli=claude,codex&refresh=1&limit=50&offset=100`,
      { headers: authHeaders(info.token) },
    );
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toMatchObject({
      generatedAt: 123456,
      partial: false,
      counts: { total: 0 },
      total: 0,
      truncated: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      homeDir: "/tmp/fake-home-for-local-sessions",
      clis: ["claude", "codex"],
      refresh: true,
      limit: 50,
      offset: 100,
    });

    const plain = await fetch(`${info.url}/api/local-sessions`, {
      headers: authHeaders(info.token),
    });
    expect(plain.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1].clis).toBeUndefined();
    expect(calls[1].refresh).toBe(false);
    expect(calls[1].limit).toBeUndefined();
    expect(calls[1].offset).toBeUndefined();
  });

  it("includes localSessions in /api/bootstrap when local scanning is configured", async () => {
    const scanner = async (options: LocalSessionScanOptions): Promise<LocalSessionScanResult> => ({
      generatedAt: 555,
      sessions: [
        {
          id: "claude:boot-1",
          cli: "claude",
          cliDisplayName: "Claude Code",
          sessionId: "boot-1",
          title: "Bootstrap local",
          projectPath: "/tmp/boot",
          status: "running",
          statusSource: "file-mtime",
          evidence: ["session-jsonl"],
          approvalKnown: false,
          needsApproval: false,
          stale: false,
          updatedAt: 500,
          lastActivityAt: 500,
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
      offset: options.offset ?? 0,
      limit: options.limit ?? 0,
      truncated: false,
      hasMore: false,
    });
    const { info } = await startGateway(5000, {
      homeDir: "/tmp/fake-home-bootstrap",
      localSessionsScanner: scanner,
    });
    const res = await fetch(`${info.url}/api/bootstrap`, {
      headers: authHeaders(info.token),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      localSessions?: Array<{
        hostId?: string;
        generatedAt?: number;
        total?: number;
        sessions?: Array<{ id?: string }>;
      }>;
    };
    expect(Array.isArray(data.localSessions)).toBe(true);
    expect(data.localSessions).toHaveLength(1);
    expect(data.localSessions?.[0]).toMatchObject({
      hostId: TEST_HOST_ID,
      generatedAt: 555,
      total: 1,
    });
    expect(data.localSessions?.[0]?.sessions?.[0]?.id).toBe("claude:boot-1");
  });

  it("merges external terminal approval overlays into /api/local-sessions", async () => {
    const now = Date.now();
    const pending = {
      approvalId: "a_ext_1",
      sessionId: "s_ext_match",
      tool: "Bash",
      command: "rm -rf build",
      risk: "high",
      status: "pending",
      revision: 1,
      expiresAt: now + 60_000,
      createdAt: now,
    };
    const overlays: LocalExternalSessionOverlay[] = [
      {
        externalSessionId: "ext-1",
        hostSessionId: "s_ext_match",
        cli: "claude",
        title: "外部终端 · demo",
        projectPath: "/tmp/demo",
        updatedAt: now,
        pendingApprovals: [pending],
      },
      {
        externalSessionId: "ext-2",
        hostSessionId: "s_ext_synth",
        cli: "claude",
        title: "外部终端 · other",
        projectPath: "/tmp/other",
        updatedAt: now - 1000,
        pendingApprovals: [],
        lastApproval: {
          approvalId: "a_ext_2",
          sessionId: "s_ext_synth",
          tool: "Write",
          command: "a.txt",
          risk: "low",
          status: "rejected",
          revision: 2,
          expiresAt: now,
          createdAt: now - 1000,
          reason: "no",
          decidedOn: "reject",
        },
      },
    ];
    const calls: LocalSessionScanOptions[] = [];
    const scanner = async (options: LocalSessionScanOptions): Promise<LocalSessionScanResult> => {
      calls.push(options);
      const baseSession = {
        id: "claude:ext-1",
        cli: "claude" as const,
        cliDisplayName: "Claude Code",
        sessionId: "ext-1",
        title: "existing title",
        projectPath: "/tmp/demo",
        status: "idle" as const,
        statusSource: "file-mtime",
        evidence: ["session-jsonl"],
        approvalKnown: false,
        needsApproval: false,
        stale: true,
        updatedAt: now - 5000,
        lastActivityAt: now - 5000,
        resumable: true,
      };
      const sessions = options.clis && !options.clis.includes("claude") ? [] : [baseSession];
      return {
        generatedAt: 123,
        sessions,
        errors: [],
        counts: { claude: sessions.length, total: sessions.length },
        statusCounts: {
          total: sessions.length,
          running: 0,
          waiting_approval: 0,
          waiting_input: 0,
          idle: 0,
          unknown: 0,
          stale: sessions.length,
          external: 0,
        },
        partial: false,
        total: sessions.length,
        returned: sessions.length,
        offset: options.offset ?? 0,
        limit: options.limit ?? 0,
        truncated: false,
        hasMore: false,
      };
    };
    const { info } = await startGateway(5000, {
      localSessionsScanner: scanner,
      externalSessionOverlay: () => overlays,
    });
    const res = await fetch(`${info.url}/api/local-sessions`, { headers: authHeaders(info.token) });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      sessions: Array<Record<string, unknown>>;
      counts: Record<string, number>;
      total: number;
      returned: number;
      hasMore: boolean;
    };
    expect(data.sessions).toHaveLength(2);
    const matched = data.sessions.find((s) => s.id === "claude:ext-1")!;
    expect(matched).toMatchObject({
      origin: "external-terminal",
      hostSessionId: "s_ext_match",
      title: "外部终端 · demo",
      status: "waiting_approval",
      needsApproval: true,
      approvalKnown: true,
      approvalHint: "Bash · rm -rf build",
      stale: false,
      statusSource: "external-hook",
      resumable: false,
    });
    expect(matched.importBlockedReason).toContain("外部终端");
    expect(Array.isArray(matched.pendingApprovals)).toBe(true);
    expect((matched.pendingApprovals as Array<{ approvalId: string }>)[0].approvalId).toBe("a_ext_1");
    const synthetic = data.sessions.find((s) => s.id === "claude:ext-2")!;
    expect(synthetic).toMatchObject({
      origin: "external-terminal",
      hostSessionId: "s_ext_synth",
      sessionId: "ext-2",
      status: "running",
      needsApproval: false,
      approvalKnown: true,
      resumable: false,
    });
    expect((synthetic.lastApproval as { reason: string }).reason).toBe("no");
    expect(data.counts.claude).toBe(2);
    expect(data.counts.total).toBe(2);
    expect(data.total).toBe(2);
    expect(data.returned).toBe(2);
    expect(data.hasMore).toBe(false);
    const statusCounts = (data as { statusCounts?: Record<string, number> }).statusCounts;
    expect(statusCounts).toMatchObject({
      total: 2,
      waiting_approval: 1,
      running: 1,
      stale: 0,
      external: 2,
    });

    const codexOnly = await fetch(`${info.url}/api/local-sessions?cli=codex`, {
      headers: authHeaders(info.token),
    });
    const codexData = (await codexOnly.json()) as { sessions: unknown[]; total: number };
    expect(codexData.sessions).toHaveLength(0);
    expect(codexData.total).toBe(0);
    expect(calls[calls.length - 1].clis).toEqual(["codex"]);

    const page2 = await fetch(`${info.url}/api/local-sessions?offset=100`, {
      headers: authHeaders(info.token),
    });
    const page2Data = (await page2.json()) as { sessions: Array<{ id: string }> };
    expect(page2Data.sessions.some((s) => s.id === "claude:ext-2")).toBe(false);
  });

  it("enforces hello before other messages and protocol version", async () => {
    const { info } = await startGateway();
    const ws = await connectAuthed(info);
    ws.send(JSON.stringify(makeMessage("ping", { ts: Date.now() })));
    const err = await nextMessage(ws, (m) => m.type === "error");
    expect(err.payload.code).toBe("auth_expired");
    ws.close();

    const ws2 = await connectAuthed(info);
    ws2.send(JSON.stringify({ v: 99, type: "hello", id: "x", ts: Date.now(), payload: { role: "client" } }));
    const mismatch = await nextMessage(ws2, (m) => m.type === "error");
    expect(mismatch.payload.code).toBe("protocol_mismatch");
  });

  it("completes handshake with snapshot, streams events and handles commands over WS", async () => {
    const { info, core } = await startGateway(200);
    const ws = await connectAuthed(info);
    const helloOk = await sayHello(ws);
    expect(helloOk.type).toBe("hello.ok");
    const snapshot = helloOk.type === "hello.ok" ? helloOk.payload.snapshot : undefined;
    expect(snapshot?.host.hostId).toBe(TEST_HOST_ID);
    expect(snapshot?.hosts).toHaveLength(1);

    ws.send(JSON.stringify(makeMessage("ping", { ts: 12345 })));
    const pong = await nextMessage(ws, (m) => m.type === "pong");
    expect(pong.payload.echoTs).toBe(12345);

    const cmd: Command = makeCommand({
      cmdId: "cmd_ws_1",
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/ws-proj" },
    });
    ws.send(JSON.stringify(makeMessage("command", cmd)));
    const ack = await nextMessage(ws, (m) => m.type === "ack" && m.payload.refId !== "session.update");
    expect(ack.type === "ack" && ack.payload.command?.cmdId).toBe("cmd_ws_1");
    expect(ack.type === "ack" && ack.payload.ok).toBe(true);
    const sessionId = ack.type === "ack" ? (ack.payload.command?.result as { sessionId: string }).sessionId : "";
    expect(sessionId).toMatch(/^s_/);

    const eventsPromise = nextMessage(ws, (m) => m.type === "event");
    ws.send(
      JSON.stringify(
        makeMessage(
          "command",
          makeCommand({ action: "send_message", args: { text: "hi ws" } }, sessionId),
        ),
      ),
    );
    const eventMsg = await eventsPromise;
    expect(eventMsg.type).toBe("event");
    if (eventMsg.type === "event") {
      expect(eventMsg.payload.events[0].sessionId).toBe(sessionId);
    }
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle");

    // unsupported message type from client
    ws.send(JSON.stringify(makeMessage("pong", { ts: Date.now() })));
    // pong accepted silently; now send event which is invalid from client
    ws.send(
      JSON.stringify({
        v: 1,
        type: "event",
        id: "bad",
        ts: Date.now(),
        payload: { events: [] },
      }),
    );
    const bad = await nextMessage(ws, (m) => m.type === "error");
    expect(bad.payload.code).toBe("invalid_command");
  });

  it("serves mobile static shell, sdk bundle, probes and SPA fallback", async () => {
    const staticDir = path.join(tempDir("agent-console-mobile-"), "public");
    dirs.push(path.dirname(staticDir));
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>Mobile Shell</title>");
    writeFileSync(path.join(staticDir, "sw.js"), 'const VERSION = "__AC_SW_VERSION__";');
    writeFileSync(path.join(staticDir, "app.js"), "console.log('mobile app');");
    const sdkPath = path.join(staticDir, "sdk-test.js");
    writeFileSync(sdkPath, "window.CoreSDK = {};");

    const { info } = await startGateway(5000, { staticDir, sdkBundlePath: sdkPath });

    const index = await fetch(`${info.url}/`);
    const indexHtml = await index.text();
    expect(indexHtml).toContain("Mobile Shell");
    expect(indexHtml).toContain("agent-console-local-token");
    expect(index.headers.get("cache-control")).toBe("no-cache");

    const sw = await fetch(`${info.url}/sw.js`);
    expect(sw.status).toBe(200);
    expect(sw.headers.get("content-type")).toContain("text/javascript");
    expect(sw.headers.get("cache-control")).toBe("no-cache");
    const swBody = await sw.text();
    expect(swBody).not.toContain("__AC_SW_VERSION__");

    const app = await fetch(`${info.url}/app.js`);
    expect(app.status).toBe(200);
    expect(app.headers.get("cache-control")).toBe("no-cache");
    writeFileSync(path.join(staticDir, "app.js"), "console.log('mobile app v2');");
    const nextSwBody = await fetch(`${info.url}/sw.js`).then((r) => r.text());
    expect(nextSwBody).not.toBe(swBody);

    const sdk = await fetch(`${info.url}/sdk/core-sdk.js`);
    expect(sdk.status).toBe(200);
    expect(sdk.headers.get("cache-control")).toBe("no-cache");
    expect(await sdk.text()).toContain("CoreSDK");

    const spa = await fetch(`${info.url}/sessions/s_12345`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("Mobile Shell");

    const probes = (await fetch(`${info.url}/api/probes`, {
      headers: authHeaders(info.token),
    }).then((r) => r.json())) as {
      adapters: Array<{ id: string; displayName: string; capabilities: unknown; probe: unknown; discovered: unknown }>;
    };
    expect(probes.adapters[0].id).toBe("fake");
    expect(probes.adapters[0].displayName).toBe("Fake Agent");
    expect(probes.adapters[0].capabilities).toBeTruthy();
    expect(probes.adapters[0].probe).toBeTruthy();
    expect(Array.isArray(probes.adapters[0].discovered)).toBe(true);

    const traversal = await fetch(`${info.url}/..%2f..%2fpackage.json`);
    expect([403, 404]).toContain(traversal.status);
  });

  it("requires local token for sensitive HTTP APIs and WebSocket upgrades", async () => {
    const { info } = await startGateway();

    for (const [path, method] of [
      ["/api/bootstrap", "GET"],
      ["/api/probes", "GET"],
      ["/api/local-sessions", "GET"],
      ["/api/resync", "POST"],
    ] as const) {
      const res = await fetch(`${info.url}${path}`, {
        method,
        ...(method === "POST"
          ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ hostId: TEST_HOST_ID, afterSeq: {} }) }
          : {}),
      });
      expect(res.status).toBe(401);
    }

    const wrongToken = await fetch(`${info.url}/api/bootstrap`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrongToken.status).toBe(401);

    await expectRejected(info.wsUrl);
    await expectRejected(`${info.wsUrl}?token=wrong-token`);
    const okHealth = await fetch(`${info.url}/api/health`);
    expect(okHealth.status).toBe(200);
  });

  it("rejects cross-origin HTTP/WebSocket requests and never sends wildcard CORS", async () => {
    const { info } = await startGateway();

    const bootstrap = await fetch(`${info.url}/api/bootstrap`, {
      headers: authHeaders(info.token, { origin: "http://evil.example" }),
    });
    expect(bootstrap.status).toBe(403);
    expect(bootstrap.headers.get("access-control-allow-origin")).toBeNull();

    const preflight = await fetch(`${info.url}/api/bootstrap`, {
      method: "OPTIONS",
      headers: { origin: "http://evil.example" },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();

    const sameOrigin = await fetch(`${info.url}/api/bootstrap`, {
      headers: authHeaders(info.token, { origin: info.url }),
    });
    expect(sameOrigin.status).toBe(200);
    expect(sameOrigin.headers.get("access-control-allow-origin")).toBe(info.url);
    expect(sameOrigin.headers.get("access-control-allow-origin")).not.toBe("*");

    await expectRejected(
      `${info.wsUrl}?token=${encodeURIComponent(info.token)}`,
      { origin: "http://evil.example" },
    );
  });

  it("rejects untrusted Host headers and accepts bound/loopback/allowed hosts", async () => {
    const { info } = await startGateway(5000, {
      host: "127.0.0.1",
      allowedOrigins: ["https://console.example.com"],
    });
    const evilHost = await rawGet(`${info.url}/api/health`, { host: "203.0.113.7" });
    expect(evilHost.status).toBe(403);
    expect(evilHost.body).toContain("forbidden host");

    const localhostHost = await rawGet(`${info.url}/api/health`, { host: `localhost:${info.port}` });
    expect(localhostHost.status).toBe(200);

    const allowedHost = await rawGet(`${info.url}/api/health`, {
      host: "console.example.com",
    });
    expect(allowedHost.status).toBe(200);

    await expectRejected(`${info.wsUrl}?token=${encodeURIComponent(info.token)}`, {
      headers: { Host: "203.0.113.7" },
    });
  });

  it("escapes special characters in the injected local token meta tag", async () => {
    const token = `tok" onload="x&<script>alert(1)</script>'`;
    const { info } = await startGateway(5000, { localToken: token });
    const html = await fetch(`${info.url}/`).then((r) => r.text());
    expect(html).toContain(
      'name="agent-console-local-token" content="tok&quot; onload=&quot;x&amp;&lt;script&gt;alert(1)&lt;/script&gt;&#39;"',
    );
    expect(html).not.toContain(token);
    expect(html).not.toContain("<script>alert");
  });

  it("proxies device list and revocation with local token auth", async () => {
    const devices = [
      {
        deviceId: "dev_1",
        clientId: "cid-1",
        clientName: "iPhone",
        pairedAt: 100,
        lastSeenAt: 200,
        expiresAt: 300,
        online: true,
      },
    ];
    const revoked: string[] = [];
    const { info } = await startGateway(5000, {
      remoteDevices: {
        listDevices: async () => devices,
        revokeDevice: async (deviceId) => {
          revoked.push(deviceId);
          return { ok: true, deviceId, revokedAt: 123 };
        },
      },
    });

    const unauthorized = await fetch(`${info.url}/api/devices`);
    expect(unauthorized.status).toBe(401);
    const unauthorizedDelete = await fetch(`${info.url}/api/devices/dev_1`, { method: "DELETE" });
    expect(unauthorizedDelete.status).toBe(401);

    const list = await fetch(`${info.url}/api/devices`, {
      headers: authHeaders(info.token),
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ devices });

    const del = await fetch(`${info.url}/api/devices/dev_1`, {
      method: "DELETE",
      headers: authHeaders(info.token),
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true, deviceId: "dev_1", revokedAt: 123 });
    expect(revoked).toEqual(["dev_1"]);

    const malformed = await fetch(`${info.url}/api/devices/`, {
      method: "DELETE",
      headers: authHeaders(info.token),
    });
    expect(malformed.status).toBe(400);

    const preflight = await fetch(`${info.url}/api/devices/dev_1`, {
      method: "OPTIONS",
      headers: { origin: info.url },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("DELETE");
  });

  it("returns 503 for device APIs when cloud link is not configured and maps upstream errors", async () => {
    const { info } = await startGateway();
    const unconfigured = await fetch(`${info.url}/api/devices`, {
      headers: authHeaders(info.token),
    });
    expect(unconfigured.status).toBe(503);
    const unconfiguredDelete = await fetch(`${info.url}/api/devices/dev_1`, {
      method: "DELETE",
      headers: authHeaders(info.token),
    });
    expect(unconfiguredDelete.status).toBe(503);

    const { core, dir: coreDir, db } = createCore();
    dirs.push(coreDir);
    cores.push(core);
    const gateway = new LocalGateway({
      core,
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 5000,
      heartbeatJitterMs: 0,
      remoteDevices: {
        listDevices: async () => {
          const err = new Error("上游异常") as Error & { status?: number };
          err.status = 502;
          throw err;
        },
        revokeDevice: async () => {
          const err = new Error("设备不存在") as Error & { status?: number };
          err.status = 404;
          throw err;
        },
      },
    });
    gateways.push(gateway);
    const failing = await gateway.start();
    const listErr = await fetch(`${failing.url}/api/devices`, {
      headers: authHeaders(failing.token),
    });
    expect(listErr.status).toBe(502);
    expect(await listErr.json()).toEqual({ error: "上游异常" });
    const delErr = await fetch(`${failing.url}/api/devices/dev_missing`, {
      method: "DELETE",
      headers: authHeaders(failing.token),
    });
    expect(delErr.status).toBe(404);
    expect(await delErr.json()).toEqual({ error: "设备不存在" });
    await db.close();
  });

  it("sends heartbeat pings and closes silent clients", async () => {
    const wsCore = await startGateway(120);
    const ws = await connectAuthed(wsCore.info);
    await sayHello(ws);
    const ping = await nextMessage(ws, (m) => m.type === "ping", 2000);
    expect(ping.type).toBe("ping");
    // do not reply pong -> terminated after 3 * interval
    const closed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2500);
      ws.once("close", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(closed).toBe(true);
  });
});
