import { describe, expect, it, vi, afterEach } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AllowRule, Approval, Event, Host, Session } from "@agent-console/protocol";
import { SessionSchema } from "@agent-console/protocol";
import { constantTimeEqual, generateToken, hashToken, isValidPairingCode } from "../src/auth.js";
import { MemoryPersistentStore } from "../src/storage/memory.js";
import { MemoryStateStore } from "../src/storage/memory-state.js";
import { SqlitePersistentStore } from "../src/storage/sqlite.js";
import type { ClientTokenInfo, PersistedDevice, PersistentStore } from "../src/storage/index.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

const now = 1_700_000_000_000;

function makeHost(hostId = "h_1"): Host {
  return {
    hostId,
    name: "dev-box",
    os: "linux",
    arch: "x64",
    agentVersion: "0.1.0",
    status: "online",
    lastSeenAt: now,
    tags: [],
    channel: "stable",
    sessions: [],
  };
}

function makeSession(sessionId = "s_abcd1234", hostId = "h_1"): Session {
  return SessionSchema.parse({
    sessionId,
    hostId,
    agent: "fake",
    title: "demo",
    projectPath: "/tmp/demo",
    projectId: "p_123",
    status: "running",
    startedAt: now,
    updatedAt: now,
    capabilities: {},
  });
}

function makeApproval(approvalId = "a_1", sessionId = "s_abcd1234"): Approval {
  return {
    approvalId,
    sessionId,
    tool: "Bash",
    command: "ls",
    risk: "low",
    status: "pending",
    expiresAt: now + 60_000,
    createdAt: now,
    revision: 1,
  };
}

function makeEvent(seq: number, sessionId = "s_abcd1234"): Event {
  return {
    seq,
    sessionId,
    ts: now + seq,
    type: "message.delta",
    payload: { messageId: "m1", delta: `d${seq}` },
  } as Event;
}

function makeAllowRule(ruleId = "r_1", sessionId = "s_abcd1234"): AllowRule {
  return {
    ruleId,
    sessionId,
    tool: "Bash",
    commandPattern: "ls -la",
    createdAt: now,
    expiresAt: now + 60_000,
    revokedAt: null,
  };
}

function tokenInfo(over: Partial<ClientTokenInfo> = {}): ClientTokenInfo {
  return {
    clientId: "cli_1",
    hostIds: ["h_1"],
    createdAt: now,
    expiresAt: now + 10_000,
    ...over,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("gateway auth helpers", () => {
  it("generates prefixed opaque tokens and stable hashes", () => {
    const a = generateToken("ac_host");
    const b = generateToken("ac_host");
    expect(a).toMatch(/^ac_host_[A-Za-z0-9_-]{32}$/);
    expect(a).not.toBe(b);
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).not.toBe(hashToken(b));
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(generateToken("ac_cli")).toMatch(/^ac_cli_/);
    expect(generateToken("ac_pair")).toMatch(/^ac_pair_/);
  });

  it("validates exactly six digit pairing codes", () => {
    expect(isValidPairingCode("000000")).toBe(true);
    expect(isValidPairingCode("123456")).toBe(true);
    expect(isValidPairingCode("12345")).toBe(false);
    expect(isValidPairingCode("1234567")).toBe(false);
    expect(isValidPairingCode("12345a")).toBe(false);
    expect(isValidPairingCode(123456)).toBe(false);
    expect(isValidPairingCode(undefined)).toBe(false);
  });

  it("compares secrets in constant time semantics", () => {
    expect(constantTimeEqual("secret", "secret")).toBe(true);
    expect(constantTimeEqual("secret", "secreT")).toBe(false);
    expect(constantTimeEqual("secret", "secret-long")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
  });
});

describe("MemoryStateStore", () => {
  it("handles pairing codes once, expiry and host conflicts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new MemoryStateStore();
    expect(await store.setPairingCode("123456", "h_1", 1000)).toBe(true);
    expect(await store.setPairingCode("123456", "h_2", 1000)).toBe(false);
    expect(await store.setPairingCode("123456", "h_1", 1000)).toBe(true);
    expect(await store.peekPairingCode("123456")).toBe("h_1");
    expect(await store.consumePairingCode("123456")).toBe("h_1");
    expect(await store.peekPairingCode("123456")).toBeNull();
    expect(await store.consumePairingCode("123456")).toBeNull();

    expect(await store.setPairingCode("654321", "h_1", 1000)).toBe(true);
    vi.advanceTimersByTime(1001);
    expect(await store.peekPairingCode("654321")).toBeNull();
    expect(await store.consumePairingCode("654321")).toBeNull();
  });

  it("manages client token ttl, host online ttl and rate limits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new MemoryStateStore();
    const info = tokenInfo({ expiresAt: now + 2000 });
    await store.saveClientToken("hash1", info, 2000);
    expect((await store.getClientToken("hash1"))?.clientId).toBe("cli_1");
    vi.advanceTimersByTime(2001);
    expect(await store.getClientToken("hash1")).toBeNull();

    await store.setHostOnline("h_1", 500);
    expect(await store.isHostOnline("h_1")).toBe(true);
    await store.touchHostOnline("h_1", 1000);
    vi.advanceTimersByTime(600);
    expect(await store.isHostOnline("h_1")).toBe(true);
    vi.advanceTimersByTime(500);
    expect(await store.isHostOnline("h_1")).toBe(false);

    expect(await store.incrRateLimit("pair:ip", 1000)).toBe(1);
    expect(await store.incrRateLimit("pair:ip", 1000)).toBe(2);
    vi.advanceTimersByTime(1001);
    expect(await store.incrRateLimit("pair:ip", 1000)).toBe(1);
  });

  it("dedupes seq, retains the ring window and expires by ttl", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const store = new MemoryStateStore();
    expect(await store.appendEvent("s1", makeEvent(1), 5000, 3)).toBe("appended");
    expect(await store.appendEvent("s1", makeEvent(1), 5000, 3)).toBe("duplicate");
    expect(await store.appendEvent("s1", makeEvent(3), 5000, 3)).toBe("gap");
    expect(await store.appendEvent("s1", makeEvent(2), 5000, 3)).toBe("appended");
    expect(await store.appendEvent("s1", makeEvent(3), 5000, 3)).toBe("appended");
    expect(await store.appendEvent("s1", makeEvent(4), 5000, 3)).toBe("appended");
    const ring = await store.getEventsAfter("s1", 0);
    expect(ring.lastSeq).toBe(4);
    expect(ring.earliestSeq).toBe(2);
    expect(ring.events.map((e) => e.seq)).toEqual([2, 3, 4]);
    const after3 = await store.getEventsAfter("s1", 3);
    expect(after3.events.map((e) => e.seq)).toEqual([4]);

    vi.advanceTimersByTime(5001);
    const expired = await store.getEventsAfter("s1", 0);
    expect(expired.events).toEqual([]);
    expect(expired.earliestSeq).toBeNull();
    expect(expired.lastSeq).toBe(4);
  });

  it("keeps snapshots, approvals and relay pub/sub", async () => {
    const store = new MemoryStateStore();
    await store.setHostSnapshot(makeHost());
    expect((await store.listHostSnapshots()).length).toBe(1);
    const s = makeSession();
    await store.setSessionSnapshot(s, 1000);
    expect((await store.getSessionSnapshot(s.sessionId))?.sessionId).toBe(s.sessionId);
    await store.setHostApprovals("h_1", [makeApproval()]);
    expect(await store.getHostApprovals("h_1")).toHaveLength(1);

    const received: unknown[] = [];
    const unsubscribe = await store.subscribe("ch", (m) => received.push(m));
    await store.publish("ch", { kind: "event" });
    unsubscribe();
    await store.publish("ch", { kind: "event2" });
    expect(received).toEqual([{ kind: "event" }]);
  });
});

function exercisePersistentStore(store: PersistentStore, label: string) {
  describe(`${label} core table persistence`, () => {
    it("stores hosts with token lookup and status updates", async () => {
      const host = makeHost("h_p");
      await store.saveHost({
        hostId: host.hostId,
        name: host.name,
        os: host.os,
        arch: host.arch,
        agentVersion: host.agentVersion,
        status: "offline",
        lastSeenAt: now,
        tags: ["a"],
        channel: "stable",
        tokenHash: "tokhash1",
        createdAt: now,
        updatedAt: now,
      });
      expect((await store.getHost("h_p"))?.name).toBe("dev-box");
      expect((await store.findHostByTokenHash("tokhash1"))?.hostId).toBe("h_p");
      expect(await store.listHosts()).toHaveLength(1);
      await store.updateHostStatus("h_p", "online", now + 5, 12);
      const updated = await store.getHost("h_p");
      expect(updated?.status).toBe("online");
      expect(updated?.lastSeenAt).toBe(now + 5);
      expect(updated?.clockSkewMs).toBe(12);
    });

    it("stores sessions and approvals filtered by host", async () => {
      await store.saveSession(makeSession("s_a", "h_p"));
      await store.saveSession(makeSession("s_b", "h_other"));
      expect((await store.listSessions("h_p")).map((s) => s.sessionId)).toEqual(["s_a"]);
      expect(await store.listSessions()).toHaveLength(2);
      const updated = { ...makeSession("s_a", "h_p"), status: "done" as const, lastSeq: 7 };
      await store.saveSession(updated);
      expect((await store.listSessions("h_p"))[0].status).toBe("done");

      await store.saveApproval(makeApproval("a_1", "s_a"), "h_p");
      await store.saveApproval(makeApproval("a_2", "s_b"), "h_other");
      expect((await store.listApprovals(["h_p"])).map((a) => a.approvalId)).toEqual(["a_1"]);
      expect(await store.listApprovals()).toHaveLength(2);
      await store.saveApproval({ ...makeApproval("a_1", "s_a"), status: "approved", revision: 2 }, null);
      const list = await store.listApprovals(["h_p"]);
      expect(list[0].status).toBe("approved");
      expect(list[0].revision).toBe(2);
      expect(await store.listApprovals([])).toEqual([]);
    });

    it("filters allow rules by host and returns empty for empty host filters", async () => {
      await store.saveAllowRule(makeAllowRule("r_1", "s_a"), "h_p");
      await store.saveAllowRule(makeAllowRule("r_2", "s_b"), "h_other");
      expect((await store.listAllowRules(["h_p"])).map((r) => r.ruleId)).toEqual(["r_1"]);
      expect((await store.listAllowRules()).map((r) => r.ruleId).sort()).toEqual(["r_1", "r_2"]);
      expect(await store.listAllowRules([])).toEqual([]);
    });

    it("stores devices with token lookup, host filtering, touch and revoke", async () => {
      const device: PersistedDevice = {
        deviceId: "dev_p",
        clientId: "cli_p",
        clientName: "phone",
        tokenHash: "devhash1",
        hostIds: ["h_p"],
        pairedAt: now,
        lastSeenAt: now,
        expiresAt: now + 1000,
        createdAt: now,
        updatedAt: now,
      };
      await store.saveDevice(device);
      expect((await store.getDevice("dev_p"))?.clientName).toBe("phone");
      expect((await store.findDeviceByTokenHash("devhash1"))?.deviceId).toBe("dev_p");
      expect(await store.findDeviceByTokenHash("missing")).toBeNull();

      await store.saveDevice({
        ...device,
        tokenHash: "devhash2",
        clientName: "phone2",
        hostIds: ["h_p", "h_2"],
      });
      expect(await store.findDeviceByTokenHash("devhash1")).toBeNull();
      expect((await store.findDeviceByTokenHash("devhash2"))?.clientName).toBe("phone2");
      expect((await store.getDevice("dev_p"))?.hostIds).toEqual(["h_p", "h_2"]);

      await store.saveDevice({
        ...device,
        deviceId: "dev_other",
        clientId: "cli_o",
        clientName: null,
        tokenHash: "devhash3",
        hostIds: ["h_other"],
      });
      expect((await store.listDevices("h_p")).map((d) => d.deviceId)).toEqual(["dev_p"]);
      expect((await store.listDevices()).map((d) => d.deviceId).sort()).toEqual(["dev_other", "dev_p"]);

      await store.touchDevice("dev_p", now + 50, now + 5000);
      let updated = await store.getDevice("dev_p");
      expect(updated?.lastSeenAt).toBe(now + 50);
      expect(updated?.expiresAt).toBe(now + 5000);
      await store.touchDevice("dev_p", now + 60);
      updated = await store.getDevice("dev_p");
      expect(updated?.lastSeenAt).toBe(now + 60);
      expect(updated?.expiresAt).toBe(now + 5000);

      await store.revokeDevice("dev_p", now + 70);
      expect((await store.getDevice("dev_p"))?.revokedAt).toBe(now + 70);
      await store.revokeDevice("dev_p", now + 100);
      expect((await store.getDevice("dev_p"))?.revokedAt).toBe(now + 70);
      expect((await store.listDevices("h_p")).map((d) => d.revokedAt)).toEqual([now + 70]);
    });

    it("appends audit records in order and honors limit", async () => {
      await store.appendAudit({
        ts: now,
        actor: "h_p",
        actorType: "host",
        hostId: "h_p",
        action: "host_register",
        outcome: "ok",
        detail: { n: 1 },
      });
      await store.appendAudit({
        ts: now + 1,
        actor: "cli",
        actorType: "client",
        action: "pair",
        outcome: "denied",
      });
      const all = await store.listAudit();
      expect(all.map((a) => a.action)).toEqual(["host_register", "pair"]);
      expect(all[0].detail).toEqual({ n: 1 });
      const limited = await store.listAudit(1);
      expect(limited.map((a) => a.action)).toEqual(["pair"]);
    });
  });
}

exercisePersistentStore(new MemoryPersistentStore(), "MemoryPersistentStore");

describe("SqlitePersistentStore", () => {
  const dirs: string[] = [];

  function open(filename = ":memory:") {
    const store = new SqlitePersistentStore(filename);
    return store;
  }

  afterEach(async () => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("creates the core tables including allow_rules and persists across reopen", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gateway-sqlite-"));
    dirs.push(dir);
    const file = path.join(dir, "gateway.sqlite");
    const store = open(file);
    const raw = new DatabaseSync(file);
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[])
      .map((r) => r.name)
      .sort();
    expect(tables).toEqual(
      expect.arrayContaining(["allow_rules", "approvals", "audit_logs", "devices", "hosts", "sessions"]),
    );
    raw.close();

    const host = makeHost("h_sql");
    await store.saveHost({
      hostId: host.hostId,
      name: host.name,
      os: host.os,
      arch: host.arch,
      agentVersion: host.agentVersion,
      status: "online",
      lastSeenAt: now,
      tags: [],
      channel: "stable",
      tokenHash: "tok_sql",
      createdAt: now,
      updatedAt: now,
    });
    await store.saveSession(makeSession("s_sql", "h_sql"));
    await store.saveApproval(makeApproval("a_sql", "s_sql"), "h_sql");
    await store.saveAllowRule(makeAllowRule("r_sql", "s_sql"), "h_sql");
    await store.appendAudit({
      ts: now,
      actor: "h_sql",
      actorType: "host",
      action: "host_connect",
      outcome: "ok",
    });
    await store.close();

    const reopened = open(file);
    expect((await reopened.getHost("h_sql"))?.hostId).toBe("h_sql");
    expect((await reopened.findHostByTokenHash("tok_sql"))?.hostId).toBe("h_sql");
    expect((await reopened.listSessions("h_sql"))[0].sessionId).toBe("s_sql");
    expect((await reopened.listApprovals(["h_sql"]))[0].approvalId).toBe("a_sql");
    expect((await reopened.listApprovals([]))).toEqual([]);
    expect((await reopened.listAllowRules(["h_sql"]))[0].ruleId).toBe("r_sql");
    expect((await reopened.listAllowRules([]))).toEqual([]);
    expect((await reopened.listAudit())[0].action).toBe("host_connect");
    await reopened.close();
  });
});

// Run the shared contract against a fresh sqlite in-memory instance.
{
  const store = new SqlitePersistentStore(":memory:");
  exercisePersistentStore(store, "SqlitePersistentStore");
}

describe("PG schema shape", () => {
  it("declares hosts, sessions, approvals, allow_rules, devices and audit_logs tables", async () => {
    const { PG_SCHEMA_SQL } = await import("../src/storage/schema.js");
    for (const table of ["hosts", "sessions", "approvals", "allow_rules", "devices", "audit_logs"]) {
      expect(PG_SCHEMA_SQL).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(PG_SCHEMA_SQL).toContain("token_hash TEXT NOT NULL UNIQUE");
  });
});
