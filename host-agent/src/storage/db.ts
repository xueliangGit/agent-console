import { createRequire } from "node:module";
import type { Approval, AllowRule, Event, Host, Session } from "@agent-console/protocol";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

export class HostDatabase {
  private db: DatabaseSyncType;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hosts (
        host_id TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        ts INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS allow_rules (
        rule_id TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  saveHost(host: Host): void {
    this.db
      .prepare("INSERT INTO hosts(host_id, json) VALUES (?, ?) ON CONFLICT(host_id) DO UPDATE SET json = excluded.json")
      .run(host.hostId, JSON.stringify(host));
  }

  loadHost(hostId: string): Host | null {
    const row = this.db.prepare("SELECT json FROM hosts WHERE host_id = ?").get(hostId) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as Host) : null;
  }

  saveSession(session: Session): void {
    this.db
      .prepare(
        `INSERT INTO sessions(session_id, host_id, updated_at, json) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET host_id = excluded.host_id, updated_at = excluded.updated_at, json = excluded.json`,
      )
      .run(session.sessionId, session.hostId, session.updatedAt, JSON.stringify(session));
  }

  loadSessions(hostId?: string): Session[] {
    const rows = hostId
      ? (this.db.prepare("SELECT json FROM sessions WHERE host_id = ? ORDER BY updated_at ASC").all(hostId) as Array<{ json: string }>)
      : (this.db.prepare("SELECT json FROM sessions ORDER BY updated_at ASC").all() as Array<{ json: string }>);
    return rows.map((r) => JSON.parse(r.json) as Session);
  }

  appendEvent(event: Event): void {
    this.db
      .prepare("INSERT OR REPLACE INTO events(session_id, seq, type, ts, json) VALUES (?, ?, ?, ?, ?)")
      .run(event.sessionId, event.seq, event.type, event.ts, JSON.stringify(event));
  }

  loadEvents(sessionId: string, limit = 200): Event[] {
    const rows = this.db
      .prepare("SELECT json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?")
      .all(sessionId, limit) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as Event).reverse();
  }

  saveApproval(approval: Approval): void {
    this.db
      .prepare(
        `INSERT INTO approvals(approval_id, session_id, status, expires_at, json) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(approval_id) DO UPDATE SET status = excluded.status, expires_at = excluded.expires_at, json = excluded.json`,
      )
      .run(approval.approvalId, approval.sessionId, approval.status, approval.expiresAt, JSON.stringify(approval));
  }

  loadApprovals(sessionId?: string): Approval[] {
    const rows = sessionId
      ? (this.db.prepare("SELECT json FROM approvals WHERE session_id = ? ORDER BY created_at ASC").all(sessionId) as Array<{ json: string }>)
      : (this.db.prepare("SELECT json FROM approvals").all() as Array<{ json: string }>);
    return rows.map((r) => JSON.parse(r.json) as Approval);
  }

  saveAllowRule(rule: AllowRule): void {
    this.db
      .prepare(
        "INSERT INTO allow_rules(rule_id, json) VALUES (?, ?) ON CONFLICT(rule_id) DO UPDATE SET json = excluded.json",
      )
      .run(rule.ruleId, JSON.stringify(rule));
  }

  loadAllowRules(): AllowRule[] {
    const rows = this.db.prepare("SELECT json FROM allow_rules ORDER BY rowid ASC").all() as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as AllowRule);
  }
}
