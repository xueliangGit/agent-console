import type {
  Approval,
  AllowRule,
  Session,
} from "@agent-console/protocol";
import type { ConnectionStatus } from "./types.js";

export function canDecideApproval(approval: Approval | null | undefined, now = Date.now()): boolean {
  if (!approval) return false;
  if (approval.status !== "pending") return false;
  return approval.expiresAt > now;
}

export function canAlwaysAllowApproval(approval: Approval | null | undefined, now = Date.now()): boolean {
  if (!approval) return false;
  if (approval.risk === "high") return false;
  if (String(approval.tool ?? "").toLowerCase() === "askuserquestion") return false;
  return canDecideApproval(approval, now);
}

export function canStopSession(session: Session | null | undefined): boolean {
  if (!session) return false;
  return ["running", "waiting_approval", "waiting_input", "idle"].includes(session.status);
}

export function canResumeSession(session: Session | null | undefined): boolean {
  if (!session) return false;
  const caps = session.capabilities;
  if (!caps || (!caps.resume && !caps.attachExisting)) return false;
  return !["starting", "running", "waiting_approval", "waiting_input"].includes(session.status);
}

export function canSendToSession(
  session: Session | null | undefined,
  connection?: ConnectionStatus,
): boolean {
  if (!session) return false;
  if (connection && connection !== "online") return false;
  if (session.archivedAt) return false;
  if (session.status === "done" || session.status === "failed") return false;
  const extra = session.extra && typeof session.extra === "object" ? session.extra : {};
  if (
    extra.source === "external-terminal" ||
    extra.readOnly === true ||
    extra.source === "local-discovery"
  ) {
    return false;
  }
  if (
    session.blockedReason &&
    ["auth_required", "login_expired", "subscription_expired"].includes(session.blockedReason)
  ) {
    return false;
  }
  return true;
}

export function canRevokeAllowRule(rule: AllowRule | null | undefined, now = Date.now()): boolean {
  if (!rule) return false;
  if (rule.revokedAt != null) return false;
  return rule.expiresAt > now;
}

export function isHostOnline(status: string | undefined | null): boolean {
  return status === "online";
}
