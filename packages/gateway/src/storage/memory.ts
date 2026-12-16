import type { AllowRule, Approval, Session } from "@agent-console/protocol";
import type { AuditRecord, HostRecordStatus, PersistedHost, PersistentStore } from "./types.js";

export class MemoryPersistentStore implements PersistentStore {
  private hosts = new Map<string, PersistedHost>();
  private sessions = new Map<string, { session: Session; hostId: string }>();
  private approvals = new Map<string, { approval: Approval; hostId: string | null }>();
  private allowRules = new Map<string, { rule: AllowRule; hostId: string | null }>();
  private audit: AuditRecord[] = [];

  async init(): Promise<void> {}

  async close(): Promise<void> {}

  async saveHost(host: PersistedHost): Promise<void> {
    const prev = this.hosts.get(host.hostId);
    this.hosts.set(host.hostId, {
      ...host,
      createdAt: prev?.createdAt ?? host.createdAt,
      updatedAt: host.updatedAt,
    });
  }

  async getHost(hostId: string): Promise<PersistedHost | null> {
    return this.hosts.get(hostId) ?? null;
  }

  async findHostByTokenHash(tokenHash: string): Promise<PersistedHost | null> {
    for (const host of this.hosts.values()) {
      if (host.tokenHash === tokenHash) return host;
    }
    return null;
  }

  async listHosts(): Promise<PersistedHost[]> {
    return [...this.hosts.values()].sort((a, b) => a.hostId.localeCompare(b.hostId));
  }

  async updateHostStatus(
    hostId: string,
    status: HostRecordStatus,
    lastSeenAt: number,
    clockSkewMs?: number | null,
  ): Promise<void> {
    const host = this.hosts.get(hostId);
    if (!host) return;
    host.status = status;
    host.lastSeenAt = lastSeenAt;
    if (clockSkewMs !== undefined) host.clockSkewMs = clockSkewMs;
    host.updatedAt = Date.now();
  }

  async saveSession(session: Session): Promise<void> {
    this.sessions.set(session.sessionId, { session, hostId: session.hostId });
  }

  async listSessions(hostId?: string): Promise<Session[]> {
    return [...this.sessions.values()]
      .filter((s) => !hostId || s.hostId === hostId)
      .map((s) => s.session)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async saveApproval(approval: Approval, hostId?: string | null): Promise<void> {
    const prev = this.approvals.get(approval.approvalId);
    this.approvals.set(approval.approvalId, {
      approval,
      hostId: hostId ?? prev?.hostId ?? null,
    });
  }

  async listApprovals(hostIds?: string[]): Promise<Approval[]> {
    const allow = hostIds ? new Set(hostIds) : null;
    return [...this.approvals.values()]
      .filter((a) => !allow || (a.hostId !== null && allow.has(a.hostId)))
      .map((a) => a.approval)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async saveAllowRule(rule: AllowRule, hostId?: string | null): Promise<void> {
    const prev = this.allowRules.get(rule.ruleId);
    this.allowRules.set(rule.ruleId, {
      rule,
      hostId: hostId ?? prev?.hostId ?? null,
    });
  }

  async listAllowRules(hostIds?: string[]): Promise<AllowRule[]> {
    const allow = hostIds ? new Set(hostIds) : null;
    return [...this.allowRules.values()]
      .filter((a) => !allow || (a.hostId !== null && allow.has(a.hostId)))
      .map((a) => a.rule)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async appendAudit(record: AuditRecord): Promise<void> {
    this.audit.push(record);
    if (this.audit.length > 5000) this.audit.shift();
  }

  async listAudit(limit = 100): Promise<AuditRecord[]> {
    return this.audit.slice(-limit);
  }
}
