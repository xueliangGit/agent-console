import { afterEach, describe, expect, it } from "vitest";
import { SessionStore } from "../src/state/session-store.js";
import { HostDatabase } from "../src/storage/db.js";
import { TEST_HOST_ID, cleanupDir, fakeCapabilities, tempDir } from "./helpers.js";

const dirs: string[] = [];
const identities = {
  hostId: TEST_HOST_ID,
  name: "store-test",
  os: process.platform,
  arch: process.arch,
  agentVersion: "0.1.0",
  channel: "stable" as const,
  tags: [],
};

afterEach(() => {
  while (dirs.length) cleanupDir(dirs.pop()!);
});

describe("SessionStore persistence and resync", () => {
  it("keeps 200-event ring and reports needSnapshot for evicted ranges", () => {
    const dir = tempDir();
    dirs.push(dir);
    const db = new HostDatabase(`${dir}/store.sqlite`);
    const store = new SessionStore(db, identities);
    store.createSession({
      sessionId: "s_ringtest",
      agent: "fake",
      title: "ring",
      projectPath: "/tmp/ring",
      projectId: "p_ring",
      capabilities: fakeCapabilities,
    });
    for (let i = 1; i <= 205; i++) {
      store.emit("s_ringtest", "message.delta", { messageId: "m_1", delta: `x${i};` });
    }
    expect(store.getSession("s_ringtest")?.lastSeq).toBe(205);

    const all = store.getEvents("s_ringtest", 0);
    expect(all.needSnapshot).toBe(true);
    expect(all.omittedCount).toBe(205);
    expect(all.events).toHaveLength(0);

    const fromFive = store.getEvents("s_ringtest", 5);
    expect(fromFive.needSnapshot).toBe(false);
    expect(fromFive.events).toHaveLength(200);
    expect(fromFive.events[0].seq).toBe(6);
    expect(fromFive.events.at(-1)?.seq).toBe(205);

    const upToDate = store.getEvents("s_ringtest", 205);
    expect(upToDate.needSnapshot).toBe(false);
    expect(upToDate.events).toHaveLength(0);

    const resync = store.resync({ hostId: TEST_HOST_ID, afterSeq: { s_ringtest: 0 } });
    expect(resync.mode).toBe("needSnapshot");
    expect(resync.omittedCount).toBe(205);
    expect(resync.lastSeq.s_ringtest).toBe(205);

    const resyncDelta = store.resync({ hostId: TEST_HOST_ID, afterSeq: { s_ringtest: 200 } });
    expect(resyncDelta.mode).toBe("delta");
    expect(resyncDelta.events.map((e) => e.seq)).toEqual([201, 202, 203, 204, 205]);
    db.close();
  });

  it("restores sessions, lastSeq and approvals after restart", () => {
    const dir = tempDir();
    dirs.push(dir);
    const filename = `${dir}/restart.sqlite`;
    const db1 = new HostDatabase(filename);
    const store1 = new SessionStore(db1, identities);
    store1.createSession({
      sessionId: "s_restart1",
      agent: "fake",
      title: "restart",
      projectPath: "/tmp/restart",
      projectId: "p_restart",
      capabilities: fakeCapabilities,
    });
    store1.emit("s_restart1", "message.delta", { messageId: "m_1", delta: "hello " });
    store1.emit("s_restart1", "message.final", { messageId: "m_1", content: "hello world", role: "assistant" });
    store1.saveApproval({
      approvalId: "ap_restart1",
      sessionId: "s_restart1",
      tool: "Bash",
      command: "ls",
      risk: "low",
      status: "pending",
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      revision: 1,
    });
    store1.saveAllowRule({
      ruleId: "r_restart1",
      sessionId: "s_restart1",
      tool: "Bash",
      commandPattern: "ls",
      sourceApprovalId: "ap_restart1",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
    });
    db1.close();

    const db2 = new HostDatabase(filename);
    const store2 = new SessionStore(db2, identities);
    expect(store2.listSessions().map((s) => s.sessionId)).toEqual(["s_restart1"]);
    expect(store2.getSession("s_restart1")?.lastSeq).toBe(2);
    expect(store2.getProjection("s_restart1")?.messages.m_1?.content).toBe("hello world");
    expect(store2.getApproval("ap_restart1")?.status).toBe("pending");
    const ev = store2.emit("s_restart1", "message.delta", { messageId: "m_2", delta: "again" });
    expect(ev.seq).toBe(3);
    const snapshot = store2.bootstrapSnapshot();
    expect(snapshot.lastSeq.s_restart1).toBe(3);
    expect(snapshot.allowRules.map((r) => r.ruleId)).toEqual(["r_restart1"]);
    const needSnapshot = store2.resync({ hostId: TEST_HOST_ID, afterSeq: { s_restart1: 99 } });
    expect(needSnapshot.mode).toBe("needSnapshot");
    expect(needSnapshot.allowRules?.map((r) => r.ruleId)).toEqual(["r_restart1"]);
    const delta = store2.resync({ hostId: TEST_HOST_ID, afterSeq: { s_restart1: 2 } });
    expect(delta.mode).toBe("delta");
    expect(delta.allowRules?.map((r) => r.ruleId)).toEqual(["r_restart1"]);
    db2.close();
  });
});
