import { describe, expect, it } from "vitest";
import {
  ALWAYS_ALLOW_TTL_MS,
  APPROVAL_TTL_MS,
  ApprovalSchema,
  BootstrapSnapshotSchema,
  COMMAND_ACTIONS,
  HostLocalSessionsSchema,
  LocalSessionsReportSchema,
  SnapshotPayloadSchema,
  CommandSchema,
  EVENT_TYPES,
  EventSchema,
  HOST_ONLINE_TTL_MS,
  IDEMPOTENCY_WINDOW,
  PROTOCOL_VERSION,
  ProtocolMessageSchema,
  ResyncRequestSchema,
  ResyncResponseSchema,
  SESSION_SEQ_RETENTION,
  SessionSchema,
  canTransitionSession,
  encodeMessage,
  generateSessionId,
  makeMessage,
  normalizePath,
  normalizeRemoteUrl,
  parseMessage,
  projectIdFromPath,
  projectIdFromRemote,
  protocolMismatchError,
  resolveProjectIdentity,
  safeParseMessage,
  titleFromFirstMessage,
  type Command,
  type Event,
  type Host,
  type Session,
} from "../src/index.js";

const now = 1_700_000_000_000;

function baseSession(over: Partial<Session> = {}): Session {
  return SessionSchema.parse({
    sessionId: "s_abcd1234",
    hostId: "h_test",
    agent: "claude",
    title: "demo",
    projectPath: "/tmp/demo",
    projectId: "p_123",
    status: "idle",
    startedAt: now,
    updatedAt: now,
    capabilities: {},
    ...over,
  });
}

function baseHost(over: Partial<Host> = {}): Host {
  return {
    hostId: "h_test",
    name: "dev-box",
    os: "linux",
    arch: "x64",
    agentVersion: "0.1.0",
    status: "online",
    lastSeenAt: now,
    tags: [],
    channel: "stable",
    sessions: [],
    ...over,
  };
}

describe("M0 constants", () => {
  it("matches documented protocol constants", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(SESSION_SEQ_RETENTION).toBe(200);
    expect(IDEMPOTENCY_WINDOW).toBe(100);
    expect(APPROVAL_TTL_MS).toBe(8 * 60 * 1000);
    expect(ALWAYS_ALLOW_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(HOST_ONLINE_TTL_MS).toBe(60_000);
    expect(COMMAND_ACTIONS).toEqual([
      "send_message",
      "approve",
      "reject",
      "always_allow",
      "stop",
      "new_session",
      "resume",
      "revoke_allow",
    ]);
  });
});

describe("Session model", () => {
  it("applies capability and field defaults", () => {
    const s = baseSession();
    expect(s.capabilities.fidelity).toBe("rough");
    expect(s.capabilities.approval).toBe("none");
    expect(s.capabilities.approvalShape).toBe("binomial");
    expect(s.capabilities.diff).toBe(false);
    expect(s.contextUsage).toBe(0);
    expect(s.lastSeq).toBe(0);
    expect(s.unread).toBe(0);
    expect(s.pendingApprovals).toEqual([]);
    expect(s.dangerMode).toBe(false);
    expect(s.titleSource).toBe("auto");
  });

  it("enforces the seven statuses only", () => {
    for (const status of [
      "starting",
      "idle",
      "running",
      "waiting_approval",
      "waiting_input",
      "done",
      "failed",
    ]) {
      expect(baseSession({ status: status as Session["status"] }).status).toBe(status);
    }
    expect(() => baseSession({ status: "offline" as Session["status"] })).toThrow();
    expect(() => baseSession({ contextUsage: 1.5 })).toThrow();
  });

  it("enforces allowed transitions", () => {
    expect(canTransitionSession("starting", "running")).toBe(true);
    expect(canTransitionSession("running", "waiting_approval")).toBe(true);
    expect(canTransitionSession("waiting_approval", "running")).toBe(true);
    expect(canTransitionSession("done", "running")).toBe(false);
    expect(canTransitionSession("failed", "idle")).toBe(false);
    expect(canTransitionSession("idle", "waiting_input")).toBe(false);
  });

  it("accepts extended optional identity fields", () => {
    const s = baseSession({
      threadId: "t_1",
      nativeKey: "claude:abc",
      parentSessionId: "s_parent",
      archivedAt: now,
      blockedReason: "auth_required",
      localUser: "alice",
      gapAfterSnapshot: true,
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    });
    expect(s.nativeKey).toBe("claude:abc");
    expect(s.usage?.totalTokens).toBe(3);
  });
});

describe("Event model", () => {
  const base = { seq: 1, sessionId: "s_abcd1234", ts: now };
  const samples: Event[] = [
    { ...base, type: "message.delta", payload: { messageId: "m1", delta: "hi" } },
    { ...base, type: "message.final", payload: { messageId: "m1", content: "hi", role: "assistant" } },
    { ...base, type: "tool.requested", payload: { toolCallId: "t1", tool: "Bash", command: "ls" } },
    { ...base, type: "tool.result", payload: { toolCallId: "t1", ok: true, output: "ok" } },
    {
      ...base,
      type: "diff.updated",
      payload: { files: [{ path: "a.ts", additions: 1, deletions: 0 }] },
    },
    {
      ...base,
      type: "approval.requested",
      payload: {
        approval: {
          approvalId: "a_1",
          sessionId: "s_abcd1234",
          tool: "Bash",
          command: "rm -rf /tmp/x",
          risk: "high",
          status: "pending",
          expiresAt: now + 1000,
          createdAt: now,
          revision: 1,
        },
      },
    },
    {
      ...base,
      type: "approval.resolved",
      payload: { approvalId: "a_1", status: "approved", revision: 2 },
    },
    { ...base, type: "session.status", payload: { status: "running", step: { kind: "thinking" } } },
    { ...base, type: "session.ended", payload: { reason: "exit", exitCode: 0 } },
    {
      ...base,
      type: "host.status",
      payload: { hostId: "h_test", status: "offline", lastSeenAt: now },
    },
    {
      ...base,
      type: "subagent.spawned",
      payload: { childSessionId: "s_child", parentSessionId: "s_abcd1234" },
    },
    {
      ...base,
      type: "message.rejected",
      payload: { reason: "input_too_large", actualLength: 30000, limit: 20000 },
    },
    { ...base, type: "allow.list", payload: { rules: [] } },
  ];

  it("covers every event type in the schema union", () => {
    expect(samples.map((e) => e.type).sort()).toEqual([...EVENT_TYPES].sort());
    for (const e of samples) {
      expect(EventSchema.parse(e).type).toBe(e.type);
    }
  });

  it("accepts interrupted marker on message.final", () => {
    const parsed = EventSchema.parse({
      ...base,
      type: "message.final",
      payload: { messageId: "m1", content: "partial", role: "assistant", interrupted: true },
    });
    expect(parsed.type).toBe("message.final");
    if (parsed.type === "message.final") expect(parsed.payload.interrupted).toBe(true);
  });

  it("rejects seq <= 0 and unknown types", () => {
    expect(() =>
      EventSchema.parse({ ...samples[0], seq: 0 }),
    ).toThrow();
    expect(() =>
      EventSchema.parse({ ...samples[0], type: "message.unknown" }),
    ).toThrow();
  });
});

describe("Command model + idempotency", () => {
  const base = {
    cmdId: "c1",
    idempotencyKey: "idem-1",
    hostId: "h_test",
    sessionId: "s_abcd1234",
    issuedBy: "user-1",
    issuedAt: now,
  };
  const commands: Command[] = [
    { ...base, action: "send_message", args: { text: "hello" } },
    { ...base, action: "approve", args: { approvalId: "a_1", expectedRevision: 1 } },
    { ...base, action: "reject", args: { approvalId: "a_1", expectedRevision: 1 } },
    { ...base, action: "always_allow", args: { approvalId: "a_1", expectedRevision: 1 } },
    { ...base, action: "stop", args: { expectedStatus: "running" } },
    {
      ...base,
      sessionId: null,
      action: "new_session",
      args: { agent: "claude", projectPath: "/tmp/demo" },
    },
    { ...base, action: "resume", args: {} },
    { ...base, action: "revoke_allow", args: { ruleId: "r_1" } },
  ];

  it("validates all eight actions", () => {
    for (const c of commands) {
      const parsed = CommandSchema.parse(c);
      expect(parsed.action).toBe(c.action);
      expect(parsed.idempotencyKey).toBe("idem-1");
    }
  });

  it("rejects bad args and missing idempotencyKey", () => {
    expect(() =>
      CommandSchema.parse({ ...base, action: "send_message", args: { text: "" } }),
    ).toThrow();
    expect(() =>
      CommandSchema.parse({ ...base, action: "send_message", args: { text: "x".repeat(20001) } }),
    ).toThrow();
    expect(() =>
      CommandSchema.parse({ ...base, action: "approve", args: {} }),
    ).toThrow();
    expect(() =>
      CommandSchema.parse({ ...base, action: "rm_rf", args: {} }),
    ).toThrow();
    const { idempotencyKey: _omit, ...noKey } = base;
    expect(() =>
      CommandSchema.parse({ ...noKey, action: "stop", args: {} }),
    ).toThrow();
  });

  it("rejects approval without expiry or invalid risk", () => {
    expect(() =>
      EventSchema.parse({
        seq: 1,
        sessionId: "s_1",
        ts: now,
        type: "approval.requested",
        payload: {
          approval: {
            approvalId: "a_1",
            sessionId: "s_1",
            tool: "Bash",
            command: "ls",
            risk: "critical",
            status: "pending",
            expiresAt: now,
            createdAt: now,
            revision: 1,
          },
        },
      }),
    ).toThrow();
  });
});

describe("Protocol envelope", () => {
  const host = baseHost();
  const snapshot = BootstrapSnapshotSchema.parse({
    protocolVersion: PROTOCOL_VERSION,
    serverTs: now,
    host,
    hosts: [host],
    approvals: [],
    lastSeq: { s_abcd1234: 3 },
    push: "none",
  });

  it("round-trips all nine message types", () => {
    const messages = [
      makeMessage("hello", { role: "client", lastSeq: { s_abcd1234: 2 } }),
      makeMessage("hello.ok", {
        protocolVersion: PROTOCOL_VERSION,
        connectionId: "conn-1",
        heartbeatIntervalMs: 20_000,
        heartbeatJitterMs: 5_000,
        push: "none",
        snapshot,
      }),
      makeMessage("event", {
        events: [
          {
            seq: 1,
            sessionId: "s_abcd1234",
            ts: now,
            type: "session.status",
            payload: { status: "running" },
          },
        ],
      }),
      makeMessage("command", {
        cmdId: "c1",
        idempotencyKey: "idem-1",
        hostId: "h_test",
        sessionId: "s_abcd1234",
        action: "send_message",
        args: { text: "hello" },
        issuedBy: "u1",
        issuedAt: now,
      }),
      makeMessage("ack", {
        refId: "c1",
        ok: true,
        command: { cmdId: "c1", idempotencyKey: "idem-1", status: "accepted" },
      }),
      makeMessage("ping", { ts: now }),
      makeMessage("pong", { ts: now, echoTs: now }),
      makeMessage("error", protocolMismatchError(PROTOCOL_VERSION)),
      makeMessage("snapshot", { host, approvals: [], allowRules: [] }),
    ];
    for (const m of messages) {
      const wire = encodeMessage(m);
      expect(parseMessage(wire)).toEqual(m);
      expect(ProtocolMessageSchema.parse(m).type).toBe(m.type);
    }
    expect(messages).toHaveLength(9);
  });

  it("rejects wrong protocol version and unknown type", () => {
    const bad = { ...makeMessage("ping", { ts: now }), v: 99 };
    const r = safeParseMessage(JSON.stringify(bad));
    expect(r.success).toBe(false);
    const r2 = safeParseMessage(JSON.stringify({ ...makeMessage("ping", { ts: now }), type: "nope" }));
    expect(r2.success).toBe(false);
    const r3 = safeParseMessage("not json");
    expect(r3.success).toBe(false);
  });
});

describe("Bootstrap and resync", () => {
  it("validates snapshot and resync payloads", () => {
    const host = baseHost();
    const snap = BootstrapSnapshotSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      serverTs: now,
      host,
      hosts: [host],
      approvals: [
        {
          approvalId: "a_1",
          sessionId: "s_abcd1234",
          tool: "Bash",
          command: "ls",
          risk: "low",
          status: "pending",
          expiresAt: now + 1000,
          createdAt: now,
          revision: 1,
        },
      ],
      lastSeq: { s_abcd1234: 0 },
      push: "webpush",
      focusSessionId: "s_abcd1234",
      allowRules: [
        {
          ruleId: "r_1",
          sessionId: "s_abcd1234",
          tool: "Bash",
          commandPattern: "ls",
          createdAt: now,
          expiresAt: now + 1000,
          revokedAt: null,
        },
      ],
    });
    expect(snap.hosts[0].hostId).toBe("h_test");
    expect(snap.allowRules[0].ruleId).toBe("r_1");

    const snapDefault = BootstrapSnapshotSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      serverTs: now,
      host,
      hosts: [host],
    });
    expect(snapDefault.allowRules).toEqual([]);

    const snapshotMsg = makeMessage("snapshot", {
      host,
      approvals: [],
      allowRules: snap.allowRules,
    });
    expect(parseMessage(encodeMessage(snapshotMsg))).toEqual(snapshotMsg);

    expect(ResyncRequestSchema.parse({ hostId: "h_test", afterSeq: { s_abcd1234: 1 } }).hostId).toBe(
      "h_test",
    );
    const res = ResyncResponseSchema.parse({
      mode: "needSnapshot",
      events: [],
      lastSeq: {},
      omittedCount: 5,
      serverTs: now,
      allowRules: snap.allowRules,
    });
    expect(res.mode).toBe("needSnapshot");
    expect(res.allowRules?.[0]?.ruleId).toBe("r_1");
  });
});

describe("Identity helpers", () => {
  it("normalizes paths including ~ expansion, .. and trailing slash", () => {
    expect(normalizePath("/home//a/b/../c/")).toBe("/home/a/c");
    expect(normalizePath("~/demo/")).toMatch(/\/demo$/);
    expect(normalizePath("~/demo/")).not.toContain("~");
  });

  it("normalizes git remotes", () => {
    expect(normalizeRemoteUrl("git@GitHub.com:Org/Repo.git")).toBe("github.com/Org/Repo");
    expect(normalizeRemoteUrl("https://user@GitHub.com/Org/Repo.git")).toBe(
      "github.com/Org/Repo",
    );
    expect(normalizeRemoteUrl("https://github.com/org/repo/")).toBe("github.com/org/repo");
  });

  it("derives stable projectId from git remote first, path fallback second", async () => {
    const a = await resolveProjectIdentity("/work/a", {
      readRemote: async () => "git@github.com:Acme/App.git",
    });
    const b = await resolveProjectIdentity("/other/clone", {
      readRemote: async () => "https://github.com/Acme/App",
    });
    expect(a.projectId).toBe(b.projectId);
    expect(a.remoteOrigin).toBe("github.com/Acme/App");
    expect(projectIdFromRemote("git@x.com:a/b.git")).toMatch(/^p_[0-9a-f]{16}$/);

    const c = await resolveProjectIdentity("/work/none/", { readRemote: async () => null });
    expect(c.projectId).toBe(projectIdFromPath("/work/none"));
    expect(c.remoteOrigin).toBeUndefined();
  });

  it("generates sessionId as s_ + 8 base32 chars", () => {
    const id = generateSessionId(now);
    expect(id).toMatch(/^s_[a-z2-7]{8}$/);
    expect(generateSessionId(now)).not.toBe(id);
  });

  it("titles from first message within 30 chars", () => {
    expect(titleFromFirstMessage("  hello   world  ")).toBe("hello world");
    expect(titleFromFirstMessage("a".repeat(40))).toHaveLength(31);
  });
});

describe("AskUserQuestion protocol models", () => {
  it("parses ask questions with defaults and answer payloads", () => {
    const approval = ApprovalSchema.parse({
      approvalId: "a_ask",
      sessionId: "s_abcd1234",
      tool: "AskUserQuestion",
      command: "问答：选择环境",
      risk: "low",
      status: "pending",
      expiresAt: now + 1000,
      createdAt: now,
      questions: [
        {
          question: "选择部署环境？",
          header: "部署",
          options: [{ label: "测试环境", description: "staging" }, { label: "生产环境" }],
        },
      ],
    });
    expect(approval.questions?.[0]?.multiSelect).toBe(false);
    expect(approval.questions?.[0]?.options?.[1]).toEqual({ label: "生产环境", description: "" });

    const decided = ApprovalSchema.parse({
      ...approval,
      status: "approved",
      answers: { "选择部署环境？": "测试环境" },
    });
    expect(decided.answers?.["选择部署环境？"]).toBe("测试环境");
  });

  it("accepts answers in approve commands", () => {
    const cmd = CommandSchema.parse({
      cmdId: "c1",
      idempotencyKey: "k1",
      hostId: "h_test",
      sessionId: "s_abcd1234",
      action: "approve",
      args: { approvalId: "a_ask", expectedRevision: 1, answers: { Q1: "A1" } },
      issuedBy: "debug-web",
      issuedAt: now,
    });
    expect(cmd.action).toBe("approve");
    if (cmd.action === "approve") {
      expect(cmd.args.answers).toEqual({ Q1: "A1" });
    }
  });
});

describe("local sessions protocol models", () => {
  const reportInput = {
    generatedAt: now,
    sessions: [
      {
        id: "claude:local-1",
        cli: "claude",
        sessionId: "local-1",
        title: "本地会话",
        projectPath: "/tmp/local",
        status: "running",
        statusSource: "file-mtime",
        evidence: ["session-jsonl"],
        resumable: true,
        updatedAt: now,
        lastActivityAt: now,
        pendingApprovals: [
          {
            approvalId: "a_local",
            tool: "Bash",
            command: "echo hi",
            status: "pending",
            revision: 2,
          },
        ],
      },
    ],
  };

  it("parses local session reports with defaults and host-scoped bootstrap entries", () => {
    const report = LocalSessionsReportSchema.parse(reportInput);
    expect(report.sessions[0]).toMatchObject({
      id: "claude:local-1",
      status: "running",
      resumable: true,
      stale: false,
    });
    expect(report.sessions[0].origin).toBeUndefined();
    expect(report.sessions[0].pendingApprovals[0]).toMatchObject({
      approvalId: "a_local",
      sessionId: "",
      risk: "low",
      expiresAt: 0,
    });
    expect(report.errors).toEqual([]);
    expect(report.counts).toEqual({});
    expect(report.total).toBe(0);
    expect(report.hasMore).toBe(false);

    const hostLocal = HostLocalSessionsSchema.parse({ ...reportInput, hostId: "h_test" });
    expect(hostLocal.hostId).toBe("h_test");
    expect(() => HostLocalSessionsSchema.parse(reportInput)).toThrow();

    const snapshot = SnapshotPayloadSchema.parse({
      host: baseHost(),
      localSessions: reportInput,
    });
    expect(snapshot.localSessions?.sessions[0]?.id).toBe("claude:local-1");

    const bootstrap = BootstrapSnapshotSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      serverTs: now,
      host: baseHost(),
      hosts: [baseHost()],
      localSessions: [hostLocal],
    });
    expect(bootstrap.localSessions).toHaveLength(1);
    expect(bootstrap.localSessions[0]?.hostId).toBe("h_test");
  });

  it("defaults bootstrap localSessions to an empty array when omitted", () => {
    const bootstrap = BootstrapSnapshotSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      serverTs: now,
      host: baseHost(),
      hosts: [baseHost()],
    });
    expect(bootstrap.localSessions).toEqual([]);
  });
});
