import type {
  AllowRule,
  Approval,
  ApprovalStatus,
  CommandAck,
  CommandAction,
  DiffFile,
  ErrorCode,
  Event,
  Host,
  HostLocalSessions,
  Session,
} from "@agent-console/protocol";

export type CoreMode = "cloud" | "local";
export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "online"
  | "reconnecting"
  | "offline"
  | "auth_required";

export type CoreErrorCode = ErrorCode | "offline" | "timeout" | "network_error";

export interface CoreError {
  code: CoreErrorCode;
  message: string;
  details?: unknown;
  at: number;
}

export interface MessageRecord {
  key: string;
  messageId: string;
  role: "assistant" | "user" | "system";
  content: string;
  final: boolean;
  interrupted: boolean;
  firstSeq: number;
  lastSeq: number;
  updatedAt: number;
  optimistic?: boolean;
  status?: "sending" | "confirmed" | "failed";
  clientMessageId?: string;
  ordinal: number;
}

export interface ToolCallRecord {
  toolCallId: string;
  tool: string;
  command?: string;
  input?: unknown;
  status: "requested" | "completed";
  ok?: boolean;
  output?: string;
  summary?: string;
  requestedAt: number;
  completedAt?: number;
}

export interface DiffRecord {
  files: DiffFile[];
  summary?: string;
  ts: number;
}

export interface RejectedMessageRecord {
  messageId?: string;
  reason: string;
  actualLength?: number;
  limit?: number;
  ts: number;
}

export interface SubagentRecord {
  childSessionId: string;
  nativeId?: string;
  title?: string;
  ts: number;
}

export interface EndedRecord {
  reason: string;
  exitCode?: number | null;
  signal?: string | null;
  summary?: string;
  ts: number;
}

export interface SessionData {
  messages: MessageRecord[];
  tools: ToolCallRecord[];
  diff: DiffRecord | null;
  subagents: SubagentRecord[];
  rejectedMessages: RejectedMessageRecord[];
  ended: EndedRecord | null;
}

export interface CoreApproval extends Approval {
  optimistic?: boolean;
}

export interface PendingCommandState {
  idempotencyKey: string;
  cmdId: string;
  action: CommandAction;
  hostId: string;
  sessionId: string | null;
  status: "sending" | "awaiting_ack";
  attempts: number;
  createdAt: number;
  lastSentAt?: number;
}

export interface DeviceInfo {
  deviceId: string;
  clientId?: string;
  clientName?: string | null;
  pairedAt?: number;
  lastSeenAt?: number;
  expiresAt?: number;
  online?: boolean;
  hostIds?: string[];
}

export interface CoreMe {
  mode: CoreMode;
  baseUrl: string;
  clientId?: string;
  clientName?: string;
  deviceId?: string;
  pairedAt?: number;
  lastSeenAt?: number;
  hostIds: string[];
  tokenExpiresAt?: number;
}

export interface CoreState {
  connection: ConnectionStatus;
  mode: CoreMode;
  baseUrl: string;
  hosts: Record<string, Host>;
  hostOrder: string[];
  sessions: Record<string, Session>;
  sessionData: Record<string, SessionData>;
  approvals: Record<string, CoreApproval>;
  allowRules: AllowRule[];
  localSessions: Record<string, HostLocalSessions>;
  lastSeq: Record<string, number>;
  serverLastSeq: Record<string, number>;
  pending: Record<string, PendingCommandState>;
  me: CoreMe;
  push: "webpush" | "none";
  lastError: CoreError | null;
  serverTs?: number;
  cached: boolean;
  resyncInFlight: boolean;
  authRequired: boolean;
  focusSessionId?: string;
  focusApprovalId?: string;
}

export interface CoreCacheData {
  version: 1;
  savedAt: number;
  hosts: Record<string, Host>;
  hostOrder: string[];
  sessions: Record<string, Session>;
  sessionData: Record<string, SessionData>;
  approvals: Record<string, CoreApproval>;
  allowRules: AllowRule[];
  localSessions?: Record<string, HostLocalSessions>;
  lastSeq: Record<string, number>;
  serverLastSeq?: Record<string, number>;
  me?: Partial<CoreMe>;
  push?: "webpush" | "none";
}

export interface CoreCacheAdapter {
  load(): Promise<CoreCacheData | null> | CoreCacheData | null;
  save(data: CoreCacheData): void | Promise<void>;
  clear?(): void | Promise<void>;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<FetchResponseLike>;

export interface ReconnectOptions {
  baseDelayMs: number;
  maxDelayMs: number;
  maxFailures: number;
  jitter: number;
}

export interface CoreOptions {
  mode?: CoreMode;
  baseUrl: string;
  token?: string;
  clientId?: string;
  clientName?: string;
  hostId?: string;
  autoConnect?: boolean;
  fetchImpl?: FetchLike;
  wsFactory?: WebSocketFactory;
  cache?: CoreCacheAdapter;
  now?: () => number;
  batchMs?: number;
  reconnect?: Partial<ReconnectOptions>;
  commandTimeoutMs?: number;
  helloTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  random?: () => number;
  onAuthRequired?: (error: CoreError) => void;
}

export interface PairResponse {
  token: string;
  tokenType: "Bearer";
  clientId: string;
  hostIds: string[];
  expiresAt: number;
  host?: Host;
  deviceId?: string;
  device?: DeviceInfo;
}

export interface SendMessageInput {
  hostId?: string;
  sessionId: string;
  text: string;
  attachments?: unknown[];
  clientMessageId?: string;
  retry?: boolean;
}

export interface NewSessionInput {
  hostId?: string;
  agent: string;
  projectPath: string;
  title?: string;
  initialPrompt?: string;
  resumeNativeKey?: string;
  retry?: boolean;
}

export class CoreActionError extends Error {
  readonly code: CoreErrorCode;
  readonly details?: unknown;

  constructor(code: CoreErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "CoreActionError";
    this.code = code;
    this.details = details;
  }
}

export interface InternalPendingCommand {
  idempotencyKey: string;
  cmdId: string;
  envelopeId: string;
  action: CommandAction;
  hostId: string;
  sessionId: string | null;
  args: Record<string, unknown>;
  issuedAt: number;
  attempts: number;
  status: "sending" | "awaiting_ack";
  createdAt: number;
  lastSentAt?: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (ack: CommandAck) => void;
  reject: (err: CoreActionError) => void;
  optimisticMessageKey?: string;
  optimisticApproval?: { approvalId: string; previous: CoreApproval };
}

export interface HostStatusEventPayload {
  hostId: string;
  status: "online" | "offline";
  lastSeenAt: number;
  clockSkewMs?: number;
}

export type EventWithReceivedAt = Event & { receivedAt?: number };

export type ApprovalDecision = Extract<ApprovalStatus, "pending"> | ApprovalStatus;
