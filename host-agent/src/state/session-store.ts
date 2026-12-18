import {
  EventSchema,
  SessionSchema,
  SESSION_SEQ_RETENTION,
  type AllowRule,
  type Approval,
  type BootstrapSnapshot,
  type Event,
  type Host,
  type ResyncRequest,
  type ResyncResponse,
  type Session,
} from "@agent-console/protocol";
import type { HostDatabase } from "../storage/db.js";
import {
  applyMetaPatch,
  createProjection,
  reduceEvent,
  type SessionProjection,
} from "./reducer.js";

export type StoreListener = (session: Session, event?: Event) => void;

export interface HostIdentity {
  hostId: string;
  name: string;
  os: string;
  arch: string;
  agentVersion: string;
  channel: "stable" | "beta";
  tags: string[];
  ownerId?: string;
}

export interface CreateSessionInput {
  sessionId: string;
  agent: string;
  title: string;
  projectPath: string;
  projectId: string;
  remoteOrigin?: string;
  status?: Session["status"];
  step?: Session["step"];
  model?: string;
  nativeKey?: string;
  titleSource?: Session["titleSource"];
  localUser?: string;
  capabilities: Session["capabilities"];
  extra?: Session["extra"];
}

export class SessionStore {
  private projections = new Map<string, SessionProjection>();
  private rings = new Map<string, Event[]>();
  private approvals = new Map<string, Approval>();
  private allowRules = new Map<string, AllowRule>();
  private listeners = new Set<StoreListener>();
  private hostIdentity: HostIdentity;

  constructor(
    private readonly db: HostDatabase,
    identity: HostIdentity,
  ) {
    this.hostIdentity = identity;
    this.loadFromDb();
  }

  private loadFromDb(): void {
    for (const s of this.db.loadSessions(this.hostIdentity.hostId)) {
      const ring = this.db.loadEvents(s.sessionId, SESSION_SEQ_RETENTION);
      let proj = createProjection(s);
      if (ring.length > 0) {
        const firstSeq = ring[0].seq;
        proj.session = { ...proj.session, lastSeq: firstSeq - 1 };
        for (const ev of ring) proj = reduceEvent(proj, ev);
        if (proj.session.lastSeq < s.lastSeq) proj.session.lastSeq = s.lastSeq;
      }
      this.projections.set(s.sessionId, proj);
      this.rings.set(s.sessionId, ring);
    }
    for (const a of this.db.loadApprovals()) {
      if (a.status === "pending" && a.expiresAt <= Date.now()) {
        const expired: Approval = { ...a, status: "expired", revision: a.revision + 1, decidedOn: "expired" };
        this.db.saveApproval(expired);
        this.approvals.set(expired.approvalId, expired);
      } else {
        this.approvals.set(a.approvalId, a);
      }
    }
    for (const r of this.db.loadAllowRules()) this.allowRules.set(r.ruleId, r);
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(session: Session, event?: Event): void {
    for (const l of this.listeners) {
      try {
        l(session, event);
      } catch {
        // listeners are isolated
      }
    }
  }

  createSession(input: CreateSessionInput): Session {
    const now = Date.now();
    const session = SessionSchema.parse({
      sessionId: input.sessionId,
      hostId: this.hostIdentity.hostId,
      agent: input.agent,
      title: input.title,
      projectPath: input.projectPath,
      projectId: input.projectId,
      remoteOrigin: input.remoteOrigin,
      status: input.status ?? "starting",
      step: input.step,
      model: input.model,
      contextUsage: 0,
      startedAt: now,
      updatedAt: now,
      lastSeq: 0,
      unread: 0,
      pendingApprovals: [],
      nativeKey: input.nativeKey,
      titleSource: input.titleSource ?? "auto",
      capabilities: input.capabilities,
      localUser: input.localUser,
      extra: input.extra,
      dangerMode: false,
    });
    // re-parse to apply defaults on partial capability objects
    const parsed = SessionSchema.parse(session);
    this.projections.set(parsed.sessionId, createProjection(parsed));
    this.rings.set(parsed.sessionId, []);
    this.db.saveSession(parsed);
    this.notify(parsed);
    return parsed;
  }

  getSession(sessionId: string): Session | undefined {
    return this.projections.get(sessionId)?.session;
  }

  getProjection(sessionId: string): SessionProjection | undefined {
    return this.projections.get(sessionId);
  }

  listSessions(): Session[] {
    return [...this.projections.values()]
      .map((p) => p.session)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  emit(sessionId: string, type: Event["type"], payload: unknown): Event {
    if (type === "session.ended") this.finalizeStreamingMessages(sessionId);
    const proj = this.projections.get(sessionId);
    if (!proj) throw new Error(`session not found: ${sessionId}`);
    const event = EventSchema.parse({
      seq: proj.session.lastSeq + 1,
      sessionId,
      type,
      payload,
      ts: Date.now(),
    }) as Event;
    const next = reduceEvent(proj, event);
    this.projections.set(sessionId, next);
    const ring = this.rings.get(sessionId) ?? [];
    ring.push(event);
    while (ring.length > SESSION_SEQ_RETENTION) ring.shift();
    this.rings.set(sessionId, ring);
    this.db.appendEvent(event);
    this.db.saveSession(next.session);
    this.notify(next.session, event);
    return event;
  }

  private finalizeStreamingMessages(sessionId: string): void {
    const proj = this.projections.get(sessionId);
    if (!proj) return;
    const openMessages = Object.values(proj.messages).filter((message) => !message.final);
    for (const message of openMessages) {
      this.emit(sessionId, "message.final", {
        messageId: message.messageId,
        content: message.content,
        role: message.role,
        interrupted: true,
      });
    }
  }

  applyMeta(sessionId: string, patch: Partial<Session>): Session | undefined {
    const proj = this.projections.get(sessionId);
    if (!proj) return undefined;
    const next = applyMetaPatch(proj, patch);
    const validated = SessionSchema.parse(next.session);
    next.session = validated;
    this.projections.set(sessionId, next);
    this.db.saveSession(validated);
    this.notify(validated);
    return validated;
  }

  getEvents(sessionId: string, afterSeq = 0): {
    events: Event[];
    omittedCount: number;
    needSnapshot: boolean;
    lastSeq: number;
  } {
    const proj = this.projections.get(sessionId);
    if (!proj) return { events: [], omittedCount: 0, needSnapshot: true, lastSeq: 0 };
    const session = proj.session;
    if (afterSeq > session.lastSeq) {
      return { events: [], omittedCount: 0, needSnapshot: true, lastSeq: session.lastSeq };
    }
    const ring = this.rings.get(sessionId) ?? [];
    const earliest = ring.length > 0 ? ring[0].seq : session.lastSeq + 1;
    if (afterSeq < earliest - 1) {
      return {
        events: [],
        omittedCount: session.lastSeq - afterSeq,
        needSnapshot: true,
        lastSeq: session.lastSeq,
      };
    }
    const events = ring.filter((e) => e.seq > afterSeq);
    return { events, omittedCount: 0, needSnapshot: false, lastSeq: session.lastSeq };
  }

  lastSeqMap(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, proj] of this.projections) out[id] = proj.session.lastSeq;
    return out;
  }

  saveApproval(approval: Approval): void {
    this.approvals.set(approval.approvalId, approval);
    this.db.saveApproval(approval);
  }

  getApproval(approvalId: string): Approval | undefined {
    return this.approvals.get(approvalId);
  }

  listApprovals(): Approval[] {
    return [...this.approvals.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  listPendingApprovals(): Approval[] {
    return this.listApprovals().filter((a) => a.status === "pending");
  }

  saveAllowRule(rule: AllowRule): void {
    this.allowRules.set(rule.ruleId, rule);
    this.db.saveAllowRule(rule);
  }

  listAllowRules(): AllowRule[] {
    return [...this.allowRules.values()];
  }

  getAllowRule(ruleId: string): AllowRule | undefined {
    return this.allowRules.get(ruleId);
  }

  hostInfo(sessionsOverride?: Session[]): Host {
    const sessions = sessionsOverride ?? this.listSessions();
    return {
      hostId: this.hostIdentity.hostId,
      name: this.hostIdentity.name,
      os: this.hostIdentity.os,
      arch: this.hostIdentity.arch,
      agentVersion: this.hostIdentity.agentVersion,
      status: "online",
      lastSeenAt: Date.now(),
      ownerId: this.hostIdentity.ownerId,
      tags: this.hostIdentity.tags,
      channel: this.hostIdentity.channel,
      sessions,
    };
  }

  bootstrapSnapshot(extra?: { push?: "webpush" | "none"; focusSessionId?: string; focusApprovalId?: string }): BootstrapSnapshot {
    const sessions = this.listSessions();
    const host = this.hostInfo(sessions);
    return {
      protocolVersion: 1,
      serverTs: Date.now(),
      host,
      hosts: [host],
      approvals: this.listApprovals(),
      allowRules: this.listAllowRules(),
      localSessions: [],
      lastSeq: this.lastSeqMap(),
      push: extra?.push ?? "none",
      focusSessionId: extra?.focusSessionId,
      focusApprovalId: extra?.focusApprovalId,
    };
  }

  resync(req: ResyncRequest): ResyncResponse {
    if (req.hostId !== this.hostIdentity.hostId && req.hostId !== "*") {
      return {
        mode: "needSnapshot",
        events: [],
        sessions: this.listSessions(),
        approvals: this.listApprovals(),
        allowRules: this.listAllowRules(),
        lastSeq: this.lastSeqMap(),
        omittedCount: 0,
        serverTs: Date.now(),
      };
    }
    const allEvents: Event[] = [];
    let needSnapshot = false;
    let omitted = 0;
    for (const [sessionId, afterSeq] of Object.entries(req.afterSeq)) {
      if (!this.projections.has(sessionId)) continue;
      const res = this.getEvents(sessionId, afterSeq);
      if (res.needSnapshot) {
        needSnapshot = true;
        omitted += res.omittedCount;
      } else {
        allEvents.push(...res.events);
      }
    }
    if (needSnapshot) {
      return {
        mode: "needSnapshot",
        events: [],
        sessions: this.listSessions(),
        approvals: this.listApprovals(),
        allowRules: this.listAllowRules(),
        lastSeq: this.lastSeqMap(),
        omittedCount: omitted,
        serverTs: Date.now(),
      };
    }
    allEvents.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return {
      mode: "delta",
      events: allEvents,
      allowRules: this.listAllowRules(),
      lastSeq: this.lastSeqMap(),
      omittedCount: omitted,
      serverTs: Date.now(),
    };
  }
}
