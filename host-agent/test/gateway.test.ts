import { mkdirSync, writeFileSync } from "node:fs";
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
  opts?: { staticDir?: string; sdkBundlePath?: string },
) {
  const adapter = new FakeAdapter();
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const { core, dir, db } = createCore({ registry });
  dirs.push(dir);
  cores.push(core);
  const gateway = new LocalGateway({
    core,
    port: 0,
    staticDir: opts?.staticDir ?? debugWebDir,
    sdkBundlePath: opts?.sdkBundlePath,
    heartbeatIntervalMs,
    heartbeatJitterMs: 0,
  });
  gateways.push(gateway);
  const info = await gateway.start();
  return { core, gateway, info, dir, db };
}

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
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

    const bootstrap = await fetch(`${info.url}/api/bootstrap`).then((r) => r.json());
    expect(bootstrap.host.hostId).toBe(TEST_HOST_ID);

    const resync = await fetch(`${info.url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostId: TEST_HOST_ID, afterSeq: {} }),
    }).then((r) => r.json());
    expect(resync.mode).toBe("delta");

    const html = await fetch(`${info.url}/`).then((r) => r.text());
    expect(html).toContain("Agent Console");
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
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostId: TEST_HOST_ID, afterSeq: { [sessions[0].sessionId]: 0 } }),
    }).then((r) => r.json());
    expect(resync2.mode).toBe("delta");
    expect(Array.isArray(resync2.events)).toBe(true);
  });

  it("enforces hello before other messages and protocol version", async () => {
    const { info } = await startGateway();
    const ws = await connect(info.wsUrl);
    ws.send(JSON.stringify(makeMessage("ping", { ts: Date.now() })));
    const err = await nextMessage(ws, (m) => m.type === "error");
    expect(err.payload.code).toBe("auth_expired");
    ws.close();

    const ws2 = await connect(info.wsUrl);
    ws2.send(JSON.stringify({ v: 99, type: "hello", id: "x", ts: Date.now(), payload: { role: "client" } }));
    const mismatch = await nextMessage(ws2, (m) => m.type === "error");
    expect(mismatch.payload.code).toBe("protocol_mismatch");
  });

  it("completes handshake with snapshot, streams events and handles commands over WS", async () => {
    const { info, core } = await startGateway(200);
    const ws = await connect(info.wsUrl);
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
    writeFileSync(path.join(staticDir, "sw.js"), "self.addEventListener('fetch', () => {});");
    const sdkPath = path.join(staticDir, "sdk-test.js");
    writeFileSync(sdkPath, "window.CoreSDK = {};");

    const { info } = await startGateway(5000, { staticDir, sdkBundlePath: sdkPath });

    const index = await fetch(`${info.url}/`);
    expect(await index.text()).toContain("Mobile Shell");
    expect(index.headers.get("cache-control")).toBe("no-cache");

    const sw = await fetch(`${info.url}/sw.js`);
    expect(sw.status).toBe(200);
    expect(sw.headers.get("content-type")).toContain("text/javascript");
    expect(sw.headers.get("cache-control")).toBe("no-cache");

    const sdk = await fetch(`${info.url}/sdk/core-sdk.js`);
    expect(sdk.status).toBe(200);
    expect(sdk.headers.get("cache-control")).toBe("no-cache");
    expect(await sdk.text()).toContain("CoreSDK");

    const spa = await fetch(`${info.url}/sessions/s_12345`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("Mobile Shell");

    const probes = (await fetch(`${info.url}/api/probes`).then((r) => r.json())) as {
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

  it("sends heartbeat pings and closes silent clients", async () => {
    const wsCore = await startGateway(120);
    const ws = await connect(wsCore.info.wsUrl);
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
