import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { makeMessage, parseMessage, type Command, type ProtocolMessage } from "@agent-console/protocol";
import { AdapterRegistry } from "../../../host-agent/src/adapters/registry.js";
import { HostCore } from "../../../host-agent/src/core.js";
import { HostDatabase } from "../../../host-agent/src/storage/db.js";
import { HostCloudLink, normalizeGatewayUrl } from "../../../host-agent/src/uplink/cloud-link.js";
import { FakeAdapter, TEST_HOST_ID, makeCommand } from "../../../host-agent/test/helpers.js";
import { CloudGateway } from "../src/gateway.js";
import { MemoryPersistentStore } from "../src/storage/memory.js";
import { MemoryStateStore } from "../src/storage/memory-state.js";
import type { GatewayConfig } from "../src/config.js";
import type { PersistentStore } from "../src/storage/types.js";
import { connectWs, fetchJson, testConfig, waitClose, waitFor } from "./helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface Collector {
  messages: ProtocolMessage[];
  wait(predicate: (m: ProtocolMessage) => boolean, timeoutMs?: number): Promise<ProtocolMessage>;
  events(predicate: (e: any) => boolean): any[];
  waitEvent(predicate: (e: any) => boolean, timeoutMs?: number): Promise<any>;
}

function collect(ws: WebSocket): Collector {
  const messages: ProtocolMessage[] = [];
  ws.on("message", (data) => {
    try {
      messages.push(parseMessage(data.toString()));
    } catch {
      // ignore malformed frames in tests
    }
  });
  const events = (predicate: (e: any) => boolean) =>
    messages.flatMap((m) => (m.type === "event" ? m.payload.events : [])).filter(predicate);
  return {
    messages,
    wait(predicate, timeoutMs = 5000) {
      return waitFor(() => messages.find(predicate), { timeout: timeoutMs, label: "ws message" });
    },
    events,
    waitEvent(predicate, timeoutMs = 5000) {
      return waitFor(() => events(predicate)[0], { timeout: timeoutMs, label: "ws event" });
    },
  };
}

function trackSocket(ws: WebSocket): WebSocket {
  cleanups.push(() => {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  });
  return ws;
}

async function setup(opts?: { config?: Partial<GatewayConfig>; log?: (message: string) => void }) {
  const dir = await import("node:fs").then((fs) => fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "gw-int-")));
  cleanups.push(async () => {
    const fs = await import("node:fs");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const adapter = new FakeAdapter();
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const db = new HostDatabase(path.join(dir, "host.sqlite"));
  const core = new HostCore({
    db,
    identity: {
      hostId: TEST_HOST_ID,
      name: "integration-host",
      os: process.platform,
      arch: process.arch,
      agentVersion: "0.1.0",
      channel: "stable",
      tags: [],
    },
    registry,
  });
  cleanups.push(() => db.close());
  cleanups.push(() => core.dispose());

  const config = testConfig({
    pairingRateMax: 100,
    hostOnlineTtlMs: 5000,
    offlineSweepMs: 60,
    heartbeatIntervalMs: 1000,
    ...opts?.config,
  });
  const state = new MemoryStateStore();
  const persistent = new MemoryPersistentStore();
  const holder: { gateway: CloudGateway; addr: Awaited<ReturnType<CloudGateway["start"]>> } = {
    gateway: new CloudGateway({ config, stateStore: state, persistentStore: persistent }),
    addr: { host: "", port: 0, url: "", wsUrl: "" },
  };
  holder.addr = await holder.gateway.start();
  cleanups.push(async () => {
    await holder.gateway.stop().catch(() => {});
  });

  const pairing = {
    current: { code: "246810", expiresAt: Date.now() + 60_000 },
  };
  const cloud = new HostCloudLink({
    core,
    gatewayUrl: holder.addr.url,
    dataDir: dir,
    agentVersion: "0.1.0",
    channel: "stable",
    pairingProvider: () => pairing.current,
    reconnectBaseMs: 50,
    reconnectMaxMs: 200,
    heartbeatIntervalMs: 500,
    heartbeatJitterMs: 0,
    uploadBatchMs: 20,
    snapshotThrottleMs: 30,
    log: opts?.log ?? (() => {}),
  });
  cloud.start();
  cleanups.push(() => cloud.stop());

  return { dir, adapter, registry, core, db, config, state, persistent, holder, cloud, pairing };
}

async function restartGateway(
  holder: { gateway: CloudGateway; addr: { host: string; port: number; url: string; wsUrl: string } },
  config: GatewayConfig,
  state: MemoryStateStore,
  persistent: PersistentStore,
) {
  const port = holder.addr.port;
  await holder.gateway.stop().catch(() => {});
  holder.gateway = new CloudGateway({
    config: { ...config, port },
    stateStore: state,
    persistentStore: persistent,
  });
  holder.addr = await holder.gateway.start();
  return holder.gateway;
}

async function pairUntil(
  url: string,
  code: string,
  bearer?: string,
  timeoutMs = 5000,
): Promise<{ token: string; clientId: string; hostIds: string[] }> {
  return waitFor(
    async () => {
      const res = await fetchJson(`${url}/api/pair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ code, clientName: "integration-phone" }),
      });
      return res.status === 200 ? res.body : false;
    },
    { timeout: timeoutMs, interval: 40, label: "pairing code upload" },
  );
}

async function openClient(url: string, token: string) {
  const ws = trackSocket(await connectWs(url));
  const c = collect(ws);
  ws.send(JSON.stringify(makeMessage("hello", { role: "client", token })));
  const hello = await c.wait((m) => m.type === "hello.ok");
  return { ws, c, hello };
}

async function sendCommand(
  ws: WebSocket,
  c: Collector,
  cmd: Command,
): Promise<Extract<ProtocolMessage, { type: "ack" }>> {
  const env = makeMessage("command", cmd);
  ws.send(JSON.stringify(env));
  const ack = await c.wait((m) => m.type === "ack" && m.payload.refId === env.id, 5000);
  if (ack.type !== "ack") throw new Error("unexpected message type");
  return ack;
}

describe("gateway + host-cloud-link integration", () => {
  it("connects outbound, pairs, bootstraps, runs commands, streams events and enforces approvals", async () => {
    const { core, holder, pairing, cloud } = await setup({ config: { eventRingMax: 4 } });
    const url = holder.addr.url;

    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), { timeout: 4000, label: "host online" });
    const health = await fetchJson(`${url}/healthz`);
    expect(health.body.hostsConnected).toBe(1);

    const paired = await pairUntil(url, pairing.current.code);
    expect(paired.hostIds).toEqual([TEST_HOST_ID]);

    const { ws, c, hello } = await openClient(holder.addr.wsUrl, paired.token);
    expect(hello.type).toBe("hello.ok");
    if (hello.type === "hello.ok") {
      expect(hello.payload.snapshot?.host.hostId).toBe(TEST_HOST_ID);
      expect(hello.payload.snapshot?.host.status).toBe("online");
    }

    // new session
    const createCmd = makeCommand(
      { action: "new_session", args: { agent: "fake", projectPath: "/tmp/int-project" } },
      null,
    );
    const createAck = await sendCommand(ws, c, createCmd);
    expect(createAck.payload.ok).toBe(true);
    expect(createAck.payload.command?.status).toBe("accepted");
    const sessionId = (createAck.payload.command?.result as { sessionId: string }).sessionId;
    expect(sessionId).toMatch(/^s_/);
    expect(core.store.listSessions()).toHaveLength(1);

    // idempotency key replay returns cached ack without creating a second session
    const replay = await sendCommand(ws, c, {
      ...createCmd,
      cmdId: "cmd_replay_new_session",
    });
    expect(replay.payload.ok).toBe(true);
    expect(replay.payload.command?.status).toBe("duplicate");
    expect((replay.payload.command?.result as { sessionId: string }).sessionId).toBe(sessionId);
    expect(core.store.listSessions()).toHaveLength(1);

    // streaming message events
    const sendAck = await sendCommand(
      ws,
      c,
      makeCommand({ action: "send_message", args: { text: "hello gateway" } }, sessionId),
    );
    expect(sendAck.payload.ok).toBe(true);
    const delta = await c.waitEvent(
      (e) => e.sessionId === sessionId && e.type === "message.delta" && e.payload.delta === "hello gateway",
    );
    const assistantFinal = await c.waitEvent(
      (e) =>
        e.sessionId === sessionId &&
        e.type === "message.final" &&
        e.payload.role === "assistant" &&
        e.payload.content === "echo:hello gateway",
    );
    expect(delta.seq).toBeGreaterThan(0);
    expect(assistantFinal.seq).toBeGreaterThan(delta.seq);
    const seqs = c
      .events((e) => e.sessionId === sessionId)
      .map((e) => e.seq)
      .sort((a, b) => a - b);
    expect(new Set(seqs).size).toBe(seqs.length);

    const snapIdle = await c.wait((m) => {
      if (m.type !== "snapshot") return false;
      const s = m.payload.host.sessions.find((x) => x.sessionId === sessionId);
      return Boolean(s && s.status === "idle");
    });
    expect(snapIdle.type).toBe("snapshot");

    // high-risk approval flow
    await sendCommand(
      ws,
      c,
      makeCommand({ action: "send_message", args: { text: "need-approval danger" } }, sessionId),
    );
    const requested = await c.waitEvent(
      (e) => e.sessionId === sessionId && e.type === "approval.requested",
    );
    const approval = requested.payload.approval;
    expect(approval.risk).toBe("high");
    expect(approval.status).toBe("pending");
    expect(approval.command).toContain("rm -rf");

    const alwaysAllow = await sendCommand(
      ws,
      c,
      makeCommand(
        {
          action: "always_allow",
          args: { approvalId: approval.approvalId, expectedRevision: approval.revision },
        },
        sessionId,
      ),
    );
    expect(alwaysAllow.payload.ok).toBe(false);
    expect(alwaysAllow.payload.command?.error?.code).toBe("invalid_command");
    expect(alwaysAllow.payload.command?.error?.message).toContain("高危");

    const stale = await sendCommand(
      ws,
      c,
      makeCommand(
        { action: "approve", args: { approvalId: approval.approvalId, expectedRevision: 99 } },
        sessionId,
      ),
    );
    expect(stale.payload.ok).toBe(false);
    expect(stale.payload.command?.error?.code).toBe("approval_conflict");

    const approved = await sendCommand(
      ws,
      c,
      makeCommand(
        {
          action: "approve",
          args: { approvalId: approval.approvalId, expectedRevision: approval.revision },
          issuedBy: "phone-user",
        },
        sessionId,
      ),
    );
    expect(approved.payload.ok).toBe(true);
    expect(approved.payload.command?.status).toBe("accepted");
    expect((approved.payload.command?.result as any).approval.status).toBe("approved");

    const resolved = await c.waitEvent(
      (e) =>
        e.sessionId === sessionId &&
        e.type === "approval.resolved" &&
        e.payload.approvalId === approval.approvalId,
    );
    expect(resolved.payload.status).toBe("approved");
    await c.waitEvent(
      (e) =>
        e.sessionId === sessionId &&
        e.type === "message.final" &&
        e.payload.content === "echo:need-approval danger",
    );

    const secondDecision = await sendCommand(
      ws,
      c,
      makeCommand(
        { action: "reject", args: { approvalId: approval.approvalId, expectedRevision: resolved.payload.revision } },
        sessionId,
      ),
    );
    expect(secondDecision.payload.ok).toBe(false);
    expect(secondDecision.payload.command?.error?.code).toBe("approval_conflict");

    // low-risk rejection path
    await sendCommand(
      ws,
      c,
      makeCommand({ action: "send_message", args: { text: "need-approval" } }, sessionId),
    );
    const lowReq = await c.waitEvent(
      (e) =>
        e.sessionId === sessionId &&
        e.type === "approval.requested" &&
        e.payload.approval.risk === "low",
    );
    const rejected = await sendCommand(
      ws,
      c,
      makeCommand(
        {
          action: "reject",
          args: {
            approvalId: lowReq.payload.approval.approvalId,
            expectedRevision: lowReq.payload.approval.revision,
          },
        },
        sessionId,
      ),
    );
    expect(rejected.payload.ok).toBe(true);
    await c.waitEvent(
      (e) =>
        e.sessionId === sessionId && e.type === "message.final" && e.payload.content === "denied",
    );

    // wait for host snapshot to update gateway approvals, then bootstrap reflects it
    await waitFor(
      async () => {
        const approvals = await holder.gateway.state.getHostApprovals(TEST_HOST_ID);
        return approvals.some((a) => a.approvalId === approval.approvalId && a.status === "approved");
      },
      { timeout: 4000, label: "approval snapshot propagation" },
    );
    const bootstrap = await fetchJson(`${url}/api/bootstrap`, {
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(bootstrap.status).toBe(200);
    expect(bootstrap.body.host.sessionId ?? true).toBeTruthy();
    expect(bootstrap.body.host.sessions.some((s: any) => s.sessionId === sessionId)).toBe(true);
    expect(
      bootstrap.body.approvals.some(
        (a: any) => a.approvalId === approval.approvalId && a.status === "approved",
      ),
    ).toBe(true);

    const maxSeq = Math.max(
      ...c.events((e) => e.sessionId === sessionId).map((e) => e.seq),
    );
    expect(bootstrap.body.lastSeq[sessionId]).toBeGreaterThanOrEqual(maxSeq);

    // resync delta for the latest event and needSnapshot for ring gaps
    const deltaRes = await fetchJson(`${url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${paired.token}` },
      body: JSON.stringify({ hostId: "*", afterSeq: { [sessionId]: maxSeq - 1 } }),
    });
    expect(deltaRes.status).toBe(200);
    expect(deltaRes.body.mode).toBe("delta");
    expect(deltaRes.body.events.some((e: any) => e.seq === maxSeq)).toBe(true);

    const gap = await fetchJson(`${url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${paired.token}` },
      body: JSON.stringify({ hostId: TEST_HOST_ID, afterSeq: { [sessionId]: 0 } }),
    });
    expect(gap.status).toBe(200);
    expect(gap.body.mode).toBe("needSnapshot");
    expect(gap.body.sessions.some((s: any) => s.sessionId === sessionId)).toBe(true);
    expect(gap.body.omittedCount).toBeGreaterThan(0);

    // client reconnect resyncs via hello.ok snapshot
    ws.close();
    await waitClose(ws);
    const reopened = await openClient(holder.addr.wsUrl, paired.token);
    if (reopened.hello.type === "hello.ok") {
      const session = reopened.hello.payload.snapshot?.host.sessions.find((s) => s.sessionId === sessionId);
      expect(session).toBeTruthy();
      expect(reopened.hello.payload.snapshot?.lastSeq[sessionId]).toBeGreaterThanOrEqual(maxSeq);
    }

    // pairing code rotation and expiry guard
    pairing.current = { code: "135790", expiresAt: Date.now() + 60_000 };
    await cloud.refreshPairing();
    const paired2 = await pairUntil(url, "135790", paired.token);
    expect(paired2.hostIds).toEqual([TEST_HOST_ID]);
    await cloud.refreshPairing({ code: "000001", expiresAt: Date.now() - 10 });
    const expiredCode = await fetchJson(`${url}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "000001" }),
    });
    expect(expiredCode.status).toBe(401);
  }, 15000);

  it("reconnects after gateway restart, flushes buffered events and re-registers lost host credentials", async () => {
    const { core, holder, config, state, persistent, pairing, cloud, dir } = await setup();
    const firstUrl = holder.addr.url;
    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), { timeout: 4000 });
    const paired = await pairUntil(firstUrl, pairing.current.code);
    const sessionId = (
      await core.handleCommand(
        makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/int-reconnect" } }, null),
      )
    ).result as unknown as { sessionId: string };
    expect(sessionId.sessionId).toMatch(/^s_/);

    const client1 = await openClient(holder.addr.wsUrl, paired.token);
    await sendCommand(
      client1.ws,
      client1.c,
      makeCommand({ action: "send_message", args: { text: "before restart" } }, sessionId.sessionId),
    );
    await client1.c.waitEvent(
      (e) => e.sessionId === sessionId.sessionId && e.payload.content === "echo:before restart",
    );
    const credsBefore = JSON.parse(
      readFileSync(path.join(dir, "cloud-credentials.json"), "utf8"),
    ) as { hostToken: string; gatewayUrl: string };
    expect(credsBefore.hostToken).toMatch(/^ac_host_/);
    expect(credsBefore.gatewayUrl).toBe(firstUrl);

    // Stop the gateway; host session keeps producing events while disconnected.
    await holder.gateway.stop();
    await waitClose(client1.ws);
    const buffered = core.store.emit(sessionId.sessionId, "session.status", {
      status: "running",
      step: { kind: "thinking" },
    });
    expect(buffered.seq).toBeGreaterThan(0);

    // Restart on the same port with the same state/persistent stores.
    await restartGateway(holder, config, state, persistent);
    await waitFor(
      async () => (await fetchJson(`${holder.addr.url}/healthz`)).body.hostsConnected === 1,
      { timeout: 5000, label: "host reconnect" },
    );
    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), {
      timeout: 5000,
      label: "host online",
    });
    expect(cloud.isConnected).toBe(true);

    const client2 = await openClient(holder.addr.wsUrl, paired.token);
    await waitFor(
      async () => {
        const boot = await fetchJson(`${holder.addr.url}/api/bootstrap`, {
          headers: { authorization: `Bearer ${paired.token}` },
        });
        return (boot.body?.lastSeq?.[sessionId.sessionId] ?? 0) >= buffered.seq;
      },
      { timeout: 5000, label: "buffered event flushed to gateway" },
    );
    const catchup = await fetchJson(`${holder.addr.url}/api/resync`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${paired.token}` },
      body: JSON.stringify({
        hostId: TEST_HOST_ID,
        afterSeq: { [sessionId.sessionId]: buffered.seq - 1 },
      }),
    });
    expect(catchup.status).toBe(200);
    expect(catchup.body.mode).toBe("delta");
    const flushed = catchup.body.events.find((e: any) => e.seq === buffered.seq);
    expect(flushed?.type).toBe("session.status");
    expect(flushed?.payload.status).toBe("running");

    const cmd = makeCommand(
      { action: "send_message", args: { text: "after restart" } },
      sessionId.sessionId,
    );
    const ack = await sendCommand(client2.ws, client2.c, cmd);
    expect(ack.payload.ok).toBe(true);
    await client2.c.waitEvent(
      (e) => e.sessionId === sessionId.sessionId && e.payload.content === "echo:after restart",
    );

    // Gateway loses all persistent state: host hello gets auth_expired, re-registers with a new token.
    const freshState = new MemoryStateStore();
    const freshPersistent = new MemoryPersistentStore();
    await restartGateway(holder, config, freshState, freshPersistent);
    await waitFor(async () => Boolean(await freshPersistent.getHost(TEST_HOST_ID)), {
      timeout: 5000,
      label: "host re-register",
    });
    await waitFor(async () => (await fetchJson(`${holder.addr.url}/healthz`)).body.hostsConnected === 1, {
      timeout: 5000,
      label: "host reconnect after re-register",
    });
    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), {
      timeout: 5000,
      label: "host online after re-register",
    });
    const newRecord = await freshPersistent.getHost(TEST_HOST_ID);
    expect(newRecord?.tokenHash).not.toBe(
      (await persistent.getHost(TEST_HOST_ID))?.tokenHash,
    );
    const credsAfter = JSON.parse(
      readFileSync(path.join(dir, "cloud-credentials.json"), "utf8"),
    ) as { hostToken: string };
    expect(credsAfter.hostToken).not.toBe(credsBefore.hostToken);

    // pairing code is re-uploaded to the fresh gateway after re-register
    const pairedFresh = await waitFor(
      async () => {
        const res = await fetchJson(`${holder.addr.url}/api/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: pairing.current.code }),
        });
        return res.status === 200 ? res.body : false;
      },
      { timeout: 5000, interval: 40, label: "pairing after re-register" },
    );
    expect(pairedFresh.hostIds).toEqual([TEST_HOST_ID]);
  }, 20000);

  it("stops reconnecting after admin host revocation and reports auth_error", async () => {
    const { holder, pairing, cloud } = await setup({ config: { adminToken: "admin-secret" } });
    const url = holder.addr.url;
    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), { timeout: 4000 });
    const paired = await pairUntil(url, pairing.current.code);
    const client = await openClient(holder.addr.wsUrl, paired.token);

    const revoke = await fetchJson(`${url}/api/hosts/${TEST_HOST_ID}/revoke`, {
      method: "POST",
      headers: { authorization: "Bearer admin-secret" },
    });
    expect(revoke.status).toBe(200);
    await waitFor(() => cloud.currentStatus === "auth_error", {
      timeout: 3000,
      label: "cloud auth_error after revoke",
    });
    await client.c.wait(
      (m) =>
        m.type === "event" &&
        m.payload.events.some(
          (e) => e.type === "host.status" && (e.payload as any).status === "offline",
        ),
      3000,
    );

    await new Promise((r) => setTimeout(r, 300));
    const health = await fetchJson(`${url}/healthz`);
    expect(health.body.hostsConnected).toBe(0);
    expect(cloud.currentStatus).toBe("auth_error");

    pairing.current = { code: "246811", expiresAt: Date.now() + 60_000 };
    await cloud.refreshPairing();
    const pairAttempt = await fetchJson(`${url}/api/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "246811" }),
    });
    expect(pairAttempt.status).toBe(401);
  }, 10000);

  it("replays missed events from the host archive when gateway state is empty", async () => {
    const { core, holder, config, persistent, cloud, pairing } = await setup();
    const url = holder.addr.url;
    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), { timeout: 4000 });
    await pairUntil(url, pairing.current.code);
    const createAck = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/replay-test" } }, null),
    );
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const ev = core.store.emit(sessionId, "session.status", { status: "running" });
    await waitFor(
      async () => (await holder.gateway.state.getEventsAfter(sessionId, 0)).lastSeq >= ev.seq,
      { timeout: 4000, label: "event received by gateway" },
    );
    await new Promise((r) => setTimeout(r, 60));

    const freshState = new MemoryStateStore();
    await restartGateway(holder, config, freshState, persistent);
    await waitFor(() => cloud.isConnected, { timeout: 5000, label: "host connected after restart" });
    await waitFor(
      async () => (await freshState.getEventsAfter(sessionId, 0)).lastSeq >= ev.seq,
      { timeout: 5000, label: "replayed event on fresh gateway" },
    );
    const stored = await freshState.getEventsAfter(sessionId, 0);
    expect(stored.events.some((e) => e.seq === ev.seq && e.type === "session.status")).toBe(true);
  }, 15000);

  it("replays the host archive after the gateway reports a real seq_gap ack", async () => {
    const logs: string[] = [];
    const { core, holder, cloud, pairing } = await setup({
      log: (m) => logs.push(m),
    });
    const url = holder.addr.url;
    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), { timeout: 4000 });
    await pairUntil(url, pairing.current.code);
    const createAck = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/gap-ack-test" } }, null),
    );
    const sessionId = (createAck.result as { sessionId: string }).sessionId;
    const first = core.store.emit(sessionId, "session.status", { status: "running" });
    await waitFor(
      async () => (await holder.gateway.state.getEventsAfter(sessionId, 0)).lastSeq >= first.seq,
      { timeout: 4000, label: "initial event received" },
    );

    const internal = holder.gateway.state as unknown as {
      lastSeq: Map<string, number>;
      rings: Map<string, unknown>;
    };
    internal.lastSeq.set(sessionId, 0);
    internal.rings.delete(sessionId);
    const second = core.store.emit(sessionId, "session.status", { status: "idle" });
    expect(cloud.isConnected).toBe(true);

    await waitFor(
      async () => (await holder.gateway.state.getEventsAfter(sessionId, 0)).lastSeq >= second.seq,
      { timeout: 5000, label: "archive replayed after seq_gap" },
    );
    const stored = await holder.gateway.state.getEventsAfter(sessionId, 0);
    expect(stored.events.map((e) => e.seq)).toEqual([first.seq, second.seq]);
    expect(stored.events[1].type).toBe("session.status");
    expect(logs.some((line) => line.includes("事件序号缺口") || line.includes("按 lastSeq 重放"))).toBe(true);
  }, 15000);

  it("logs degradation when the host archive gap cannot be replayed", async () => {
    const logs: string[] = [];
    const { core, holder, config, persistent, cloud, pairing } = await setup({
      log: (m) => logs.push(m),
    });
    const url = holder.addr.url;
    await waitFor(() => holder.gateway.state.isHostOnline(TEST_HOST_ID), { timeout: 4000 });
    await pairUntil(url, pairing.current.code);
    const createAck = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/degrade-test" } }, null),
    );
    const sessionId = (createAck.result as { sessionId: string }).sessionId;

    await cloud.stop();
    let lastSeq = 0;
    for (let i = 0; i < 205; i += 1) {
      lastSeq = core.store.emit(sessionId, "session.status", { status: "running" }).seq;
    }
    const freshState = new MemoryStateStore();
    await restartGateway(holder, config, freshState, persistent);
    cloud.start();
    await waitFor(
      () => logs.some((line) => line.includes("无法覆盖网关缺口") || line.includes("降级")),
      { timeout: 5000, label: "degraded replay log" },
    );
    await waitFor(
      async () => {
        const snap = await holder.gateway.state.getHostSnapshot(TEST_HOST_ID);
        return (snap?.sessions.find((s) => s.sessionId === sessionId)?.lastSeq ?? 0) >= lastSeq;
      },
      { timeout: 5000, label: "snapshot with high lastSeq" },
    );
    const ring = await freshState.getEventsAfter(sessionId, 0);
    expect(ring.events).toHaveLength(0);
  }, 15000);
});

describe("normalizeGatewayUrl", () => {
  it("normalizes http(s) and ws(s) gateway URLs", () => {
    expect(normalizeGatewayUrl("https://console.example.com/")).toEqual({
      httpBase: "https://console.example.com",
      wsUrl: "wss://console.example.com/ws",
    });
    expect(normalizeGatewayUrl("http://127.0.0.1:8788")).toEqual({
      httpBase: "http://127.0.0.1:8788",
      wsUrl: "ws://127.0.0.1:8788/ws",
    });
    expect(normalizeGatewayUrl("wss://console.example.com/ws")).toEqual({
      httpBase: "https://console.example.com",
      wsUrl: "wss://console.example.com/ws",
    });
    expect(normalizeGatewayUrl("http://localhost:8788/ws")).toEqual({
      httpBase: "http://localhost:8788",
      wsUrl: "ws://localhost:8788/ws",
    });
  });
});
