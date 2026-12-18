import type { AllowRule, Approval, Session } from "@agent-console/protocol";
import type { AuditRecord, HostRecordStatus, PersistedDevice, PersistedHost, PersistentStore } from "./types.js";

export class MemoryPersistentStore implements PersistentStore {
  private hosts = new Map<string, PersistedHost>();
  private sessions = new Map<string, { session: Session; hostId: string }>();
  private approvals = new Map<string, { approval: Approval; hostId: string | null }>();
  private allowRules = new Map<string, { rule: AllowRule; hostId: string | null }>();
  private audit: AuditRecord[] = [];
  private devices = new Map<string, PersistedDevice>();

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

  async saveDevice(device: PersistedDevice): Promise<void> {
    const prev = this.devices.get(device.deviceId);
    this.devices.set(device.deviceId, {
      ...device,
      hostIds: [...device.hostIds],
      createdAt: prev?.createdAt ?? device.createdAt,
      updatedAt: device.updatedAt,
    });
  }

  async getDevice(deviceId: string): Promise<PersistedDevice | null> {
    return this.devices.get(deviceId) ?? null;
  }

  async findDeviceByTokenHash(tokenHash: string): Promise<PersistedDevice | null> {
    for (const device of this.devices.values()) {
      if (device.tokenHash === tokenHash) return device;
    }
    return null;
  }

  async listDevices(hostId?: string): Promise<PersistedDevice[]> {
    return [...this.devices.values()]
      .filter((d) => !hostId || d.hostIds.includes(hostId))
      .map((d) => ({ ...d, hostIds: [...d.hostIds] }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.pairedAt - a.pairedAt);
  }

  async revokeDevice(deviceId: string, revokedAt: number): Promise<void> {
    const device = this.devices.get(deviceId);
    if (!device) return;
    if (device.revokedAt) return;
    device.revokedAt = revokedAt;
    device.updatedAt = Date.now();
  }

  async touchDevice(deviceId: string, lastSeenAt: number, expiresAt?: number): Promise<void> {
    const device = this.devices.get(deviceId);
    if (!device) return;
    device.lastSeenAt = lastSeenAt;
    if (expiresAt !== undefined) device.expiresAt = expiresAt;
    device.updatedAt = Date.now();
  }

  async appendAudit(record: AuditRecord): Promise<void> {
    this.audit.push(record);
    if (this.audit.length > 5000) this.audit.shift();
  }

  async listAudit(limit = 100): Promise<AuditRecord[]> {
    return this.audit.slice(-limit);
  }
}
