import {
  ALWAYS_ALLOW_TTL_MS,
  APPROVAL_TTL_MS,
  generateApprovalId,
  generateRuleId,
  type AllowRule,
  type Approval,
  type Command,
  type ErrorInfo,
} from "@agent-console/protocol";
import type { ApprovalDecision, ApprovalRequest } from "../adapters/types.js";
import {
  isAskUserQuestionTool,
  normalizeAskUserQuestionInput,
  validateAskUserAnswers,
} from "../ask-user-question.js";
import type { SessionStore } from "../state/session-store.js";
import { assessRisk } from "./risk.js";

interface Waiter {
  resolve: (decision: ApprovalDecision | "expired") => void;
  timer: NodeJS.Timeout;
}

export interface DecideResult {
  ok: boolean;
  approval?: Approval;
  error?: ErrorInfo;
}

export interface ApprovalOutcome {
  decision: ApprovalDecision | "expired";
  approval: Approval;
}

export class ApprovalManager {
  private waiters = new Map<string, Waiter>();
  private sweepTimer: NodeJS.Timeout;

  constructor(
    private readonly store: SessionStore,
    private readonly opts: { ttlMs?: number; alwaysAllowTtlMs?: number; now?: () => number } = {},
  ) {
    this.sweepTimer = setInterval(() => this.expireOverdue(), 1000);
    this.sweepTimer.unref?.();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  assessRisk(tool: string, command: string) {
    return assessRisk(tool, command);
  }

  matchesRule(rule: AllowRule, sessionId: string, tool: string, command: string, now: number): boolean {
    if (rule.revokedAt != null) return false;
    if (rule.expiresAt <= now) return false;
    if (rule.sessionId && rule.sessionId !== sessionId) return false;
    if (rule.tool !== tool) return false;
    return rule.commandPattern === command;
  }

  findMatchingRule(sessionId: string, tool: string, command: string): AllowRule | undefined {
    const now = this.now();
    return this.store
      .listAllowRules()
      .find((r) => this.matchesRule(r, sessionId, tool, command, now));
  }

  requestApproval(sessionId: string, req: ApprovalRequest): Promise<ApprovalDecision> {
    return this.requestApprovalDetailed(sessionId, req).then((outcome) =>
      outcome.decision === "expired" ? "reject" : outcome.decision,
    );
  }

  requestApprovalDetailed(
    sessionId: string,
    req: ApprovalRequest,
    opts: { onCreated?: (approval: Approval) => void } = {},
  ): Promise<ApprovalOutcome> {
    const now = this.now();
    const isAsk = isAskUserQuestionTool(req.tool);
    let questions = isAsk ? normalizeAskUserQuestionInput(req.input) : undefined;
    if (isAsk && !questions && typeof req.command === "string" && req.command.trim().startsWith("{")) {
      try {
        questions = normalizeAskUserQuestionInput(JSON.parse(req.command));
      } catch {
        questions = undefined;
      }
    }
    const risk = isAsk ? "low" : (req.risk ?? this.assessRisk(req.tool, req.command));

    if (risk !== "high" && !isAsk) {
      const rule = this.findMatchingRule(sessionId, req.tool, req.command);
      if (rule) {
        const approvalId = generateApprovalId(now);
        const pending: Approval = {
          approvalId,
          sessionId,
          tool: req.tool,
          command: req.command,
          risk,
          status: "pending",
          expiresAt: now + (this.opts.ttlMs ?? APPROVAL_TTL_MS),
          createdAt: now,
          revision: 1,
          ...(questions ? { questions } : {}),
        };
        this.store.saveApproval(pending);
        this.store.emit(sessionId, "approval.requested", { approval: pending });
        opts.onCreated?.(pending);
        const decided: Approval = {
          ...pending,
          status: "approved",
          revision: pending.revision + 1,
          decidedOn: "allow_rule",
          decidedBy: "host",
          reason: `auto allowed by ${rule.ruleId}`,
        };
        this.store.saveApproval(decided);
        this.store.emit(sessionId, "approval.resolved", {
          approvalId,
          status: "approved",
          revision: decided.revision,
          decidedOn: "allow_rule",
          decidedBy: "host",
          reason: decided.reason,
        });
        return Promise.resolve({ decision: "approve", approval: decided });
      }
    }

    const approvalId = generateApprovalId(now);
    const approval: Approval = {
      approvalId,
      sessionId,
      tool: req.tool,
      command: req.command,
      risk,
      status: "pending",
      expiresAt: now + (this.opts.ttlMs ?? APPROVAL_TTL_MS),
      createdAt: now,
      revision: 1,
      ...(questions ? { questions } : {}),
    };
    this.store.saveApproval(approval);
    this.store.emit(sessionId, "approval.requested", { approval });
    opts.onCreated?.(approval);

    return new Promise<ApprovalDecision | "expired">((resolve) => {
      const timer = setTimeout(() => {
        this.expireApproval(approvalId);
      }, Math.max(0, approval.expiresAt - now));
      timer.unref?.();
      this.waiters.set(approvalId, { resolve, timer });
    }).then((decision) => ({
      decision,
      approval: this.store.getApproval(approvalId) ?? approval,
    }));
  }

  expireApproval(approvalId: string): void {
    const approval = this.store.getApproval(approvalId);
    if (!approval || approval.status !== "pending") return;
    const expired: Approval = {
      ...approval,
      status: "expired",
      revision: approval.revision + 1,
      decidedOn: "expired",
      decidedBy: "host",
      reason: "expired",
    };
    this.store.saveApproval(expired);
    this.store.emit(approval.sessionId, "approval.resolved", {
      approvalId,
      status: "expired",
      revision: expired.revision,
      decidedOn: "expired",
      decidedBy: "host",
      reason: expired.reason,
    });
    const waiter = this.waiters.get(approvalId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(approvalId);
      waiter.resolve("expired");
    }
  }

  cancelForSession(sessionId: string): void {
    for (const approval of this.store.listPendingApprovals()) {
      if (approval.sessionId === sessionId) this.expireApproval(approval.approvalId);
    }
  }

  expireOverdue(): void {
    const now = this.now();
    for (const approval of this.store.listPendingApprovals()) {
      if (approval.expiresAt <= now) this.expireApproval(approval.approvalId);
    }
  }

  decide(cmd: Command): DecideResult {
    if (cmd.action !== "approve" && cmd.action !== "reject" && cmd.action !== "always_allow") {
      return { ok: false, error: { code: "invalid_command", message: "不是审批动作" } };
    }
    const approval = this.store.getApproval(cmd.args.approvalId);
    if (!approval) {
      return {
        ok: false,
        error: { code: "session_not_found", message: `审批不存在: ${cmd.args.approvalId}` },
      };
    }
    if (cmd.action === "always_allow" && approval.risk === "high") {
      return {
        ok: false,
        error: {
          code: "invalid_command",
          message: "高危命令不可加入 always_allow 自动放行范围",
          details: { approval },
        },
      };
    }
    if (cmd.action === "always_allow" && isAskUserQuestionTool(approval.tool)) {
      return {
        ok: false,
        error: {
          code: "invalid_command",
          message: "问答请求不可总是允许",
          details: { approval },
        },
      };
    }
    if (approval.status === "expired") {
      return {
        ok: false,
        error: { code: "approval_expired", message: "审批已过期", details: { approval } },
      };
    }
    if (approval.status !== "pending") {
      return {
        ok: false,
        error: {
          code: "approval_conflict",
          message: `审批已在另一处处理为 ${approval.status}`,
          details: { approval },
        },
      };
    }
    if (approval.expiresAt <= this.now()) {
      this.expireApproval(approval.approvalId);
      return {
        ok: false,
        error: {
          code: "approval_expired",
          message: "审批已过期",
          details: { approval: this.store.getApproval(approval.approvalId) },
        },
      };
    }
    if (
      "expectedRevision" in cmd.args &&
      cmd.args.expectedRevision !== undefined &&
      cmd.args.expectedRevision !== approval.revision
    ) {
      return {
        ok: false,
        error: {
          code: "approval_conflict",
          message: "审批版本号冲突，已被更新",
          details: { approval },
        },
      };
    }

    const isAsk = isAskUserQuestionTool(approval.tool);
    let validatedAnswers: Record<string, string> | undefined;
    if (cmd.action === "approve" && isAsk) {
      if (!approval.questions || approval.questions.length === 0) {
        return {
          ok: false,
          error: {
            code: "invalid_command",
            message: "问题内容无法解析，仅可拒绝该请求",
            details: { approval },
          },
        };
      }
      const rawAnswers = "answers" in cmd.args ? cmd.args.answers : undefined;
      const validation = validateAskUserAnswers(approval.questions, rawAnswers);
      if (!validation.ok) {
        return {
          ok: false,
          error: {
            code: "invalid_command",
            message: "请回答全部问题后再提交",
            details: { approval, missing: validation.missing },
          },
        };
      }
      validatedAnswers = validation.answers;
    }

    const now = this.now();
    const nextStatus = cmd.action === "reject" ? "rejected" : "approved";
    const decided: Approval = {
      ...approval,
      status: nextStatus,
      revision: approval.revision + 1,
      decidedOn: cmd.action,
      decidedBy: cmd.issuedBy,
      reason: "reason" in cmd.args ? cmd.args.reason : approval.reason,
      ...(validatedAnswers ? { answers: validatedAnswers } : {}),
    };
    this.store.saveApproval(decided);
    this.store.emit(decided.sessionId, "approval.resolved", {
      approvalId: decided.approvalId,
      status: nextStatus,
      revision: decided.revision,
      decidedOn: decided.decidedOn,
      decidedBy: decided.decidedBy,
      ...(decided.reason !== undefined ? { reason: decided.reason } : {}),
    });

    if (cmd.action === "always_allow") {
      const rule: AllowRule = {
        ruleId: generateRuleId(now),
        sessionId: approval.sessionId,
        tool: approval.tool,
        commandPattern: approval.command,
        sourceApprovalId: approval.approvalId,
        createdAt: now,
        expiresAt: now + (this.opts.alwaysAllowTtlMs ?? ALWAYS_ALLOW_TTL_MS),
        revokedAt: null,
      };
      this.store.saveAllowRule(rule);
      this.store.emit(approval.sessionId, "allow.list", { rules: this.store.listAllowRules() });
    }

    const waiter = this.waiters.get(approval.approvalId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(approval.approvalId);
      const decision: ApprovalDecision =
        cmd.action === "reject" ? "reject" : cmd.action === "always_allow" ? "always_allow" : "approve";
      waiter.resolve(decision);
    }
    return { ok: true, approval: decided };
  }

  revokeRule(ruleId: string): { ok: boolean; error?: ErrorInfo } {
    const rule = this.store.getAllowRule(ruleId);
    if (!rule) {
      return { ok: false, error: { code: "invalid_command", message: `放行规则不存在: ${ruleId}` } };
    }
    const updated: AllowRule = { ...rule, revokedAt: this.now() };
    this.store.saveAllowRule(updated);
    const sessionId = updated.sessionId ?? this.store.listSessions()[0]?.sessionId;
    if (sessionId && this.store.getSession(sessionId)) {
      this.store.emit(sessionId, "allow.list", { rules: this.store.listAllowRules() });
    }
    return { ok: true };
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    for (const [id, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve("expired");
      this.waiters.delete(id);
    }
  }
}
