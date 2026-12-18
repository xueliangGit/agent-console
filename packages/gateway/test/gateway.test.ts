import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  makeMessage,
  parseMessage,
  type Approval,
  type Command,
  type Host,
  type ProtocolMessage,
  type Session,
} from "@agent-console/protocol";
import { SessionSchema } from "@agent-console/protocol";
import { hashToken } from "../src/auth.js";
import { CloudGateway } from "../src/gateway.js";
import { MemoryPersistentStore } from "../src/storage/memory.js";
import { MemoryStateStore } from "../src/storage/memory-state.js";
import { SqlitePersistentStore } from "../src/storage/sqlite.js";
import { connectWs, fetchJson, startTestGateway, testConfig, waitClose, waitFor } from "./helpers.js";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) {
    const fn = cleanup.pop()!;
    await fn();
  }
});

function trackWs(ws: WebSocket): WebSocket {
  cleanup.push(() => {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  });
  return ws;
}

function collect(ws: WebSocket) {
  const messages: ProtocolMessage[] = [];
  ws.on("message", (data) => {
    try {
      messages.push(parseMessage(data.toString()));
    } catch {
      // ignore unknown frames in tests
    }
  });
  return {
    messages,
    wait(predicate: (m: ProtocolMessage) => boolean, timeoutMs = 3000): Promise<ProtocolMessage> {
      return waitFor(() => messages.find(predicate), { timeout: timeoutMs, label: "ws message" });
    },
    count(predicate: (m: ProtocolMessage) => boolean): number {
      return messages.filter(predicate).length;
    },
  };
}

function makeSession(sessionId: string, hostId: string, over: Partial<Session> = {}): Session {
  return SessionSchema.parse({
    sessionId,
    hostId,
    agent: "fake",
    title: "demo session",
    projectPath: "/tmp/demo",
    projectId: "p_demo",
    status: "running",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    capabilities: {},
    ...over,
  });
}

function makeHostModel(hostId: string, sessions: Session[] = []): Host {
  return {
    hostId,
    name: "test-host",
    os: process.platform,
    arch: process.arch,
    agentVersion: "0.1.0",
    status: "online",
    lastSeenAt: Date.now(),
    tags: [],
    channel: "stable",
    sessions,
  };
}

const APPROVAL: Approval = {
  approvalId: "a_1",
  sessionId: "s_1",
  tool: "Bash",
  command: "rm -rf /tmp/x",
  risk: "high",
  status: "pending",
  expiresAt: Date.now() + 60_000,
  createdAt: Date.now(),
  revision: 1,
};

async function registerHost(
  addrUrl: string,
  hostId: string,
  opts?: { secret?: string; headers?: Record<string, string> },
): Promise<{ status: number; token?: string }> {
  const res = await fetchJson(`${addrUrl}/api/host/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(opts?.headers ?? {}) },
    body: JSON.stringify({
      hostId,
      name: "test-host",
      os: "linux",
      arch: "x64",
      agentVersion: "0.1.0",
      channel: "stable",
      tags: [],
      ...(opts?.secret ? { enrollSecret: opts.secret } : {}),
    }),
  });
  return { status: res.status, token: res.body?.hostToken };
}

async function putPairingCode(
  addrUrl: string,
  hostToken: string,
  code: string,
  expiresAt = Date.now() + 60_000,
): Promise<{ status: number; body: any }> {
  return fetchJson(`${addrUrl}/api/host/pairing-code`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
    body: JSON.stringify({ code, expiresAt }),
  });
}

async function pairClient(addrUrl: string, code: string, bearer?: string) {
  return fetchJson(`${addrUrl}/api/pair`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ code, clientName: "test-phone" }),
  });
}

async function addHostWithPair(
  addrUrl: string,
  hostId: string,
  code: string,
): Promise<{ hostToken: string; clientToken: string; clientId: string }> {
  const reg = await registerHost(addrUrl, hostId);
  expect(reg.status).toBe(200);
  const put = await putPairingCode(addrUrl, reg.token!, code);
  expect(put.status).toBe(200);
  const pair = await pairClient(addrUrl, code);
  expect(pair.status).toBe(200);
  return { hostToken: reg.token!, clientToken: pair.body.token, clientId: pair.body.clientId };
}

describe("gateway HTTP API", () => {
  it("serves health, static assets, SDK bundle and rejects path traversal", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gw-static-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, "index.html"), "<html>mobile console</html>");
    writeFileSync(path.join(dir, "app.js"), "console.log('app')");
    writeFileSync(path.join(dir, "sw.js"), 'const VERSION = "__AC_SW_VERSION__";');
    const sdkFile = path.join(dir, "core-sdk.js");
    writeFileSync(sdkFile, "window.CoreSDK = {};");

    const { gateway, addr } = await startTestGateway({ config: { staticDir: dir, sdkBundlePath: sdkFile } });
    cleanup.push(() => gateway.stop());

    const health = await fetchJson(`${addr.url}/healthz`);
    expect(health.status).toBe(200);
    expect(health.body.ok).toBe(true);
    expect(health.body.protocolVersion).toBe(PROTOCOL_VERSION);

    const home = await fetch(`${addr.url}/`);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("mobile console");
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");

    const spa = await fetch(`${addr.url}/some/deep/link`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("mobile console");

    const js = await fetch(`${addr.url}/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(js.headers.get("cache-control")).toBe("no-cache");

    const sw1 = await fetch(`${addr.url}/sw.js`);
    const sw1Body = await sw1.text();
    expect(sw1.status).toBe(200);
    expect(sw1.headers.get("cache-control")).toBe("no-cache");
    expect(sw1Body).not.toContain("__AC_SW_VERSION__");
    writeFileSync(path.join(dir, "app.js"), "console.log('app v2')");
    const sw2Body = await fetch(`${addr.url}/sw.js`).then((r) => r.text());
    expect(sw2Body).not.toBe(sw1Body);

    const sdk = await fetch(`${addr.url}/sdk/core-sdk.js`);
    expect(sdk.status).toBe(200);
    expect(await sdk.text()).toContain("CoreSDK");

    const traversal = await fetch(`${addr.url}/..%2f..%2fpackage.json`);
    expect(traversal.status).toBe(403);

    const options = await fetch(`${addr.url}/api/me`, { method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBe("*");

    const unknown = await fetchJson(`${addr.url}/api/nope`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("invalid_command");
  });

  it("returns 404 for missing SDK bundle with a helpful message", async () => {
    const { gateway, addr } = await startTestGateway({
      config: { sdkBundlePath: "/nonexistent/core-sdk.js" },
    });
    cleanup.push(() => gateway.stop());
    const res = await fetch(`${addr.url}/sdk/core-sdk.js`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("core-sdk");
  });

  it("registers hosts behind enroll secret and rotates credentials", async () => {
    const { gateway, addr, persistent } = await startTestGateway({
      config: { enrollSecret: "top-secret" },
    });
    cleanup.push(() => gateway.stop());

    const noSecret = await registerHost(addr.url, "h_1");
    expect(noSecret.status).toBe(401);
    const wrong = await registerHost(addr.url, "h_1", { secret: "nope" });
    expect(wrong.status).toBe(401);
    const byHeader = await registerHost(addr.url, "h_1", { headers: { "x-enroll-secret": "top-secret" } });
    expect(byHeader.status).toBe(200);
    expect(byHeader.token).toMatch(/^ac_host_/);
    const byBody = await registerHost(addr.url, "h_1", { secret: "top-secret" });
    expect(byBody.status).toBe(200);
    expect(byBody.token).not.toBe(byHeader.token);

    // old token invalid after rotation
    const oldPut = await putPairingCode(addr.url, byHeader.token!, "111111");
    expect(oldPut.status).toBe(401);
    const newPut = await putPairingCode(addr.url, byBody.token!, "111111");
    expect(newPut.status).toBe(200);

    const persisted = await persistent.getHost("h_1");
    expect(persisted?.status).toBe("offline");
    expect(persisted?.tokenHash).toBe(hashToken(byBody.token!));
    const audits = await persistent.listAudit();
    expect(audits.some((a) => a.action === "host_register" && a.outcome === "denied")).toBe(true);
    expect(audits.some((a) => a.action === "host_register" && a.outcome === "ok")).toBe(true);

    const invalidBody = await fetchJson(`${addr.url}/api/host/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-enroll-secret": "top-secret" },
      body: JSON.stringify({ hostId: "" }),
    });
    expect(invalidBody.status).toBe(400);
  });

  it("validates pairing code uploads, ttl clamping, conflicts and revocation", async () => {
    const { gateway, addr, persistent } = await startTestGateway({
      config: { enrollSecret: "s3cret", pairingTtlMs: 60_000 },
    });
    cleanup.push(() => gateway.stop());
    const reg1 = await registerHost(addr.url, "h_1", { secret: "s3cret" });
    const reg2 = await registerHost(addr.url, "h_2", { secret: "s3cret" });

    const noAuth = await fetchJson(`${addr.url}/api/host/pairing-code`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "123456", expiresAt: Date.now() + 1000 }),
    });
    expect(noAuth.status).toBe(401);
    const badCode = await putPairingCode(addr.url, reg1.token!, "12ab56");
    expect(badCode.status).toBe(400);
    const expired = await putPairingCode(addr.url, reg1.token!, "123456", Date.now() - 1);
    expect(expired.status).toBe(400);
    expect(expired.body.error.code).toBe("auth_expired");

    const now = Date.now();
    const farFuture = await putPairingCode(addr.url, reg1.token!, "123456", now + 10 * 60_000);
    expect(farFuture.status).toBe(200);
    expect(farFuture.body.expiresAt).toBeLessThanOrEqual(now + 60_000 + 50);

    const conflict = await putPairingCode(addr.url, reg2.token!, "123456");
    expect(conflict.status).toBe(409);
    const other = await putPairingCode(addr.url, reg2.token!, "654321");
    expect(other.status).toBe(200);

    const hostRecord = await persistent.getHost("h_1");
    await persistent.saveHost({ ...hostRecord!, revokedAt: Date.now() });
    const revokedPut = await putPairingCode(addr.url, reg1.token!, "777777");
    expect(revokedPut.status).toBe(403);
    expect(revokedPut.body.error.code).toBe("host_revoked");
  });

  it("exchanges one-time pairing codes for client tokens, merges hosts and enforces rate limit", async () => {
    const { gateway, addr, persistent } = await startTestGateway({
      config: { pairingRateMax: 5, pairingRateWindowMs: 60_000 },
    });
    cleanup.push(() => gateway.stop());

    const reg1 = await registerHost(addr.url, "h_1");
    const reg2 = await registerHost(addr.url, "h_2");
    await putPairingCode(addr.url, reg1.token!, "111111");
    await putPairingCode(addr.url, reg2.token!, "222222");

    const bad = await pairClient(addr.url, "999999");
    expect(bad.status).toBe(401);
    const malformed = await pairClient(addr.url, "abc");
    expect(malformed.status).toBe(400);

    const first = await fetchJson(`${addr.url}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "111111", clientId: "cli_fixed", clientName: "phone" }),
    });
    expect(first.status).toBe(200);
    expect(first.body.token).toMatch(/^ac_cli_/);
    expect(first.body.clientId).toBe("cli_fixed");
    expect(first.body.hostIds).toEqual(["h_1"]);
    expect(first.body.expiresAt).toBeGreaterThan(Date.now());
    expect(first.body.deviceId).toMatch(/^dev_/);
    expect(first.body.device.deviceId).toBe(first.body.deviceId);
    expect(first.body.device.clientName).toBe("phone");
    expect(first.body.host.hostId).toBe("h_1");

    const reuse = await pairClient(addr.url, "111111");
    expect(reuse.status).toBe(401);

    const second = await pairClient(addr.url, "222222", first.body.token);
    expect(second.status).toBe(200);
    expect(second.body.clientId).toBe("cli_fixed");
    expect(second.body.hostIds).toEqual(["h_1", "h_2"]);
    expect(second.body.token).not.toBe(first.body.token);
    expect(second.body.deviceId).toBe(first.body.deviceId);
    expect((await persistent.listDevices()).length).toBe(1);

    // old token rotated out after merging
    const oldMe = await fetchJson(`${addr.url}/api/me`, {
      headers: { authorization: `Bearer ${first.body.token}` },
    });
    expect(oldMe.status).toBe(401);
    const me = await fetchJson(`${addr.url}/api/me`, {
      headers: { authorization: `Bearer ${second.body.token}` },
    });
    expect(me.status).toBe(200);
    expect(me.body.clientId).toBe("cli_fixed");
    expect(me.body.hostIds).toEqual(["h_1", "h_2"]);
    expect(me.body.hosts).toHaveLength(2);

    const hosts = await fetchJson(`${addr.url}/api/hosts`, {
      headers: { authorization: `Bearer ${second.body.token}` },
    });
    expect(hosts.status).toBe(200);
    expect(hosts.body.hosts).toHaveLength(2);

    const bootstrap = await fetchJson(`${addr.url}/api/bootstrap`, {
      headers: { authorization: `Bearer ${second.body.token}` },
    });
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.body.hosts).toHaveLength(2);

    // fourth attempt in the window hits the rate limit
    const limited = await pairClient(addr.url, "111111");
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("rate_limited");
    const audits = await persistent.listAudit();
    expect(audits.some((a) => a.action === "pair" && a.outcome === "rate_limited")).toBe(true);
    expect(audits.some((a) => a.action === "pair" && a.outcome === "ok")).toBe(true);
  });

  it("expires client tokens and supports explicit revocation", async () => {
    const { gateway, addr } = await startTestGateway({ config: { clientTokenTtlMs: 120 } });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_1");
    await putPairingCode(addr.url, reg.token!, "333333");
    const pair = await pairClient(addr.url, "333333");
    expect(pair.status).toBe(200);
    const token = pair.body.token as string;
    expect((await fetchJson(`${addr.url}/api/me`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 180));
    const expired = await fetchJson(`${addr.url}/api/me`, { headers: { authorization: `Bearer ${token}` } });
    expect(expired.status).toBe(401);

    await putPairingCode(addr.url, reg.token!, "333334");
    const pair2 = await pairClient(addr.url, "333334");
    const token2 = pair2.body.token as string;
    const ws = trackWs(await connectWs(addr.wsUrl));
    const c = collect(ws);
    ws.send(JSON.stringify(makeMessage("hello", { role: "client", token: token2 })));
    await c.wait((m) => m.type === "hello.ok");
    const revoke = await fetchJson(`${addr.url}/api/auth/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${token2}` },
    });
    expect(revoke.status).toBe(200);
    const err = await c.wait((m) => m.type === "error");
    expect(err.type === "error" && err.payload.code).toBe("auth_expired");
    const closed = await waitClose(ws);
    expect(closed.code).toBe(4003);
    const after = await fetchJson(`${addr.url}/api/me`, { headers: { authorization: `Bearer ${token2}` } });
    expect(after.status).toBe(401);
  });

  it("rejects unauthenticated API calls", async () => {
    const { gateway, addr } = await startTestGateway();
    cleanup.push(() => gateway.stop());
    expect((await fetchJson(`${addr.url}/api/me`)).status).toBe(401);
    expect((await fetchJson(`${addr.url}/api/bootstrap`)).status).toBe(401);
    expect((await fetchJson(`${addr.url}/api/hosts`)).status).toBe(401);
    expect(
      (
        await fetchJson(`${addr.url}/api/resync`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hostId: "*", afterSeq: {} }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetchJson(`${addr.url}/api/auth/revoke`, {
          method: "POST",
        })
      ).status,
    ).toBe(401);
  });

  it("returns 404 bootstrap for tokens without registered hosts and enforces host scope", async () => {
    const { gateway, addr, state } = await startTestGateway({ config: { pairingRateMax: 100 } });
    cleanup.push(() => gateway.stop());
    const token = "ac_cli_missing_host";
    await state.saveClientToken(
      hashToken(token),
      {
        clientId: "cli_missing",
        hostIds: ["h_missing"],
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
      60_000,
    );
    const bootstrap = await fetchJson(`${addr.url}/api/bootstrap`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(bootstrap.status).toBe(404);
    expect(bootstrap.body.error.code).toBe("host_offline");

    const reg = await registerHost(addr.url, "h_1");
    await putPairingCode(addr.url, reg.token!, "444444");
    const pair = await pairClient(addr.url, "444444");
    const resync = await fetchJson(`${addr.url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${pair.body.token}` },
      body: JSON.stringify({ hostId: "h_other", afterSeq: {} }),
    });
    expect(resync.status).toBe(403);
  });
});

describe("gateway WS protocol", () => {
  it("requires hello first, enforces hello timeout and validates tokens", async () => {
    const { gateway, addr } = await startTestGateway({ config: { helloTimeoutMs: 80 } });
    cleanup.push(() => gateway.stop());

    const silent = trackWs(await connectWs(addr.wsUrl));
    const silentClose = waitClose(silent);
    const silentClosed = await silentClose;
    expect(silentClosed.code).toBe(4001);

    const early = trackWs(await connectWs(addr.wsUrl));
    const earlyC = collect(early);
    early.send(JSON.stringify(makeMessage("ping", { ts: 1 })));
    const earlyErr = await earlyC.wait((m) => m.type === "error");
    expect(earlyErr.type === "error" && earlyErr.payload.code).toBe("auth_expired");

    const mismatch = trackWs(await connectWs(addr.wsUrl));
    const mismatchC = collect(mismatch);
    mismatch.send(JSON.stringify({ v: 99, type: "hello", id: "x", ts: Date.now(), payload: { role: "client" } }));
    const mmErr = await mismatchC.wait((m) => m.type === "error");
    expect(mmErr.type === "error" && mmErr.payload.code).toBe("protocol_mismatch");

    const badHost = trackWs(await connectWs(addr.wsUrl));
    const badHostC = collect(badHost);
    badHost.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: "ac_host_nope" })));
    const bhErr = await badHostC.wait((m) => m.type === "error");
    expect(bhErr.type === "error" && bhErr.payload.code).toBe("auth_expired");
    expect((await waitClose(badHost)).code).toBe(4003);

    const badClient = trackWs(await connectWs(addr.wsUrl));
    const badClientC = collect(badClient);
    badClient.send(JSON.stringify(makeMessage("hello", { role: "client", token: "ac_cli_nope" })));
    const bcErr = await badClientC.wait((m) => m.type === "error");
    expect(bcErr.type === "error" && bcErr.payload.code).toBe("auth_expired");
    expect((await waitClose(badClient)).code).toBe(4003);
  });

  it("supports host connect, snapshot/event broadcast, dedupe and client resync", async () => {
    const { gateway, addr, state, persistent } = await startTestGateway({
      config: { eventRingMax: 2 },
    });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_1");
    await putPairingCode(addr.url, reg.token!, "555555");
    const pair = await pairClient(addr.url, "555555");
    const clientToken = pair.body.token as string;

    const hostWs = trackWs(await connectWs(addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(
      JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: reg.token!, name: "test-host" })),
    );
    const hostHello = await hostC.wait((m) => m.type === "hello.ok");
    expect(hostHello.type).toBe("hello.ok");
    expect(await persistent.findHostByTokenHash(hashToken(reg.token!))).toBeTruthy();

    const clientWs = trackWs(await connectWs(addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: clientToken })));
    const clientHello = await clientC.wait((m) => m.type === "hello.ok");
    expect(clientHello.type).toBe("hello.ok");
    if (clientHello.type === "hello.ok") {
      expect(clientHello.payload.snapshot?.host.hostId).toBe("h_1");
      expect(clientHello.payload.snapshot?.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(clientHello.payload.device?.deviceId).toBe(pair.body.deviceId);
      expect(clientHello.payload.device?.online).toBe(true);
      expect(clientHello.payload.device?.clientName).toBe("test-phone");
    }

    const session = makeSession("s_1", "h_1", { lastSeq: 4 });
    const hostModel = makeHostModel("h_1", [session]);
    hostWs.send(JSON.stringify(makeMessage("snapshot", { host: hostModel, approvals: [APPROVAL] })));
    const snapMsg = await clientC.wait((m) => m.type === "snapshot");
    expect(snapMsg.type === "snapshot" && snapMsg.payload.host.hostId).toBe("h_1");
    expect(snapMsg.type === "snapshot" && snapMsg.payload.approvals[0].approvalId).toBe("a_1");
    expect((await state.getHostSnapshot("h_1"))?.status).toBe("online");
    expect(await state.getHostApprovals("h_1")).toHaveLength(1);
    expect((await state.getSessionSnapshot("s_1"))?.sessionId).toBe("s_1");

    const invalidSnap = makeMessage("snapshot", { host: makeHostModel("h_other"), approvals: [] });
    hostWs.send(JSON.stringify(invalidSnap));
    const snapErr = await hostC.wait((m) => m.type === "error");
    expect(snapErr.type === "error" && snapErr.payload.code).toBe("invalid_command");

    const events = [1, 2].map((seq) => ({
      seq,
      sessionId: "s_1",
      ts: Date.now(),
      type: "message.delta" as const,
      payload: { messageId: "m1", delta: `d${seq}` },
    }));
    hostWs.send(JSON.stringify(makeMessage("event", { events })));
    const hostAck1 = await hostC.wait(
      (m) => m.type === "ack" && (m.payload.result as { accepted?: number } | undefined)?.accepted === 2,
    );
    expect(hostAck1.type === "ack" && hostAck1.payload.ok).toBe(true);
    const evMsg = await clientC.wait((m) => m.type === "event");
    expect(evMsg.type === "event" && evMsg.payload.events.map((e) => e.seq)).toEqual([1, 2]);

    // duplicate seq is deduped and not rebroadcast
    hostWs.send(
      JSON.stringify(
        makeMessage("event", {
          events: [
            { seq: 2, sessionId: "s_1", ts: Date.now(), type: "message.delta", payload: { messageId: "m1", delta: "dup" } },
          ],
        }),
      ),
    );
    const hostAck2 = await hostC.wait(
      (m) => m.type === "ack" && (m.payload.result as { accepted?: number } | undefined)?.accepted === 0,
    );
    expect(hostAck2.type === "ack" && (hostAck2.payload.result as any).deduped).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(clientC.count((m) => m.type === "event")).toBe(1);

    // a sequence gap is rejected with details instead of being treated as a duplicate
    hostWs.send(
      JSON.stringify(
        makeMessage("event", {
          events: [
            { seq: 6, sessionId: "s_1", ts: Date.now(), type: "message.delta", payload: { messageId: "m1", delta: "gap" } },
          ],
        }),
      ),
    );
    const gapAck = await hostC.wait(
      (m) => m.type === "ack" && m.payload.ok === false && m.payload.error?.code === "seq_gap",
    );
    expect(gapAck.type === "ack" && gapAck.payload.ok).toBe(false);
    expect(gapAck.type === "ack" ? gapAck.payload.result : undefined).toMatchObject({
      accepted: 0,
      deduped: 0,
      gaps: [{ sessionId: "s_1", expectedSeq: 3, gotSeq: 6, lastSeq: 2 }],
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(clientC.count((m) => m.type === "event")).toBe(1);
    expect((await state.getEventsAfter("s_1", 0)).lastSeq).toBe(2);

    // advance ring to 4 events total with ring max 2
    hostWs.send(
      JSON.stringify(
        makeMessage("event", {
          events: [3, 4].map((seq) => ({
            seq,
            sessionId: "s_1",
            ts: Date.now(),
            type: "message.delta" as const,
            payload: { messageId: "m1", delta: `d${seq}` },
          })),
        }),
      ),
    );
    await hostC.wait(
      (m) => m.type === "ack" && (m.payload.result as { accepted?: number } | undefined)?.accepted === 2,
    );

    // bootstrap includes lastSeq and approvals
    const boot = await fetchJson(`${addr.url}/api/bootstrap`, {
      headers: { authorization: `Bearer ${clientToken}` },
    });
    expect(boot.body.lastSeq.s_1).toBe(4);
    expect(boot.body.approvals.map((a: Approval) => a.approvalId)).toContain("a_1");
    expect(boot.body.host.sessions[0].status).toBe("running");

    // delta when afterSeq=2 (ring earliest is 3)
    const delta = await fetchJson(`${addr.url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${clientToken}` },
      body: JSON.stringify({ hostId: "*", afterSeq: { s_1: 2 } }),
    });
    expect(delta.status).toBe(200);
    expect(delta.body.mode).toBe("delta");
    expect(delta.body.events.map((e: any) => e.seq)).toEqual([3, 4]);

    // ring gap -> needSnapshot
    const gap = await fetchJson(`${addr.url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${clientToken}` },
      body: JSON.stringify({ hostId: "h_1", afterSeq: { s_1: 0 } }),
    });
    expect(gap.body.mode).toBe("needSnapshot");
    expect(gap.body.omittedCount).toBe(2);
    expect(gap.body.sessions[0].sessionId).toBe("s_1");

    // client ahead of server -> needSnapshot
    const ahead = await fetchJson(`${addr.url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${clientToken}` },
      body: JSON.stringify({ hostId: "h_1", afterSeq: { s_1: 99 } }),
    });
    expect(ahead.body.mode).toBe("needSnapshot");

    // invalid client message types rejected
    clientWs.send(JSON.stringify(makeMessage("event", { events: [events[0]] })));
    const clientErr = await clientC.wait((m) => m.type === "error");
    expect(clientErr.type === "error" && clientErr.payload.code).toBe("invalid_command");
  });

  it("replaces duplicate host connections and broadcasts offline status", async () => {
    const { gateway, addr, persistent } = await startTestGateway({
      config: { offlineSweepMs: 30, hostOnlineTtlMs: 150 },
    });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_1");
    await putPairingCode(addr.url, reg.token!, "666666");
    const pair = await pairClient(addr.url, "666666");
    const clientToken = pair.body.token as string;
    await putPairingCode(addr.url, reg.token!, "666667");
    const pair2 = await pairClient(addr.url, "666667", clientToken);
    const token2 = pair2.body.token as string;

    const host1 = trackWs(await connectWs(addr.wsUrl));
    const c1 = collect(host1);
    host1.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: reg.token! })));
    await c1.wait((m) => m.type === "hello.ok");

    const clientWs = trackWs(await connectWs(addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: token2 })));
    await clientC.wait((m) => m.type === "hello.ok");

    const host2 = trackWs(await connectWs(addr.wsUrl));
    const c2 = collect(host2);
    const close1 = waitClose(host1);
    host2.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: reg.token! })));
    await c2.wait((m) => m.type === "hello.ok");
    const closed = await close1;
    expect(closed.code).toBe(4004);

    host2.terminate();
    const offlineEvt = await clientC.wait(
      (m) => m.type === "event" && m.payload.events.some((e) => e.type === "host.status" && (e.payload as any).status === "offline"),
      3000,
    );
    expect(offlineEvt.type).toBe("event");
    if (offlineEvt.type === "event") {
      const ev = offlineEvt.payload.events[0];
      expect(ev.sessionId).toBe("host:h_1");
      expect((ev.payload as any).hostId).toBe("h_1");
    }
    await waitFor(async () => (await persistent.getHost("h_1"))?.status === "offline");
    expect((await gateway.state.isHostOnline("h_1"))).toBe(false);
  });

  it("forwards client commands to host with ack routing, permission, duplicate and offline checks", async () => {
    const { gateway, addr, persistent, state } = await startTestGateway({
      config: { commandRateMax: 50, enrollSecret: "sec" },
    });
    cleanup.push(() => gateway.stop());
    const reg1 = await registerHost(addr.url, "h_1", { secret: "sec" });
    const reg2 = await registerHost(addr.url, "h_2", { secret: "sec" });
    await putPairingCode(addr.url, reg1.token!, "777771");
    const pair = await pairClient(addr.url, "777771");
    const clientToken = pair.body.token as string;

    const hostWs = trackWs(await connectWs(addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: reg1.token! })));
    await hostC.wait((m) => m.type === "hello.ok");

    const clientWs = trackWs(await connectWs(addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: clientToken })));
    await clientC.wait((m) => m.type === "hello.ok");

    // unauthorized host in token
    const forbidden: Command = {
      cmdId: "cmd_forbidden",
      idempotencyKey: "idem_f",
      hostId: "h_2",
      sessionId: null,
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/x" },
      issuedBy: "u1",
      issuedAt: Date.now(),
    };
    const forbiddenEnv = makeMessage("command", forbidden);
    clientWs.send(JSON.stringify(forbiddenEnv));
    const forbiddenAck = await clientC.wait((m) => m.type === "ack" && m.payload.refId === forbiddenEnv.id);
    expect(forbiddenAck.type === "ack" && forbiddenAck.payload.ok).toBe(false);
    expect(forbiddenAck.type === "ack" && forbiddenAck.payload.error?.code).toBe("auth_expired");

    // accepted command round trip
    const cmd: Command = {
      cmdId: "cmd_ok",
      idempotencyKey: "idem_ok",
      hostId: "h_1",
      sessionId: null,
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/x" },
      issuedBy: "u1",
      issuedAt: Date.now(),
    };
    const env = makeMessage("command", cmd);
    clientWs.send(JSON.stringify(env));
    const forwarded = await hostC.wait((m) => m.type === "command" && m.payload.cmdId === "cmd_ok");
    expect(forwarded.type).toBe("command");

    // duplicate cmdId while pending is rejected
    const dupEnv = makeMessage("command", { ...cmd, idempotencyKey: "idem_dup" });
    clientWs.send(JSON.stringify(dupEnv));
    const dupAck = await clientC.wait((m) => m.type === "ack" && m.payload.refId === dupEnv.id);
    expect(dupAck.type === "ack" && dupAck.payload.ok).toBe(false);
    expect(dupAck.type === "ack" && dupAck.payload.error?.code).toBe("duplicate_command");

    hostWs.send(
      JSON.stringify(
        makeMessage("ack", {
          refId: forwarded.id,
          ok: true,
          command: {
            cmdId: "cmd_ok",
            idempotencyKey: "idem_ok",
            status: "accepted",
            result: { sessionId: "s_new" },
          },
        }),
      ),
    );
    const okAck = await clientC.wait((m) => m.type === "ack" && m.payload.refId === env.id);
    expect(okAck.type === "ack" && okAck.payload.ok).toBe(true);
    expect(okAck.type === "ack" && okAck.payload.command?.result).toEqual({ sessionId: "s_new" });

    // host goes offline before ack -> pending commands rejected
    const cmd2: Command = { ...cmd, cmdId: "cmd_pending", idempotencyKey: "idem_pending" };
    const env2 = makeMessage("command", cmd2);
    clientWs.send(JSON.stringify(env2));
    await hostC.wait((m) => m.type === "command" && m.payload.cmdId === "cmd_pending");
    hostWs.terminate();
    const offlineAck = await clientC.wait((m) => m.type === "ack" && m.payload.refId === env2.id);
    expect(offlineAck.type === "ack" && offlineAck.payload.ok).toBe(false);
    expect(offlineAck.type === "ack" && offlineAck.payload.error?.code).toBe("host_offline");

    // new command now that host is offline
    const offlineCmd: Command = { ...cmd, cmdId: "cmd_offline", idempotencyKey: "idem_offline" };
    const offlineEnv = makeMessage("command", offlineCmd);
    clientWs.send(JSON.stringify(offlineEnv));
    const offlineAck2 = await clientC.wait((m) => m.type === "ack" && m.payload.refId === offlineEnv.id);
    expect(offlineAck2.type === "ack" && offlineAck2.payload.error?.code).toBe("host_offline");

    const audits = await persistent.listAudit();
    expect(audits.some((a) => a.action === "new_session" && a.outcome === "forwarded")).toBe(true);
    expect(audits.some((a) => a.action === "new_session" && a.outcome === "host_offline")).toBe(true);

    // device revoked mid-connection -> error + close on next command
    const pairedDevice = await persistent.findDeviceByTokenHash(hashToken(clientToken));
    expect(pairedDevice?.deviceId).toMatch(/^dev_/);
    await persistent.revokeDevice(pairedDevice!.deviceId, Date.now());
    const staleEnv = makeMessage("command", { ...cmd, cmdId: "cmd_stale", idempotencyKey: "idem_stale" });
    clientWs.send(JSON.stringify(staleEnv));
    const staleErr = await clientC.wait((m) => m.type === "error");
    expect(staleErr.type === "error" && staleErr.payload.code).toBe("auth_expired");
    expect(staleErr.type === "error" && staleErr.payload.message).toContain("此设备已被移除");
    expect((await waitClose(clientWs)).code).toBe(4003);
    expect(reg2.token).toMatch(/^ac_host_/);
  });

  it("enforces command rate limit", async () => {
    const { gateway, addr } = await startTestGateway({ config: { commandRateMax: 1 } });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_1");
    await putPairingCode(addr.url, reg.token!, "888888");
    const pair = await pairClient(addr.url, "888888");
    const clientToken = pair.body.token as string;
    const hostWs = trackWs(await connectWs(addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: reg.token! })));
    await hostC.wait((m) => m.type === "hello.ok");
    const clientWs = trackWs(await connectWs(addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: clientToken })));
    await clientC.wait((m) => m.type === "hello.ok");

    const base: Command = {
      cmdId: "c1",
      idempotencyKey: "k1",
      hostId: "h_1",
      sessionId: null,
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/x" },
      issuedBy: "u1",
      issuedAt: Date.now(),
    };
    const env1 = makeMessage("command", base);
    clientWs.send(JSON.stringify(env1));
    await hostC.wait((m) => m.type === "command" && m.payload.cmdId === "c1");
    hostWs.send(
      JSON.stringify(
        makeMessage("ack", {
          refId: "x",
          ok: true,
          command: { cmdId: "c1", idempotencyKey: "k1", status: "accepted" },
        }),
      ),
    );
    await clientC.wait((m) => m.type === "ack" && m.payload.refId === env1.id);

    const env2 = makeMessage("command", { ...base, cmdId: "c2", idempotencyKey: "k2" });
    clientWs.send(JSON.stringify(env2));
    const limited = await clientC.wait((m) => m.type === "ack" && m.payload.refId === env2.id);
    expect(limited.type === "ack" && limited.payload.ok).toBe(false);
    expect(limited.type === "ack" && limited.payload.error?.code).toBe("rate_limited");
  });

  it("rejects revoked hosts and handles malformed host payloads", async () => {
    const { gateway, addr, persistent } = await startTestGateway();
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_1");
    const stored = await persistent.getHost("h_1");
    await persistent.saveHost({ ...stored!, revokedAt: Date.now() });

    const hostWs = trackWs(await connectWs(addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: reg.token! })));
    const err = await hostC.wait((m) => m.type === "error");
    expect(err.type === "error" && err.payload.code).toBe("host_revoked");
    expect((await waitClose(hostWs)).code).toBe(4003);

    const invalid = trackWs(await connectWs(addr.wsUrl));
    const invalidC = collect(invalid);
    invalid.send("not json at all");
    const invalidErr = await invalidC.wait((m) => m.type === "error");
    expect(invalidErr.type === "error" && invalidErr.payload.code).toBe("invalid_command");
  });

  it("stores host localSessions, broadcasts them and includes them in bootstrap and relay", async () => {
    const state = new MemoryStateStore();
    const persistent = new MemoryPersistentStore();
    const a = await startTestGateway({ state, persistent });
    const b = await startTestGateway({ state, persistent });
    cleanup.push(() => b.gateway.stop());
    cleanup.push(() => a.gateway.stop());

    const reg = await registerHost(a.addr.url, "h_local");
    await putPairingCode(a.addr.url, reg.token!, "777777");
    const pair = await pairClient(a.addr.url, "777777");
    expect(pair.status).toBe(200);
    const token = pair.body.token as string;

    const hostWs = trackWs(await connectWs(a.addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(
      JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_local", token: reg.token! })),
    );
    await hostC.wait((m) => m.type === "hello.ok");

    const clientWs = trackWs(await connectWs(b.addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token })));
    await clientC.wait((m) => m.type === "hello.ok");

    const localReport = {
      generatedAt: 1234,
      sessions: [
        {
          id: "claude:ls1",
          cli: "claude",
          cliDisplayName: "Claude Code",
          sessionId: "ls1",
          title: "Local waiting",
          projectPath: "/tmp/ls",
          status: "waiting_approval",
          statusSource: "file-mtime",
          evidence: ["session-jsonl"],
          approvalKnown: true,
          needsApproval: true,
          stale: false,
          updatedAt: 1200,
          lastActivityAt: 1200,
          resumable: true,
          pendingApprovals: [
            {
              approvalId: "a_ls",
              sessionId: "s_local",
              tool: "Bash",
              command: "ls",
              risk: "low",
              status: "pending",
              revision: 1,
              expiresAt: 9999999999,
              createdAt: 1200,
            },
          ],
        },
      ],
      errors: [],
      counts: { claude: 1, total: 1 },
      statusCounts: {
        total: 1,
        running: 0,
        waiting_approval: 1,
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

    hostWs.send(
      JSON.stringify(
        makeMessage("snapshot", {
          host: makeHostModel("h_local", []),
          approvals: [],
          localSessions: localReport,
        }),
      ),
    );
    const snap = await clientC.wait(
      (m) =>
        m.type === "snapshot" &&
        m.payload.localSessions?.sessions?.some((item) => item.id === "claude:ls1") === true,
    );
    expect(snap.type === "snapshot" && snap.payload.localSessions?.generatedAt).toBe(1234);
    expect(
      snap.type === "snapshot" &&
        snap.payload.localSessions?.sessions?.[0]?.pendingApprovals?.[0]?.approvalId,
    ).toBe("a_ls");
    expect(await state.getHostLocalSessions("h_local")).toMatchObject({
      generatedAt: 1234,
      total: 1,
    });

    const client2Ws = trackWs(await connectWs(b.addr.wsUrl));
    const client2C = collect(client2Ws);
    client2Ws.send(JSON.stringify(makeMessage("hello", { role: "client", token })));
    const hello2 = await client2C.wait((m) => m.type === "hello.ok");
    expect(hello2.type).toBe("hello.ok");
    const bootstrapLocal =
      hello2.type === "hello.ok" ? hello2.payload.snapshot?.localSessions : undefined;
    expect(bootstrapLocal).toHaveLength(1);
    expect(bootstrapLocal?.[0]).toMatchObject({
      hostId: "h_local",
      generatedAt: 1234,
      total: 1,
    });
    expect(bootstrapLocal?.[0]?.sessions?.[0]?.id).toBe("claude:ls1");
  });

  it("relays commands, events and snapshots across gateway instances sharing state", async () => {
    const state = new MemoryStateStore();
    const persistent = new MemoryPersistentStore();
    const a = await startTestGateway({ state, persistent });
    const b = await startTestGateway({ state, persistent });
    cleanup.push(() => b.gateway.stop());
    cleanup.push(() => a.gateway.stop());

    const reg = await registerHost(a.addr.url, "h_1");
    await putPairingCode(a.addr.url, reg.token!, "909090");
    // pairing consumed on the other instance through shared state
    const pair = await pairClient(b.addr.url, "909090");
    expect(pair.status).toBe(200);
    const token = pair.body.token as string;

    const hostWs = trackWs(await connectWs(a.addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_1", token: reg.token! })));
    await hostC.wait((m) => m.type === "hello.ok");

    const clientWs = trackWs(await connectWs(b.addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token })));
    const hello = await clientC.wait((m) => m.type === "hello.ok");
    expect(hello.type === "hello.ok" && hello.payload.snapshot?.host.hostId).toBe("h_1");

    const session = makeSession("s_relay", "h_1", { lastSeq: 1 });
    hostWs.send(
      JSON.stringify(makeMessage("snapshot", { host: makeHostModel("h_1", [session]), approvals: [] })),
    );
    const snap = await clientC.wait((m) => m.type === "snapshot");
    expect(snap.type === "snapshot" && snap.payload.host.sessions[0].sessionId).toBe("s_relay");

    const cmd: Command = {
      cmdId: "cmd_relay",
      idempotencyKey: "idem_relay",
      hostId: "h_1",
      sessionId: null,
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/relay" },
      issuedBy: "u1",
      issuedAt: Date.now(),
    };
    const env = makeMessage("command", cmd);
    clientWs.send(JSON.stringify(env));
    const forwarded = await hostC.wait((m) => m.type === "command" && m.payload.cmdId === "cmd_relay");
    hostWs.send(
      JSON.stringify(
        makeMessage("ack", {
          refId: forwarded.id,
          ok: true,
          command: { cmdId: "cmd_relay", idempotencyKey: "idem_relay", status: "accepted" },
        }),
      ),
    );
    const ack = await clientC.wait((m) => m.type === "ack" && m.payload.refId === env.id);
    expect(ack.type === "ack" && ack.payload.ok).toBe(true);

    hostWs.send(
      JSON.stringify(
        makeMessage("event", {
          events: [
            {
              seq: 1,
              sessionId: "s_relay",
              ts: Date.now(),
              type: "message.delta",
              payload: { messageId: "m1", delta: "cross-instance" },
            },
          ],
        }),
      ),
    );
    const ev = await clientC.wait((m) => m.type === "event");
    expect(ev.type === "event" && ev.payload.events[0].payload).toEqual({
      messageId: "m1",
      delta: "cross-instance",
    });

    hostWs.terminate();
    const offline = await clientC.wait(
      (m) => m.type === "event" && m.payload.events.some((e) => e.type === "host.status" && (e.payload as any).status === "offline"),
    );
    expect(offline.type).toBe("event");
  });

  it("sends heartbeat pings and terminates silent connections", async () => {
    const { gateway, addr } = await startTestGateway({
      config: { heartbeatIntervalMs: 80, heartbeatJitterMs: 0 },
    });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_hb");
    await putPairingCode(addr.url, reg.token!, "121212");
    const pair = await pairClient(addr.url, "121212");
    const ws = trackWs(await connectWs(addr.wsUrl));
    const c = collect(ws);
    ws.send(JSON.stringify(makeMessage("hello", { role: "client", token: pair.body.token })));
    await c.wait((m) => m.type === "hello.ok");
    const ping = await c.wait((m) => m.type === "ping");
    expect(ping.type).toBe("ping");
    // respond once, then fall silent: server should terminate after 3 intervals
    ws.send(JSON.stringify(makeMessage("pong", { ts: Date.now(), echoTs: (ping as any).payload.ts })));
    const nextPing = await c.wait((m) => m.type === "ping" && m.id !== ping.id);
    expect(nextPing.type).toBe("ping");
    const closed = await waitClose(ws, 2000);
    expect(closed.code).not.toBe(1000);
  });

  it("closes live client websockets immediately on token rotation and expiry", async () => {
    const { gateway, addr } = await startTestGateway({
      config: {
        heartbeatIntervalMs: 40,
        heartbeatJitterMs: 0,
        clientTokenTtlMs: 350,
      },
    });
    cleanup.push(() => gateway.stop());
    const autoPong = (ws: WebSocket) =>
      ws.on("message", (data) => {
        try {
          const msg = parseMessage(data.toString());
          if (msg.type === "ping") {
            ws.send(JSON.stringify(makeMessage("pong", { ts: Date.now(), echoTs: (msg as any).payload.ts })));
          }
        } catch {
          // ignore
        }
      });
    const reg = await registerHost(addr.url, "h_rot");
    await putPairingCode(addr.url, reg.token!, "232323");
    const first = await pairClient(addr.url, "232323");
    expect(first.status).toBe(200);
    const ws1 = trackWs(await connectWs(addr.wsUrl));
    const c1 = collect(ws1);
    autoPong(ws1);
    ws1.send(JSON.stringify(makeMessage("hello", { role: "client", token: first.body.token })));
    await c1.wait((m) => m.type === "hello.ok");

    await putPairingCode(addr.url, reg.token!, "232324");
    const rotated = await pairClient(addr.url, "232324", first.body.token);
    expect(rotated.status).toBe(200);
    const rotateErr = await c1.wait((m) => m.type === "error");
    expect(rotateErr.type === "error" && rotateErr.payload.code).toBe("auth_expired");
    const rotateClose = await waitClose(ws1);
    expect(rotateClose.code).toBe(4003);

    const ws2 = trackWs(await connectWs(addr.wsUrl));
    const c2 = collect(ws2);
    autoPong(ws2);
    ws2.send(JSON.stringify(makeMessage("hello", { role: "client", token: rotated.body.token })));
    await c2.wait((m) => m.type === "hello.ok");
    const expiryErr = await c2.wait((m) => m.type === "error", 3000);
    expect(expiryErr.type === "error" && expiryErr.payload.code).toBe("auth_expired");
    const expiryClose = await waitClose(ws2, 3000);
    expect(expiryClose.code).toBe(4003);
    const me = await fetchJson(`${addr.url}/api/me`, {
      headers: { authorization: `Bearer ${rotated.body.token}` },
    });
    expect(me.status).toBe(401);
  });

  it("revokes hosts via admin endpoint, kicks host/clients and hides revoked hosts", async () => {
    const { gateway, addr, persistent } = await startTestGateway({
      config: { adminToken: "admin-secret", commandRateMax: 50 },
    });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_rev");
    await putPairingCode(addr.url, reg.token!, "343434");
    const pair = await pairClient(addr.url, "343434");
    const clientToken = pair.body.token as string;

    const hostWs = trackWs(await connectWs(addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_rev", token: reg.token! })));
    await hostC.wait((m) => m.type === "hello.ok");

    const clientWs = trackWs(await connectWs(addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: clientToken })));
    await clientC.wait((m) => m.type === "hello.ok");
    hostWs.send(
      JSON.stringify(
        makeMessage("snapshot", {
          host: makeHostModel("h_rev", [makeSession("s_rev", "h_rev")]),
          approvals: [],
        }),
      ),
    );
    await clientC.wait((m) => m.type === "snapshot" && m.payload.host.hostId === "h_rev");

    const cmdEnv = makeMessage("command", {
      cmdId: "cmd_rev_pending",
      idempotencyKey: "idem_rev_pending",
      hostId: "h_rev",
      sessionId: null,
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/rev" },
      issuedBy: "u1",
      issuedAt: Date.now(),
    });
    clientWs.send(JSON.stringify(cmdEnv));
    await hostC.wait((m) => m.type === "command" && m.payload.cmdId === "cmd_rev_pending");

    const revokeUrl = `${addr.url}/api/hosts/h_rev/revoke`;
    expect((await fetchJson(revokeUrl, { method: "POST" })).status).toBe(401);
    expect(
      (await fetchJson(revokeUrl, { method: "POST", headers: { authorization: "Bearer wrong" } })).status,
    ).toBe(401);
    expect(
      (
        await fetchJson(`${addr.url}/api/hosts/missing/revoke`, {
          method: "POST",
          headers: { authorization: "Bearer admin-secret" },
        })
      ).status,
    ).toBe(404);

    const revoke = await fetchJson(revokeUrl, {
      method: "POST",
      headers: { authorization: "Bearer admin-secret" },
    });
    expect(revoke.status).toBe(200);
    expect(revoke.body.ok).toBe(true);
    expect(typeof revoke.body.revokedAt).toBe("number");

    const hostErr = await hostC.wait((m) => m.type === "error");
    expect(hostErr.type === "error" && hostErr.payload.code).toBe("host_revoked");
    expect((await waitClose(hostWs)).code).toBe(4003);

    const pendingAck = await clientC.wait((m) => m.type === "ack" && m.payload.refId === cmdEnv.id);
    expect(pendingAck.type === "ack" && pendingAck.payload.error?.code).toBe("host_offline");
    const offline = await clientC.wait(
      (m) =>
        m.type === "event" &&
        m.payload.events.some((e) => e.type === "host.status" && (e.payload as any).status === "offline"),
    );
    expect(offline.type).toBe("event");
    const clientErr = await clientC.wait(
      (m) => m.type === "error" && m.payload.code === "host_revoked",
    );
    expect(clientErr.type).toBe("error");
    if (clientErr.type === "error") {
      expect(clientErr.payload.details).toMatchObject({ hostId: "h_rev" });
    }
    expect((await waitClose(clientWs)).code).toBe(4003);

    const me = await fetchJson(`${addr.url}/api/me`, {
      headers: { authorization: `Bearer ${clientToken}` },
    });
    expect(me.status).toBe(200);
    expect(me.body.hostIds).toEqual([]);
    expect(me.body.hosts).toEqual([]);
    const resyncRevoked = await fetchJson(`${addr.url}/api/resync`, {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
      body: JSON.stringify({ hostId: "h_rev", afterSeq: {} }),
    });
    expect(resyncRevoked.status).toBe(403);
    expect(resyncRevoked.body.error.code).toBe("host_revoked");

    const hosts = await fetchJson(`${addr.url}/api/hosts`, {
      headers: { authorization: `Bearer ${clientToken}` },
    });
    expect(hosts.status).toBe(200);
    expect(hosts.body.hosts).toEqual([]);
    const boot = await fetchJson(`${addr.url}/api/bootstrap`, {
      headers: { authorization: `Bearer ${clientToken}` },
    });
    expect(boot.status).toBe(404);

    const host2 = trackWs(await connectWs(addr.wsUrl));
    const host2C = collect(host2);
    host2.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_rev", token: reg.token! })));
    const host2Err = await host2C.wait((m) => m.type === "error");
    expect(host2Err.type === "error" && host2Err.payload.code).toBe("host_revoked");
    expect((await waitClose(host2)).code).toBe(4003);
    const audits = await persistent.listAudit();
    expect(audits.some((a) => a.action === "host_revoke" && a.outcome === "ok" && a.hostId === "h_rev")).toBe(true);

    const noAdmin = await startTestGateway();
    cleanup.push(() => noAdmin.gateway.stop());
    const disabled = await fetchJson(`${noAdmin.addr.url}/api/hosts/h_x/revoke`, {
      method: "POST",
      headers: { authorization: "Bearer anything" },
    });
    expect(disabled.status).toBe(403);
    expect(disabled.body.error.code).toBe("invalid_command");
  });

  it("does not consume pairing codes of revoked or missing hosts", async () => {
    const { gateway, addr, state } = await startTestGateway({
      config: { adminToken: "adm" },
    });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_rev2");
    await putPairingCode(addr.url, reg.token!, "454545");
    const revoke = await fetchJson(`${addr.url}/api/hosts/h_rev2/revoke`, {
      method: "POST",
      headers: { authorization: "Bearer adm" },
    });
    expect(revoke.status).toBe(200);
    const pair = await pairClient(addr.url, "454545");
    expect(pair.status).toBe(403);
    expect(pair.body.error.code).toBe("host_revoked");
    expect(await state.peekPairingCode("454545")).toBe("h_rev2");
    expect(await state.consumePairingCode("454545")).toBe("h_rev2");
  });

  it("uses only the rightmost X-Forwarded-For hop when trustProxy is enabled", async () => {
    const { gateway, addr } = await startTestGateway({
      config: { trustProxy: true, pairingRateMax: 1, pairingRateWindowMs: 60_000 },
    });
    cleanup.push(() => gateway.stop());
    const attempt = (xff: string) =>
      fetchJson(`${addr.url}/api/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": xff },
        body: JSON.stringify({ code: "999999" }),
      });
    expect((await attempt("1.2.3.4")).status).toBe(401);
    expect((await attempt("8.8.8.8, 1.2.3.4")).status).toBe(429);
    expect((await attempt("1.2.3.4, 8.8.8.8")).status).toBe(401);
  });

  it("marks approvals removed from host snapshots as superseded and limits bootstrap approvals", async () => {
    const { gateway, addr, state } = await startTestGateway();
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_sup");
    await putPairingCode(addr.url, reg.token!, "565656");
    const pair = await pairClient(addr.url, "565656");
    const clientToken = pair.body.token as string;
    const hostWs = trackWs(await connectWs(addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_sup", token: reg.token! })));
    await hostC.wait((m) => m.type === "hello.ok");
    const clientWs = trackWs(await connectWs(addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: clientToken })));
    await clientC.wait((m) => m.type === "hello.ok");

    hostWs.send(
      JSON.stringify(
        makeMessage("snapshot", {
          host: makeHostModel("h_sup", [makeSession("s_sup", "h_sup")]),
          approvals: [APPROVAL],
        }),
      ),
    );
    await clientC.wait(
      (m) => m.type === "snapshot" && m.payload.approvals.some((a) => a.approvalId === APPROVAL.approvalId),
    );
    hostWs.send(
      JSON.stringify(
        makeMessage("snapshot", {
          host: makeHostModel("h_sup", [makeSession("s_sup", "h_sup")]),
          approvals: [],
        }),
      ),
    );
    const supSnap = await clientC.wait(
      (m) =>
        m.type === "snapshot" &&
        m.payload.approvals.some(
          (a) => a.approvalId === APPROVAL.approvalId && a.status === "superseded",
        ),
    );
    expect(supSnap.type).toBe("snapshot");
    if (supSnap.type === "snapshot") {
      const sup = supSnap.payload.approvals.find((a) => a.approvalId === APPROVAL.approvalId)!;
      expect(sup.revision).toBe(APPROVAL.revision + 1);
      expect(sup.decidedBy).toBe("host");
    }
    const stored = await state.getHostApprovals("h_sup");
    expect(stored.find((a) => a.approvalId === APPROVAL.approvalId)?.status).toBe("superseded");

    const now = Date.now();
    const approvals: Approval[] = [];
    for (let i = 0; i < 3; i++) {
      approvals.push({
        ...APPROVAL,
        approvalId: `a_pending_${i}`,
        status: "pending",
        expiresAt: now + 60_000,
        createdAt: now - i,
      });
    }
    approvals.push({
      ...APPROVAL,
      approvalId: "a_expired",
      status: "pending",
      expiresAt: now - 1,
      createdAt: now - 10,
    });
    for (let i = 0; i < 205; i++) {
      approvals.push({
        ...APPROVAL,
        approvalId: `a_resolved_${i}`,
        status: "approved",
        expiresAt: now + 60_000,
        createdAt: now - 100 - i,
      });
    }
    await state.setHostApprovals("h_sup", approvals);
    const boot = await fetchJson(`${addr.url}/api/bootstrap`, {
      headers: { authorization: `Bearer ${clientToken}` },
    });
    expect(boot.status).toBe(200);
    expect(boot.body.approvals).toHaveLength(200);
    const ids = boot.body.approvals.map((a: Approval) => a.approvalId);
    expect(ids).toContain("a_pending_0");
    expect(ids).toContain("a_pending_1");
    expect(ids).toContain("a_pending_2");
    expect(ids).not.toContain("a_expired");
  });

  it("propagates allow rules through snapshots, bootstrap and resync with the same approval limits", async () => {
    const { gateway, addr, state } = await startTestGateway();
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_rule");
    await putPairingCode(addr.url, reg.token!, "575757");
    const pair = await pairClient(addr.url, "575757");
    const clientToken = pair.body.token as string;
    const hostWs = trackWs(await connectWs(addr.wsUrl));
    const hostC = collect(hostWs);
    hostWs.send(JSON.stringify(makeMessage("hello", { role: "host", hostId: "h_rule", token: reg.token! })));
    await hostC.wait((m) => m.type === "hello.ok");
    const clientWs = trackWs(await connectWs(addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: clientToken })));
    await clientC.wait((m) => m.type === "hello.ok");

    const rule = {
      ruleId: "r_rule_1",
      sessionId: "s_rule",
      tool: "Bash",
      commandPattern: "ls",
      createdAt: 1_000,
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
    };
    const revoked = { ...rule, ruleId: "r_rule_2", revokedAt: Date.now() };
    hostWs.send(
      JSON.stringify(
        makeMessage("snapshot", {
          host: makeHostModel("h_rule", [makeSession("s_rule", "h_rule")]),
          approvals: [],
          allowRules: [rule, revoked],
        }),
      ),
    );
    const snap = await clientC.wait(
      (m) => m.type === "snapshot" && m.payload.allowRules.some((r) => r.ruleId === "r_rule_1"),
    );
    if (snap.type === "snapshot") {
      expect(snap.payload.allowRules.map((r) => r.ruleId)).toEqual(["r_rule_1", "r_rule_2"]);
      expect(snap.payload.allowRules[1]?.revokedAt).toBe(revoked.revokedAt);
    }
    const stored = await state.getHostAllowRules("h_rule");
    expect(stored.map((r) => r.ruleId)).toEqual(["r_rule_1", "r_rule_2"]);

    const boot = await fetchJson(`${addr.url}/api/bootstrap`, {
      headers: { authorization: `Bearer ${clientToken}` },
    });
    expect(boot.status).toBe(200);
    expect(boot.body.allowRules.map((r: { ruleId: string }) => r.ruleId)).toEqual([
      "r_rule_1",
      "r_rule_2",
    ]);

    const now = Date.now();
    const approvals: Approval[] = [];
    for (let i = 0; i < 3; i++) {
      approvals.push({
        ...APPROVAL,
        approvalId: `a_pending_${i}`,
        status: "pending",
        expiresAt: now + 60_000,
        createdAt: now - i,
      });
    }
    approvals.push({
      ...APPROVAL,
      approvalId: "a_expired",
      status: "pending",
      expiresAt: now - 1,
      createdAt: now - 10,
    });
    for (let i = 0; i < 205; i++) {
      approvals.push({
        ...APPROVAL,
        approvalId: `a_resolved_${i}`,
        status: "approved",
        expiresAt: now + 60_000,
        createdAt: now - 100 - i,
      });
    }
    await state.setHostApprovals("h_rule", approvals);
    const resync = await fetchJson(`${addr.url}/api/resync`, {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
      body: JSON.stringify({ hostId: "*", afterSeq: { s_rule: 99 } }),
    });
    expect(resync.status).toBe(200);
    expect(resync.body.mode).toBe("needSnapshot");
    expect(resync.body.approvals).toHaveLength(200);
    const resyncIds = resync.body.approvals.map((a: Approval) => a.approvalId);
    expect(resyncIds).toContain("a_pending_0");
    expect(resyncIds).toContain("a_pending_1");
    expect(resyncIds).toContain("a_pending_2");
    expect(resyncIds).not.toContain("a_expired");
    expect(resync.body.allowRules.map((r: { ruleId: string }) => r.ruleId)).toEqual([
      "r_rule_1",
      "r_rule_2",
    ]);
  });

  it("returns an empty resync delta when all token hosts are revoked without leaking other hosts", async () => {
    const persistent = new SqlitePersistentStore(":memory:");
    const now = Date.now();
    await persistent.saveHost({
      hostId: "h_other",
      name: "other-host",
      os: "linux",
      arch: "x64",
      agentVersion: "0.1.0",
      status: "online",
      lastSeenAt: now,
      tags: [],
      channel: "stable",
      tokenHash: hashToken("ac_host_other"),
      createdAt: now,
      updatedAt: now,
    });
    await persistent.saveApproval(
      {
        approvalId: "a_other",
        sessionId: "s_other",
        tool: "Bash",
        command: "rm -rf /tmp/other",
        risk: "high",
        status: "pending",
        expiresAt: now + 60_000,
        createdAt: now,
        revision: 1,
      },
      "h_other",
    );
    await persistent.saveAllowRule(
      {
        ruleId: "r_other",
        sessionId: "s_other",
        tool: "Bash",
        commandPattern: "ls",
        createdAt: now,
        expiresAt: now + 60_000,
        revokedAt: null,
      },
      "h_other",
    );

    const { gateway, addr } = await startTestGateway({ persistent });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_victim");
    await putPairingCode(addr.url, reg.token!, "585858");
    const pair = await pairClient(addr.url, "585858");
    const clientToken = pair.body.token as string;
    const stored = await persistent.getHost("h_victim");
    await persistent.saveHost({ ...stored!, revokedAt: Date.now() });

    const resync = await fetchJson(`${addr.url}/api/resync`, {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
      body: JSON.stringify({ hostId: "*", afterSeq: {} }),
    });
    expect(resync.status).toBe(200);
    expect(resync.body.mode).toBe("delta");
    expect(resync.body.events).toEqual([]);
    expect(resync.body.allowRules).toEqual([]);
    expect(resync.body.lastSeq).toEqual({});
    expect(resync.body.omittedCount).toBe(0);
    expect(JSON.stringify(resync.body)).not.toContain("r_other");
    expect(JSON.stringify(resync.body)).not.toContain("a_other");
  });

  it("broadcasts host revocation across gateway instances via relay", async () => {
    const state = new MemoryStateStore();
    const persistent = new MemoryPersistentStore();
    const a = await startTestGateway({
      state,
      persistent,
      config: { adminToken: "admin-secret" },
    });
    const b = await startTestGateway({ state, persistent });
    cleanup.push(() => b.gateway.stop());
    cleanup.push(() => a.gateway.stop());

    const reg = await registerHost(a.addr.url, "h_relay_rev");
    await putPairingCode(a.addr.url, reg.token!, "595959");
    const pair = await pairClient(b.addr.url, "595959");
    expect(pair.status).toBe(200);
    const clientToken = pair.body.token as string;

    const clientWs = trackWs(await connectWs(b.addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token: clientToken })));
    await clientC.wait((m) => m.type === "hello.ok");

    const revoke = await fetchJson(`${a.addr.url}/api/hosts/h_relay_rev/revoke`, {
      method: "POST",
      headers: { authorization: "Bearer admin-secret" },
    });
    expect(revoke.status).toBe(200);

    const err = await clientC.wait((m) => m.type === "error" && m.payload.code === "host_revoked");
    expect(err.type === "error" && err.payload.details).toMatchObject({ hostId: "h_relay_rev" });
    const closed = await waitClose(clientWs);
    expect(closed.code).toBe(4003);
    expect(closed.reason).toBe("host revoked");
  });

  it("lists paired devices, refreshes sliding credentials and revokes with disconnect notice", async () => {
    const { gateway, addr, persistent } = await startTestGateway({
      config: { clientTokenTtlMs: 5000 },
    });
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_dev");
    const regOther = await registerHost(addr.url, "h_other");
    await putPairingCode(addr.url, reg.token!, "610001");
    const pair = await pairClient(addr.url, "610001");
    expect(pair.status).toBe(200);
    const token = pair.body.token as string;
    const deviceId = pair.body.deviceId as string;
    expect(deviceId).toMatch(/^dev_/);

    const stored = await persistent.findDeviceByTokenHash(hashToken(token));
    expect(stored?.deviceId).toBe(deviceId);
    expect(stored?.clientName).toBe("test-phone");
    expect(stored?.pairedAt).toBeGreaterThan(0);
    expect(stored?.expiresAt).toBeGreaterThan(stored!.pairedAt);

    const listBefore = await fetchJson(`${addr.url}/api/host/devices`, {
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(listBefore.status).toBe(200);
    expect(listBefore.body.devices).toHaveLength(1);
    expect(listBefore.body.devices[0]).toMatchObject({
      deviceId,
      clientId: pair.body.clientId,
      clientName: "test-phone",
      online: false,
    });
    expect(listBefore.body.devices[0].pairedAt).toBe(stored?.pairedAt);
    expect(listBefore.body.devices[0].lastSeenAt).toBeGreaterThanOrEqual(stored!.pairedAt);

    const unauthList = await fetchJson(`${addr.url}/api/host/devices`);
    expect(unauthList.status).toBe(401);
    const otherDelete = await fetchJson(`${addr.url}/api/host/devices/${deviceId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${regOther.token}` },
    });
    expect(otherDelete.status).toBe(404);
    expect(otherDelete.body.error.code).toBe("invalid_command");

    const ws = trackWs(await connectWs(addr.wsUrl));
    const c = collect(ws);
    ws.send(JSON.stringify(makeMessage("hello", { role: "client", token })));
    const hello = await c.wait((m) => m.type === "hello.ok");
    expect(hello.type === "hello.ok" && hello.payload.device?.deviceId).toBe(deviceId);
    expect(hello.type === "hello.ok" && hello.payload.device?.online).toBe(true);

    const listOnline = await fetchJson(`${addr.url}/api/host/devices`, {
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(listOnline.body.devices[0].online).toBe(true);

    await new Promise((r) => setTimeout(r, 15));
    const refresh = await fetchJson(`${addr.url}/api/auth/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(refresh.status).toBe(200);
    expect(refresh.body.deviceId).toBe(deviceId);
    expect(refresh.body.expiresAt).toBeGreaterThan(stored!.expiresAt);

    const me = await fetchJson(`${addr.url}/api/me`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.status).toBe(200);
    expect(me.body.deviceId).toBe(deviceId);
    expect(me.body.expiresAt).toBe(refresh.body.expiresAt);

    const remove = await fetchJson(`${addr.url}/api/host/devices/${deviceId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(remove.status).toBe(200);
    expect(remove.body.ok).toBe(true);
    expect(remove.body.deviceId).toBe(deviceId);

    const err = await c.wait((m) => m.type === "error");
    expect(err.type === "error" && err.payload.code).toBe("auth_expired");
    expect(err.type === "error" && err.payload.message).toContain("此设备已被移除");
    expect(
      err.type === "error" && (err.payload.details as { reason?: string })?.reason,
    ).toBe("device_revoked");
    const closed = await waitClose(ws);
    expect(closed.code).toBe(4003);
    expect(closed.reason).toBe("device revoked");

    const after = await fetchJson(`${addr.url}/api/me`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(after.status).toBe(401);
    expect(after.body.error.details).toMatchObject({ reason: "device_revoked", deviceId });

    const listAfter = await fetchJson(`${addr.url}/api/host/devices`, {
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(listAfter.status).toBe(200);
    expect(listAfter.body.devices).toEqual([]);

    const removeAgain = await fetchJson(`${addr.url}/api/host/devices/${deviceId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(removeAgain.status).toBe(200);
    expect(removeAgain.body.alreadyRevoked).toBe(true);
  });

  it("migrates legacy state-store client tokens into persistent devices", async () => {
    const { gateway, addr, state, persistent } = await startTestGateway();
    cleanup.push(() => gateway.stop());
    const reg = await registerHost(addr.url, "h_legacy");
    const legacyToken = "ac_cli_legacy_token";
    const legacyHash = hashToken(legacyToken);
    const now = Date.now();
    await state.saveClientToken(
      legacyHash,
      {
        clientId: "cli_legacy",
        clientName: "old-phone",
        hostIds: ["h_legacy"],
        createdAt: now,
        expiresAt: now + 60_000,
      },
      60_000,
    );
    const me = await fetchJson(`${addr.url}/api/me`, {
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(me.status).toBe(200);
    expect(me.body.clientId).toBe("cli_legacy");
    expect(me.body.clientName).toBe("old-phone");
    expect(me.body.deviceId).toMatch(/^dev_/);
    const migrated = await persistent.findDeviceByTokenHash(legacyHash);
    expect(migrated?.deviceId).toBe(me.body.deviceId);
    expect(migrated?.clientName).toBe("old-phone");
    expect(migrated?.hostIds).toEqual(["h_legacy"]);
    expect(await state.getClientToken(legacyHash)).toBeNull();

    const refresh = await fetchJson(`${addr.url}/api/auth/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(refresh.status).toBe(200);
    expect(refresh.body.deviceId).toBe(me.body.deviceId);
    expect(refresh.body.expiresAt).toBeGreaterThan(now + 60_000);

    const list = await fetchJson(`${addr.url}/api/host/devices`, {
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(list.status).toBe(200);
    expect(list.body.devices).toHaveLength(1);
    expect(list.body.devices[0].clientName).toBe("old-phone");
  });

  it("persists device credentials across gateway restart with sqlite store", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gw-devices-"));
    const file = path.join(dir, "gateway.sqlite");
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store1 = new SqlitePersistentStore(file);
    const first = await startTestGateway({
      persistent: store1,
      config: { clientTokenTtlMs: 60_000 },
    });
    cleanup.push(() => first.gateway.stop());
    const reg = await registerHost(first.addr.url, "h_restart");
    await putPairingCode(first.addr.url, reg.token!, "620001");
    const pair = await pairClient(first.addr.url, "620001");
    expect(pair.status).toBe(200);
    const token = pair.body.token as string;
    const deviceId = pair.body.deviceId as string;
    await first.gateway.stop();

    const store2 = new SqlitePersistentStore(file);
    const second = await startTestGateway({ persistent: store2 });
    cleanup.push(() => second.gateway.stop());
    const me = await fetchJson(`${second.addr.url}/api/me`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.status).toBe(200);
    expect(me.body.deviceId).toBe(deviceId);
    expect(me.body.clientName).toBe("test-phone");
    const list = await fetchJson(`${second.addr.url}/api/host/devices`, {
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(list.status).toBe(200);
    expect(list.body.devices).toHaveLength(1);
    expect(list.body.devices[0].deviceId).toBe(deviceId);
  });

  it("broadcasts device revocation across gateway instances via relay", async () => {
    const state = new MemoryStateStore();
    const persistent = new MemoryPersistentStore();
    const a = await startTestGateway({ state, persistent });
    const b = await startTestGateway({ state, persistent });
    cleanup.push(() => b.gateway.stop());
    cleanup.push(() => a.gateway.stop());

    const reg = await registerHost(a.addr.url, "h_dev_relay");
    await putPairingCode(a.addr.url, reg.token!, "630001");
    const pair = await pairClient(b.addr.url, "630001");
    expect(pair.status).toBe(200);
    const token = pair.body.token as string;
    const deviceId = pair.body.deviceId as string;

    const clientWs = trackWs(await connectWs(b.addr.wsUrl));
    const clientC = collect(clientWs);
    clientWs.send(JSON.stringify(makeMessage("hello", { role: "client", token })));
    await clientC.wait((m) => m.type === "hello.ok");

    const remove = await fetchJson(`${a.addr.url}/api/host/devices/${deviceId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${reg.token}` },
    });
    expect(remove.status).toBe(200);

    const err = await clientC.wait((m) => m.type === "error" && m.payload.code === "auth_expired");
    expect(err.type === "error" && err.payload.message).toContain("此设备已被移除");
    const closed = await waitClose(clientWs);
    expect(closed.code).toBe(4003);
    expect(closed.reason).toBe("device revoked");
  });
});
