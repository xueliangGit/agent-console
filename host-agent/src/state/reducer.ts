import {
  canTransitionSession,
  type AllowRule,
  type Approval,
  type Event,
  type Session,
} from "@agent-console/protocol";

export interface MessageRecord {
  messageId: string;
  role: "assistant" | "user" | "system";
  content: string;
  final: boolean;
  interrupted: boolean;
  updatedAt: number;
}

export interface ToolCallRecord {
  toolCallId: string;
  tool: string;
  command?: string;
  input?: unknown;
  status: "requested" | "completed";
  ok?: boolean;
  output?: string;
  summary?: string;
  requestedAt: number;
  completedAt?: number;
}

export interface SessionProjection {
  session: Session;
  messages: Record<string, MessageRecord>;
  toolCalls: Record<string, ToolCallRecord>;
  diff: { files: { path: string; additions?: number; deletions?: number; summary?: string }[]; summary?: string; updatedAt: number } | null;
  allowRules: AllowRule[];
  subagents: { childSessionId: string; nativeId?: string; title?: string; at: number }[];
  rejectedMessages: { reason: string; actualLength?: number; limit?: number; at: number }[];
  ended: { reason: string; exitCode?: number | null; signal?: string | null; summary?: string; at: number } | null;
  warnings: string[];
}

export function createProjection(session: Session): SessionProjection {
  return {
    session,
    messages: {},
    toolCalls: {},
    diff: null,
    allowRules: [],
    subagents: [],
    rejectedMessages: [],
    ended: null,
    warnings: [],
  };
}

function cloneProjection(p: SessionProjection): SessionProjection {
  return {
    ...p,
    session: { ...p.session },
    messages: { ...p.messages },
    toolCalls: { ...p.toolCalls },
    allowRules: [...p.allowRules],
    subagents: [...p.subagents],
    rejectedMessages: [...p.rejectedMessages],
    warnings: [...p.warnings],
  };
}

export function reduceEvent(proj: SessionProjection, event: Event): SessionProjection {
  const next = cloneProjection(proj);
  const session = next.session;

  if (event.seq <= session.lastSeq) {
    return proj;
  }
  if (event.seq !== session.lastSeq + 1) {
    next.warnings.push(`seq gap: expected ${session.lastSeq + 1}, got ${event.seq}`);
    session.gapAfterSnapshot = true;
  }
  session.lastSeq = event.seq;
  session.updatedAt = Math.max(session.updatedAt, event.ts);

  const setStatus = (to: Session["status"]) => {
    if (!canTransitionSession(session.status, to) && session.status !== to) {
      next.warnings.push(`illegal transition ${session.status} -> ${to}`);
    }
    session.status = to;
  };

  switch (event.type) {
    case "message.delta": {
      const existing = next.messages[event.payload.messageId];
      if (existing?.final) break;
      next.messages[event.payload.messageId] = {
        messageId: event.payload.messageId,
        role: existing?.role ?? "assistant",
        content: (existing?.content ?? "") + event.payload.delta,
        final: false,
        interrupted: false,
        updatedAt: event.ts,
      };
      break;
    }
    case "message.final": {
      next.messages[event.payload.messageId] = {
        messageId: event.payload.messageId,
        role: event.payload.role,
        content: event.payload.content,
        final: true,
        interrupted: event.payload.interrupted === true,
        updatedAt: event.ts,
      };
      break;
    }
    case "tool.requested": {
      next.toolCalls[event.payload.toolCallId] = {
        toolCallId: event.payload.toolCallId,
        tool: event.payload.tool,
        command: event.payload.command,
        input: event.payload.input,
        status: "requested",
        requestedAt: event.ts,
      };
      session.step = { kind: "tool", tool: event.payload.tool, label: event.payload.tool };
      break;
    }
    case "tool.result": {
      const existing = next.toolCalls[event.payload.toolCallId];
      next.toolCalls[event.payload.toolCallId] = {
        toolCallId: event.payload.toolCallId,
        tool: existing?.tool ?? "unknown",
        command: existing?.command,
        input: existing?.input,
        status: "completed",
        ok: event.payload.ok,
        output: event.payload.output,
        summary: event.payload.summary,
        requestedAt: existing?.requestedAt ?? event.ts,
        completedAt: event.ts,
      };
      break;
    }
    case "diff.updated": {
      next.diff = {
        files: event.payload.files,
        summary: event.payload.summary,
        updatedAt: event.ts,
      };
      break;
    }
    case "approval.requested": {
      const approval = event.payload.approval;
      if (!session.pendingApprovals.includes(approval.approvalId)) {
        session.pendingApprovals = [...session.pendingApprovals, approval.approvalId];
      }
      setStatus("waiting_approval");
      session.step = { kind: "approval", tool: approval.tool, label: approval.command };
      break;
    }
    case "approval.resolved": {
      session.pendingApprovals = session.pendingApprovals.filter(
        (id) => id !== event.payload.approvalId,
      );
      if (session.status === "waiting_approval" && session.pendingApprovals.length === 0) {
        setStatus("running");
        session.step = { kind: "thinking" };
      }
      break;
    }
    case "session.status": {
      setStatus(event.payload.status);
      if (event.payload.step !== undefined) session.step = event.payload.step;
      if (event.payload.blockedReason !== undefined) session.blockedReason = event.payload.blockedReason;
      if (event.payload.status === "done") session.unread += 1;
      if (event.payload.status === "done" || event.payload.status === "failed") {
        session.pendingApprovals = [];
      }
      break;
    }
    case "session.ended": {
      const { reason, exitCode, signal, summary } = event.payload;
      const failed =
        reason === "error" || (reason !== "stopped" && typeof exitCode === "number" && exitCode !== 0);
      for (const [id, message] of Object.entries(next.messages)) {
        if (message.final) continue;
        next.messages[id] = {
          ...message,
          final: true,
          interrupted: true,
          updatedAt: Math.max(message.updatedAt, event.ts),
        };
      }
      setStatus(failed ? "failed" : "done");
      session.step = null;
      session.unread += 1;
      session.pendingApprovals = [];
      next.ended = { reason, exitCode, signal, summary, at: event.ts };
      break;
    }
    case "host.status": {
      break;
    }
    case "subagent.spawned": {
      next.subagents.push({
        childSessionId: event.payload.childSessionId,
        nativeId: event.payload.nativeId,
        title: event.payload.title,
        at: event.ts,
      });
      break;
    }
    case "message.rejected": {
      next.rejectedMessages.push({
        reason: event.payload.reason,
        actualLength: event.payload.actualLength,
        limit: event.payload.limit,
        at: event.ts,
      });
      break;
    }
    case "allow.list": {
      next.allowRules = event.payload.rules;
      break;
    }
  }

  return next;
}

export function applyMetaPatch(proj: SessionProjection, patch: Partial<Session>): SessionProjection {
  const next = cloneProjection(proj);
  next.session = { ...next.session, ...patch, updatedAt: Math.max(next.session.updatedAt, Date.now()) };
  return next;
}

export function approvalsSnapshot(dbApprovals: Approval[]): Approval[] {
  return dbApprovals;
}
