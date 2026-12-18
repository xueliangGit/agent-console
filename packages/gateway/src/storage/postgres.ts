import { Pool, type PoolConfig } from "pg";
import type { AllowRule, Approval, Session } from "@agent-console/protocol";
import { PG_SCHEMA_SQL } from "./schema.js";
import type { AuditRecord, HostRecordStatus, PersistedDevice, PersistedHost, PersistentStore } from "./types.js";

function toNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function parseMaybeJson<T>(value: unknown): T {
  if (typeof value === "string") return JSON.parse(value) as T;
  return value as T;
}

export class PgPersistentStore implements PersistentStore {
  private pool: Pool;

  constructor(config: PoolConfig | string) {
    this.pool = new Pool(typeof config === "string" ? { connectionString: config } : config);
  }

  async init(): Promise<void> {
    await this.pool.query(PG_SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private rowToHost(row: Record<string, unknown>): PersistedHost {
    return {
      hostId: String(row.host_id),
      name: String(row.name),
      os: String(row.os),
      arch: String(row.arch),
      agentVersion: String(row.agent_version),
      status: String(row.status) as HostRecordStatus,
      lastSeenAt: toNumber(row.last_seen_at),
      ownerId: row.owner_id == null ? null : String(row.owner_id),
      tags: parseMaybeJson<string[]>(row.tags),
      channel: row.channel === "beta" ? "beta" : "stable",
      revokedAt: row.revoked_at == null ? null : toNumber(row.revoked_at),
      clockSkewMs: row.clock_skew_ms == null ? null : toNumber(row.clock_skew_ms),
      tokenHash: String(row.token_hash),
      createdAt: toNumber(row.created_at),
      updatedAt: toNumber(row.updated_at),
    };
  }

  async saveHost(host: PersistedHost): Promise<void> {
    await this.pool.query(
      `INSERT INTO hosts(host_id, name, os, arch, agent_version, status, last_seen_at, owner_id, tags, channel, revoked_at, clock_skew_ms, token_hash, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15)
       ON CONFLICT(host_id) DO UPDATE SET
         name = EXCLUDED.name, os = EXCLUDED.os, arch = EXCLUDED.arch, agent_version = EXCLUDED.agent_version,
         status = EXCLUDED.status, last_seen_at = EXCLUDED.last_seen_at, owner_id = EXCLUDED.owner_id,
         tags = EXCLUDED.tags, channel = EXCLUDED.channel, revoked_at = EXCLUDED.revoked_at,
         clock_skew_ms = EXCLUDED.clock_skew_ms, token_hash = EXCLUDED.token_hash, updated_at = EXCLUDED.updated_at`,
      [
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
      ],
    );
  }

  async getHost(hostId: string): Promise<PersistedHost | null> {
    const res = await this.pool.query("SELECT * FROM hosts WHERE host_id = $1", [hostId]);
    return res.rows[0] ? this.rowToHost(res.rows[0]) : null;
  }

  async findHostByTokenHash(tokenHash: string): Promise<PersistedHost | null> {
    const res = await this.pool.query("SELECT * FROM hosts WHERE token_hash = $1", [tokenHash]);
    return res.rows[0] ? this.rowToHost(res.rows[0]) : null;
  }

  async listHosts(): Promise<PersistedHost[]> {
    const res = await this.pool.query("SELECT * FROM hosts ORDER BY host_id ASC");
    return res.rows.map((r) => this.rowToHost(r));
  }

  async updateHostStatus(
    hostId: string,
    status: HostRecordStatus,
    lastSeenAt: number,
    clockSkewMs?: number | null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE hosts SET status = $1, last_seen_at = $2, updated_at = $3,
         clock_skew_ms = COALESCE($4, clock_skew_ms) WHERE host_id = $5`,
      [status, lastSeenAt, Date.now(), clockSkewMs ?? null, hostId],
    );
  }

  async saveSession(session: Session): Promise<void> {
    await this.pool.query(
      `INSERT INTO sessions(session_id, host_id, agent, title, project_id, status, started_at, updated_at, last_seq, archived_at, json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
       ON CONFLICT(session_id) DO UPDATE SET
         host_id = EXCLUDED.host_id, agent = EXCLUDED.agent, title = EXCLUDED.title, project_id = EXCLUDED.project_id,
         status = EXCLUDED.status, started_at = EXCLUDED.started_at, updated_at = EXCLUDED.updated_at,
         last_seq = EXCLUDED.last_seq, archived_at = EXCLUDED.archived_at, json = EXCLUDED.json`,
      [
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
      ],
    );
  }

  async listSessions(hostId?: string): Promise<Session[]> {
    const res = hostId
      ? await this.pool.query("SELECT json FROM sessions WHERE host_id = $1 ORDER BY updated_at DESC", [hostId])
      : await this.pool.query("SELECT json FROM sessions ORDER BY updated_at DESC");
    return res.rows.map((r) => parseMaybeJson<Session>(r.json));
  }

  async saveApproval(approval: Approval, hostId?: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO approvals(approval_id, session_id, host_id, tool, command, risk, status, expires_at, created_at, revision, decided_on, decided_by, json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
       ON CONFLICT(approval_id) DO UPDATE SET
         session_id = EXCLUDED.session_id, host_id = COALESCE(EXCLUDED.host_id, approvals.host_id),
         tool = EXCLUDED.tool, command = EXCLUDED.command, risk = EXCLUDED.risk, status = EXCLUDED.status,
         expires_at = EXCLUDED.expires_at, created_at = EXCLUDED.created_at, revision = EXCLUDED.revision,
         decided_on = EXCLUDED.decided_on, decided_by = EXCLUDED.decided_by, json = EXCLUDED.json`,
      [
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
      ],
    );
  }

  async listApprovals(hostIds?: string[]): Promise<Approval[]> {
    if (hostIds !== undefined && hostIds.length === 0) return [];
    const res = hostIds
      ? await this.pool.query(
          `SELECT json FROM approvals WHERE host_id = ANY($1::text[]) ORDER BY created_at ASC`,
          [hostIds],
        )
      : await this.pool.query("SELECT json FROM approvals ORDER BY created_at ASC");
    return res.rows.map((r) => parseMaybeJson<Approval>(r.json));
  }

  async saveAllowRule(rule: AllowRule, hostId?: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO allow_rules(rule_id, host_id, session_id, tool, command_pattern, created_at, expires_at, revoked_at, json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
       ON CONFLICT(rule_id) DO UPDATE SET
         host_id = COALESCE(EXCLUDED.host_id, allow_rules.host_id),
         session_id = EXCLUDED.session_id, tool = EXCLUDED.tool, command_pattern = EXCLUDED.command_pattern,
         created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, revoked_at = EXCLUDED.revoked_at,
         json = EXCLUDED.json`,
      [
        rule.ruleId,
        hostId ?? null,
        rule.sessionId ?? null,
        rule.tool,
        rule.commandPattern,
        rule.createdAt,
        rule.expiresAt,
        rule.revokedAt ?? null,
        JSON.stringify(rule),
      ],
    );
  }

  async listAllowRules(hostIds?: string[]): Promise<AllowRule[]> {
    if (hostIds !== undefined && hostIds.length === 0) return [];
    const res = hostIds
      ? await this.pool.query(
          `SELECT json FROM allow_rules WHERE host_id = ANY($1::text[]) ORDER BY created_at ASC`,
          [hostIds],
        )
      : await this.pool.query("SELECT json FROM allow_rules ORDER BY created_at ASC");
    return res.rows.map((r) => parseMaybeJson<AllowRule>(r.json));
  }

  private rowToDevice(row: Record<string, unknown>): PersistedDevice {
    return {
      deviceId: String(row.device_id),
      clientId: String(row.client_id),
      clientName: row.client_name == null ? null : String(row.client_name),
      tokenHash: String(row.token_hash),
      hostIds: parseMaybeJson<string[]>(row.host_ids),
      pairedAt: toNumber(row.paired_at),
      lastSeenAt: toNumber(row.last_seen_at),
      expiresAt: toNumber(row.expires_at),
      revokedAt: row.revoked_at == null ? null : toNumber(row.revoked_at),
      createdAt: toNumber(row.created_at),
      updatedAt: toNumber(row.updated_at),
    };
  }

  async saveDevice(device: PersistedDevice): Promise<void> {
    await this.pool.query(
      `INSERT INTO devices(device_id, client_id, client_name, token_hash, host_ids, paired_at, last_seen_at, expires_at, revoked_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)
       ON CONFLICT(device_id) DO UPDATE SET
         client_id = EXCLUDED.client_id, client_name = EXCLUDED.client_name, token_hash = EXCLUDED.token_hash,
         host_ids = EXCLUDED.host_ids, paired_at = EXCLUDED.paired_at, last_seen_at = EXCLUDED.last_seen_at,
         expires_at = EXCLUDED.expires_at, revoked_at = EXCLUDED.revoked_at, updated_at = EXCLUDED.updated_at`,
      [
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
      ],
    );
  }

  async getDevice(deviceId: string): Promise<PersistedDevice | null> {
    const res = await this.pool.query("SELECT * FROM devices WHERE device_id = $1", [deviceId]);
    return res.rows[0] ? this.rowToDevice(res.rows[0]) : null;
  }

  async findDeviceByTokenHash(tokenHash: string): Promise<PersistedDevice | null> {
    const res = await this.pool.query("SELECT * FROM devices WHERE token_hash = $1", [tokenHash]);
    return res.rows[0] ? this.rowToDevice(res.rows[0]) : null;
  }

  async listDevices(hostId?: string): Promise<PersistedDevice[]> {
    const res = await this.pool.query("SELECT * FROM devices ORDER BY last_seen_at DESC, paired_at DESC");
    const devices = res.rows.map((r) => this.rowToDevice(r));
    return hostId ? devices.filter((d) => d.hostIds.includes(hostId)) : devices;
  }

  async revokeDevice(deviceId: string, revokedAt: number): Promise<void> {
    await this.pool.query(
      `UPDATE devices SET revoked_at = COALESCE(revoked_at, $1), updated_at = $2 WHERE device_id = $3`,
      [revokedAt, Date.now(), deviceId],
    );
  }

  async touchDevice(deviceId: string, lastSeenAt: number, expiresAt?: number): Promise<void> {
    await this.pool.query(
      `UPDATE devices SET last_seen_at = $1, expires_at = COALESCE($2, expires_at), updated_at = $3 WHERE device_id = $4`,
      [lastSeenAt, expiresAt ?? null, Date.now(), deviceId],
    );
  }

  async appendAudit(record: AuditRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_logs(ts, actor, actor_type, host_id, session_id, action, outcome, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [
        record.ts,
        record.actor,
        record.actorType,
        record.hostId ?? null,
        record.sessionId ?? null,
        record.action,
        record.outcome,
        record.detail === undefined ? null : JSON.stringify(record.detail),
      ],
    );
  }

  async listAudit(limit = 100): Promise<AuditRecord[]> {
    const res = await this.pool.query(
      `SELECT ts, actor, actor_type, host_id, session_id, action, outcome, detail
       FROM audit_logs ORDER BY id DESC LIMIT $1`,
      [limit],
    );
    return res.rows
      .map((row) => ({
        ts: toNumber(row.ts),
        actor: String(row.actor),
        actorType: String(row.actor_type) as AuditRecord["actorType"],
        hostId: row.host_id == null ? null : String(row.host_id),
        sessionId: row.session_id == null ? null : String(row.session_id),
        action: String(row.action),
        outcome: String(row.outcome),
        detail: row.detail == null ? undefined : parseMaybeJson<unknown>(row.detail),
      }))
      .reverse();
  }
}
