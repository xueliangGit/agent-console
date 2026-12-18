import { Redis } from "ioredis";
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

const APPEND_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[2]) or '0')
local seq = tonumber(ARGV[1])
if seq <= current then return 0 end
if seq ~= current + 1 then return 2 end
redis.call('SET', KEYS[2], seq)
redis.call('RPUSH', KEYS[1], ARGV[2])
redis.call('LTRIM', KEYS[1], -tonumber(ARGV[4]), -1)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1
`;

const CONSUME_SCRIPT = `
local value = redis.call('GET', KEYS[1])
if value then redis.call('DEL', KEYS[1]) end
return value
`;

export class RedisStateStore implements GatewayStateStore {
  private redis: Redis;
  private subscriber?: Redis;
  private handlers = new Map<string, Set<RelayHandler>>();
  private prefix: string;

  constructor(
    private readonly url: string,
    opts?: { keyPrefix?: string },
  ) {
    this.prefix = opts?.keyPrefix ?? "ac:";
    this.redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 2 });
  }

  private key(suffix: string): string {
    return `${this.prefix}${suffix}`;
  }

  async init(): Promise<void> {
    await this.redis.connect();
    await this.redis.ping();
  }

  async close(): Promise<void> {
    this.handlers.clear();
    if (this.subscriber) {
      await this.subscriber.quit().catch(() => {});
      this.subscriber = undefined;
    }
    await this.redis.quit().catch(() => {});
  }

  async setHostSnapshot(host: Host): Promise<void> {
    await this.redis.set(this.key(`host:${host.hostId}:meta`), JSON.stringify(host));
    await this.redis.sadd(this.key("host:index"), host.hostId);
  }

  async getHostSnapshot(hostId: string): Promise<Host | null> {
    const raw = await this.redis.get(this.key(`host:${hostId}:meta`));
    return raw ? (JSON.parse(raw) as Host) : null;
  }

  async listHostSnapshots(): Promise<Host[]> {
    const ids = await this.redis.smembers(this.key("host:index"));
    if (!ids.length) return [];
    const values = await this.redis.mget(ids.map((id) => this.key(`host:${id}:meta`)));
    return values.filter((v): v is string => Boolean(v)).map((v) => JSON.parse(v) as Host);
  }

  async setHostOnline(hostId: string, ttlMs: number): Promise<void> {
    await this.redis.set(this.key(`host:${hostId}:online`), "1", "PX", ttlMs);
  }

  async touchHostOnline(hostId: string, ttlMs: number): Promise<void> {
    await this.redis.set(this.key(`host:${hostId}:online`), "1", "PX", ttlMs);
  }

  async clearHostOnline(hostId: string): Promise<void> {
    await this.redis.del(this.key(`host:${hostId}:online`));
  }

  async isHostOnline(hostId: string): Promise<boolean> {
    return (await this.redis.exists(this.key(`host:${hostId}:online`))) === 1;
  }

  async setSessionSnapshot(session: Session, ttlMs: number): Promise<void> {
    await this.redis.set(this.key(`sess:${session.sessionId}:snapshot`), JSON.stringify(session), "PX", ttlMs);
  }

  async getSessionSnapshot(sessionId: string): Promise<Session | null> {
    const raw = await this.redis.get(this.key(`sess:${sessionId}:snapshot`));
    return raw ? (JSON.parse(raw) as Session) : null;
  }

  async setHostApprovals(hostId: string, approvals: Approval[]): Promise<void> {
    await this.redis.set(this.key(`host:${hostId}:approvals`), JSON.stringify(approvals));
  }

  async getHostApprovals(hostId: string): Promise<Approval[]> {
    const raw = await this.redis.get(this.key(`host:${hostId}:approvals`));
    return raw ? (JSON.parse(raw) as Approval[]) : [];
  }

  async setHostAllowRules(hostId: string, allowRules: AllowRule[]): Promise<void> {
    await this.redis.set(this.key(`host:${hostId}:allow-rules`), JSON.stringify(allowRules));
  }

  async getHostAllowRules(hostId: string): Promise<AllowRule[]> {
    const raw = await this.redis.get(this.key(`host:${hostId}:allow-rules`));
    return raw ? (JSON.parse(raw) as AllowRule[]) : [];
  }

  async setHostLocalSessions(hostId: string, report: LocalSessionsReport | null): Promise<void> {
    const key = this.key(`host:${hostId}:local-sessions`);
    if (report) await this.redis.set(key, JSON.stringify(report));
    else await this.redis.del(key);
  }

  async getHostLocalSessions(hostId: string): Promise<LocalSessionsReport | null> {
    const raw = await this.redis.get(this.key(`host:${hostId}:local-sessions`));
    return raw ? (JSON.parse(raw) as LocalSessionsReport) : null;
  }

  async appendEvent(sessionId: string, event: Event, ttlMs: number, maxEvents: number): Promise<AppendEventResult> {
    const result = await this.redis.eval(
      APPEND_SCRIPT,
      2,
      this.key(`sess:${sessionId}:events`),
      this.key(`sess:${sessionId}:lastseq`),
      String(event.seq),
      JSON.stringify(event),
      String(ttlMs),
      String(maxEvents),
    );
    const code = Number(result);
    if (code === 1) return "appended";
    if (code === 2) return "gap";
    return "duplicate";
  }

  async getEventsAfter(sessionId: string, afterSeq: number): Promise<SessionRingResult> {
    const [raws, lastSeqRaw] = await Promise.all([
      this.redis.lrange(this.key(`sess:${sessionId}:events`), 0, -1),
      this.redis.get(this.key(`sess:${sessionId}:lastseq`)),
    ]);
    const lastSeq = Math.max(Number(lastSeqRaw ?? 0), 0);
    const events = raws.map((r) => JSON.parse(r) as Event);
    return {
      events: events.filter((e) => e.seq > afterSeq),
      earliestSeq: events.length ? events[0].seq : null,
      lastSeq,
    };
  }

  async setPairingCode(code: string, hostId: string, ttlMs: number): Promise<boolean> {
    const key = this.key(`pairing:code:${code}`);
    const ok = await this.redis.set(key, hostId, "PX", ttlMs, "NX");
    if (ok === "OK") return true;
    const existing = await this.redis.get(key);
    if (existing === hostId) {
      await this.redis.pexpire(key, ttlMs);
      return true;
    }
    return false;
  }

  async peekPairingCode(code: string): Promise<string | null> {
    const value = await this.redis.get(this.key(`pairing:code:${code}`));
    return typeof value === "string" ? value : null;
  }

  async consumePairingCode(code: string): Promise<string | null> {
    const value = await this.redis.eval(CONSUME_SCRIPT, 1, this.key(`pairing:code:${code}`));
    return typeof value === "string" ? value : null;
  }

  async deletePairingCode(code: string): Promise<void> {
    await this.redis.del(this.key(`pairing:code:${code}`));
  }

  async saveClientToken(tokenHash: string, info: ClientTokenInfo, ttlMs: number): Promise<void> {
    await this.redis.set(this.key(`client:token:${tokenHash}`), JSON.stringify(info), "PX", ttlMs);
  }

  async getClientToken(tokenHash: string): Promise<ClientTokenInfo | null> {
    const raw = await this.redis.get(this.key(`client:token:${tokenHash}`));
    return raw ? (JSON.parse(raw) as ClientTokenInfo) : null;
  }

  async deleteClientToken(tokenHash: string): Promise<void> {
    await this.redis.del(this.key(`client:token:${tokenHash}`));
  }

  async incrRateLimit(key: string, windowMs: number): Promise<number> {
    const fullKey = this.key(`rate:${key}`);
    const count = await this.redis.incr(fullKey);
    if (count === 1) await this.redis.pexpire(fullKey, windowMs);
    return count;
  }

  async touchConn(clientId: string, ttlMs: number): Promise<void> {
    await this.redis.set(this.key(`conn:${clientId}`), "1", "PX", ttlMs);
  }

  async publish(channel: string, message: unknown): Promise<void> {
    await this.redis.publish(channel, JSON.stringify(message));
  }

  async subscribe(channel: string, handler: RelayHandler): Promise<() => void> {
    if (!this.subscriber) {
      this.subscriber = new Redis(this.url, { lazyConnect: true, maxRetriesPerRequest: 2 });
      await this.subscriber.connect();
      this.subscriber.on("message", (ch: string, payload: string) => {
        const set = this.handlers.get(ch);
        if (!set) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }
        for (const h of [...set]) {
          try {
            h(parsed);
          } catch {
            // isolate relay handlers
          }
        }
      });
    }
    if (!this.handlers.has(channel)) {
      await this.subscriber.subscribe(channel);
      this.handlers.set(channel, new Set());
    }
    this.handlers.get(channel)!.add(handler);
    return () => {
      const set = this.handlers.get(channel);
      if (!set) return;
      set.delete(handler);
      if (set.size === 0) {
        this.handlers.delete(channel);
        void this.subscriber?.unsubscribe(channel).catch(() => {});
      }
    };
  }
}
