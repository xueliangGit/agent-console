import type {
  AllowRule,
  Approval,
  Event,
  Host,
  LocalSessionsReport,
  Session,
} from "@agent-console/protocol";

export interface ClientTokenInfo {
  clientId: string;
  clientName?: string;
  hostIds: string[];
  createdAt: number;
  expiresAt: number;
  deviceId?: string;
  pairedAt?: number;
  lastSeenAt?: number;
}

export interface SessionRingResult {
  events: Event[];
  earliestSeq: number | null;
  lastSeq: number;
}

export type RelayHandler = (message: unknown) => void;

export type AppendEventResult = "appended" | "duplicate" | "gap";

export interface GatewayStateStore {
  init(): Promise<void>;
  close(): Promise<void>;
  setHostSnapshot(host: Host): Promise<void>;
  getHostSnapshot(hostId: string): Promise<Host | null>;
  listHostSnapshots(): Promise<Host[]>;
  setHostOnline(hostId: string, ttlMs: number): Promise<void>;
  touchHostOnline(hostId: string, ttlMs: number): Promise<void>;
  clearHostOnline(hostId: string): Promise<void>;
  isHostOnline(hostId: string): Promise<boolean>;
  setSessionSnapshot(session: Session, ttlMs: number): Promise<void>;
  getSessionSnapshot(sessionId: string): Promise<Session | null>;
  setHostApprovals(hostId: string, approvals: Approval[]): Promise<void>;
  getHostApprovals(hostId: string): Promise<Approval[]>;
  setHostAllowRules(hostId: string, allowRules: AllowRule[]): Promise<void>;
  getHostAllowRules(hostId: string): Promise<AllowRule[]>;
  setHostLocalSessions(hostId: string, report: LocalSessionsReport | null): Promise<void>;
  getHostLocalSessions(hostId: string): Promise<LocalSessionsReport | null>;
  appendEvent(sessionId: string, event: Event, ttlMs: number, maxEvents: number): Promise<AppendEventResult>;
  getEventsAfter(sessionId: string, afterSeq: number): Promise<SessionRingResult>;
  setPairingCode(code: string, hostId: string, ttlMs: number): Promise<boolean>;
  peekPairingCode(code: string): Promise<string | null>;
  consumePairingCode(code: string): Promise<string | null>;
  deletePairingCode(code: string): Promise<void>;
  saveClientToken(tokenHash: string, info: ClientTokenInfo, ttlMs: number): Promise<void>;
  getClientToken(tokenHash: string): Promise<ClientTokenInfo | null>;
  deleteClientToken(tokenHash: string): Promise<void>;
  incrRateLimit(key: string, windowMs: number): Promise<number>;
  touchConn(clientId: string, ttlMs: number): Promise<void>;
  publish(channel: string, message: unknown): Promise<void>;
  subscribe(channel: string, handler: RelayHandler): Promise<() => void>;
}
