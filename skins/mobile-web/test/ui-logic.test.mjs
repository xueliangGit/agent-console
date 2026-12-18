import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  allowRuleStatus,
  allowRuleStatusLabel,
  allowRulesHtml,
  aggregateHostLocalReports,
  approvalButtons,
  buildMobileOverviewEntries,
  buildOverviewEntries,
  computeOverviewCounts,
  filterOverviewEntries,
  flattenHostLocalSessions,
  normalizeOverviewStatus,
  OVERVIEW_PAGE_SIZE,
  overviewCliOptionsHtml,
  overviewCommunicationHint,
  overviewCounts,
  overviewEntryCardHtml,
  overviewStatusLabel,
  overviewSummaryHtml,
  paginateOverviewEntries,
  sendBlockedReason,
  sortOverviewEntries,
  synchronizeOverviewApprovals,
  approvalCardHtml,
  approvalRiskLabel,
  approvalStatusLabel,
  blockedReasonLabel,
  buildAskUserAnswers,
  buildHostList,
  capabilityEntries,
  capabilitySummary,
  connectionInfo,
  createFollowBottomController,
  createLongPressMachine,
  escapeHtml,
  formatCountdown,
  formatDeviceTime,
  highRiskModalHtml,
  hostStatusLabel,
  isApprovalExpired,
  messageClassName,
  messageHtml,
  messageStatusLabel,
  isNearMessagesBottom,
  parseAskUserQuestion,
  pendingApprovalsForSession,
  resolveAskAnswer,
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
  assert.match(html, /high-risk-backdrop/);
  assert.match(html, /high-risk-modal/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /id="hold-approve-btn"/);
  assert.match(html, /data-long-press="true"/);
  assert.match(html, /&lt;command&gt;/);
  assert.match(html, /data-action="reject"/);
  assert.equal(highRiskModalHtml(null), "");
});

test("allowRulesHtml lists active/revoked/expired rules with revoke only for active", () => {
  const now = 10_000;
  const rules = [
    {
      ruleId: "r_revoked",
      sessionId: "s1",
      tool: "Write",
      commandPattern: "<script>",
      createdAt: 1000,
      expiresAt: 50_000,
      revokedAt: 5000,
    },
    {
      ruleId: "r_active",
      sessionId: "s1",
      tool: "Bash",
      commandPattern: "ls -la",
      createdAt: 2000,
      expiresAt: 70_000,
      revokedAt: null,
    },
    {
      ruleId: "r_expired",
      sessionId: "s2",
      tool: "Bash",
      commandPattern: "pwd",
      createdAt: 1000,
      expiresAt: 9000,
      revokedAt: null,
    },
  ];
  assert.equal(allowRuleStatus(rules[1], now), "active");
  assert.equal(allowRuleStatus(rules[0], now), "revoked");
  assert.equal(allowRuleStatus(rules[2], now), "expired");
  assert.equal(allowRuleStatusLabel(rules[1], now), "生效中");
  assert.equal(allowRuleStatusLabel(rules[0], now), "已撤销");
  assert.equal(allowRuleStatusLabel(rules[2], now), "已过期");

  const html = allowRulesHtml(rules, now, { includeSession: true });
  assert.match(html, /放行规则（1 生效 \/ 3）/);
  assert.match(html, /data-action="revoke-allow" data-rule-id="r_active" data-session-id="s1"/);
  assert.equal((html.match(/data-action="revoke-allow"/g) ?? []).length, 1);
  assert.match(html, /已撤销/);
  assert.match(html, /已过期/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /会话 s1/);
  assert.match(html, /会话 s2/);
  assert.ok(html.indexOf("r_active") < html.indexOf("r_expired"));
  assert.equal(allowRulesHtml([], now), "");
  assert.equal(allowRulesHtml(null, now), "");
});

test("follow-bottom controller respects upward touch and wheel intent", () => {
  const follow = createFollowBottomController();
  assert.equal(follow.following, true);
  assert.equal(isNearMessagesBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 500 }), true);
  assert.equal(isNearMessagesBottom({ scrollHeight: 1000, scrollTop: 497, clientHeight: 500 }), false);

  follow.touchStart(300);
  assert.equal(follow.touchMove(302), true);
  assert.equal(follow.touchMove(310), false);
  follow.touchEnd();

  follow.reset();
  assert.equal(follow.following, true);
  assert.equal(follow.wheel(-12), false);
  follow.reset();
  assert.equal(follow.wheel(12), true);

  follow.scrollAway();
  assert.equal(follow.following, false);
  assert.equal(
    follow.onScroll({ scrollHeight: 1000, scrollTop: 480, clientHeight: 500 }),
    false,
  );
  assert.equal(
    follow.onScroll({ scrollHeight: 1000, scrollTop: 499, clientHeight: 500 }),
    true,
  );
});

test("message class helper marks streaming, optimistic and interrupted states", () => {
  assert.match(messageClassName({ role: "user", final: true }), /msg-user/);
  assert.match(messageClassName({ role: "assistant", final: false }), /streaming/);
  assert.match(messageClassName({ role: "assistant", final: true, interrupted: true }), /interrupted/);
  assert.match(messageClassName({ role: "user", optimistic: true, status: "sending" }), /optimistic/);
});

test("mobile layout uses fixed viewport shell with internal message scrolling", () => {
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const block = (selector) => {
    const match = css.match(new RegExp(`(?:^|\\n)${selector}\\s*\\{([^}]*)\\}`));
    assert.ok(match, `missing CSS block ${selector}`);
    return match[1];
  };
  const appCss = block("\\.app");
  assert.match(appCss, /height:\s*100dvh/);
  assert.match(appCss, /overflow:\s*hidden/);
  assert.doesNotMatch(appCss, /min-height:/);
  const bodyCss = [...css.matchAll(/(?:^|\n)body\s*\{([^}]*)\}/g)]
    .map((match) => match[1])
    .find((blockText) => /100dvh/.test(blockText));
  assert.ok(bodyCss, "missing body height 100dvh block");
  assert.match(bodyCss, /height:\s*100dvh/);
  const htmlBlock = css.match(/html,\s*body\s*\{([^}]*)\}/);
  assert.ok(htmlBlock && /height:\s*100%/.test(htmlBlock[1]));
  assert.match(block("\\.messages"), /flex:\s*1/);
  assert.match(block("\\.messages"), /min-height:\s*0/);
  assert.match(block("\\.messages"), /overflow-y:\s*auto/);
  assert.match(block("\\.composer"), /flex:\s*none/);
  assert.match(block("\\.chat-topbar"), /flex:\s*none/);
  assert.match(block("\\.approvals-section"), /flex:\s*none/);
  assert.match(block("\\.session-extras"), /flex:\s*none/);
  const messagesIndex = html.indexOf('id="messages"');
  const composerIndex = html.indexOf('id="composer"');
  assert.ok(messagesIndex > 0 && composerIndex > messagesIndex);
});

test("high-risk screen is full-bleed red rather than centered dark card", () => {
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const block = (selector) => {
    const match = css.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`));
    assert.ok(match, `missing CSS block ${selector}`);
    return match[1];
  };
  const backdrop = block("\\.high-risk-backdrop");
  assert.match(backdrop, /padding:\s*0/);
  assert.match(backdrop, /align-items:\s*stretch/);
  assert.match(backdrop, /background:\s*#7f1d1d/);
  const modal = block("\\.high-risk-modal");
  assert.match(modal, /width:\s*100%/);
  assert.match(modal, /height:\s*100%/);
  assert.match(modal, /border-radius:\s*0/);
  assert.match(modal, /border:\s*none/);
});

test("mobile app restores token expiry, clears stale errors and wires rule revoke", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /setCredentials\(\{[\s\S]*?tokenExpiresAt:\s*creds\.tokenExpiresAt/);
  assert.match(app, /state\.me\?\.tokenExpiresAt/);
  const inputFn = app.slice(
    app.indexOf("function onDocumentInput"),
    app.indexOf("function onVisibilityChange"),
  );
  assert.match(inputFn, /id === "pair-code"/);
  assert.match(inputFn, /clearConnectMessages\(\)/);
  assert.match(app, /core\.revokeAllow\(ruleId/);
  assert.match(app, /action === "revoke-allow"/);
  assert.match(app, /allowRulesHtml\(/);
  assert.match(app, /prevScrollTop/);
  assert.match(app, /syncMessages\(/);
  assert.match(app, /updateMessageElement\(/);
  assert.match(app, /data-message-key/);
  assert.match(app, /createFollowBottomController\(/);
  assert.match(app, /addEventListener\(\s*"touchmove"/);
  assert.match(app, /addEventListener\(\s*"wheel"/);
  assert.match(app, /messageFollow\.following/);
  assert.doesNotMatch(app, /messagesEl\.innerHTML\s*=\s*[\s\S]{0,120}messages\.map/);
});

test("mobile app keeps credentials in background, shows current device and revokes on logout", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(app, /lockApp/);
  assert.doesNotMatch(app, /hiddenAt/);
  assert.doesNotMatch(app, /后台超过 5 分钟/);
  assert.match(app, /revokeSession/);
  assert.match(app, /deviceId/);
  assert.match(app, /当前设备/);
  assert.match(app, /formatDeviceTime\(device\.pairedAt\)/);
  assert.match(app, /formatDeviceTime\(device\.lastSeenAt\)/);
  assert.match(app, /refreshSession/);
  const modalFn = app.slice(
    app.indexOf("function connectionModalHtml"),
    app.indexOf("function adapterChoices"),
  );
  assert.match(modalFn, /当前设备/);
  assert.match(modalFn, /配对时间/);
  assert.match(modalFn, /最近活跃/);
  assert.match(modalFn, /解除配对并退出/);
  assert.match(app, /creds\.deviceId/);
  assert.match(app, /pair\.device\?\.pairedAt/);
});

test("formatDeviceTime formats device timestamps", () => {
  const ts = new Date(2026, 0, 2, 3, 4, 5).getTime();
  assert.equal(formatDeviceTime(ts), "2026-01-02 03:04");
  assert.equal(formatDeviceTime(0), "-");
  assert.equal(formatDeviceTime(null), "-");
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
  assert.equal(
    sessionActions(session({ status: "failed", capabilities: caps({ resume: true }) }), "online").canResume,
    false,
  );
  assert.equal(
    sessionActions(
      session({ status: "failed", nativeKey: "adapter-x:1", capabilities: caps({ resume: true }) }),
      "online",
    ).canResume,
    true,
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

test("AskUserQuestion renders options, collects answers and degrades malformed input", () => {
  const now = 2_000_000_000_000;
  const approval = {
    approvalId: "a_ask",
    sessionId: "s1",
    tool: "AskUserQuestion",
    command: JSON.stringify({ questions: [{ question: "选择部署环境？" }] }),
    risk: "low",
    status: "pending",
    revision: 1,
    expiresAt: now + 60_000,
    questions: [
      {
        question: "选择部署环境？",
        header: "部署",
        multiSelect: false,
        options: [
          { label: "测试环境", description: "staging" },
          { label: "生产环境", description: "production" },
        ],
      },
      {
        question: "需要哪些检查？",
        header: "检查",
        multiSelect: true,
        options: [{ label: "lint", description: "静态检查" }, { label: "test" }],
      },
    ],
  };
  const buttons = approvalButtons(approval, now);
  assert.deepEqual(
    buttons.map((b) => b.action),
    ["submit-answers", "reject"],
  );
  const parsed = parseAskUserQuestion(approval);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.questions.length, 2);
  assert.equal(parsed.questions[1].multiSelect, true);

  const html = approvalCardHtml(approval, now);
  assert.match(html, /部署/);
  assert.match(html, /选择部署环境？/);
  assert.match(html, /测试环境/);
  assert.match(html, /staging/);
  assert.match(html, /type="radio"/);
  assert.match(html, /type="checkbox"/);
  assert.match(html, /多选/);
  assert.match(html, /ask-other-input/);
  assert.match(html, /data-action="submit-answers"/);
  assert.match(html, /data-action="reject"/);
  assert.doesNotMatch(html, /always_allow/);
  assert.doesNotMatch(html, /"questions"/);

  const answers = buildAskUserAnswers(parsed.questions, [
    { selected: ["测试环境"], other: "" },
    { selected: ["lint", "test"], other: "手工验收" },
  ]);
  assert.equal(answers.ok, true);
  assert.deepEqual(answers.answers, {
    "选择部署环境？": "测试环境",
    "需要哪些检查？": "lint, test, 手工验收",
  });
  assert.equal(
    resolveAskAnswer({ options: [{ label: "A" }], multiSelect: false }, ["A"], "自己写"),
    "自己写",
  );
  const missing = buildAskUserAnswers(parsed.questions, [{ selected: [], other: "" }, {}]);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, [0, 1]);

  const legacy = parseAskUserQuestion({
    tool: "AskUserQuestion",
    command: JSON.stringify({ questions: [{ question: "旧格式" }] }),
  });
  assert.equal(legacy.valid, true);
  const legacyHtml = approvalCardHtml(
    {
      approvalId: "a_legacy",
      sessionId: "s1",
      tool: "AskUserQuestion",
      command: JSON.stringify({ questions: [{ question: "旧格式" }] }),
      risk: "low",
      status: "pending",
      revision: 1,
      expiresAt: now + 60_000,
    },
    now,
  );
  assert.match(legacyHtml, /旧格式/);
  assert.doesNotMatch(legacyHtml, /"questions"/);

  const broken = {
    approvalId: "a_broken",
    sessionId: "s1",
    tool: "AskUserQuestion",
    command: '{"questions": [bad',
    risk: "low",
    status: "pending",
    revision: 1,
    expiresAt: now + 60_000,
  };
  const brokenHtml = approvalCardHtml(broken, now);
  assert.match(brokenHtml, /ask-degraded/);
  assert.match(brokenHtml, /问题内容无法解析/);
  assert.match(brokenHtml, /data-action="reject"/);
  assert.doesNotMatch(brokenHtml, /submit-answers/);
  assert.doesNotMatch(brokenHtml, /"questions"|\[bad/);
});

test("mobile app submits AskUserQuestion answers through core.approve", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(app, /parseAskUserQuestion/);
  assert.match(app, /buildAskUserAnswers/);
  assert.match(app, /collectMobileAskAnswers/);
  assert.match(app, /submitAskAnswers/);
  assert.match(app, /action === "submit-answers"/);
  assert.match(app, /core\.approve\(approvalId, extra\?\.answers \? \{ answers: extra\.answers \} : undefined\)/);
  assert.match(app, /请回答全部问题后再提交/);
  assert.match(css, /\.ask-options/);
  assert.match(css, /\.ask-degraded/);
});

test("sendBlockedReason blocks external terminal and read-only local discovery", () => {
  assert.match(sendBlockedReason({ status: "running", extra: { source: "external-terminal" } }), /仅转发审批/);
  assert.match(sendBlockedReason({ status: "idle", extra: { readOnly: true } }), /只读记录/);
  assert.match(sendBlockedReason({ status: "idle", extra: { source: "local-discovery" } }), /请先导入\/续聊/);
  assert.match(sendBlockedReason({ status: "idle", extra: { readOnly: "true" } }), /只读记录/);
  assert.match(sendBlockedReason({ status: "done" }), /已结束/);
  assert.equal(sendBlockedReason({ status: "running" }), "");
});

test("mobile overview normalizes statuses and aggregates local reports", () => {
  assert.equal(normalizeOverviewStatus("running"), "running");
  assert.equal(normalizeOverviewStatus("starting"), "running");
  assert.equal(normalizeOverviewStatus("waiting_input"), "running");
  assert.equal(normalizeOverviewStatus("idle"), "idle");
  assert.equal(normalizeOverviewStatus("done"), "idle");
  assert.equal(normalizeOverviewStatus("failed"), "failed");
  assert.equal(normalizeOverviewStatus("anything", 1), "waiting_approval");
  assert.equal(normalizeOverviewStatus("running", 0, true), "stale");
  assert.equal(overviewStatusLabel("waiting_approval"), "等待审批");
  assert.equal(overviewStatusLabel("stale"), "残留");

  const reports = {
    h1: {
      hostId: "h1",
      total: 3,
      hasMore: true,
      generatedAt: 100,
      counts: { claude: 2, codex: 1 },
      statusCounts: { total: 3, running: 1, waiting_approval: 1, idle: 1, external: 1 },
      errors: ["warn-1"],
      sessions: [
        { id: "claude:a", cli: "claude" },
        { id: "codex:b", cli: "codex" },
      ],
    },
  };
  const flat = flattenHostLocalSessions(reports);
  assert.equal(flat.length, 2);
  assert.equal(flat[0].hostId, "h1");
  assert.equal(flat[1].hostId, "h1");
  const summary = aggregateHostLocalReports(reports);
  assert.equal(summary.total, 3);
  assert.equal(summary.loaded, 2);
  assert.equal(summary.hasMore, true);
  assert.equal(summary.generatedAt, 100);
  assert.deepEqual(summary.errors, ["warn-1"]);
  assert.equal(summary.counts.claude, 2);
  assert.equal(summary.statusCounts.waiting_approval, 1);
  assert.equal(summary.statusCounts.external, 1);
});

test("mobile overview builds entries from host state, local discovery and external overlays", () => {
  const now = 2_000_000_000_000;
  const state = {
    hostOrder: ["h1"],
    hosts: { h1: { hostId: "h1", status: "online" } },
    sessions: {
      s_wait: {
        sessionId: "s_wait",
        hostId: "h1",
        agent: "claude",
        title: "等待审批任务",
        projectPath: "/tmp/wait",
        status: "waiting_approval",
        updatedAt: now - 5000,
        lastSeq: 12,
        usage: { totalTokens: 42 },
        step: { kind: "approval", tool: "Bash" },
      },
      s_ext_host: {
        sessionId: "s_ext_host",
        hostId: "h1",
        agent: "claude",
        title: "外部重复",
        projectPath: "/tmp/ext",
        status: "running",
        updatedAt: now - 2000,
        extra: { source: "external-terminal" },
      },
      s_run: {
        sessionId: "s_run",
        hostId: "h1",
        agent: "codex",
        title: "运行任务",
        projectPath: "/tmp/run",
        status: "running",
        updatedAt: now - 1000,
      },
    },
    approvals: {
      a_wait: {
        approvalId: "a_wait",
        sessionId: "s_wait",
        tool: "Bash",
        command: "rm -rf build",
        risk: "high",
        status: "pending",
        revision: 1,
        expiresAt: now + 60_000,
      },
    },
    localSessions: {
      h1: {
        hostId: "h1",
        sessions: [
          {
            id: "claude:ext-1",
            cli: "claude",
            sessionId: "ext-1",
            hostSessionId: "s_ext_host",
            origin: "external-terminal",
            title: "外部终端 · deploy",
            projectPath: "/tmp/deploy",
            status: "waiting_approval",
            stale: false,
            updatedAt: now - 3000,
            pendingApprovals: [
              {
                approvalId: "a_ask",
                sessionId: "s_ext_host",
                tool: "AskUserQuestion",
                command: "选择环境",
                risk: "low",
                status: "pending",
                revision: 1,
                expiresAt: now + 60_000,
              },
            ],
          },
          {
            id: "codex:old-1",
            cli: "codex",
            sessionId: "old-1",
            title: "可续聊旧会话",
            projectPath: "/tmp/old",
            status: "idle",
            resumable: true,
            stale: false,
            updatedAt: now - 60_000,
            pendingApprovals: [],
          },
        ],
      },
    },
  };
  const entries = buildMobileOverviewEntries(state);
  assert.equal(entries.length, 4);
  assert.equal(entries.some((entry) => entry.key === "host:s_ext_host"), false);
  const external = entries.find((entry) => entry.key === "local:h1:claude:ext-1");
  assert.equal(external.kind, "external");
  assert.equal(external.hostId, "h1");
  assert.equal(external.sourceLabel, "外部终端");
  assert.equal(external.pendingApprovals.length, 1);
  const host = entries.find((entry) => entry.key === "host:s_wait");
  assert.equal(host.status, "waiting_approval");
  assert.equal(host.pendingApprovals.length, 1);
  assert.match(host.progressText, /seq 12/);
  assert.match(host.progressText, /tokens 42/);
  const local = entries.find((entry) => entry.key === "local:h1:codex:old-1");
  assert.equal(local.kind, "local");

  const sorted = sortOverviewEntries(entries);
  assert.equal(sorted[0].status, "waiting_approval");
  assert.equal(sorted[1].status, "waiting_approval");
  assert.equal(sorted[2].status, "running");
  assert.equal(sorted[3].status, "idle");

  assert.equal(filterOverviewEntries(entries, { status: "waiting_approval" }).length, 2);
  assert.equal(filterOverviewEntries(entries, { cli: "codex" }).length, 2);
  assert.equal(filterOverviewEntries(entries, { search: "/tmp/deploy" }).length, 1);
  assert.equal(filterOverviewEntries(entries, { search: "旧会话" }).length, 1);

  const counts = overviewCounts(entries);
  assert.equal(counts.total, 4);
  assert.equal(counts.waiting_approval, 2);
  assert.equal(counts.external, 1);
  assert.equal(counts.byCli.claude, 2);
  assert.equal(counts.byCli.codex, 2);
});

test("mobile overview merges local report meta counts and paginates", () => {
  const entries = [
    { key: "host:a", kind: "host", status: "running", cli: "claude", source: "host" },
    { key: "host:b", kind: "host", status: "waiting_approval", cli: "codex", source: "host" },
  ];
  const meta = {
    total: 10,
    hasMore: true,
    counts: { claude: 4, codex: 2 },
    statusCounts: {
      total: 10,
      running: 5,
      waiting_approval: 2,
      waiting_input: 1,
      idle: 1,
      unknown: 1,
      external: 2,
    },
  };
  const counts = computeOverviewCounts(entries, meta);
  assert.equal(counts.total, 12);
  assert.equal(counts.running, 1 + 5 + 1);
  assert.equal(counts.waiting_approval, 1 + 2);
  assert.equal(counts.external, 2);
  assert.equal(counts.unknown, 1);
  assert.equal(counts.byCli.claude, 1 + 4);
  assert.equal(counts.byCli.codex, 1 + 2);

  const summary = overviewSummaryHtml(counts);
  assert.match(summary, /总会话数/);
  assert.match(summary, /等待审批/);
  assert.match(summary, /highlight alert/);
  assert.match(summary, /Claude Code 5/);
  assert.match(summary, /外部终端 2/);
  const options = overviewCliOptionsHtml(counts, "codex");
  assert.match(options, /value="codex" selected/);
  assert.match(options, /Codex CLI \(3\)/);

  const many = Array.from({ length: 120 }, (_, i) => ({ key: `k${i}` }));
  const first = paginateOverviewEntries(many, OVERVIEW_PAGE_SIZE);
  assert.equal(first.items.length, 50);
  assert.equal(first.hasMore, true);
  assert.equal(first.remaining, 70);
  assert.equal(paginateOverviewEntries(many, 200).hasMore, false);
});

test("mobile overview synchronizes approvals and renders communication hints per source", () => {
  const now = 2_000_000_000_000;
  const entry = {
    key: "local:h1:claude:ext-1",
    kind: "external",
    source: "external-terminal",
    sourceLabel: "外部终端",
    hostId: "h1",
    sessionId: "s_ext",
    hostSessionId: "s_ext",
    localId: "claude:ext-1",
    cli: "claude",
    title: "Deploy <prod>",
    cwd: "/tmp/deploy",
    status: "waiting_approval",
    updatedAt: now - 1000,
    pendingApprovals: [
      { approvalId: "a_ask", sessionId: "", tool: "AskUserQuestion", command: "选择环境", risk: "low", status: "pending", revision: 1, expiresAt: now + 60_000 },
    ],
    local: { resumable: false, importBlockedReason: "外部终端会话由终端进程管理，无法直接导入" },
  };
  const synced = synchronizeOverviewApprovals(entry, {
    a_ask: { approvalId: "a_ask", sessionId: "s_ext", tool: "AskUserQuestion", command: "选择环境", risk: "low", status: "pending", revision: 2, expiresAt: now + 60_000 },
  });
  assert.equal(synced.pendingApprovals.length, 1);
  assert.equal(synced.pendingApprovals[0].revision, 2);
  assert.equal(synced.pendingApprovals[0].sessionId, "s_ext");
  assert.equal(synced.pendingCountHint, 1);

  const staleHint = synchronizeOverviewApprovals(entry, {});
  assert.equal(staleHint.pendingApprovals.length, 0);
  assert.equal(staleHint.pendingCountHint, 1);

  const externalHint = overviewCommunicationHint(entry);
  assert.equal(externalHint.channel, "approval-only");
  assert.equal(externalHint.canSend, false);
  assert.match(externalHint.detail, /未启用本地 socket 注入/);
  assert.match(externalHint.detail, /替代：在此直接审批\/回答，或回原终端操作/);

  const importHint = overviewCommunicationHint({
    kind: "local",
    source: "local",
    raw: { resumable: true },
    local: { resumable: true },
  });
  assert.equal(importHint.channel, "import-resume");
  assert.equal(importHint.canImport, true);
  assert.match(importHint.label, /导入\/续聊后可发消息/);

  const readOnlyHint = overviewCommunicationHint({
    kind: "local",
    source: "local",
    local: { resumable: false, importBlockedReason: "缺少项目路径或会话 ID，无法续聊" },
  });
  assert.equal(readOnlyHint.channel, "read-only");
  assert.equal(readOnlyHint.canImport, false);
  assert.match(readOnlyHint.detail, /缺少项目路径或会话 ID/);

  const hostHint = overviewCommunicationHint({ kind: "host", source: "host" });
  assert.equal(hostHint.channel, "host");
  assert.equal(hostHint.canSend, true);

  const card = overviewEntryCardHtml(synced, now);
  assert.match(card, /comm-approval-only/);
  assert.match(card, /external-terminal/);
  assert.match(card, /仅转发审批，不能在此发消息/);
  assert.match(card, /data-approval-id="a_ask"/);
  assert.match(card, /data-action="open-overview"/);
  assert.match(card, /Deploy &lt;prod&gt;/);
  assert.match(card, /待审批 1/);

  const unsyncedCard = overviewEntryCardHtml(staleHint, now);
  assert.match(unsyncedCard, /待审批数据尚未同步/);
  assert.match(unsyncedCard, /待审批 1/);

  const localCard = overviewEntryCardHtml(
    {
      key: "local:h1:codex:old-1",
      kind: "local",
      source: "local",
      sourceLabel: "本机发现",
      hostId: "h1",
      sessionId: "old-1",
      localId: "codex:old-1",
      cli: "codex",
      title: "旧会话",
      cwd: "/tmp/old",
      status: "idle",
      updatedAt: now - 60_000,
      local: { resumable: true },
    },
    now,
  );
  assert.match(localCard, /comm-import-resume/);
  assert.match(localCard, /导入并续聊/);
  assert.match(localCard, /只读发现，导入\/续聊后可发消息/);
});

test("mobile overview UI wiring renders filters, local polling and resume import", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(html, /id="main-tabs"/);
  assert.match(html, /data-action="switch-main-view" data-main-view="overview">中控台/);
  assert.match(html, /data-action="switch-main-view" data-main-view="sessions">会话/);
  assert.match(html, /id="overview-view"/);
  assert.match(html, /id="overview-summary"/);
  assert.match(html, /id="overview-status-filter"/);
  assert.match(html, /id="overview-cli-filter"/);
  assert.match(html, /id="overview-search"/);
  assert.match(html, /id="overview-scan-meta"/);
  assert.match(html, /id="overview-list"/);
  assert.match(html, /id="overview-load-more"/);
  assert.match(html, /data-action="refresh-overview"/);
  assert.match(html, /id="list-view"/);
  assert.match(app, /renderOverview/);
  assert.match(app, /refreshOverviewLocal/);
  assert.match(app, /loadMoreOverviewLocal/);
  assert.match(app, /scheduleOverviewLocalRefresh/);
  assert.match(app, /\/api\/local-sessions/);
  assert.match(app, /resumeNativeKey: `\$\{local\.cli\}:\$\{local\.sessionId\}`/);
  assert.match(app, /openOverviewEntry/);
  assert.match(app, /importLocalSession/);
  assert.match(app, /buildMobileOverviewEntries/);
  assert.match(app, /synchronizeOverviewApprovals/);
  assert.match(app, /switch-main-view/);
  assert.match(app, /refresh-overview/);
  assert.match(app, /load-more-overview/);
  assert.match(app, /open-overview/);
  assert.match(app, /overview-search/);
  assert.match(app, /overview-status-filter/);
  assert.match(app, /overview-cli-filter/);
  assert.match(app, /mainListMode/);
  assert.match(app, /overviewEntryCardHtml/);
  assert.match(css, /\.main-tabs/);
  assert.match(css, /\.overview-summary-cards/);
  assert.match(css, /\.overview-card/);
  assert.match(css, /\.overview-comm/);
  assert.match(css, /\.comm-approval-only/);
  assert.match(css, /\.overview-approvals/);
});

test("mobile PWA busts cache per build and refreshes once after update", () => {
  const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(sw, /__AC_SW_VERSION__/);
  assert.match(sw, /CACHE_PREFIX = "agent-console-shell-"/);
  assert.match(sw, /CACHE_NAME = `\$\{CACHE_PREFIX\}\$\{CACHE_VERSION\}`/);
  assert.doesNotMatch(sw, /cacheFirst/);
  assert.match(sw, /networkFirst/);
  assert.match(sw, /cache: "no-store"/);
  assert.match(sw, /self\.skipWaiting\(\)/);
  assert.match(sw, /self\.clients\.claim\(\)/);
  assert.match(sw, /SKIP_WAITING/);
  assert.match(sw, /caches\.delete/);
  assert.match(app, /updateViaCache: "none"/);
  assert.match(app, /registration\.update\(\)/);
  assert.match(app, /controllerchange/);
  assert.match(app, /window\.location\.reload\(\)/);
  assert.match(app, /visibilitychange/);
});
