import type {
  AllowRule,
  Approval,
  Event,
  Host,
  LocalSessionsReport,
  Session,
} from "@agent-console/protocol";
import type {
  AppendEventResult,
  ClientTokenInfo,
  GatewayStateStore,
  RelayHandler,
  SessionRingResult,
} from "./state.js";

interface Expiring<T> {
  value: T;
  expiresAt: number;
}

const RING_RETENTION_MS = 10 * 60 * 1000;

export class MemoryStateStore implements GatewayStateStore {
  private hosts = new Map<string, Host>();
  private online = new Map<string, number>();
  private sessionSnapshots = new Map<string, Expiring<Session>>();
  private hostApprovals = new Map<string, Approval[]>();
  private hostAllowRules = new Map<string, AllowRule[]>();
  private hostLocalSessions = new Map<string, LocalSessionsReport>();
  private rings = new Map<string, { events: Event[]; expiresAt: number }>();
  private lastSeq = new Map<string, number>();
  private pairing = new Map<string, Expiring<string>>();
  private clientTokens = new Map<string, Expiring<ClientTokenInfo>>();
  private rateLimits = new Map<string, Expiring<number>>();
  private conns = new Map<string, number>();
  private channels = new Map<string, Set<RelayHandler>>();

  async init(): Promise<void> {}

  async close(): Promise<void> {
    this.channels.clear();
  }

  async setHostSnapshot(host: Host): Promise<void> {
    this.hosts.set(host.hostId, host);
  }

  async getHostSnapshot(hostId: string): Promise<Host | null> {
    return this.hosts.get(hostId) ?? null;
  }

  async listHostSnapshots(): Promise<Host[]> {
    return [...this.hosts.values()];
  }

  async setHostOnline(hostId: string, ttlMs: number): Promise<void> {
    this.online.set(hostId, Date.now() + ttlMs);
  }

  async touchHostOnline(hostId: string, ttlMs: number): Promise<void> {
    this.online.set(hostId, Date.now() + ttlMs);
  }

  async clearHostOnline(hostId: string): Promise<void> {
    this.online.delete(hostId);
  }

  async isHostOnline(hostId: string): Promise<boolean> {
    const expiresAt = this.online.get(hostId);
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  async setSessionSnapshot(session: Session, ttlMs: number): Promise<void> {
    this.sessionSnapshots.set(session.sessionId, { value: session, expiresAt: Date.now() + ttlMs });
  }

  async getSessionSnapshot(sessionId: string): Promise<Session | null> {
    const entry = this.sessionSnapshots.get(sessionId);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.sessionSnapshots.delete(sessionId);
      return null;
    }
    return entry.value;
  }

  async setHostApprovals(hostId: string, approvals: Approval[]): Promise<void> {
    this.hostApprovals.set(hostId, approvals);
  }

  async getHostApprovals(hostId: string): Promise<Approval[]> {
    return this.hostApprovals.get(hostId) ?? [];
  }

  async setHostAllowRules(hostId: string, allowRules: AllowRule[]): Promise<void> {
    this.hostAllowRules.set(hostId, allowRules);
  }

  async getHostAllowRules(hostId: string): Promise<AllowRule[]> {
    return this.hostAllowRules.get(hostId) ?? [];
  }

  async setHostLocalSessions(hostId: string, report: LocalSessionsReport | null): Promise<void> {
    if (report) this.hostLocalSessions.set(hostId, report);
    else this.hostLocalSessions.delete(hostId);
  }

  async getHostLocalSessions(hostId: string): Promise<LocalSessionsReport | null> {
    return this.hostLocalSessions.get(hostId) ?? null;
  }

  async appendEvent(sessionId: string, event: Event, ttlMs: number, maxEvents: number): Promise<AppendEventResult> {
    const currentLast = this.lastSeq.get(sessionId) ?? 0;
    if (event.seq <= currentLast) return "duplicate";
    if (event.seq !== currentLast + 1) return "gap";
    this.lastSeq.set(sessionId, event.seq);
    const now = Date.now();
    let ring = this.rings.get(sessionId);
    if (!ring || ring.expiresAt <= now) {
      ring = { events: [], expiresAt: now + ttlMs };
    }
    ring.events.push(event);
    if (ring.events.length > maxEvents) ring.events.splice(0, ring.events.length - maxEvents);
    ring.expiresAt = now + ttlMs;
    this.rings.set(sessionId, ring);
    return "appended";
  }

  async getEventsAfter(sessionId: string, afterSeq: number): Promise<SessionRingResult> {
    const lastSeq = this.lastSeq.get(sessionId) ?? 0;
    const ring = this.rings.get(sessionId);
    if (!ring || ring.expiresAt <= Date.now()) {
      this.rings.delete(sessionId);
      return { events: [], earliestSeq: null, lastSeq };
    }
    const events = ring.events.filter((e) => e.seq > afterSeq);
    return { events, earliestSeq: ring.events[0]?.seq ?? null, lastSeq };
  }

  private prune<T>(map: Map<string, Expiring<T>>, key: string): Expiring<T> | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      map.delete(key);
      return null;
    }
    return entry;
  }

  async setPairingCode(code: string, hostId: string, ttlMs: number): Promise<boolean> {
    const existing = this.prune(this.pairing, code);
    if (existing && existing.value !== hostId) return false;
    this.pairing.set(code, { value: hostId, expiresAt: Date.now() + ttlMs });
    return true;
  }

  async peekPairingCode(code: string): Promise<string | null> {
    const existing = this.prune(this.pairing, code);
    return existing ? existing.value : null;
  }

  async consumePairingCode(code: string): Promise<string | null> {
    const existing = this.prune(this.pairing, code);
    if (!existing) return null;
    this.pairing.delete(code);
    return existing.value;
  }

  async deletePairingCode(code: string): Promise<void> {
    this.pairing.delete(code);
  }

  async saveClientToken(tokenHash: string, info: ClientTokenInfo, ttlMs: number): Promise<void> {
    this.clientTokens.set(tokenHash, { value: info, expiresAt: Date.now() + ttlMs });
  }

  async getClientToken(tokenHash: string): Promise<ClientTokenInfo | null> {
    return this.prune(this.clientTokens, tokenHash)?.value ?? null;
  }

  async deleteClientToken(tokenHash: string): Promise<void> {
    this.clientTokens.delete(tokenHash);
  }

  async incrRateLimit(key: string, windowMs: number): Promise<number> {
    const entry = this.prune(this.rateLimits, key);
    if (!entry) {
      this.rateLimits.set(key, { value: 1, expiresAt: Date.now() + windowMs });
      return 1;
    }
    entry.value += 1;
    return entry.value;
  }

  async touchConn(clientId: string, ttlMs: number): Promise<void> {
    this.conns.set(clientId, Date.now() + ttlMs);
  }

  async publish(channel: string, message: unknown): Promise<void> {
    const handlers = this.channels.get(channel);
    if (!handlers) return;
    for (const h of [...handlers]) {
      try {
        h(message);
      } catch {
        // isolate relay handlers
      }
    }
  }

  async subscribe(channel: string, handler: RelayHandler): Promise<() => void> {
    if (!this.channels.has(channel)) this.channels.set(channel, new Set());
    this.channels.get(channel)!.add(handler);
    return () => {
      this.channels.get(channel)?.delete(handler);
    };
  }
}

export function stateStoreEventRingTtlMs(): number {
  return RING_RETENTION_MS;
}
