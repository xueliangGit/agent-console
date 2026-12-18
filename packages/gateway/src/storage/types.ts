import type { AllowRule, Approval, Host, Session } from "@agent-console/protocol";

export type HostRecordStatus = Host["status"];

export interface PersistedHost {
  hostId: string;
  name: string;
  os: string;
  arch: string;
  agentVersion: string;
  status: HostRecordStatus;
  lastSeenAt: number;
  ownerId?: string | null;
  tags: string[];
  channel: Host["channel"];
  revokedAt?: number | null;
  clockSkewMs?: number | null;
  tokenHash: string;
  createdAt: number;
  updatedAt: number;
}

export interface PersistedDevice {
  deviceId: string;
  clientId: string;
  clientName?: string | null;
  tokenHash: string;
  hostIds: string[];
  pairedAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AuditRecord {
  ts: number;
  actor: string;
  actorType: "host" | "client" | "system";
  hostId?: string | null;
  sessionId?: string | null;
  action: string;
  outcome: string;
  detail?: unknown;
}

export interface PersistentStore {
  init(): Promise<void>;
  close(): Promise<void>;
  saveHost(host: PersistedHost): Promise<void>;
  getHost(hostId: string): Promise<PersistedHost | null>;
  findHostByTokenHash(tokenHash: string): Promise<PersistedHost | null>;
  listHosts(): Promise<PersistedHost[]>;
  updateHostStatus(hostId: string, status: HostRecordStatus, lastSeenAt: number, clockSkewMs?: number | null): Promise<void>;
  saveSession(session: Session): Promise<void>;
  listSessions(hostId?: string): Promise<Session[]>;
  saveApproval(approval: Approval, hostId?: string | null): Promise<void>;
  listApprovals(hostIds?: string[]): Promise<Approval[]>;
  saveAllowRule(rule: AllowRule, hostId?: string | null): Promise<void>;
  listAllowRules(hostIds?: string[]): Promise<AllowRule[]>;
  saveDevice(device: PersistedDevice): Promise<void>;
  getDevice(deviceId: string): Promise<PersistedDevice | null>;
  findDeviceByTokenHash(tokenHash: string): Promise<PersistedDevice | null>;
  listDevices(hostId?: string): Promise<PersistedDevice[]>;
  revokeDevice(deviceId: string, revokedAt: number): Promise<void>;
  touchDevice(deviceId: string, lastSeenAt: number, expiresAt?: number): Promise<void>;
  appendAudit(record: AuditRecord): Promise<void>;
  listAudit(limit?: number): Promise<AuditRecord[]>;
}

export function persistedHostToHost(host: PersistedHost, sessions: Session[]): Host {
  return {
    hostId: host.hostId,
    name: host.name,
    os: host.os,
    arch: host.arch,
    agentVersion: host.agentVersion,
    status: host.status,
    lastSeenAt: host.lastSeenAt,
    ownerId: host.ownerId ?? undefined,
    tags: host.tags,
    channel: host.channel,
    revokedAt: host.revokedAt ?? undefined,
    clockSkewMs: host.clockSkewMs ?? undefined,
    sessions,
  };
}

export function hostToPersisted(host: Host, tokenHash: string, existing?: PersistedHost | null): PersistedHost {
  const now = Date.now();
  return {
    hostId: host.hostId,
    name: host.name,
    os: host.os,
    arch: host.arch,
    agentVersion: host.agentVersion,
    status: host.status,
    lastSeenAt: host.lastSeenAt,
    ownerId: host.ownerId ?? existing?.ownerId ?? null,
    tags: host.tags,
    channel: host.channel,
    revokedAt: host.revokedAt ?? existing?.revokedAt ?? null,
    clockSkewMs: host.clockSkewMs ?? existing?.clockSkewMs ?? null,
    tokenHash,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}
