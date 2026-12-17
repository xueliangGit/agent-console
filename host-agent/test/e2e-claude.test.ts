import { afterEach, describe, expect, it } from "vitest";
import { createDefaultRegistry } from "../src/adapters/register-defaults.js";
import {
  cleanupDir,
  createCore,
  makeCommand,
  mockCliPath,
  tempDir,
  waitFor,
} from "./helpers.js";

const dirs: string[] = [];
const cores: Array<{ dispose(): Promise<void> }> = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  for (const c of cores.splice(0)) await c.dispose().catch(() => {});
  while (dirs.length) cleanupDir(dirs.pop()!);
});

function setup() {
  setEnv("CLAUDE_BIN", mockCliPath());
  delete process.env.CLAUDE_DANGEROUS_MODE;
  const registry = createDefaultRegistry();
  const { core, dir, db } = createCore({ registry });
  dirs.push(dir);
  cores.push(core);
  return { core, registry, db };
}

async function newClaudeSession(core: ReturnType<typeof setup>["core"], projectName = "proj") {
  const projectDir = tempDir(`claude-${projectName}-`);
  dirs.push(projectDir);
  const ack = await core.handleCommand(
    makeCommand({ action: "new_session", args: { agent: "claude", projectPath: projectDir } }),
  );
  expect(ack.status).toBe("accepted");
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await waitFor(() => core.store.getSession(sessionId)?.status === "idle", {
    timeout: 8000,
    label: "claude init idle",
  });
  return { sessionId, projectDir };
}

function allMessageContent(core: ReturnType<typeof setup>["core"], sessionId: string): string {
  const proj = core.store.getProjection(sessionId);
  if (!proj) return "";
  return Object.values(proj.messages)
    .map((m) => m.content)
    .join("\n");
}

describe("Claude Code adapter with mock CLI (hooks + stream-json)", () => {
  it("probes the CLI and reports version/binary", async () => {
    const { registry } = setup();
    const claude = registry.get("claude")!;
    const probe = await claude.probe();
    expect(probe.available).toBe(true);
    expect(probe.version).toBe("2.1.0");
    expect(probe.binary).toBe(mockCliPath());
    expect(claude.capabilities.fidelity).toBe("structured");
    expect(claude.capabilities.approval).toBe("native");
    expect(claude.capabilities.approvalShape).toBe("trinomial");
    expect(registry.get("pty")).toBeTruthy();
    expect(registry.isFallback("pty")).toBe(true);
  });

  it("streams a no-tool turn and records meta/usage/title", async () => {
    const { core } = setup();
    const { sessionId } = await newClaudeSession(core);
    const send = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "hello mock no-tool" } }, sessionId),
    );
    expect(send.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：hello mock no-tool"), {
      timeout: 8000,
      label: "no-tool final message",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle after turn" });
    const session = core.store.getSession(sessionId)!;
    expect(session.nativeKey).toMatch(/^claude:mock-/);
    expect(session.model).toBe("mock-sonnet");
    expect(session.usage?.inputTokens).toBeGreaterThan(0);
    expect(session.titleSource).toBe("first_message");
    expect(session.title).toContain("hello mock");
    const keys = Object.keys(core.store.getProjection(sessionId)!.messages);
    expect(keys.some((k) => new RegExp(`^m_${sessionId}_[a-z0-9]{8}_1`).test(k))).toBe(true);
    expect(keys.some((k) => k.startsWith("u_"))).toBe(true);
  }, 15_000);

  it("runs hook approval lifecycle: approve, reject, revision conflict and always_allow", async () => {
    const { core } = setup();
    const { sessionId } = await newClaudeSession(core, "approval");

    // tool request -> waiting approval via PreToolUse hook
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "list files please" } }, sessionId),
    );
    const approval = await waitFor(
      () => core.store.listPendingApprovals().find((a) => a.sessionId === sessionId),
      { timeout: 8000, label: "hook approval pending" },
    );
    expect(approval.tool).toBe("Bash");
    expect(approval.command).toBe("ls -la");
    expect(approval.risk).toBe("low");
    expect(core.store.getSession(sessionId)?.status).toBe("waiting_approval");

    const conflict = await core.handleCommand(
      makeCommand(
        { action: "approve", args: { approvalId: approval.approvalId, expectedRevision: 7 } },
        sessionId,
      ),
    );
    expect(conflict.status).toBe("rejected");
    expect(conflict.error?.code).toBe("approval_conflict");

    const approve = await core.handleCommand(
      makeCommand({ action: "always_allow", args: { approvalId: approval.approvalId } }, sessionId),
    );
    expect(approve.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 Bash 已执行"), {
      timeout: 8000,
      label: "tool executed after allow",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle after tool" });
    const toolCalls = Object.values(core.store.getProjection(sessionId)!.toolCalls);
    expect(toolCalls.length).toBeGreaterThanOrEqual(1);
    expect(toolCalls[0].tool).toBe("Bash");
    expect(toolCalls[0].status).toBe("completed");
    const rules = core.store.listAllowRules();
    expect(rules).toHaveLength(1);

    // second request with same tool/command auto-approved by rule (no manual approval)
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "list again" } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：list again"), {
      timeout: 8000,
      label: "auto approved turn finished",
    });
    const autoApproved = core.store
      .listApprovals()
      .filter((a) => a.sessionId === sessionId)
      .find((a) => a.decidedOn === "allow_rule");
    expect(autoApproved?.status).toBe("approved");
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle after auto approve" });

    // revoke rule then high-risk command rejected by user
    const revoke = await core.handleCommand(
      makeCommand({ action: "revoke_allow", args: { ruleId: rules[0].ruleId } }, sessionId),
    );
    expect(revoke.status).toBe("accepted");
    expect(core.store.getAllowRule(rules[0].ruleId)?.revokedAt).toBeTruthy();

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "danger operation" } }, sessionId),
    );
    const highApproval = await waitFor(
      () =>
        core.store
          .listPendingApprovals()
          .find((a) => a.sessionId === sessionId && a.command.includes("rm -rf")),
      { timeout: 8000, label: "high risk approval" },
    );
    expect(highApproval.risk).toBe("high");
    const highAlways = await core.handleCommand(
      makeCommand({ action: "always_allow", args: { approvalId: highApproval.approvalId } }, sessionId),
    );
    expect(highAlways.status).toBe("rejected");
    const reject = await core.handleCommand(
      makeCommand({ action: "reject", args: { approvalId: highApproval.approvalId } }, sessionId),
    );
    expect(reject.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("权限被拒绝"), {
      timeout: 8000,
      label: "denied message",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle after reject" });
  }, 25_000);

  it("round-trips AskUserQuestion answers through PreToolUse updatedInput", async () => {
    const { core } = setup();
    const { sessionId } = await newClaudeSession(core, "ask");
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "ask a question" } }, sessionId),
    );
    const approval = await waitFor(
      () => core.store.listPendingApprovals().find((a) => a.tool === "AskUserQuestion"),
      { timeout: 8000, label: "ask approval" },
    );
    expect(approval.risk).toBe("low");
    expect(approval.questions?.[0]?.question).toBe("选择部署环境？");
    expect(approval.command).not.toContain('"questions"');

    const missing = await core.handleCommand(
      makeCommand({ action: "approve", args: { approvalId: approval.approvalId } }, sessionId),
    );
    expect(missing.status).toBe("rejected");
    expect(missing.error?.message).toContain("请回答全部问题");

    const approved = await core.handleCommand(
      makeCommand(
        {
          action: "approve",
          args: {
            approvalId: approval.approvalId,
            expectedRevision: approval.revision,
            answers: { "选择部署环境？": "生产环境" },
          },
        },
        sessionId,
      ),
    );
    expect(approved.status).toBe("accepted");
    await waitFor(
      () => allMessageContent(core, sessionId).includes('"选择部署环境？":"生产环境"'),
      { timeout: 8000, label: "ask answer echoed" },
    );
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle after ask" });

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "ask again" } }, sessionId),
    );
    const second = await waitFor(
      () => core.store.listPendingApprovals().find((a) => a.sessionId === sessionId),
      { timeout: 8000, label: "second ask approval" },
    );
    const rejected = await core.handleCommand(
      makeCommand(
        { action: "reject", args: { approvalId: second.approvalId, reason: "先不回答" } },
        sessionId,
      ),
    );
    expect(rejected.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("权限被拒绝"), {
      timeout: 8000,
      label: "ask rejection path",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle after ask reject" });
  }, 25_000);

  it("emits diff.updated for Write tool and supports initialPrompt", async () => {
    const { core } = setup();
    const projectDir = tempDir("claude-write-");
    dirs.push(projectDir);
    const ack = await core.handleCommand(
      makeCommand({
        action: "new_session",
        args: { agent: "claude", projectPath: projectDir, initialPrompt: "no-tool hi" },
      }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：no-tool hi"), {
      timeout: 8000,
      label: "initial prompt handled",
    });

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "write a file" } }, sessionId),
    );
    const approval = await waitFor(
      () => core.store.listPendingApprovals().find((a) => a.sessionId === sessionId),
      { timeout: 8000, label: "write approval" },
    );
    expect(approval.tool).toBe("Write");
    await core.handleCommand(
      makeCommand({ action: "approve", args: { approvalId: approval.approvalId } }, sessionId),
    );
    await waitFor(() => core.store.getProjection(sessionId)?.diff !== null, {
      timeout: 8000,
      label: "diff updated",
    });
    const diff = core.store.getProjection(sessionId)!.diff!;
    expect(diff.files[0].path).toBe("demo.txt");
    await waitFor(() => allMessageContent(core, sessionId).includes("已写入 demo.txt"), {
      timeout: 8000,
      label: "write final text",
    });
  }, 20_000);

  it("stops, resumes with idle state and unique messageIds, and finishes lifecycle", async () => {
    const { core } = setup();
    const { sessionId } = await newClaudeSession(core, "lifecycle");
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "before resume no-tool" } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：before resume no-tool"), {
      timeout: 8000,
      label: "first turn before stop",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle before stop" });
    const beforeMessages = core.store.getProjection(sessionId)!.messages;
    const beforeAssistantIds = Object.keys(beforeMessages).filter((id) => id.startsWith(`m_${sessionId}_`));
    expect(beforeAssistantIds.length).toBeGreaterThan(0);
    expect(Object.values(beforeMessages).some((m) => m.role === "user" && m.content === "before resume no-tool")).toBe(true);

    const stop = await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
    expect(stop.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "done", {
      timeout: 8000,
      label: "stopped session done",
    });
    const ended = core.store.getEvents(sessionId, 0).events.find((e) => e.type === "session.ended");
    expect(ended).toBeTruthy();
    expect(ended && ended.type === "session.ended" && ended.payload.reason).toBe("stopped");

    const resume = await core.handleCommand(makeCommand({ action: "resume", args: {} }, sessionId));
    expect(resume.status).toBe("accepted");
    await waitFor(() => {
      const s = core.store.getSession(sessionId);
      return s?.status === "idle" && s.step === null;
    }, { timeout: 8000, label: "resumed session idle after init" });
    expect(core.store.getSession(sessionId)?.status).toBe("idle");

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "after resume no-tool" } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：after resume no-tool"), {
      timeout: 8000,
      label: "resumed turn handled",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "idle after resumed turn" });

    const afterProjection = core.store.getProjection(sessionId)!;
    const afterAssistantIds = Object.keys(afterProjection.messages).filter((id) => id.startsWith(`m_${sessionId}_`));
    expect(afterAssistantIds.length).toBeGreaterThan(beforeAssistantIds.length);
    expect(new Set(afterAssistantIds).size).toBe(afterAssistantIds.length);
    for (const id of beforeAssistantIds) {
      expect(afterAssistantIds).toContain(id);
    }
    expect(Object.values(afterProjection.messages).some((m) => m.content.includes("已完成：before resume no-tool"))).toBe(true);
    expect(Object.values(afterProjection.messages).some((m) => m.content.includes("已完成：after resume no-tool"))).toBe(true);
    // new generation message id differs from the pre-resume one
    const newIds = afterAssistantIds.filter((id) => !beforeAssistantIds.includes(id));
    expect(newIds.some((id) => beforeAssistantIds.every((oldId) => oldId !== id))).toBe(true);
    expect(newIds.some((id) => /^m_s_.+_[a-z0-9]{8}_1/.test(id))).toBe(true);

    await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
    await waitFor(() => core.store.getSession(sessionId)?.status === "done", { label: "final stop" });
  }, 25_000);

  it("finalizes a partial assistant stream as interrupted on mid-stream stop and after resume", async () => {
    const { core } = setup();
    const { sessionId } = await newClaudeSession(core, "interrupt");
    const longPrompt = `no-tool ${"x".repeat(800)}`;
    const send = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: longPrompt } }, sessionId),
    );
    expect(send.status).toBe("accepted");
    const partial = await waitFor(
      () => {
        const proj = core.store.getProjection(sessionId)!;
        return Object.values(proj.messages).find(
          (m) => m.role === "assistant" && !m.final && m.content.length > 0,
        );
      },
      { timeout: 5000, label: "partial assistant stream" },
    );
    const partialId = partial.messageId;
    expect(partialId).toMatch(new RegExp(`^m_${sessionId}_[a-z0-9]{8}_1$`));

    const stop = await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
    expect(stop.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "done", {
      timeout: 8000,
      label: "stopped mid-stream",
    });

    const events = core.store.getEvents(sessionId, 0).events;
    const finalIdx = events.findIndex(
      (e) => e.type === "message.final" && e.payload.messageId === partialId,
    );
    const endedIdx = events.findIndex((e) => e.type === "session.ended");
    expect(finalIdx).toBeGreaterThanOrEqual(0);
    expect(finalIdx).toBeLessThan(endedIdx);
    const finalEvent = events[finalIdx];
    expect(finalEvent.type).toBe("message.final");
    if (finalEvent.type === "message.final") {
      expect(finalEvent.payload.role).toBe("assistant");
      expect(finalEvent.payload.interrupted).toBe(true);
      expect(finalEvent.payload.content.length).toBeGreaterThan(0);
    }
    let message = core.store.getProjection(sessionId)!.messages[partialId];
    expect(message.final).toBe(true);
    expect(message.interrupted).toBe(true);
    expect(message.content.length).toBeGreaterThan(0);

    const resume = await core.handleCommand(makeCommand({ action: "resume", args: {} }, sessionId));
    expect(resume.status).toBe("accepted");
    await waitFor(
      () => {
        const s = core.store.getSession(sessionId);
        return s?.status === "idle" && s.step === null;
      },
      { timeout: 8000, label: "resumed idle after interrupted turn" },
    );
    message = core.store.getProjection(sessionId)!.messages[partialId];
    expect(message.final).toBe(true);
    expect(message.interrupted).toBe(true);
    expect(core.store.getProjection(sessionId)!.messages[partialId].content).toBe(
      finalEvent.type === "message.final" ? finalEvent.payload.content : "",
    );
  }, 25_000);

  it("returns to idle after a non-exit error result and accepts the next turn", async () => {
    const { core } = setup();
    const { sessionId } = await newClaudeSession(core, "soft-error");
    const send = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "!soft-error" } }, sessionId),
    );
    expect(send.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", {
      timeout: 8000,
      label: "idle after soft error result",
    });
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "no-tool after soft error" } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：no-tool after soft error"), {
      timeout: 8000,
      label: "turn after soft error",
    });
  }, 15_000);

  it("ignores thinking blocks and does not duplicate the assistant reply after stop", async () => {
    const { core } = setup();
    const { sessionId } = await newClaudeSession(core, "thinking");
    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "hello no-tool" } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：hello no-tool"), {
      timeout: 8000,
      label: "thinking turn final",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "thinking idle" });
    const proj = core.store.getProjection(sessionId)!;
    const assistantMsgs = Object.values(proj.messages).filter(
      (m) => m.role === "assistant" && m.messageId.startsWith(`m_${sessionId}_`),
    );
    expect(assistantMsgs).toHaveLength(1);
    expect(assistantMsgs[0].messageId).toMatch(new RegExp(`^m_${sessionId}_[a-z0-9]{8}_1$`));
    expect(allMessageContent(core, sessionId)).not.toContain("SECRET_THOUGHT");
    await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
    await waitFor(() => core.store.getSession(sessionId)?.status === "done", {
      timeout: 8000,
      label: "thinking session stopped",
    });
    const after = Object.values(core.store.getProjection(sessionId)!.messages).filter(
      (m) => m.role === "assistant" && m.messageId.startsWith(`m_${sessionId}_`),
    );
    expect(after).toHaveLength(1);
    expect(after[0].interrupted).toBe(false);
    expect(allMessageContent(core, sessionId)).not.toContain("SECRET_THOUGHT");
  }, 20_000);

  it("does not mark a turn idle when delayed init arrives mid-turn", async () => {
    const { core } = setup();
    setEnv("MOCK_DELAY_INIT_MS", "100");
    const projectDir = tempDir("claude-delay-init-");
    dirs.push(projectDir);
    const prompt = `no-tool ${"x".repeat(200)}`;
    const ack = await core.handleCommand(
      makeCommand({
        action: "new_session",
        args: { agent: "claude", projectPath: projectDir, initialPrompt: prompt },
      }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：no-tool"), {
      timeout: 8000,
      label: "claude delayed init final",
    });
    const events = core.store.getEvents(sessionId, 0).events;
    const finalIdx = events.findIndex(
      (e) => e.type === "message.final" && e.payload.role === "assistant" && e.payload.content.includes("已完成：no-tool"),
    );
    const earlyIdle = events.findIndex(
      (e, idx) => idx < finalIdx && e.type === "session.status" && e.payload.status === "idle",
    );
    expect(finalIdx).toBeGreaterThanOrEqual(0);
    expect(earlyIdle).toBe(-1);
  }, 20_000);

  it("marks dangerMode and approval none when CLAUDE_DANGEROUS_MODE=1", async () => {
    setEnv("CLAUDE_BIN", mockCliPath());
    setEnv("CLAUDE_DANGEROUS_MODE", "1");
    const registry = createDefaultRegistry();
    const { core, dir } = createCore({ registry });
    dirs.push(dir);
    cores.push(core);
    const { sessionId } = await newClaudeSession(core, "danger-mode");
    const session = core.store.getSession(sessionId)!;
    expect(session.dangerMode).toBe(true);
    expect(session.capabilities.approval).toBe("none");
    expect(session.nativeKey).toMatch(/^claude:/);
  }, 15_000);
});
