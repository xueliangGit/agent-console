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

  private isLiteralRule(rule: AllowRule): boolean {
    if (!rule.sourceApprovalId) return true;
    const approval = this.store.getApproval(rule.sourceApprovalId);
    return !approval || rule.commandPattern === approval.command;
  }

  matchesRule(rule: AllowRule, sessionId: string, tool: string, command: string, now: number): boolean {
    if (rule.revokedAt != null) return false;
    if (rule.expiresAt <= now) return false;
    if (rule.sessionId && rule.sessionId !== sessionId) return false;
    if (rule.tool !== tool) return false;
    if (rule.commandPattern === command) return true;
    if (this.isLiteralRule(rule)) return false;
    try {
      return new RegExp(rule.commandPattern).test(command);
    } catch {
      return false;
    }
  }

  findMatchingRule(sessionId: string, tool: string, command: string): AllowRule | undefined {
    const now = this.now();
    return this.store
      .listAllowRules()
      .find((r) => this.matchesRule(r, sessionId, tool, command, now));
  }

  requestApproval(sessionId: string, req: ApprovalRequest): Promise<ApprovalDecision> {
    const now = this.now();
    const risk = req.risk ?? this.assessRisk(req.tool, req.command);

    if (risk !== "high") {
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
        };
        this.store.saveApproval(pending);
        this.store.emit(sessionId, "approval.requested", { approval: pending });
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
        });
        return Promise.resolve("approve");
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
    };
    this.store.saveApproval(approval);
    this.store.emit(sessionId, "approval.requested", { approval });

    return new Promise<ApprovalDecision | "expired">((resolve) => {
      const timer = setTimeout(() => {
        this.expireApproval(approvalId);
      }, Math.max(0, approval.expiresAt - now));
      timer.unref?.();
      this.waiters.set(approvalId, { resolve, timer });
    }).then((decision) => (decision === "expired" ? "reject" : decision));
  }

  private expireApproval(approvalId: string): void {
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

    const now = this.now();
    const nextStatus = cmd.action === "reject" ? "rejected" : "approved";
    const decided: Approval = {
      ...approval,
      status: nextStatus,
      revision: approval.revision + 1,
      decidedOn: cmd.action,
      decidedBy: cmd.issuedBy,
      reason: "reason" in cmd.args ? cmd.args.reason : approval.reason,
    };
    this.store.saveApproval(decided);
    this.store.emit(decided.sessionId, "approval.resolved", {
      approvalId: decided.approvalId,
      status: nextStatus,
      revision: decided.revision,
      decidedOn: decided.decidedOn,
      decidedBy: decided.decidedBy,
    });

    if (cmd.action === "always_allow") {
      const scope = cmd.action === "always_allow" ? cmd.args.scope : undefined;
      const rule: AllowRule = {
        ruleId: generateRuleId(now),
        sessionId: approval.sessionId,
        tool: scope?.tool ?? approval.tool,
        commandPattern: scope?.commandPattern ?? approval.command,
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
