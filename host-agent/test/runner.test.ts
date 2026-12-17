import { afterEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { AgentAdapter } from "../src/adapters/types.js";
import { assessRisk } from "../src/executor/risk.js";
import type { Command, CommandAck } from "@agent-console/protocol";
import {
  FakeAdapter,
  TEST_HOST_ID,
  cleanupDir,
  createCore,
  fakeCapabilities,
  makeCommand,
  waitFor,
} from "./helpers.js";

const dirs: string[] = [];

function setup(opts?: { approvalTtlMs?: number }) {
  const adapter = new FakeAdapter();
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const { core, dir, db } = createCore({ registry, ...opts });
  dirs.push(dir);
  return { adapter, core, db, dir };
}

afterEach(() => {
  while (dirs.length) cleanupDir(dirs.pop()!);
});

describe("CommandRunner + approvals", () => {
  it("creates a session, dedupes by idempotencyKey and rejects bad host", async () => {
    const { core } = setup();
    const cmd = makeCommand({
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/project-a" },
    });
    const ack = await core.handleCommand(cmd);
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    expect(sessionId).toMatch(/^s_/);
    expect(core.store.getSession(sessionId)?.status).toBe("starting");

    const dup = await core.handleCommand({ ...cmd, cmdId: "cmd_second" });
    expect(dup.status).toBe("duplicate");
    expect(dup.cmdId).toBe("cmd_second");
    expect(core.store.listSessions()).toHaveLength(1);

    const badHost = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "hi" } }, sessionId, "h_other"),
    );
    expect(badHost.status).toBe("rejected");
    expect(badHost.error?.code).toBe("host_offline");
  });

  it("passes resumeNativeKey from new_session to adapter spawn", async () => {
    const { adapter, core } = setup();
    const ack = await core.handleCommand(
      makeCommand({
        action: "new_session",
        args: {
          agent: "fake",
          projectPath: "/tmp/p-resume",
          title: "Imported session",
          resumeNativeKey: "claude:claude-native-123",
        },
      }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    expect(adapter.spawnOptions.get(sessionId)?.resumeNativeKey).toBe("claude:claude-native-123");
    expect(adapter.spawnOptions.get(sessionId)?.title).toBe("Imported session");
  });

  it("enforces one active session per project+agent and max concurrency", async () => {
    const adapter = new FakeAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const { core, dir } = createCore({ registry, maxConcurrentSessions: 2 });
    dirs.push(dir);
    const first = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p" } }),
    );
    expect(first.status).toBe("accepted");
    const conflict = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p" } }),
    );
    expect(conflict.status).toBe("rejected");
    expect(conflict.error?.message).toContain("已有运行中");
    const second = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/q" } }),
    );
    expect(second.status).toBe("accepted");
    const third = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/r" } }),
    );
    expect(third.status).toBe("rejected");
    expect(third.error?.code).toBe("rate_limited");
  });

  it("handles approval lifecycle with revision conflict and expiry", async () => {
    const { core } = setup({ approvalTtlMs: 150 });
    const ack = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p" } }),
    );
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await waitFor(() => core.store.getSession(sessionId)?.status === "starting" || true);

    const sendAck = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "please need-approval" } }, sessionId),
    );
    expect(sendAck.status).toBe("accepted");
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(approval.status).toBe("pending");
    expect(approval.risk).toBe("low");
    expect(approval.revision).toBe(1);
    expect(core.store.getSession(sessionId)?.status).toBe("waiting_approval");

    const stale = await core.handleCommand(
      makeCommand(
        { action: "approve", args: { approvalId: approval.approvalId, expectedRevision: 99 } },
        sessionId,
      ),
    );
    expect(stale.status).toBe("rejected");
    expect(stale.error?.code).toBe("approval_conflict");

    const ok = await core.handleCommand(
      makeCommand(
        { action: "approve", args: { approvalId: approval.approvalId, expectedRevision: 1 } },
        sessionId,
      ),
    );
    expect(ok.status).toBe("accepted");
    const decided = core.store.getApproval(approval.approvalId);
    expect(decided?.status).toBe("approved");
    expect(decided?.revision).toBe(2);

    const again = await core.handleCommand(
      makeCommand({ action: "reject", args: { approvalId: approval.approvalId } }, sessionId),
    );
    expect(again.status).toBe("rejected");
    expect(again.error?.code).toBe("approval_conflict");

    await waitFor(() => core.store.getSession(sessionId)?.status === "idle");
    expect(core.store.getProjection(sessionId)?.messages.m_1?.content).toBe("echo:please need-approval");

    const send2 = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "second need-approval" } }, sessionId),
    );
    expect(send2.status).toBe("accepted");
    const approval2 = await waitFor(() => core.store.listPendingApprovals()[0]);
    await waitFor(() => core.store.getApproval(approval2.approvalId)?.status === "expired", {
      timeout: 3000,
      label: "approval expiry",
    });
    const afterExpire = await core.handleCommand(
      makeCommand({ action: "approve", args: { approvalId: approval2.approvalId } }, sessionId),
    );
    expect(afterExpire.status).toBe("rejected");
    expect(afterExpire.error?.code).toBe("approval_expired");
  });

  it("always_allow creates 24h rule for non-high risk, blocks high risk, supports revoke", async () => {
    const { core } = setup();
    const ack = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p" } }),
    );
    const sessionId = (ack.result as { sessionId: string }).sessionId;

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "write need-approval" } }, sessionId),
    );
    const a1 = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(a1.risk).toBe("medium");

    const always = await core.handleCommand(
      makeCommand({ action: "always_allow", args: { approvalId: a1.approvalId } }, sessionId),
    );
    expect(always.status).toBe("accepted");
    expect(core.store.getApproval(a1.approvalId)?.status).toBe("approved");
    const rules = core.store.listAllowRules();
    expect(rules).toHaveLength(1);
    const ttl = rules[0].expiresAt - rules[0].createdAt;
    expect(ttl).toBe(24 * 60 * 60 * 1000);
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle");

    // second identical approval is auto-approved by rule
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "write need-approval again" } }, sessionId),
    );
    await waitFor(() => core.store.getProjection(sessionId)?.messages.m_2?.content?.includes("echo:"));
    const approval2 = core.store.listApprovals().at(-1)!;
    expect(approval2.status).toBe("approved");
    expect(approval2.decidedOn).toBe("allow_rule");

    const revoke = await core.handleCommand(
      makeCommand({ action: "revoke_allow", args: { ruleId: rules[0].ruleId } }, sessionId),
    );
    expect(revoke.status).toBe("accepted");
    expect(core.store.getAllowRule(rules[0].ruleId)?.revokedAt).toBeTruthy();
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle");

    // high-risk command cannot be always_allow
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "danger need-approval" } }, sessionId),
    );
    const a3 = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(a3.risk).toBe("high");
    const highAlways = await core.handleCommand(
      makeCommand({ action: "always_allow", args: { approvalId: a3.approvalId } }, sessionId),
    );
    expect(highAlways.status).toBe("rejected");
    expect(highAlways.error?.message).toContain("高危");
    expect(core.store.getApproval(a3.approvalId)?.status).toBe("pending");
    await core.handleCommand(makeCommand({ action: "reject", args: { approvalId: a3.approvalId } }, sessionId));
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle");
  });

  it("rejects input when agent requires auth and validates stop expectedStatus", async () => {
    const { core } = setup();
    const ack = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p" } }),
    );
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    core.store.applyMeta(sessionId, { blockedReason: "auth_required" });
    const rejected = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "hello" } }, sessionId),
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.error?.code).toBe("agent_auth_unavailable");
    const events = core.store.getEvents(sessionId, 0).events;
    expect(events.some((e) => e.type === "message.rejected")).toBe(true);

    core.store.applyMeta(sessionId, { blockedReason: null });
    const badStop = await core.handleCommand(
      makeCommand({ action: "stop", args: { expectedStatus: "running" } }, sessionId),
    );
    expect(badStop.status).toBe("rejected");
    expect(badStop.error?.code).toBe("invalid_command");
    const stop = await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
    expect(stop.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "done");
  });

  it("keeps idempotency window of 100 entries", async () => {
    const { core } = setup();
    const first = await core.handleCommand(
      makeCommand({
        cmdId: "c0",
        idempotencyKey: "key-0",
        action: "revoke_allow",
        args: { ruleId: "missing" },
      }),
    );
    expect(first.status).toBe("rejected");
    const dup = await core.handleCommand({
      ...first,
      cmdId: "c0b",
      idempotencyKey: "key-0",
      hostId: TEST_HOST_ID,
      sessionId: null,
      action: "revoke_allow",
      args: { ruleId: "missing" },
      issuedBy: "tester",
      issuedAt: Date.now(),
    } as Command);
    expect(dup.status).toBe("duplicate");

    for (let i = 1; i <= 100; i++) {
      const ack: CommandAck = await core.handleCommand(
        makeCommand({
          cmdId: `c${i}`,
          idempotencyKey: `key-${i}`,
          action: "revoke_allow",
          args: { ruleId: "missing" },
        }),
      );
      expect(ack.status).toBe("rejected");
    }
    const evicted = await core.handleCommand(
      makeCommand({
        cmdId: "c0c",
        idempotencyKey: "key-0",
        action: "revoke_allow",
        args: { ruleId: "missing" },
      }),
    );
    expect(evicted.status).toBe("rejected");
    expect(evicted.status).not.toBe("duplicate");
  });

  it("emits user message.final events before adapter output for send_message", async () => {
    const { core } = setup();
    const ack = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p-bubble" } }),
    );
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    const send = await core.handleCommand(
      makeCommand(
        { action: "send_message", args: { text: "hello user bubble", clientMessageId: "cm-user-1" } },
        sessionId,
      ),
    );
    expect(send.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle");
    const events = core.store.getEvents(sessionId, 0).events;
    const userIdx = events.findIndex(
      (e) => e.type === "message.final" && e.payload.role === "user" && e.payload.content === "hello user bubble",
    );
    expect(userIdx).toBeGreaterThanOrEqual(0);
    const userEvent = events[userIdx];
    expect(userEvent.type === "message.final" && userEvent.payload.messageId).toMatch(/^u_/);
    expect(userEvent.type === "message.final" && userEvent.payload.clientMessageId).toBe("cm-user-1");
    const assistantIdx = events.findIndex((e) => e.type === "message.final" && e.payload.role === "assistant");
    expect(userIdx).toBeLessThan(assistantIdx);
    expect(core.store.getProjection(sessionId)?.messages[userEvent.type === "message.final" ? userEvent.payload.messageId : ""]?.role).toBe("user");
  });

  it("finalizes in-flight streaming messages as interrupted on stop", async () => {
    const { core } = setup();
    const ack = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "fake", projectPath: "/tmp/p-interrupt" } }),
    );
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    core.handleSignal(sessionId, { kind: "status", status: "running", step: { kind: "thinking" } });
    core.handleSignal(sessionId, {
      kind: "message.delta",
      messageId: "m_s_partial_1",
      delta: "half reply",
    });

    const stop = await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
    expect(stop.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "done", { label: "stopped mid-stream" });

    const events = core.store.getEvents(sessionId, 0).events;
    const deltaIdx = events.findIndex(
      (e) => e.type === "message.delta" && e.payload.messageId === "m_s_partial_1",
    );
    const finalIdx = events.findIndex(
      (e) => e.type === "message.final" && e.payload.messageId === "m_s_partial_1",
    );
    const endedIdx = events.findIndex((e) => e.type === "session.ended");
    expect(finalIdx).toBeGreaterThan(deltaIdx);
    expect(finalIdx).toBeLessThan(endedIdx);
    const finalEvent = events[finalIdx];
    expect(finalEvent.type).toBe("message.final");
    if (finalEvent.type === "message.final") {
      expect(finalEvent.payload.content).toBe("half reply");
      expect(finalEvent.payload.role).toBe("assistant");
      expect(finalEvent.payload.interrupted).toBe(true);
    }
    const message = core.store.getProjection(sessionId)!.messages["m_s_partial_1"];
    expect(message.final).toBe(true);
    expect(message.interrupted).toBe(true);
    expect(message.content).toBe("half reply");

    const resync = core.store.resync({ hostId: TEST_HOST_ID, afterSeq: { [sessionId]: 0 } });
    expect(resync.mode).toBe("delta");
    expect(
      resync.events.some(
        (e) =>
          e.type === "message.final" &&
          e.payload.messageId === "m_s_partial_1" &&
          e.payload.interrupted === true,
      ),
    ).toBe(true);
  });

  it("rejects commands for unknown session and unsupported capability", async () => {
    const { core } = setup();
    const notFound = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "hi" } }, "s_missing"),
    );
    expect(notFound.error?.code).toBe("session_not_found");
    const unknownAgent = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "nope", projectPath: "/tmp/p" } }),
    );
    expect(unknownAgent.status).toBe("rejected");
    expect(unknownAgent.error?.message).toContain("未知 Agent");
  });

  it("dedupes concurrent commands with the same idempotencyKey", async () => {
    const { adapter, core } = setup();
    const cmd = makeCommand({
      action: "new_session",
      args: { agent: "fake", projectPath: "/tmp/p-concurrent" },
    });
    const [first, second] = await Promise.all([
      core.handleCommand(cmd),
      core.handleCommand({ ...cmd, cmdId: "cmd_concurrent_second" }),
    ]);
    expect(first.status).toBe("accepted");
    expect(second.status).toBe("duplicate");
    expect(second.cmdId).toBe("cmd_concurrent_second");
    expect((second.result as { sessionId: string }).sessionId).toBe(
      (first.result as { sessionId: string }).sessionId,
    );
    expect(adapter.sessions.size).toBe(1);
    expect(core.store.listSessions()).toHaveLength(1);
  });

  it("persists idempotency results across runner restarts", async () => {
    const { core, dir, db } = setup();
    const cmd = makeCommand({
      cmdId: "c_persist",
      idempotencyKey: "idem_persist",
      action: "revoke_allow",
      args: { ruleId: "missing" },
    });
    const first = await core.handleCommand(cmd);
    expect(first.status).toBe("rejected");
    db.close();
    const reopened = createCore({ dir });
    dirs.push(dir);
    try {
      const dup = await reopened.core.handleCommand({ ...cmd, cmdId: "c_persist_retry" });
      expect(dup.status).toBe("duplicate");
      expect(dup.cmdId).toBe("c_persist_retry");
      expect(dup.error?.code).toBe("invalid_command");
    } finally {
      reopened.db.close();
    }
  });

  it("disposes spawned handle when initial prompt fails", async () => {
    let disposed = 0;
    const adapter: AgentAdapter = {
      id: "fail-send",
      displayName: "Fail Send",
      capabilities: fakeCapabilities,
      probe: async () => ({ available: true }),
      discover: async () => [],
      attach: async () => {
        throw new Error("unused");
      },
      send: async () => {},
      control: async () => {},
      spawn: async (opts) => ({
        sessionId: opts.sessionId,
        alive: true,
        send: async () => {
          throw new Error("send boom");
        },
        control: async () => {},
        dispose: async () => {
          disposed += 1;
        },
      }),
    };
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const { core, dir, db } = createCore({ registry });
    dirs.push(dir);
    const ack = await core.handleCommand(
      makeCommand({
        action: "new_session",
        args: { agent: "fail-send", projectPath: "/tmp/fail-send", initialPrompt: "hello" },
      }),
    );
    expect(ack.status).toBe("rejected");
    expect(ack.error?.message).toContain("send boom");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    expect(disposed).toBe(1);
    expect(core.runner.getHandle(sessionId)).toBeUndefined();
    expect(core.store.getSession(sessionId)?.status).toBe("failed");
    const events = core.store.getEvents(sessionId, 0).events;
    expect(events.some((e) => e.type === "message.final")).toBe(false);
    expect(events.some((e) => e.type === "message.rejected")).toBe(false);
    db.close();
  });

  it("does not record a user message when send_message delivery fails", async () => {
    let disposed = 0;
    const adapter: AgentAdapter = {
      id: "flaky-send",
      displayName: "Flaky Send",
      capabilities: fakeCapabilities,
      probe: async () => ({ available: true }),
      discover: async () => [],
      attach: async () => {
        throw new Error("unused");
      },
      send: async () => {},
      control: async () => {},
      spawn: async (opts) => ({
        sessionId: opts.sessionId,
        alive: true,
        send: async () => {
          throw new Error("delivery failed");
        },
        control: async () => {},
        dispose: async () => {
          disposed += 1;
        },
      }),
    };
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const { core, dir, db } = createCore({ registry });
    dirs.push(dir);
    const created = await core.handleCommand(
      makeCommand({
        action: "new_session",
        args: { agent: "flaky-send", projectPath: "/tmp/flaky-send" },
      }),
    );
    expect(created.status).toBe("accepted");
    const sessionId = (created.result as { sessionId: string }).sessionId;

    const send = await core.handleCommand(
      makeCommand(
        {
          action: "send_message",
          args: { text: "never delivered", clientMessageId: "cm-failed" },
        },
        sessionId,
      ),
    );
    expect(send.status).toBe("rejected");
    expect(send.error?.message).toContain("delivery failed");
    const events = core.store.getEvents(sessionId, 0).events;
    expect(
      events.some(
        (e) =>
          e.type === "message.final" &&
          e.payload.role === "user" &&
          e.payload.content === "never delivered",
      ),
    ).toBe(false);
    expect(events.some((e) => e.type === "message.rejected")).toBe(true);
    expect(core.store.getSession(sessionId)?.titleSource).toBe("auto");
    expect(disposed).toBe(0);
    db.close();
  });

  it("ignores client scope when creating always_allow rules", () => {
    const { core } = setup();
    const now = Date.now();
    core.store.createSession({
      sessionId: "s1",
      agent: "fake",
      title: "scope",
      projectPath: "/tmp/scope",
      projectId: "p_scope",
      capabilities: fakeCapabilities,
    });
    core.store.saveApproval({
      approvalId: "a_scope_inject",
      sessionId: "s1",
      tool: "Bash",
      command: "echo safe",
      risk: "low",
      status: "pending",
      expiresAt: now + 60_000,
      createdAt: now,
      revision: 1,
    });
    const res = core.approvals.decide(
      makeCommand({
        action: "always_allow",
        args: {
          approvalId: "a_scope_inject",
          scope: { tool: "other-tool", commandPattern: ".*" },
        },
      }),
    );
    expect(res.ok).toBe(true);
    const rules = core.store.listAllowRules();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      sessionId: "s1",
      tool: "Bash",
      commandPattern: "echo safe",
      sourceApprovalId: "a_scope_inject",
    });
    expect(core.approvals.matchesRule(rules[0], "s1", "Bash", "rm -rf /tmp/x", now)).toBe(false);
    expect(core.approvals.matchesRule(rules[0], "s1", "Bash", "echo safe", now)).toBe(true);
    expect(core.approvals.matchesRule(rules[0], "s2", "Bash", "echo safe", now)).toBe(false);
  });

  it("treats all allow rules literally and rejects legacy regex patterns", () => {
    const { core } = setup();
    const now = Date.now();
    const rawRule = {
      ruleId: "r_raw",
      sessionId: "s1",
      tool: "Bash",
      commandPattern: "cat a.txt",
      createdAt: now,
      expiresAt: now + 60_000,
      revokedAt: null,
    };
    expect(core.approvals.matchesRule(rawRule, "s1", "Bash", "cat a.txt", now)).toBe(true);
    expect(core.approvals.matchesRule(rawRule, "s1", "Bash", "cat axtxt", now)).toBe(false);

    core.store.saveApproval({
      approvalId: "a_scope",
      sessionId: "s1",
      tool: "Bash",
      command: "echo something",
      risk: "low",
      status: "pending",
      expiresAt: now + 60_000,
      createdAt: now,
      revision: 1,
    });
    const regexRule = {
      ...rawRule,
      ruleId: "r_regex",
      commandPattern: "echo .*",
      sourceApprovalId: "a_scope",
    };
    expect(core.approvals.matchesRule(regexRule, "s1", "Bash", "echo hello", now)).toBe(false);
    expect(core.approvals.matchesRule(regexRule, "s1", "Bash", "echo something", now)).toBe(false);
    expect(core.approvals.matchesRule(rawRule, "s1", "Bash", "printf hello", now)).toBe(false);
  });

  it("classifies separated rm recursive/force flags as high risk", () => {
    expect(assessRisk("Bash", "rm -r -f /")).toBe("high");
    expect(assessRisk("Bash", "rm -f -r /tmp/demo")).toBe("high");
    expect(assessRisk("Bash", "rm --verbose -r -f /tmp/demo")).toBe("high");
    expect(assessRisk("Bash", "rm --recursive --force /tmp/demo")).toBe("high");
    expect(assessRisk("Bash", "rm -rf /tmp/demo")).toBe("high");
    expect(assessRisk("Bash", "rm -r /")).toBe("high");
  });

  it("sorts persisted approvals without referencing nonexistent columns", () => {
    const { db } = setup();
    const later = {
      approvalId: "a_late",
      sessionId: "s_sort",
      tool: "Bash",
      command: "ls",
      risk: "low" as const,
      status: "pending" as const,
      expiresAt: 2000,
      createdAt: 1000,
      revision: 1,
    };
    const sooner = { ...later, approvalId: "a_soon", expiresAt: 1000, createdAt: 2000 };
    db.saveApproval(later);
    db.saveApproval(sooner);
    expect(db.loadApprovals("s_sort").map((a) => a.approvalId)).toEqual(["a_soon", "a_late"]);
    expect(db.loadApprovals().map((a) => a.approvalId)).toEqual(["a_soon", "a_late"]);
  });
});
