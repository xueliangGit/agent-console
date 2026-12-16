import test from "node:test";
import assert from "node:assert/strict";
import {
  approvalButtons,
  approvalCardHtml,
  approvalRiskLabel,
  approvalStatusLabel,
  blockedReasonLabel,
  buildHostList,
  capabilityEntries,
  capabilitySummary,
  connectionInfo,
  createLongPressMachine,
  escapeHtml,
  formatCountdown,
  highRiskModalHtml,
  hostStatusLabel,
  isApprovalExpired,
  messageHtml,
  messageStatusLabel,
  pendingApprovalsForSession,
  sessionActions,
  sessionCardHtml,
  sessionNeedsUser,
  sessionPriority,
  shortPath,
  sortApprovals,
  sortSessions,
  statusLabel,
  stepLabel,
} from "../public/ui-logic.js";

const caps = (overrides = {}) => ({
  attachExisting: false,
  spawn: true,
  fidelity: "structured",
  approval: "native",
  approvalShape: "binomial",
  diff: true,
  tokenUsage: true,
  modelSwitch: false,
  interrupt: true,
  resume: true,
  subagents: false,
  ...overrides,
});

const session = (overrides = {}) => ({
  sessionId: "s1",
  hostId: "h1",
  agent: "adapter-x",
  title: "会话",
  projectPath: "/tmp/project",
  projectId: "p1",
  status: "idle",
  startedAt: 1000,
  updatedAt: 1000,
  lastSeq: 0,
  unread: 0,
  pendingApprovals: [],
  dangerMode: false,
  capabilities: caps(),
  ...overrides,
});

const approval = (overrides = {}) => ({
  approvalId: "a1",
  sessionId: "s1",
  tool: "shell",
  command: "ls -la",
  risk: "low",
  status: "pending",
  expiresAt: 100_000,
  createdAt: 1000,
  revision: 1,
  ...overrides,
});

test("escapeHtml escapes special characters", () => {
  assert.equal(
    escapeHtml(`<script data-x="1">'&</script>`),
    "&lt;script data-x=&quot;1&quot;&gt;&#39;&amp;&lt;/script&gt;",
  );
  assert.equal(escapeHtml(null), "");
});

test("session priority orders need-user states first and archives last", () => {
  const waitingApproval = session({ sessionId: "a", status: "waiting_approval" });
  const waitingInput = session({ sessionId: "b", status: "waiting_input" });
  const failed = session({ sessionId: "c", status: "failed" });
  const running = session({ sessionId: "d", status: "running" });
  const idle = session({ sessionId: "e", status: "idle" });
  const done = session({ sessionId: "f", status: "done" });
  const archived = session({ sessionId: "g", status: "running", archivedAt: 5 });

  assert.equal(sessionPriority(waitingApproval), 0);
  assert.equal(sessionPriority(waitingInput), 1);
  assert.equal(sessionPriority(failed), 2);
  assert.equal(sessionPriority(running), 3);
  assert.equal(sessionPriority(idle), 4);
  assert.equal(sessionPriority(done), 5);
  assert.equal(sessionPriority(archived), 6);

  const sorted = sortSessions([done, idle, running, failed, waitingInput, archived, waitingApproval]);
  assert.deepEqual(
    sorted.map((s) => s.sessionId),
    ["a", "b", "c", "d", "e", "f", "g"],
  );
  assert.equal(sessionNeedsUser(waitingApproval), true);
  assert.equal(sessionNeedsUser(failed), true);
  assert.equal(sessionNeedsUser(running), false);
  assert.equal(sessionNeedsUser(archived), false);
});

test("pendingApprovals boosts priority and ties sort by updatedAt desc", () => {
  const withPending = session({ status: "running", pendingApprovals: ["a1"], updatedAt: 1 });
  const waitingInput = session({ status: "waiting_input", updatedAt: 9999 });
  assert.equal(sessionPriority(withPending), 0);
  const sorted = sortSessions([waitingInput, withPending]);
  assert.equal(sorted[0].sessionId, "s1");

  const old = session({ sessionId: "old", status: "idle", updatedAt: 100 });
  const newer = session({ sessionId: "new", status: "idle", updatedAt: 200 });
  assert.deepEqual(
    sortSessions([old, newer]).map((s) => s.sessionId),
    ["new", "old"],
  );
});

test("sortApprovals prioritizes high risk then createdAt", () => {
  const list = [
    approval({ approvalId: "low", risk: "low", createdAt: 5 }),
    approval({ approvalId: "high2", risk: "high", createdAt: 3 }),
    approval({ approvalId: "medium", risk: "medium", createdAt: 1 }),
    approval({ approvalId: "high1", risk: "high", createdAt: 2 }),
  ];
  assert.deepEqual(
    sortApprovals(list).map((a) => a.approvalId),
    ["high1", "high2", "medium", "low"],
  );
});

test("pendingApprovalsForSession filters by session and pending status", () => {
  const state = {
    approvals: {
      a1: approval({ approvalId: "a1", sessionId: "s1", risk: "low" }),
      a2: approval({ approvalId: "a2", sessionId: "s1", risk: "high" }),
      a3: approval({ approvalId: "a3", sessionId: "s1", status: "approved" }),
      a4: approval({ approvalId: "a4", sessionId: "s2", risk: "high" }),
    },
  };
  const pending = pendingApprovalsForSession(state, "s1");
  assert.deepEqual(pending.map((a) => a.approvalId), ["a2", "a1"]);
  assert.deepEqual(pendingApprovalsForSession(state, "missing"), []);
});

test("buildHostList sorts hosts by urgent session priority and merges state updates", () => {
  const s1 = session({ sessionId: "s1", hostId: "h1", status: "done" });
  const s2 = session({ sessionId: "s2", hostId: "h2", status: "running" });
  const state = {
    hostOrder: ["h1", "h2", "h3"],
    hosts: {
      h1: { hostId: "h1", name: "主机一", status: "online", sessions: [s1] },
      h2: { hostId: "h2", name: "主机二", status: "online", sessions: [s2] },
      h3: { hostId: "h3", name: "主机三", status: "online", sessions: [] },
    },
    sessions: {
      s1,
      s2: { ...s2, status: "waiting_approval", updatedAt: 2000 },
      s3: session({ sessionId: "s3", hostId: "h3", status: "waiting_input" }),
    },
    approvals: {
      a1: approval({ approvalId: "a1", sessionId: "s2" }),
    },
  };
  const list = buildHostList(state);
  assert.deepEqual(
    list.map((entry) => entry.host.hostId),
    ["h2", "h3", "h1"],
  );
  assert.equal(list[0].pendingCount, 1);
  assert.equal(list[0].sessions[0].sessionId, "s2");
  assert.equal(list[1].sessions[0].sessionId, "s3");
});

test("buildHostList prefers online host when priority is equal", () => {
  const state = {
    hostOrder: ["offline", "online"],
    hosts: {
      offline: {
        hostId: "offline",
        name: "A",
        status: "offline",
        sessions: [session({ sessionId: "s1", hostId: "offline", status: "idle" })],
      },
      online: {
        hostId: "online",
        name: "B",
        status: "online",
        sessions: [session({ sessionId: "s2", hostId: "online", status: "idle" })],
      },
    },
    sessions: {},
    approvals: {},
  };
  const list = buildHostList(state);
  assert.equal(list[0].host.hostId, "online");
});

test("connectionInfo maps all states", () => {
  assert.equal(connectionInfo("online").label, "已连接");
  assert.equal(connectionInfo("online").canSend, true);
  assert.equal(connectionInfo("connecting").canSend, false);
  assert.equal(connectionInfo("reconnecting").tone, "warn");
  assert.equal(connectionInfo("offline").tone, "danger");
  assert.equal(connectionInfo("auth_required").key, "auth_required");
  assert.equal(connectionInfo("idle").label, "未连接");
  assert.equal(connectionInfo(undefined).key, "idle");
});

test("approvalButtons returns three buttons for low/medium and long press for high", () => {
  const now = 5000;
  const low = approval({ risk: "low" });
  const lowButtons = approvalButtons(low, now);
  assert.deepEqual(
    lowButtons.map((b) => b.action),
    ["approve", "reject", "always_allow"],
  );
  assert.ok(lowButtons.every((b) => !b.requiresLongPress && !b.disabled));

  const medium = approvalButtons(approval({ risk: "medium" }), now);
  assert.equal(medium.length, 3);

  const high = approvalButtons(approval({ risk: "high" }), now);
  assert.deepEqual(
    high.map((b) => b.action),
    ["approve", "reject"],
  );
  assert.equal(high.find((b) => b.action === "approve").requiresLongPress, true);
  assert.equal(high.some((b) => b.action === "always_allow"), false);

  const expired = approvalButtons(approval({ risk: "low", expiresAt: 5000 }), now);
  assert.ok(expired.every((b) => b.disabled));
  const handled = approvalButtons(approval({ status: "approved" }), now);
  assert.ok(handled.every((b) => b.disabled));
  assert.equal(isApprovalExpired(approval({ expiresAt: 5000 }), now), true);
  assert.equal(isApprovalExpired(approval({ expiresAt: 5001 }), now), false);
  assert.equal(approvalRiskLabel("high"), "高危");
  assert.equal(approvalStatusLabel("approved"), "已批准");
  assert.equal(approvalStatusLabel("rejected"), "已拒绝");
  assert.equal(approvalStatusLabel("superseded"), "已被替代");
  assert.equal(formatCountdown(65_000, 5_000), "1:00");
  assert.equal(formatCountdown(4_000, 5_000), "已过期");
});

test("approvalCardHtml escapes commands and renders risk-specific actions", () => {
  const now = 5000;
  const highHtml = approvalCardHtml(
    approval({
      risk: "high",
      tool: "<tool>",
      command: "rm -rf /tmp/x && echo <script>alert(1)</script>",
      expiresAt: 50_000,
    }),
    now,
  );
  assert.match(highHtml, /class="approval-card risk-high high-risk"/);
  assert.match(highHtml, /data-action="open-high-risk"/);
  assert.match(highHtml, /data-long-press="true"/);
  assert.match(highHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(highHtml, /always_allow/);
  assert.doesNotMatch(highHtml, /<script>/);

  const lowHtml = approvalCardHtml(approval({ risk: "low", expiresAt: 50_000 }), now);
  assert.match(lowHtml, /data-action="approve"/);
  assert.match(lowHtml, /data-action="reject"/);
  assert.match(lowHtml, /data-action="always_allow"/);
  assert.doesNotMatch(lowHtml, /high-risk/);

  const expiredHtml = approvalCardHtml(approval({ expiresAt: 4000 }), now);
  assert.match(expiredHtml, /已过期/);
  assert.doesNotMatch(expiredHtml, /data-action="approve"/);
});

test("highRiskModalHtml contains wrapping command block and hold button", () => {
  const html = highRiskModalHtml(
    approval({ risk: "high", command: "echo 'a very long <command>'" }),
    5000,
  );
  assert.match(html, /modal-cmd/);
  assert.match(html, /cmd-block/);
  assert.match(html, /id="hold-approve-btn"/);
  assert.match(html, /data-long-press="true"/);
  assert.match(html, /&lt;command&gt;/);
  assert.match(html, /data-action="reject"/);
  assert.equal(highRiskModalHtml(null), "");
});

test("long press machine requires full duration and cancels on release", () => {
  const machine = createLongPressMachine({ durationMs: 1500 });
  machine.start(1000);
  assert.equal(machine.active, true);
  assert.deepEqual(machine.update(1000), { active: true, progress: 0, completed: false });
  const half = machine.update(1750);
  assert.equal(half.active, true);
  assert.equal(half.completed, false);
  assert.ok(Math.abs(half.progress - 0.5) < 1e-9);
  const cancelled = machine.cancel();
  assert.deepEqual(cancelled, { active: false, progress: 0, completed: false });
  assert.equal(machine.active, false);
  assert.deepEqual(machine.update(3000), { active: false, progress: 0, completed: false });

  machine.start(1000);
  const done = machine.update(2500);
  assert.deepEqual(done, { active: false, progress: 1, completed: true });
  assert.deepEqual(machine.update(2600), { active: false, progress: 0, completed: false });

  const custom = createLongPressMachine({ durationMs: 100 });
  custom.start(0);
  assert.equal(custom.update(50).progress, 0.5);
  assert.equal(custom.update(100).completed, true);
});

test("capability entries reflect adapter capabilities without hardcoded names", () => {
  const s = session({
    agent: "custom-adapter-name",
    capabilities: caps({
      fidelity: "exact",
      approval: "pty",
      approvalShape: "trinomial",
      modelSwitch: true,
      subagents: true,
      spawn: false,
      attachExisting: true,
    }),
  });
  const entries = capabilityEntries(s);
  const byKey = Object.fromEntries(entries.map((e) => [e.key, e]));
  assert.equal(byKey.fidelity.label, "渲染：精确还原");
  assert.equal(byKey.fidelity.enabled, true);
  assert.equal(byKey.approval.label, "审批：终端审批");
  assert.equal(byKey.approval.enabled, true);
  assert.equal(byKey.approvalShape.label, "审批按钮：三按钮");
  assert.equal(byKey.spawn.enabled, false);
  assert.equal(byKey.attachExisting.enabled, true);
  assert.equal(byKey.modelSwitch.enabled, true);
  assert.equal(byKey.subagents.enabled, true);
  const summary = capabilitySummary(s);
  assert.ok(summary.includes("渲染：精确还原"));
  assert.ok(!summary.includes("新建会话"));
  assert.ok(!JSON.stringify(summary).includes("custom-adapter-name"));

  const noApproval = capabilitySummary(
    session({ capabilities: caps({ approval: "none", spawn: false, diff: false, tokenUsage: false, interrupt: false, resume: false }) }),
  );
  assert.ok(noApproval.includes("渲染：结构化输出"));
  assert.ok(!noApproval.some((label) => label.startsWith("审批")));

  const noCaps = session({ capabilities: undefined });
  assert.equal(capabilityEntries(noCaps).length, 11);
});

test("sessionActions disables send for blocked, terminal and offline states", () => {
  assert.deepEqual(sessionActions(session({ status: "running" }), "online"), {
    canSend: true,
    canStop: true,
    canResume: false,
    canCreate: true,
  });
  const done = session({ status: "done" });
  assert.equal(sessionActions(done, "online").canSend, false);
  assert.equal(sessionActions(done, "online").canResume, true);
  assert.equal(sessionActions(done, "reconnecting").canResume, false);
  assert.equal(sessionActions(done, "reconnecting").canCreate, false);
  assert.equal(
    sessionActions(session({ status: "running", blockedReason: "login_expired" }), "online").canSend,
    false,
  );
  assert.equal(
    sessionActions(session({ status: "running", archivedAt: 5 }), "online").canSend,
    false,
  );
  assert.equal(
    sessionActions(session({ status: "done", capabilities: caps({ resume: false, attachExisting: false }) }), "online")
      .canResume,
    false,
  );
  assert.equal(sessionActions(null, "online").canCreate, true);
});

test("message, status and label helpers render safely", () => {
  assert.equal(statusLabel("waiting_approval"), "待审批");
  assert.equal(statusLabel("mystery"), "mystery");
  assert.equal(blockedReasonLabel("subscription_expired"), "订阅已过期");
  assert.equal(stepLabel(session({ step: { kind: "tool", tool: "shell" } })), "调用工具：shell");
  assert.equal(stepLabel(session({ step: { kind: "approval", tool: "shell" } })), "等待审批：shell");
  assert.equal(stepLabel(session({ step: { kind: "thinking" } })), "思考中");
  assert.equal(stepLabel(session({ step: { kind: "custom", label: "自定义" } })), "自定义");
  assert.equal(hostStatusLabel("online"), "在线");
  assert.equal(hostStatusLabel("offline"), "离线");
  assert.equal(shortPath("/a/b/c", 6), "/a/b/c");
  const shortened = shortPath("/very/long/project/path/name", 12);
  assert.equal(shortened.length, 12);
  assert.ok(shortened.startsWith("…"));

  assert.equal(messageStatusLabel({ final: false }), "生成中…");
  assert.equal(messageStatusLabel({ final: true, interrupted: true }), "已中断");
  assert.equal(messageStatusLabel({ optimistic: true, status: "sending" }), "发送中…");
  assert.equal(messageStatusLabel({ optimistic: true, status: "confirmed" }), "已送达");
  assert.equal(messageStatusLabel({ optimistic: true, status: "failed" }), "发送失败");
  assert.equal(messageStatusLabel({ final: true }), "");

  const streaming = messageHtml({
    key: "m1",
    role: "assistant",
    content: "<b>hi</b>",
    final: false,
    interrupted: false,
  });
  assert.match(streaming, /msg-assistant/);
  assert.match(streaming, /streaming/);
  assert.match(streaming, /&lt;b&gt;hi&lt;\/b&gt;/);
  assert.match(streaming, /生成中…/);
  assert.doesNotMatch(streaming, /<b>/);

  const interrupted = messageHtml({
    key: "m2",
    role: "user",
    content: "hello",
    final: true,
    interrupted: true,
  });
  assert.match(interrupted, /msg-user/);
  assert.match(interrupted, /interrupted/);
  assert.match(interrupted, /已中断/);
});

test("sessionCardHtml shows priority, pending badge, capabilities and escapes fields", () => {
  const html = sessionCardHtml(
    session({
      title: "<title>",
      status: "waiting_approval",
      pendingApprovals: ["a1"],
      blockedReason: "quota_exhausted",
      dangerMode: true,
      gapAfterSnapshot: true,
      capabilities: caps({ fidelity: "rough" }),
      projectPath: "/very/long/path/that/should/be/truncated/at/the/end/of/it",
    }),
    { pendingCount: 2, selected: true },
  );
  assert.match(html, /priority-0/);
  assert.match(html, /selected/);
  assert.match(html, /2 待审批/);
  assert.match(html, /quota_exhausted/.test(html) ? /额度已用尽/ : /额度已用尽/);
  assert.match(html, /危险模式/);
  assert.match(html, /历史不完整/);
  assert.match(html, /渲染：近似输出/);
  assert.match(html, /&lt;title&gt;/);
  assert.doesNotMatch(html, /<title>/);
});
