import { afterEach, describe, expect, it } from "vitest";
import {
  isAskUserQuestionTool,
  normalizeAskUserQuestionInput,
  summarizeApprovalInput,
  summarizeAskUserQuestion,
  validateAskUserAnswers,
} from "../src/ask-user-question.js";
import { cleanupDir, createCore, makeCommand, waitFor } from "./helpers.js";

const dirs: string[] = [];
const cores: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.dispose().catch(() => {});
  while (dirs.length) cleanupDir(dirs.pop()!);
});

function setup() {
  const { core, dir } = createCore();
  dirs.push(dir);
  cores.push(core);
  const session = core.store.createSession({
    sessionId: "s_ask_test",
    agent: "claude",
    title: "ask",
    projectPath: "/tmp/ask",
    projectId: "p_ask",
    capabilities: {},
  });
  return { core, session };
}

const askInput = {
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
      options: [{ label: "lint" }, { label: "test" }],
    },
  ],
};

describe("AskUserQuestion helpers", () => {
  it("normalizes questions and summarizes them without leaking raw JSON", () => {
    expect(isAskUserQuestionTool("askuserquestion")).toBe(true);
    expect(isAskUserQuestionTool("Bash")).toBe(false);
    const questions = normalizeAskUserQuestionInput(askInput);
    expect(questions).toHaveLength(2);
    expect(questions?.[0]).toMatchObject({
      question: "选择部署环境？",
      header: "部署",
      multiSelect: false,
    });
    expect(questions?.[0]?.options[0]).toEqual({
      label: "测试环境",
      description: "staging",
    });
    const summary = summarizeApprovalInput("AskUserQuestion", askInput);
    expect(summary).toContain("[部署] 选择部署环境？");
    expect(summary).not.toContain('{"questions"');
    expect(summarizeApprovalInput("AskUserQuestion", { questions: "broken" })).toBe(
      "AskUserQuestion（问题内容无法解析）",
    );
    expect(summarizeAskUserQuestion([])).toBe("AskUserQuestion（问题内容无法解析）");
  });

  it("validates every question has a non-empty answer", () => {
    const questions = normalizeAskUserQuestionInput(askInput)!;
    expect(validateAskUserAnswers(questions, {})).toEqual({
      ok: false,
      missing: ["选择部署环境？", "需要哪些检查？"],
    });
    const partial = validateAskUserAnswers(questions, { "选择部署环境？": "测试环境" });
    expect(partial).toEqual({ ok: false, missing: ["需要哪些检查？"] });
    const ok = validateAskUserAnswers(questions, {
      "选择部署环境？": "测试环境",
      "需要哪些检查？": "lint, test",
    });
    expect(ok).toEqual({
      ok: true,
      answers: { "选择部署环境？": "测试环境", "需要哪些检查？": "lint, test" },
    });
  });
});

describe("AskUserQuestion approval lifecycle", () => {
  it("stores parsed questions and requires answers before approving", async () => {
    const { core, session } = setup();
    const pending = core.approvals.requestApprovalDetailed(session.sessionId, {
      tool: "AskUserQuestion",
      command: summarizeApprovalInput("AskUserQuestion", askInput),
      input: askInput,
    });
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(approval.risk).toBe("low");
    expect(approval.questions).toHaveLength(2);
    expect(approval.command).toContain("选择部署环境？");
    expect(approval.command).not.toContain('"questions"');

    const missing = await core.handleCommand(
      makeCommand(
        { action: "approve", args: { approvalId: approval.approvalId, expectedRevision: approval.revision } },
        session.sessionId,
      ),
    );
    expect(missing.status).toBe("rejected");
    expect(missing.error?.code).toBe("invalid_command");
    expect(missing.error?.message).toContain("请回答全部问题后再提交");

    const partial = await core.handleCommand(
      makeCommand(
        {
          action: "approve",
          args: {
            approvalId: approval.approvalId,
            expectedRevision: approval.revision,
            answers: { "选择部署环境？": "测试环境" },
          },
        },
        session.sessionId,
      ),
    );
    expect(partial.status).toBe("rejected");
    expect(partial.error?.message).toContain("请回答全部问题后再提交");

    const always = await core.handleCommand(
      makeCommand(
        { action: "always_allow", args: { approvalId: approval.approvalId } },
        session.sessionId,
      ),
    );
    expect(always.status).toBe("rejected");
    expect(always.error?.code).toBe("invalid_command");

    const approved = await core.handleCommand(
      makeCommand(
        {
          action: "approve",
          args: {
            approvalId: approval.approvalId,
            expectedRevision: approval.revision,
            answers: {
              "选择部署环境？": "生产环境",
              "需要哪些检查？": "lint, test, 手工验收",
            },
          },
        },
        session.sessionId,
      ),
    );
    expect(approved.status).toBe("accepted");
    const outcome = await pending;
    expect(outcome.decision).toBe("approve");
    expect(outcome.approval.answers).toEqual({
      "选择部署环境？": "生产环境",
      "需要哪些检查？": "lint, test, 手工验收",
    });
  });

  it("does not auto-allow malformed AskUserQuestion and only allows rejecting it", async () => {
    const { core, session } = setup();
    core.store.saveAllowRule({
      ruleId: "r_ask",
      sessionId: session.sessionId,
      tool: "AskUserQuestion",
      commandPattern: "AskUserQuestion（问题内容无法解析）",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
    });
    const pending = core.approvals.requestApprovalDetailed(session.sessionId, {
      tool: "AskUserQuestion",
      command: summarizeApprovalInput("AskUserQuestion", { questions: "broken" }),
      input: { questions: "broken" },
    });
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(approval.questions).toBeUndefined();
    const approveRes = await core.handleCommand(
      makeCommand(
        {
          action: "approve",
          args: {
            approvalId: approval.approvalId,
            expectedRevision: approval.revision,
            answers: { any: "x" },
          },
        },
        session.sessionId,
      ),
    );
    expect(approveRes.status).toBe("rejected");
    expect(approveRes.error?.message).toContain("问题内容无法解析");
    const rejectRes = await core.handleCommand(
      makeCommand(
        {
          action: "reject",
          args: {
            approvalId: approval.approvalId,
            expectedRevision: approval.revision,
            reason: "问题畸形",
          },
        },
        session.sessionId,
      ),
    );
    expect(rejectRes.status).toBe("accepted");
    const outcome = await pending;
    expect(outcome.decision).toBe("reject");
    expect(outcome.approval.reason).toBe("问题畸形");
  });
});
