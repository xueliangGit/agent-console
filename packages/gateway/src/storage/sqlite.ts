import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { AllowRule, Approval, Session } from "@agent-console/protocol";
import { SQLITE_SCHEMA_SQL } from "./schema.js";
import type { AuditRecord, HostRecordStatus, PersistedDevice, PersistedHost, PersistentStore } from "./types.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

type Row = Record<string, unknown>;

function parseJson<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

export class SqlitePersistentStore implements PersistentStore {
  private db: InstanceType<typeof DatabaseSync>;

  constructor(filename: string) {
    if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SQLITE_SCHEMA_SQL);
  }

  async init(): Promise<void> {
    this.db.exec(SQLITE_SCHEMA_SQL);
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private rowToHost(row: Row): PersistedHost {
    return {
      hostId: String(row.host_id),
      name: String(row.name),
      os: String(row.os),
      arch: String(row.arch),
      agentVersion: String(row.agent_version),
      status: String(row.status) as HostRecordStatus,
      lastSeenAt: Number(row.last_seen_at),
      ownerId: row.owner_id == null ? null : String(row.owner_id),
      tags: parseJson<string[]>(row.tags),
      channel: (row.channel === "beta" ? "beta" : "stable"),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
      clockSkewMs: row.clock_skew_ms == null ? null : Number(row.clock_skew_ms),
      tokenHash: String(row.token_hash),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async saveHost(host: PersistedHost): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO hosts(host_id, name, os, arch, agent_version, status, last_seen_at, owner_id, tags, channel, revoked_at, clock_skew_ms, token_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host_id) DO UPDATE SET
           name = excluded.name, os = excluded.os, arch = excluded.arch, agent_version = excluded.agent_version,
           status = excluded.status, last_seen_at = excluded.last_seen_at, owner_id = excluded.owner_id,
           tags = excluded.tags, channel = excluded.channel, revoked_at = excluded.revoked_at,
           clock_skew_ms = excluded.clock_skew_ms, token_hash = excluded.token_hash, updated_at = excluded.updated_at`,
      )
      .run(
        host.hostId,
        host.name,
        host.os,
        host.arch,
        host.agentVersion,
        host.status,
        host.lastSeenAt,
        host.ownerId ?? null,
        JSON.stringify(host.tags),
        host.channel,
        host.revokedAt ?? null,
        host.clockSkewMs ?? null,
        host.tokenHash,
        host.createdAt,
        host.updatedAt,
      );
  }

  async getHost(hostId: string): Promise<PersistedHost | null> {
    const row = this.db.prepare("SELECT * FROM hosts WHERE host_id = ?").get(hostId) as Row | undefined;
    return row ? this.rowToHost(row) : null;
  }

  async findHostByTokenHash(tokenHash: string): Promise<PersistedHost | null> {
    const row = this.db.prepare("SELECT * FROM hosts WHERE token_hash = ?").get(tokenHash) as Row | undefined;
    return row ? this.rowToHost(row) : null;
  }

  async listHosts(): Promise<PersistedHost[]> {
    const rows = this.db.prepare("SELECT * FROM hosts ORDER BY host_id ASC").all() as Row[];
    return rows.map((r) => this.rowToHost(r));
  }

  async updateHostStatus(
    hostId: string,
    status: HostRecordStatus,
    lastSeenAt: number,
    clockSkewMs?: number | null,
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE hosts SET status = ?, last_seen_at = ?, updated_at = ?,
          clock_skew_ms = COALESCE(?, clock_skew_ms) WHERE host_id = ?`,
      )
      .run(status, lastSeenAt, Date.now(), clockSkewMs ?? null, hostId);
  }

  async saveSession(session: Session): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sessions(session_id, host_id, agent, title, project_id, status, started_at, updated_at, last_seq, archived_at, json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           host_id = excluded.host_id, agent = excluded.agent, title = excluded.title, project_id = excluded.project_id,
           status = excluded.status, started_at = excluded.started_at, updated_at = excluded.updated_at,
           last_seq = excluded.last_seq, archived_at = excluded.archived_at, json = excluded.json`,
      )
      .run(
        session.sessionId,
        session.hostId,
        session.agent,
        session.title,
        session.projectId,
        session.status,
        session.startedAt,
        session.updatedAt,
        session.lastSeq,
        session.archivedAt ?? null,
        JSON.stringify(session),
      );
  }

  async listSessions(hostId?: string): Promise<Session[]> {
    const rows = hostId
      ? (this.db.prepare("SELECT json FROM sessions WHERE host_id = ? ORDER BY updated_at DESC").all(hostId) as Row[])
      : (this.db.prepare("SELECT json FROM sessions ORDER BY updated_at DESC").all() as Row[]);
    return rows.map((r) => parseJson<Session>(r.json));
  }

  async saveApproval(approval: Approval, hostId?: string | null): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO approvals(approval_id, session_id, host_id, tool, command, risk, status, expires_at, created_at, revision, decided_on, decided_by, json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(approval_id) DO UPDATE SET
           session_id = excluded.session_id, host_id = COALESCE(excluded.host_id, approvals.host_id),
           tool = excluded.tool, command = excluded.command, risk = excluded.risk, status = excluded.status,
           expires_at = excluded.expires_at, created_at = excluded.created_at, revision = excluded.revision,
           decided_on = excluded.decided_on, decided_by = excluded.decided_by, json = excluded.json`,
      )
      .run(
        approval.approvalId,
        approval.sessionId,
        hostId ?? null,
        approval.tool,
        approval.command,
        approval.risk,
        approval.status,
        approval.expiresAt,
        approval.createdAt,
        approval.revision,
        approval.decidedOn ?? null,
        approval.decidedBy ?? null,
        JSON.stringify(approval),
      );
  }

  async listApprovals(hostIds?: string[]): Promise<Approval[]> {
    if (hostIds !== undefined && hostIds.length === 0) return [];
    const rows = hostIds
      ? (this.db
          .prepare(
            `SELECT json FROM approvals WHERE host_id IN (${hostIds.map(() => "?").join(",")}) ORDER BY created_at ASC`,
          )
          .all(...hostIds) as Row[])
      : (this.db.prepare("SELECT json FROM approvals ORDER BY created_at ASC").all() as Row[]);
    return rows.map((r) => parseJson<Approval>(r.json));
  }

  async saveAllowRule(rule: AllowRule, hostId?: string | null): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO allow_rules(rule_id, host_id, session_id, tool, command_pattern, created_at, expires_at, revoked_at, json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(rule_id) DO UPDATE SET
           host_id = COALESCE(excluded.host_id, allow_rules.host_id),
           session_id = excluded.session_id, tool = excluded.tool, command_pattern = excluded.command_pattern,
           created_at = excluded.created_at, expires_at = excluded.expires_at, revoked_at = excluded.revoked_at,
           json = excluded.json`,
      )
      .run(
        rule.ruleId,
        hostId ?? null,
        rule.sessionId ?? null,
        rule.tool,
        rule.commandPattern,
        rule.createdAt,
        rule.expiresAt,
        rule.revokedAt ?? null,
        JSON.stringify(rule),
      );
  }

  async listAllowRules(hostIds?: string[]): Promise<AllowRule[]> {
    if (hostIds !== undefined && hostIds.length === 0) return [];
    const rows = hostIds
      ? (this.db
          .prepare(
            `SELECT json FROM allow_rules WHERE host_id IN (${hostIds.map(() => "?").join(",")}) ORDER BY created_at ASC`,
          )
          .all(...hostIds) as Row[])
      : (this.db.prepare("SELECT json FROM allow_rules ORDER BY created_at ASC").all() as Row[]);
    return rows.map((r) => parseJson<AllowRule>(r.json));
  }

  private rowToDevice(row: Row): PersistedDevice {
    return {
      deviceId: String(row.device_id),
      clientId: String(row.client_id),
      clientName: row.client_name == null ? null : String(row.client_name),
      tokenHash: String(row.token_hash),
      hostIds: parseJson<string[]>(row.host_ids),
      pairedAt: Number(row.paired_at),
      lastSeenAt: Number(row.last_seen_at),
      expiresAt: Number(row.expires_at),
      revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async saveDevice(device: PersistedDevice): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO devices(device_id, client_id, client_name, token_hash, host_ids, paired_at, last_seen_at, expires_at, revoked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           client_id = excluded.client_id, client_name = excluded.client_name, token_hash = excluded.token_hash,
           host_ids = excluded.host_ids, paired_at = excluded.paired_at, last_seen_at = excluded.last_seen_at,
           expires_at = excluded.expires_at, revoked_at = excluded.revoked_at, updated_at = excluded.updated_at`,
      )
      .run(
        device.deviceId,
        device.clientId,
        device.clientName ?? null,
        device.tokenHash,
        JSON.stringify(device.hostIds),
        device.pairedAt,
        device.lastSeenAt,
        device.expiresAt,
        device.revokedAt ?? null,
        device.createdAt,
        device.updatedAt,
      );
  }

  async getDevice(deviceId: string): Promise<PersistedDevice | null> {
    const row = this.db.prepare("SELECT * FROM devices WHERE device_id = ?").get(deviceId) as Row | undefined;
    return row ? this.rowToDevice(row) : null;
  }

  async findDeviceByTokenHash(tokenHash: string): Promise<PersistedDevice | null> {
    const row = this.db.prepare("SELECT * FROM devices WHERE token_hash = ?").get(tokenHash) as Row | undefined;
    return row ? this.rowToDevice(row) : null;
  }

  async listDevices(hostId?: string): Promise<PersistedDevice[]> {
    const rows = this.db
      .prepare("SELECT * FROM devices ORDER BY last_seen_at DESC, paired_at DESC")
      .all() as Row[];
    return rows
      .map((r) => this.rowToDevice(r))
      .filter((d) => !hostId || d.hostIds.includes(hostId));
  }

  async revokeDevice(deviceId: string, revokedAt: number): Promise<void> {
    this.db
      .prepare(
        `UPDATE devices SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE device_id = ?`,
      )
      .run(revokedAt, Date.now(), deviceId);
  }

  async touchDevice(deviceId: string, lastSeenAt: number, expiresAt?: number): Promise<void> {
    this.db
      .prepare(
        `UPDATE devices SET last_seen_at = ?, expires_at = COALESCE(?, expires_at), updated_at = ? WHERE device_id = ?`,
      )
      .run(lastSeenAt, expiresAt ?? null, Date.now(), deviceId);
  }

  async appendAudit(record: AuditRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO audit_logs(ts, actor, actor_type, host_id, session_id, action, outcome, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.ts,
        record.actor,
        record.actorType,
        record.hostId ?? null,
        record.sessionId ?? null,
        record.action,
        record.outcome,
        record.detail === undefined ? null : JSON.stringify(record.detail),
      );
  }

  async listAudit(limit = 100): Promise<AuditRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT ts, actor, actor_type, host_id, session_id, action, outcome, detail
         FROM audit_logs ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows
      .map((row) => ({
        ts: Number(row.ts),
        actor: String(row.actor),
        actorType: String(row.actor_type) as AuditRecord["actorType"],
        hostId: row.host_id == null ? null : String(row.host_id),
        sessionId: row.session_id == null ? null : String(row.session_id),
        action: String(row.action),
        outcome: String(row.outcome),
        detail: row.detail == null ? undefined : parseJson<unknown>(row.detail),
      }))
      .reverse();
  }
}
