import type {
  AllowRule,
  Approval,
  Command,
  CommandAck,
  CommandAction,
  Event,
  Host,
  HostLocalSessions,
  ResyncResponse,
  Session,
  SessionStatus,
} from "@agent-console/protocol";
import {
  HostLocalSessionsSchema,
  LocalSessionsReportSchema,
} from "@agent-console/protocol/models";
import {
  canStopSession,
  canSendToSession,
  canDecideApproval,
  canAlwaysAllowApproval,
} from "./derived.js";
import { extractErrorInfo, defaultFetch, parseDeviceInfo, toCoreErrorCode } from "./pair.js";
import { newId, normalizeBaseUrl } from "./url.js";
import {
  CoreActionError,
  type CoreApproval,
  type CoreCacheData,
  type CoreError,
  type CoreErrorCode,
  type CoreMe,
  type CoreMode,
  type CoreOptions,
  type CoreState,
  type DeviceInfo,
  type FetchLike,
  type InternalPendingCommand,
  type MessageRecord,
  type PendingCommandState,
  type ReconnectOptions,
  type SessionData,
  type WebSocketFactory,
  type WebSocketLike,
  type EventWithReceivedAt,
  type ApprovalDecision,
} from "./types.js";

const DEFAULT_RECONNECT: ReconnectOptions = {
  baseDelayMs: 1000,
  maxDelayMs: 60_000,
  maxFailures: 5,
  jitter: 0.3,
};

const EMPTY_SESSION_DATA: SessionData = {
  messages: [],
  tools: [],
  diff: null,
  subagents: [],
  rejectedMessages: [],
  ended: null,
};

const ALLOWED_SESSION_STATUSES = new Set([
  "starting",
  "idle",
  "running",
  "waiting_approval",
  "waiting_input",
  "done",
  "failed",
]);

function emptyData(): SessionData {
  return { messages: [], tools: [], diff: null, subagents: [], rejectedMessages: [], ended: null };
}

function cloneData(data: SessionData | undefined): SessionData {
  const base = data ?? EMPTY_SESSION_DATA;
  return {
    messages: [...(base.messages ?? [])],
    tools: [...(base.tools ?? [])],
    diff: base.diff ? { ...base.diff, files: [...base.diff.files] } : null,
    subagents: [...(base.subagents ?? [])],
    rejectedMessages: [...(base.rejectedMessages ?? [])],
    ended: base.ended ?? null,
  };
}

function unrefTimer(timer: unknown): void {
  const t = timer as { unref?: () => void } | null;
  if (t && typeof t.unref === "function") t.unref();
}

function parseWireMessage(data: unknown): Record<string, any> | null {
  let text: string | null = null;
  if (typeof data === "string") text = data;
  else if (typeof ArrayBuffer !== "undefined" && data instanceof ArrayBuffer) {
    text = new TextDecoder().decode(data);
  } else if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    text = new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  } else if (data && typeof data === "object" && typeof (data as { toString?: unknown }).toString === "function") {
    text = String(data);
  }
  if (text === null) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const m = obj as Record<string, unknown>;
  if (m.v !== 1) return null;
  if (typeof m.type !== "string") return null;
  if (!m.payload || typeof m.payload !== "object") return null;
  return m as Record<string, any>;
}

function isEventLike(raw: unknown): raw is EventWithReceivedAt {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  if (typeof e.sessionId !== "string" || !e.sessionId) return false;
  if (typeof e.type !== "string") return false;
  if (typeof e.seq !== "number" || !Number.isFinite(e.seq) || e.seq <= 0) return false;
  if (!e.payload || typeof e.payload !== "object") return false;
  if (typeof e.ts !== "number") return false;
  return true;
}

function isApprovalLike(raw: unknown): raw is CoreApproval {
  if (!raw || typeof raw !== "object") return false;
  const a = raw as Record<string, unknown>;
  return (
    typeof a.approvalId === "string" &&
    typeof a.sessionId === "string" &&
    typeof a.status === "string" &&
    typeof a.revision === "number"
  );
}

function isAllowRuleLike(raw: unknown): raw is AllowRule {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.ruleId === "string" &&
    r.ruleId.length > 0 &&
    typeof r.tool === "string" &&
    typeof r.commandPattern === "string" &&
    typeof r.createdAt === "number"
  );
}

function isSessionLike(raw: unknown): raw is Session {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Record<string, unknown>;
  return typeof s.sessionId === "string" && s.sessionId.length > 0;
}

function comparatorMessages(a: MessageRecord, b: MessageRecord): number {
  if (a.optimistic && b.optimistic) return a.ordinal - b.ordinal;
  if (a.optimistic) return 1;
  if (b.optimistic) return -1;
  return a.firstSeq - b.firstSeq || a.ordinal - b.ordinal;
}

export function sortMessages(messages: readonly MessageRecord[]): MessageRecord[] {
  return [...messages].sort(comparatorMessages);
}

function commandFingerprint(
  action: string,
  hostId: string,
  sessionId: string | null,
  args: Record<string, unknown>,
): string {
  const entries = Object.keys(args)
    .filter((key) => key !== "clientMessageId")
    .sort()
    .map((key) => [key, args[key]]);
  return JSON.stringify([action, hostId, sessionId, entries]);
}

const COMMAND_RETRY_TTL_MS = 120_000;

interface RetryFingerprint {
  idempotencyKey: string;
  clientMessageId?: string;
  expiresAt: number;
}

export class Core {
  private state: CoreState;
  private listeners = new Set<(state: CoreState) => void>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  private cacheTimer: ReturnType<typeof setTimeout> | null = null;

  private mode: CoreMode;
  private baseUrl: string;
  private wsUrl: string;
  private token?: string;
  private clientName?: string;
  private hostIdOption?: string;
  private fetchImpl: FetchLike;
  private wsFactory: WebSocketFactory;
  private cache?: CoreOptions["cache"];
  private now: () => number;
  private random: () => number;
  private batchMs: number;
  private reconnectOpts: ReconnectOptions;
  private commandTimeoutMs: number;
  private helloTimeoutMs: number;
  private heartbeatTimeoutMs: number;
  private onAuthRequired?: (error: CoreError) => void;

  private ws: WebSocketLike | null = null;
  private socketGen = 0;
  private manualStop = false;
  private terminal = false;
  private wasOnline = false;
  private failureCount = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPongAt = 0;
  private serverHeartbeatIntervalMs = 20_000;

  private queue: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, InternalPendingCommand>();
  private retryFingerprints = new Map<string, RetryFingerprint>();
  private outOfOrder = new Map<string, Map<number, EventWithReceivedAt>>();
  private nextOrdinal = 1;

  constructor(options: CoreOptions) {
    if (!options || !options.baseUrl) throw new Error("Core 需要 baseUrl");
    const normalized = normalizeBaseUrl(options.baseUrl);
    this.baseUrl = normalized.httpBase;
    this.wsUrl = normalized.wsUrl;
    this.mode = options.mode ?? (options.token ? "cloud" : "local");
    this.token = options.token;
    this.clientName = options.clientName;
    this.hostIdOption = options.hostId;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.wsFactory =
      options.wsFactory ??
      ((url: string) => {
        const Ctor = (globalThis as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
        if (!Ctor) throw new Error("WebSocket 不可用");
        return new Ctor(url);
      });
    this.cache = options.cache;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.batchMs = options.batchMs ?? 16;
    this.reconnectOpts = { ...DEFAULT_RECONNECT, ...(options.reconnect ?? {}) };
    this.commandTimeoutMs = options.commandTimeoutMs ?? 15_000;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 30_000;
    this.onAuthRequired = options.onAuthRequired;

    const me: CoreMe = {
      mode: this.mode,
      baseUrl: this.baseUrl,
      hostIds: options.hostId ? [options.hostId] : [],
      ...(options.clientId ? { clientId: options.clientId } : {}),
      ...(options.clientName ? { clientName: options.clientName } : {}),
    };
    this.state = {
      connection: "idle",
      mode: this.mode,
      baseUrl: this.baseUrl,
      hosts: {},
      hostOrder: [],
      sessions: {},
      sessionData: {},
      approvals: {},
      allowRules: [],
      localSessions: {},
      lastSeq: {},
      serverLastSeq: {},
      pending: {},
      me,
      push: "none",
      lastError: null,
      cached: false,
      resyncInFlight: false,
      authRequired: false,
    };
    if (options.autoConnect) this.connect();
  }

  getState(): CoreState {
    return this.state;
  }

  subscribe(listener: (state: CoreState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private mutate(fn: (draft: CoreState) => void): void {
    const draft: CoreState = {
      ...this.state,
      hosts: { ...this.state.hosts },
      hostOrder: [...this.state.hostOrder],
      sessions: { ...this.state.sessions },
      sessionData: { ...this.state.sessionData },
      approvals: { ...this.state.approvals },
      allowRules: [...this.state.allowRules],
      localSessions: { ...this.state.localSessions },
      lastSeq: { ...this.state.lastSeq },
      serverLastSeq: { ...this.state.serverLastSeq },
      pending: { ...this.state.pending },
      me: { ...this.state.me, hostIds: [...this.state.me.hostIds] },
    };
    fn(draft);
    this.state = draft;
    this.scheduleNotify();
    this.scheduleCacheSave();
  }

  private scheduleNotify(): void {
    if (this.listeners.size === 0) return;
    if (this.notifyTimer !== null) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      const snapshot = this.state;
      for (const listener of [...this.listeners]) {
        try {
          listener(snapshot);
        } catch {
          // listener errors are isolated
        }
      }
    }, this.batchMs);
    unrefTimer(this.notifyTimer);
  }

  private scheduleCacheSave(): void {
    if (!this.cache) return;
    if (this.cacheTimer !== null) return;
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = null;
      void this.flushCache();
    }, 200);
    unrefTimer(this.cacheTimer);
  }

  private buildCacheData(): CoreCacheData {
    const approvals: Record<string, CoreApproval> = {};
    for (const [id, a] of Object.entries(this.state.approvals)) {
      if (!a.optimistic) approvals[id] = a;
    }
    const sessionData: Record<string, SessionData> = {};
    for (const [sid, data] of Object.entries(this.state.sessionData)) {
      sessionData[sid] = {
        ...data,
        messages: data.messages.filter((m) => !m.optimistic),
      };
    }
    return {
      version: 1,
      savedAt: this.now(),
      hosts: { ...this.state.hosts },
      hostOrder: [...this.state.hostOrder],
      sessions: { ...this.state.sessions },
      sessionData,
      approvals,
      allowRules: [...this.state.allowRules],
      localSessions: { ...this.state.localSessions },
      lastSeq: { ...this.state.lastSeq },
      serverLastSeq: { ...this.state.serverLastSeq },
      me: { ...this.state.me },
      push: this.state.push,
    };
  }

  async flushCache(): Promise<void> {
    if (!this.cache) return;
    if (this.cacheTimer !== null) {
      clearTimeout(this.cacheTimer);
      this.cacheTimer = null;
    }
    try {
      await this.cache.save(this.buildCacheData());
    } catch {
      // cache writes are best effort
    }
  }

  async restoreCache(): Promise<boolean> {
    if (!this.cache) return false;
    let cached: CoreCacheData | null = null;
    try {
      cached = await this.cache.load();
    } catch {
      return false;
    }
    if (!cached || cached.version !== 1 || typeof cached !== "object") return false;
    const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
    this.mutate((draft) => {
      draft.hosts = clone(cached!.hosts ?? {});
      draft.hostOrder = Array.isArray(cached!.hostOrder) ? [...cached!.hostOrder] : Object.keys(draft.hosts);
      draft.sessions = clone(cached!.sessions ?? {});
      const sd: Record<string, SessionData> = {};
      for (const [sid, data] of Object.entries(clone(cached!.sessionData ?? {}))) {
        sd[sid] = { ...emptyData(), ...data };
      }
      draft.sessionData = sd;
      draft.approvals = clone(cached!.approvals ?? {});
      draft.allowRules = clone(cached!.allowRules ?? []);
      draft.localSessions = parseHostLocalSessionsMap(cached!.localSessions);
      draft.lastSeq = clone(cached!.lastSeq ?? {});
      draft.serverLastSeq = clone(cached!.serverLastSeq ?? {});
      draft.push = cached!.push === "webpush" ? "webpush" : "none";
      draft.me = {
        ...draft.me,
        ...(cached!.me ?? {}),
        mode: this.mode,
        baseUrl: this.baseUrl,
        hostIds: Array.isArray(cached!.me?.hostIds) ? [...cached!.me!.hostIds!] : draft.me.hostIds,
      };
      draft.cached = true;
      draft.connection = "idle";
      draft.authRequired = false;
    });
    return true;
  }

  setCredentials(creds: {
    token: string;
    clientId?: string;
    clientName?: string;
    hostIds?: string[];
    tokenExpiresAt?: number;
    deviceId?: string;
    pairedAt?: number;
    lastSeenAt?: number;
  }): void {
    this.token = creds.token;
    this.manualStop = false;
    this.terminal = false;
    this.failureCount = 0;
    this.mutate((draft) => {
      draft.authRequired = false;
      draft.connection = "idle";
      draft.lastError = null;
      draft.me.clientId = creds.clientId ?? draft.me.clientId;
      draft.me.clientName = creds.clientName ?? draft.me.clientName;
      if (creds.hostIds) draft.me.hostIds = [...creds.hostIds];
      if (creds.tokenExpiresAt !== undefined) draft.me.tokenExpiresAt = creds.tokenExpiresAt;
      if (creds.deviceId !== undefined) draft.me.deviceId = creds.deviceId;
      if (creds.pairedAt !== undefined) draft.me.pairedAt = creds.pairedAt;
      if (creds.lastSeenAt !== undefined) draft.me.lastSeenAt = creds.lastSeenAt;
    });
  }

  clearCredentials(): void {
    this.token = undefined;
    this.mutate((draft) => {
      draft.me.tokenExpiresAt = undefined;
      draft.me.deviceId = undefined;
      draft.me.pairedAt = undefined;
      draft.me.lastSeenAt = undefined;
    });
  }

  async refreshSession(): Promise<DeviceInfo | undefined> {
    if (this.mode === "cloud" && !this.token) {
      this.handleAuthRequired({ code: "auth_expired", message: "尚未配对网关", at: this.now() });
      return undefined;
    }
    const result = await this.httpJson("POST", "/api/auth/refresh");
    if (!result.ok) {
      const info = extractErrorInfo(result.data, result.status);
      if (result.status === 401 || info.code === "auth_expired") {
        this.handleAuthRequired({
          code: "auth_expired",
          message: info.message,
          details: info.details,
          at: this.now(),
        });
        return undefined;
      }
      throw new CoreActionError(toCoreErrorCode(info.code), info.message, info.details);
    }
    const obj =
      result.data && typeof result.data === "object"
        ? (result.data as Record<string, unknown>)
        : {};
    const device = parseDeviceInfo(obj.device);
    const expiresAt =
      typeof obj.expiresAt === "number"
        ? obj.expiresAt
        : device && typeof device.expiresAt === "number"
          ? device.expiresAt
          : undefined;
    this.mutate((draft) => {
      if (device) {
        draft.me.deviceId = device.deviceId;
        if (device.clientId !== undefined) draft.me.clientId = device.clientId;
        if (device.clientName !== undefined && device.clientName !== null) {
          draft.me.clientName = device.clientName;
        }
        if (device.pairedAt !== undefined) draft.me.pairedAt = device.pairedAt;
        if (device.lastSeenAt !== undefined) draft.me.lastSeenAt = device.lastSeenAt;
      } else if (typeof obj.deviceId === "string") {
        draft.me.deviceId = obj.deviceId;
      }
      if (expiresAt !== undefined) draft.me.tokenExpiresAt = expiresAt;
    });
    return device;
  }

  async revokeSession(): Promise<void> {
    let failure: unknown = null;
    try {
      if (this.token) {
        const result = await this.httpJson("POST", "/api/auth/revoke");
        if (!result.ok) {
          const info = extractErrorInfo(result.data, result.status);
          if (result.status !== 401 && info.code !== "auth_expired") {
            failure = new CoreActionError(
              toCoreErrorCode(info.code),
              info.message,
              info.details,
            );
          }
        }
      }
    } catch (err) {
      failure = err;
    } finally {
      this.disconnect();
      this.clearCredentials();
    }
    if (failure) throw failure;
  }

  clearError(): void {
    if (this.state.lastError) {
      this.mutate((draft) => {
        draft.lastError = null;
      });
    }
  }

  connect(): void {
    if (
      this.state.connection === "online" ||
      this.state.connection === "connecting" ||
      this.state.connection === "reconnecting"
    ) {
      return;
    }
    if (this.state.authRequired) return;
    if (this.mode === "cloud" && !this.token) {
      const err: CoreError = {
        code: "auth_expired",
        message: "尚未配对网关",
        at: this.now(),
      };
      this.handleAuthRequired(err);
      return;
    }
    this.manualStop = false;
    this.terminal = false;
    this.failureCount = 0;
    this.startConnect(false);
  }

  reconnect(): void {
    this.manualStop = false;
    this.terminal = false;
    this.failureCount = 0;
    if (this.mode === "cloud" && !this.token) {
      this.handleAuthRequired({ code: "auth_expired", message: "尚未配对网关", at: this.now() });
      return;
    }
    if (this.state.authRequired) return;
    this.clearSocketTimers();
    const old = this.ws;
    this.ws = null;
    this.socketGen++;
    if (old) {
      try {
        old.close(1000, "reconnect");
      } catch {
        // ignore
      }
    }
    this.startConnect(true);
  }

  resume(): void {
    if (this.state.authRequired) return;
    if (this.mode === "cloud" && !this.token) return;
    if (this.state.connection === "idle" || this.state.connection === "offline") return;
    this.reconnect();
  }

  disconnect(): void {
    this.manualStop = true;
    this.terminal = false;
    this.clearSocketTimers();
    const old = this.ws;
    this.ws = null;
    this.socketGen++;
    if (old) {
      try {
        old.close(1000, "client disconnect");
      } catch {
        // ignore
      }
    }
    this.rejectAllPending("offline", "已断开连接");
    this.mutate((draft) => {
      draft.connection = "idle";
      draft.resyncInFlight = false;
    });
  }

  dispose(): void {
    this.disconnect();
    if (this.notifyTimer !== null) clearTimeout(this.notifyTimer);
    if (this.cacheTimer !== null) clearTimeout(this.cacheTimer);
    this.notifyTimer = null;
    this.cacheTimer = null;
    this.listeners.clear();
  }

  resync(): Promise<void> {
    return this.enqueue(async () => {
      if (this.state.connection !== "online") return;
      await this.runResync("manual");
    });
  }

  private enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(() => task());
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private clearSocketTimers(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer);
    if (this.helloTimer !== null) clearTimeout(this.helloTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.helloTimer = null;
  }

  private startConnect(reconnecting: boolean): void {
    this.clearSocketTimers();
    const gen = ++this.socketGen;
    this.mutate((draft) => {
      draft.connection = reconnecting || this.failureCount > 0 || this.wasOnline ? "reconnecting" : "connecting";
      draft.resyncInFlight = false;
    });
    let ws: WebSocketLike;
    let wsUrl = this.wsUrl;
    if (this.mode === "local" && this.token) {
      const sep = wsUrl.includes("?") ? "&" : "?";
      wsUrl = `${wsUrl}${sep}token=${encodeURIComponent(this.token)}`;
    }
    try {
      ws = this.wsFactory(wsUrl);
    } catch (err) {
      this.handleAttemptFailure(`创建连接失败: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (gen !== this.socketGen || this.ws !== ws) return;
      this.helloTimer = setTimeout(() => {
        if (gen === this.socketGen) this.handleHelloTimeout();
      }, this.helloTimeoutMs);
      unrefTimer(this.helloTimer);
      this.sendHello();
    };
    ws.onmessage = (ev) => {
      if (gen !== this.socketGen || this.ws !== ws) return;
      const msg = parseWireMessage(ev?.data);
      if (!msg) return;
      void this.enqueue(() => this.handleProtocolMessage(msg)).catch((err) => {
        this.setLastError({
          code: "internal_error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
    };
    ws.onclose = (ev) => {
      if (gen !== this.socketGen || this.ws !== ws) return;
      this.ws = null;
      this.handleSocketClosed(ev?.code, ev?.reason);
    };
    ws.onerror = () => {
      // close event follows; reconnect logic handles it
    };
  }

  private sendHello(): void {
    const payload: Record<string, unknown> = {
      role: "client",
      lastSeq: { ...this.state.lastSeq },
      resume: this.wasOnline,
    };
    if (this.token) payload.token = this.token;
    try {
      this.sendEnvelope("hello", payload);
    } catch (err) {
      this.handleAttemptFailure(err instanceof Error ? err.message : String(err));
    }
  }

  private sendEnvelope(type: string, payload: unknown, id?: string): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) throw new Error("WebSocket 未连接");
    ws.send(
      JSON.stringify({
        v: 1,
        type,
        id: id ?? newId(),
        ts: this.now(),
        payload,
      }),
    );
  }

  private sendRaw(msg: unknown): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) throw new Error("WebSocket 未连接");
    ws.send(JSON.stringify(msg));
  }

  private handleHelloTimeout(): void {
    const old = this.ws;
    this.ws = null;
    this.socketGen++;
    this.helloTimer = null;
    if (old) {
      try {
        old.close(4001, "hello timeout");
      } catch {
        // ignore
      }
    }
    this.handleAttemptFailure("hello timeout");
  }

  private handleSocketClosed(code?: number, reason?: string): void {
    this.clearSocketTimers();
    if (this.manualStop || this.terminal || this.state.authRequired) return;
    if (code === 4003) {
      if (reason === "host revoked") {
        const previous = this.state.lastError?.code === "host_revoked" ? this.state.lastError : null;
        const message = previous?.message ?? "关联主机已被吊销，请重新配对主机";
        this.rejectAllPending("host_revoked", message);
        this.mutate((draft) => {
          draft.connection = "offline";
          draft.resyncInFlight = false;
          draft.lastError = previous ?? { code: "host_revoked", message, at: this.now() };
        });
        return;
      }
      let message = reason || "令牌无效或已过期，请重新配对";
      if (reason === "device revoked") {
        const previous = this.state.lastError;
        message =
          previous?.code === "auth_expired"
            ? previous.message
            : "此设备已被移除，配对凭据已失效，请重新配对";
      } else if (reason === "token rotated") {
        message = "配对凭据已被新的配对替换，请重新连接";
      } else if (reason === "token expired") {
        message = "配对凭据已过期，请重新配对";
      }
      this.handleAuthRequired({
        code: "auth_expired",
        message,
        at: this.now(),
      });
      return;
    }
    this.handleAttemptFailure(
      reason ? `连接关闭: ${reason}` : code ? `连接关闭 (${code})` : "连接已关闭",
    );
  }

  private handleAttemptFailure(reason: string): void {
    this.failureCount += 1;
    if (this.failureCount >= this.reconnectOpts.maxFailures) {
      this.rejectAllPending("offline", "连接不可用，命令未确认");
      this.mutate((draft) => {
        draft.connection = "offline";
        draft.resyncInFlight = false;
        draft.lastError = {
          code: "offline",
          message: `连接失败（已重试 ${this.failureCount} 次）: ${reason}`,
          at: this.now(),
        };
      });
      return;
    }
    this.mutate((draft) => {
      draft.connection = "reconnecting";
      draft.lastError = {
        code: "network_error",
        message: `连接中断，正在重连: ${reason}`,
        at: this.now(),
      };
    });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.manualStop || this.terminal || this.state.authRequired) return;
    if (this.reconnectTimer !== null) return;
    const exp = Math.min(
      this.reconnectOpts.maxDelayMs,
      this.reconnectOpts.baseDelayMs * 2 ** Math.max(0, this.failureCount - 1),
    );
    const jitterFactor = 1 + (this.random() * 2 - 1) * this.reconnectOpts.jitter;
    const delay = Math.max(0, Math.round(exp * jitterFactor));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualStop || this.terminal || this.state.authRequired) return;
      this.startConnect(true);
    }, delay);
    unrefTimer(this.reconnectTimer);
  }

  private forceReconnect(reason: string): void {
    this.clearSocketTimers();
    const old = this.ws;
    this.ws = null;
    this.socketGen++;
    if (old) {
      try {
        old.close(4000, reason);
      } catch {
        // ignore
      }
    }
    this.handleAttemptFailure(reason);
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) clearTimeout(this.heartbeatTimer);
    this.lastPongAt = this.now();
    const gen = this.socketGen;
    const interval = Math.max(1, this.serverHeartbeatIntervalMs);
    const schedule = () => {
      this.heartbeatTimer = setTimeout(() => {
        this.heartbeatTimer = null;
        if (gen !== this.socketGen || this.state.connection !== "online") return;
        const now = this.now();
        if (now - this.lastPongAt > this.heartbeatTimeoutMs) {
          this.forceReconnect("心跳超时");
          return;
        }
        try {
          this.sendEnvelope("ping", { ts: now });
        } catch {
          this.forceReconnect("心跳发送失败");
          return;
        }
        schedule();
      }, interval);
      unrefTimer(this.heartbeatTimer);
    };
    schedule();
  }

  private handleAuthRequired(error: CoreError): void {
    if (this.state.authRequired) return;
    this.token = undefined;
    this.clearSocketTimers();
    const old = this.ws;
    this.ws = null;
    this.socketGen++;
    if (old) {
      try {
        old.close(4003, "auth required");
      } catch {
        // ignore
      }
    }
    this.rejectAllPending("auth_expired", error.message);
    this.mutate((draft) => {
      draft.authRequired = true;
      draft.connection = "auth_required";
      draft.resyncInFlight = false;
      draft.lastError = error;
      draft.me.tokenExpiresAt = undefined;
      draft.me.deviceId = undefined;
      draft.me.pairedAt = undefined;
      draft.me.lastSeenAt = undefined;
    });
    try {
      this.onAuthRequired?.(error);
    } catch {
      // callback errors must not break state handling
    }
  }

  private setLastError(error: {
    code: CoreErrorCode;
    message: string;
    details?: unknown;
    at?: number;
  }): void {
    this.mutate((draft) => {
      draft.lastError = {
        code: error.code,
        message: error.message,
        at: error.at ?? this.now(),
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    });
  }

  private async handleProtocolMessage(msg: Record<string, any>): Promise<void> {
    switch (msg.type) {
      case "pong": {
        this.lastPongAt = this.now();
        return;
      }
      case "ping": {
        try {
          this.sendEnvelope("pong", { ts: this.now(), echoTs: msg.payload?.ts });
        } catch {
          // ignore
        }
        return;
      }
      case "hello.ok": {
        await this.handleHelloOk(msg.payload);
        return;
      }
      case "error": {
        this.handleErrorPayload(msg.payload);
        return;
      }
      case "event": {
        await this.handleEventBatch(msg.payload?.events);
        return;
      }
      case "ack": {
        this.handleAck(msg.payload);
        return;
      }
      case "snapshot": {
        this.handleSnapshotMessage(msg.payload);
        return;
      }
      default:
        return;
    }
  }

  private async handleHelloOk(payload: any): Promise<void> {
    if (!payload || typeof payload !== "object") return;
    if (payload.protocolVersion !== 1) {
      this.terminal = true;
      this.setLastError({
        code: "protocol_mismatch",
        message: `协议版本不匹配，需要 v${payload.protocolVersion ?? "?"}`,
      });
      this.mutate((draft) => {
        draft.connection = "offline";
        draft.resyncInFlight = false;
      });
      const old = this.ws;
      this.ws = null;
      this.socketGen++;
      if (old) {
        try {
          old.close(4002, "protocol mismatch");
        } catch {
          // ignore
        }
      }
      return;
    }
    if (this.helloTimer !== null) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
    if (typeof payload.heartbeatIntervalMs === "number" && payload.heartbeatIntervalMs > 0) {
      this.serverHeartbeatIntervalMs = payload.heartbeatIntervalMs;
    }
    if (payload.snapshot && typeof payload.snapshot === "object") {
      this.applyBootstrap(payload.snapshot);
    }
    const device = parseDeviceInfo(payload.device);
    this.failureCount = 0;
    this.wasOnline = true;
    this.lastPongAt = this.now();
    this.mutate((draft) => {
      draft.connection = "online";
      draft.authRequired = false;
      draft.cached = false;
      draft.lastError = null;
      draft.push = payload.push === "webpush" ? "webpush" : draft.push;
      draft.resyncInFlight = false;
      if (device) {
        draft.me.deviceId = device.deviceId;
        if (device.clientId !== undefined) draft.me.clientId = device.clientId;
        if (device.clientName !== undefined && device.clientName !== null) {
          draft.me.clientName = device.clientName;
        }
        if (device.pairedAt !== undefined) draft.me.pairedAt = device.pairedAt;
        if (device.lastSeenAt !== undefined) draft.me.lastSeenAt = device.lastSeenAt;
        if (device.expiresAt !== undefined) draft.me.tokenExpiresAt = device.expiresAt;
      }
    });
    this.startHeartbeat();
    await this.runResync("hello");
    const keys = [...this.pending.keys()];
    for (const key of keys) {
      const entry = this.pending.get(key);
      if (entry) this.sendPendingCommand(entry, true);
    }
  }

  private handleErrorPayload(payload: any): void {
    if (!payload || typeof payload !== "object") return;
    const code = typeof payload.code === "string" ? payload.code : "internal_error";
    const message = typeof payload.message === "string" ? payload.message : "服务端错误";
    const details = payload.details;
    if (code === "auth_expired") {
      this.handleAuthRequired({
        code: "auth_expired",
        message,
        details,
        at: this.now(),
      });
      return;
    }
    if (code === "protocol_mismatch") {
      this.terminal = true;
      const old = this.ws;
      this.ws = null;
      this.socketGen++;
      if (old) {
        try {
          old.close(4002, "protocol mismatch");
        } catch {
          // ignore
        }
      }
      this.mutate((draft) => {
        draft.connection = "offline";
        draft.lastError = { code: "protocol_mismatch", message, details, at: this.now() };
      });
      return;
    }
    this.setLastError({
      code: toCoreErrorCode(code),
      message,
      details,
    });
  }

  private applyBootstrap(raw: any): void {
    if (!raw || typeof raw !== "object") return;
    const hostList: any[] = Array.isArray(raw.hosts) && raw.hosts.length > 0
      ? raw.hosts
      : raw.host
        ? [raw.host]
        : [];
    this.mutate((draft) => {
      const newHosts: Record<string, Host> = {};
      const newSessions: Record<string, Session> = {};
      const order: string[] = [];
      const pushOrder = (id: string) => {
        if (!order.includes(id)) order.push(id);
      };
      if (raw.host && typeof raw.host.hostId === "string") pushOrder(raw.host.hostId);
      for (const rawHost of hostList) {
        if (!rawHost || typeof rawHost !== "object" || typeof rawHost.hostId !== "string") continue;
        const hostId = rawHost.hostId as string;
        pushOrder(hostId);
        const existingHost = this.state.hosts[hostId];
        const sessions: Session[] = [];
        for (const rawSession of Array.isArray(rawHost.sessions) ? rawHost.sessions : []) {
          if (!isSessionLike(rawSession)) continue;
          const existing = this.state.sessions[rawSession.sessionId];
          const merged: Session = {
            ...rawSession,
            hostId: rawSession.hostId ?? hostId,
            ...(existing?.gapAfterSnapshot && rawSession.gapAfterSnapshot === undefined
              ? { gapAfterSnapshot: true }
              : {}),
          };
          sessions.push(merged);
          newSessions[merged.sessionId] = merged;
        }
        newHosts[hostId] = {
          ...(existingHost ?? {}),
          ...rawHost,
          hostId,
          sessions,
        } as Host;
      }
      draft.hosts = newHosts;
      draft.hostOrder = order;
      draft.sessions = newSessions;

      const nextApprovals: Record<string, CoreApproval> = {};
      for (const inc of Array.isArray(raw.approvals) ? raw.approvals : []) {
        if (!isApprovalLike(inc)) continue;
        const chosen = this.chooseApproval(draft.approvals[inc.approvalId], inc, true);
        if (chosen) nextApprovals[inc.approvalId] = chosen;
      }
      for (const [id, existing] of Object.entries(draft.approvals)) {
        if (existing.optimistic && !nextApprovals[id]) nextApprovals[id] = existing;
      }
      draft.approvals = nextApprovals;
      draft.localSessions = parseHostLocalSessionsMap(raw.localSessions);
      if (Array.isArray(raw.allowRules)) {
        this.replaceAllowRules(draft, raw.allowRules);
      }
      if (typeof raw.serverTs === "number") draft.serverTs = raw.serverTs;
      if (raw.lastSeq && typeof raw.lastSeq === "object") {
        for (const [sid, seq] of Object.entries(raw.lastSeq)) {
          if (typeof seq === "number" && Number.isFinite(seq) && seq >= 0) {
            draft.serverLastSeq[sid] = Math.max(draft.serverLastSeq[sid] ?? 0, seq);
          }
        }
      }
      for (const session of Object.values(newSessions)) {
        if (typeof session.lastSeq === "number" && Number.isFinite(session.lastSeq)) {
          draft.serverLastSeq[session.sessionId] = Math.max(
            draft.serverLastSeq[session.sessionId] ?? 0,
            session.lastSeq,
          );
        }
      }
      if (raw.push === "webpush" || raw.push === "none") draft.push = raw.push;
      if (typeof raw.focusSessionId === "string") draft.focusSessionId = raw.focusSessionId;
      if (typeof raw.focusApprovalId === "string") draft.focusApprovalId = raw.focusApprovalId;
      draft.me.hostIds = order.length > 0 ? [...order] : draft.me.hostIds;
      draft.cached = false;
    });
  }

  private handleSnapshotMessage(payload: any): void {
    if (!payload || typeof payload !== "object") return;
    const rawHost = payload.host;
    if (!rawHost || typeof rawHost.hostId !== "string") return;
    const hostId = rawHost.hostId as string;
    this.mutate((draft) => {
      const existingHost = draft.hosts[hostId];
      const sessions: Session[] = [];
      for (const rawSession of Array.isArray(rawHost.sessions) ? rawHost.sessions : []) {
        if (!isSessionLike(rawSession)) continue;
        const existing = draft.sessions[rawSession.sessionId];
        const merged: Session = {
          ...rawSession,
          hostId: rawSession.hostId ?? hostId,
          ...(existing?.gapAfterSnapshot && rawSession.gapAfterSnapshot === undefined
            ? { gapAfterSnapshot: true }
            : {}),
        };
        sessions.push(merged);
        draft.serverLastSeq[merged.sessionId] = Math.max(
          draft.serverLastSeq[merged.sessionId] ?? 0,
          merged.lastSeq ?? 0,
        );
        draft.sessions[merged.sessionId] = merged;
      }
      draft.hosts[hostId] = {
        ...(existingHost ?? {}),
        ...rawHost,
        hostId,
        status: rawHost.status === "offline" ? "offline" : rawHost.status ?? "online",
        sessions,
      } as Host;
      if (!draft.hostOrder.includes(hostId)) {
        draft.hostOrder = [...draft.hostOrder, hostId];
        if (!draft.me.hostIds.includes(hostId)) draft.me.hostIds = [...draft.me.hostIds, hostId];
      }
      for (const inc of Array.isArray(payload.approvals) ? payload.approvals : []) {
        if (!isApprovalLike(inc)) continue;
        this.mergeApprovalInto(draft, inc, true);
      }
      if (Array.isArray(payload.allowRules)) {
        this.mergeAllowRules(draft, payload.allowRules);
      }
      if (payload.localSessions !== undefined && payload.localSessions !== null) {
        const parsedLocal = LocalSessionsReportSchema.safeParse(payload.localSessions);
        if (parsedLocal.success) {
          draft.localSessions[hostId] = { ...parsedLocal.data, hostId };
        }
      }
    });
  }

  private replaceAllowRules(draft: CoreState, incoming: unknown[]): void {
    draft.allowRules = incoming
      .filter(isAllowRuleLike)
      .map((r) => ({ ...r }))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  private mergeAllowRules(draft: CoreState, incoming: unknown[]): void {
    const byId = new Map<string, AllowRule>();
    for (const r of draft.allowRules) byId.set(r.ruleId, r);
    for (const raw of incoming) {
      if (isAllowRuleLike(raw)) byId.set(raw.ruleId, { ...raw });
    }
    draft.allowRules = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  private chooseApproval(
    existing: CoreApproval | undefined,
    incomingRaw: CoreApproval,
    authoritative: boolean,
  ): CoreApproval | null {
    const incoming: CoreApproval = { ...incomingRaw };
    if (authoritative) delete incoming.optimistic;
    if (!existing) return incoming;
    if (existing.revision > incoming.revision) return existing;
    if (existing.revision === incoming.revision) {
      if (existing.optimistic && !incoming.optimistic) return incoming;
      if (!existing.optimistic && incoming.optimistic) return existing;
      if (existing.optimistic && incoming.optimistic) return existing;
      return authoritative ? incoming : existing;
    }
    return incoming;
  }

  private mergeApprovalInto(draft: CoreState, incomingRaw: CoreApproval, authoritative: boolean): void {
    if (!isApprovalLike(incomingRaw)) return;
    const chosen = this.chooseApproval(draft.approvals[incomingRaw.approvalId], incomingRaw, authoritative);
    if (chosen) draft.approvals[incomingRaw.approvalId] = chosen;
  }

  private async handleEventBatch(eventsRaw: unknown): Promise<void> {
    if (!Array.isArray(eventsRaw)) return;
    let gap = false;
    for (const raw of eventsRaw) {
      if (!isEventLike(raw)) continue;
      const res = this.applyLiveEvent(raw);
      if (res === "gap") gap = true;
    }
    this.drainBufferedEvents();
    if (gap || this.hasBufferedGap()) {
      await this.runResync("gap");
      this.drainBufferedEvents();
      if (this.hasBufferedGap()) {
        this.setLastError({
          code: "internal_error",
          message: "事件序号存在缺口，补拉后仍未追平",
        });
      }
    }
  }

  private applyLiveEvent(ev: EventWithReceivedAt): "applied" | "ignored" | "gap" {
    if (ev.sessionId.startsWith("host:")) {
      this.applyHostStatusEvent(ev);
      return "applied";
    }
    const sid = ev.sessionId;
    const expected = (this.state.lastSeq[sid] ?? 0) + 1;
    if (ev.seq < expected) return "ignored";
    if (ev.seq > expected) {
      this.bufferEvent(ev);
      return "gap";
    }
    this.applySessionEvent(ev);
    return "applied";
  }

  private bufferEvent(ev: EventWithReceivedAt): void {
    let map = this.outOfOrder.get(ev.sessionId);
    if (!map) {
      map = new Map();
      this.outOfOrder.set(ev.sessionId, map);
    }
    if (!map.has(ev.seq)) map.set(ev.seq, ev);
  }

  private hasBufferedGap(): boolean {
    for (const map of this.outOfOrder.values()) {
      if (map.size > 0) return true;
    }
    return false;
  }

  private drainBufferedEvents(): void {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [sid, map] of [...this.outOfOrder.entries()]) {
        if (!map.size) {
          this.outOfOrder.delete(sid);
          continue;
        }
        const expected = (this.state.lastSeq[sid] ?? 0) + 1;
        for (const seq of [...map.keys()]) {
          if (seq < expected) map.delete(seq);
        }
        const ev = map.get(expected);
        if (ev) {
          map.delete(expected);
          this.applySessionEvent(ev);
          progressed = true;
        }
        if (!map.size) this.outOfOrder.delete(sid);
      }
    }
  }

  private applyHostStatusEvent(ev: EventWithReceivedAt): void {
    const payload = ev.payload as any;
    if (!payload || typeof payload !== "object") return;
    const hostId = typeof payload.hostId === "string" ? payload.hostId : null;
    if (!hostId) return;
    this.mutate((draft) => {
      const host = draft.hosts[hostId];
      if (!host) return;
      draft.hosts[hostId] = {
        ...host,
        status: payload.status === "offline" ? "offline" : "online",
        lastSeenAt: typeof payload.lastSeenAt === "number" ? payload.lastSeenAt : host.lastSeenAt,
        ...(typeof payload.clockSkewMs === "number" ? { clockSkewMs: payload.clockSkewMs } : {}),
      };
    });
  }

  private applySessionEvent(ev: EventWithReceivedAt): void {
    const sid = ev.sessionId;
    const effectiveTs = typeof ev.receivedAt === "number" ? ev.receivedAt : ev.ts;
    this.mutate((draft) => {
      draft.lastSeq[sid] = ev.seq;
      draft.serverLastSeq[sid] = Math.max(draft.serverLastSeq[sid] ?? 0, ev.seq);
      const data = cloneData(draft.sessionData[sid]);
      draft.sessionData[sid] = data;
      const existingSession = draft.sessions[sid];
      let nextSession: Session | null = existingSession
        ? {
            ...existingSession,
            lastSeq: Math.max(existingSession.lastSeq ?? 0, ev.seq),
            updatedAt: Math.max(existingSession.updatedAt ?? 0, ev.ts),
          }
        : null;
      const payload = ev.payload as any;

      switch (ev.type) {
        case "message.delta": {
          this.applyDelta(data, ev, payload);
          break;
        }
        case "message.final": {
          this.applyFinal(data, ev, payload);
          break;
        }
        case "tool.requested": {
          if (payload && typeof payload.toolCallId === "string") {
            const existing = data.tools.find((t) => t.toolCallId === payload.toolCallId);
            const record = {
              toolCallId: payload.toolCallId,
              tool: typeof payload.tool === "string" ? payload.tool : existing?.tool ?? "unknown",
              command: typeof payload.command === "string" ? payload.command : existing?.command,
              input: payload.input,
              status: "requested" as const,
              requestedAt: ev.ts,
            };
            if (existing) {
              data.tools = data.tools.map((t) => (t.toolCallId === record.toolCallId ? record : t));
            } else {
              data.tools.push(record);
            }
            if (nextSession) {
              nextSession.step = { kind: "tool", tool: record.tool, label: record.tool };
            }
          }
          break;
        }
        case "tool.result": {
          if (payload && typeof payload.toolCallId === "string") {
            const existing = data.tools.find((t) => t.toolCallId === payload.toolCallId);
            const record = {
              toolCallId: payload.toolCallId,
              tool: existing?.tool ?? "unknown",
              command: existing?.command,
              input: existing?.input,
              status: "completed" as const,
              ok: payload.ok === true,
              output: typeof payload.output === "string" ? payload.output : undefined,
              summary: typeof payload.summary === "string" ? payload.summary : undefined,
              requestedAt: existing?.requestedAt ?? ev.ts,
              completedAt: ev.ts,
            };
            if (existing) {
              data.tools = data.tools.map((t) => (t.toolCallId === record.toolCallId ? record : t));
            } else {
              data.tools.push(record);
            }
          }
          break;
        }
        case "diff.updated": {
          if (payload && Array.isArray(payload.files)) {
            data.diff = {
              files: payload.files.map((f: any) => ({ ...f })),
              ...(typeof payload.summary === "string" ? { summary: payload.summary } : {}),
              ts: ev.ts,
            };
          }
          break;
        }
        case "approval.requested": {
          const approval = payload?.approval;
          if (isApprovalLike(approval)) {
            this.mergeApprovalInto(draft, approval, true);
            if (nextSession) {
              const pending = new Set(nextSession.pendingApprovals ?? []);
              pending.add(approval.approvalId);
              nextSession = {
                ...nextSession,
                pendingApprovals: [...pending],
                status: "waiting_approval",
                step: { kind: "approval", tool: approval.tool, label: approval.command },
              };
            }
          }
          break;
        }
        case "approval.resolved": {
          const approvalId = payload?.approvalId;
          if (typeof approvalId === "string") {
            const existing = draft.approvals[approvalId];
            const revision = typeof payload.revision === "number" ? payload.revision : 0;
            if (existing && revision >= existing.revision && typeof payload.status === "string") {
              const updated: CoreApproval = {
                ...existing,
                status: payload.status as Approval["status"],
                revision,
                ...(typeof payload.decidedOn === "string" ? { decidedOn: payload.decidedOn } : {}),
                ...(typeof payload.decidedBy === "string" ? { decidedBy: payload.decidedBy } : {}),
              };
              delete updated.optimistic;
              draft.approvals[approvalId] = updated;
            }
            if (nextSession) {
              const pending = (nextSession.pendingApprovals ?? []).filter((id) => id !== approvalId);
              let status = nextSession.status;
              let step = nextSession.step;
              if (status === "waiting_approval" && pending.length === 0) {
                status = "running";
                step = { kind: "thinking" };
              }
              nextSession = { ...nextSession, pendingApprovals: pending, status, step };
            }
          }
          break;
        }
        case "session.status": {
          if (payload && typeof payload.status === "string" && ALLOWED_SESSION_STATUSES.has(payload.status)) {
            if (nextSession) {
              const status = payload.status as SessionStatus;
              nextSession = {
                ...nextSession,
                status,
                ...(payload.step !== undefined ? { step: payload.step } : {}),
                ...(payload.blockedReason !== undefined
                  ? { blockedReason: payload.blockedReason }
                  : {}),
              };
              if (status === "done") nextSession.unread = (nextSession.unread ?? 0) + 1;
              if (status === "done" || status === "failed") {
                this.finalizeOpenMessages(data, ev);
                nextSession.pendingApprovals = [];
              }
            } else if (payload.status === "done" || payload.status === "failed") {
              this.finalizeOpenMessages(data, ev);
            }
          }
          break;
        }
        case "session.ended": {
          this.finalizeOpenMessages(data, ev);
          if (nextSession) {
            const p = payload ?? {};
            const failed =
              p.reason === "error" ||
              (p.reason !== "stopped" && typeof p.exitCode === "number" && p.exitCode !== 0);
            nextSession = {
              ...nextSession,
              status: failed ? "failed" : "done",
              step: null,
              pendingApprovals: [],
              unread: (nextSession.unread ?? 0) + 1,
            };
            data.ended = {
              reason: typeof p.reason === "string" ? p.reason : "exit",
              exitCode: typeof p.exitCode === "number" ? p.exitCode : p.exitCode === null ? null : undefined,
              signal: typeof p.signal === "string" ? p.signal : p.signal === null ? null : undefined,
              summary: typeof p.summary === "string" ? p.summary : undefined,
              ts: ev.ts,
            };
          } else if (payload) {
            const p = payload;
            data.ended = {
              reason: typeof p.reason === "string" ? p.reason : "exit",
              exitCode: typeof p.exitCode === "number" ? p.exitCode : p.exitCode === null ? null : undefined,
              signal: typeof p.signal === "string" ? p.signal : p.signal === null ? null : undefined,
              summary: typeof p.summary === "string" ? p.summary : undefined,
              ts: ev.ts,
            };
          }
          break;
        }
        case "subagent.spawned": {
          if (payload && typeof payload.childSessionId === "string") {
            data.subagents.push({
              childSessionId: payload.childSessionId,
              nativeId: typeof payload.nativeId === "string" ? payload.nativeId : undefined,
              title: typeof payload.title === "string" ? payload.title : undefined,
              ts: ev.ts,
            });
          }
          break;
        }
        case "message.rejected": {
          if (payload) {
            const reason = typeof payload.reason === "string" ? payload.reason : "unsupported";
            data.rejectedMessages.push({
              messageId: typeof payload.messageId === "string" ? payload.messageId : undefined,
              reason,
              actualLength: typeof payload.actualLength === "number" ? payload.actualLength : undefined,
              limit: typeof payload.limit === "number" ? payload.limit : undefined,
              ts: ev.ts,
            });
            const code: CoreErrorCode =
              reason === "input_too_large"
                ? "input_too_large"
                : reason === "agent_auth_unavailable"
                  ? "agent_auth_unavailable"
                  : "invalid_command";
            draft.lastError = {
              code,
              message: `消息未送达: ${reason}`,
              details: payload,
              at: this.now(),
            };
          }
          break;
        }
        case "allow.list": {
          if (payload && Array.isArray(payload.rules)) {
            draft.allowRules = payload.rules.map((r: any) => ({ ...r }));
          }
          break;
        }
        default:
          break;
      }

      data.messages = sortMessages(data.messages);
      if (nextSession) {
        nextSession.updatedAt = Math.max(nextSession.updatedAt ?? 0, effectiveTs);
        this.upsertSessionInDraft(draft, nextSession);
      }
    });
  }

  private applyDelta(data: SessionData, ev: EventWithReceivedAt, payload: any): void {
    const messageId = typeof payload?.messageId === "string" ? payload.messageId : "";
    if (!messageId) return;
    const delta = typeof payload.delta === "string" ? payload.delta : "";
    let idx = -1;
    for (let i = data.messages.length - 1; i >= 0; i--) {
      const m = data.messages[i];
      if (m.messageId === messageId && !m.final) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      const rec = data.messages[idx];
      data.messages[idx] = {
        ...rec,
        content: rec.content + delta,
        lastSeq: ev.seq,
        updatedAt: ev.ts,
      };
      return;
    }
    if (data.messages.some((m) => m.messageId === messageId && m.final)) return;
    data.messages.push({
      key: messageId,
      messageId,
      role: "assistant",
      content: delta,
      final: false,
      interrupted: false,
      firstSeq: ev.seq,
      lastSeq: ev.seq,
      updatedAt: ev.ts,
      ordinal: this.nextOrdinal++,
    });
  }

  private applyFinal(data: SessionData, ev: EventWithReceivedAt, payload: any): void {
    const messageId = typeof payload?.messageId === "string" ? payload.messageId : "";
    if (!messageId) return;
    const role =
      payload.role === "user" || payload.role === "system" || payload.role === "assistant"
        ? (payload.role as MessageRecord["role"])
        : "assistant";
    const content = typeof payload.content === "string" ? payload.content : "";
    const interrupted = payload.interrupted === true;
    const hasSame = data.messages.some((m) => m.messageId === messageId);

    const clientMessageId = typeof payload?.clientMessageId === "string" ? payload.clientMessageId : "";
    if (role === "user") {
      let oi = clientMessageId
        ? data.messages.findIndex(
            (m) => m.optimistic && m.role === "user" && m.clientMessageId === clientMessageId,
          )
        : -1;
      if (oi < 0) {
        oi = data.messages.findIndex(
          (m) => m.optimistic && m.role === "user" && m.content === content,
        );
      }
      if (oi >= 0) {
        const prev = data.messages[oi];
        const key = hasSame ? `${messageId}#${ev.seq}` : messageId;
        const effectiveClientMessageId = clientMessageId || prev.clientMessageId;
        data.messages.splice(oi, 1, {
          key,
          messageId,
          role,
          content,
          final: true,
          interrupted,
          firstSeq: ev.seq,
          lastSeq: ev.seq,
          updatedAt: ev.ts,
          ordinal: prev.ordinal,
          ...(effectiveClientMessageId ? { clientMessageId: effectiveClientMessageId } : {}),
        });
        return;
      }
    }

    let idx = -1;
    for (let i = data.messages.length - 1; i >= 0; i--) {
      const m = data.messages[i];
      if (m.messageId === messageId && !m.final) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      const rec = data.messages[idx];
      const updated: MessageRecord = {
        ...rec,
        role,
        content,
        final: true,
        interrupted,
        lastSeq: ev.seq,
        updatedAt: ev.ts,
      };
      delete updated.optimistic;
      delete updated.status;
      delete updated.clientMessageId;
      data.messages[idx] = updated;
      return;
    }
    const key = hasSame ? `${messageId}#${ev.seq}` : messageId;
    data.messages.push({
      key,
      messageId,
      role,
      content,
      final: true,
      interrupted,
      firstSeq: ev.seq,
      lastSeq: ev.seq,
      updatedAt: ev.ts,
      ordinal: this.nextOrdinal++,
    });
  }

  private finalizeOpenMessages(data: SessionData, ev?: EventWithReceivedAt): number {
    let count = 0;
    data.messages = data.messages.map((m) => {
      if (m.final) return m;
      count += 1;
      return {
        ...m,
        final: true,
        interrupted: true,
        lastSeq: Math.max(m.lastSeq ?? 0, ev?.seq ?? 0),
        updatedAt: Math.max(m.updatedAt ?? 0, ev?.ts ?? 0),
      };
    });
    return count;
  }

  private upsertSessionInDraft(draft: CoreState, session: Session): void {
    draft.sessions[session.sessionId] = session;
    const host = draft.hosts[session.hostId];
    if (!host) return;
    const currentSessions = host.sessions ?? [];
    const exists = currentSessions.some((s) => s.sessionId === session.sessionId);
    const sessions = exists
      ? currentSessions.map((s) => (s.sessionId === session.sessionId ? session : s))
      : [...currentSessions, session];
    draft.hosts[session.hostId] = { ...host, sessions };
  }

  private applyResyncSnapshot(resp: any): void {
    this.mutate((draft) => {
      const seen = new Set<string>();
      for (const rawSession of Array.isArray(resp.sessions) ? resp.sessions : []) {
        if (!isSessionLike(rawSession)) continue;
        const sid = rawSession.sessionId;
        seen.add(sid);
        const existing = draft.sessions[sid];
        let hostId = rawSession.hostId ?? existing?.hostId;
        if (!hostId && draft.hostOrder.length === 1) hostId = draft.hostOrder[0];
        if (!hostId) hostId = "unknown";
        const seqFromMap =
          resp.lastSeq && typeof resp.lastSeq === "object" && typeof resp.lastSeq[sid] === "number"
            ? resp.lastSeq[sid]
            : undefined;
        const serverSeq = seqFromMap ?? (typeof rawSession.lastSeq === "number" ? rawSession.lastSeq : 0);
        const localSeq = draft.lastSeq[sid] ?? 0;
        const omitted = typeof resp.omittedCount === "number" ? resp.omittedCount : 0;
        const gap = existing?.gapAfterSnapshot === true || omitted > 0 || serverSeq !== localSeq;
        const merged: Session = {
          ...existing,
          ...rawSession,
          sessionId: sid,
          hostId,
          lastSeq: serverSeq,
          ...(gap ? { gapAfterSnapshot: true } : {}),
        };
        draft.serverLastSeq[sid] = Math.max(draft.serverLastSeq[sid] ?? 0, serverSeq);
        draft.lastSeq[sid] = serverSeq;
        this.outOfOrder.delete(sid);
        this.upsertSessionInDraft(draft, merged);
      }
      if (resp.lastSeq && typeof resp.lastSeq === "object") {
        for (const [sid, rawSeq] of Object.entries(resp.lastSeq)) {
          if (typeof rawSeq !== "number") continue;
          if (seen.has(sid)) continue;
          if (!draft.sessions[sid]) continue;
          const localSeq = draft.lastSeq[sid] ?? 0;
          if (localSeq !== rawSeq) {
            const current = draft.sessions[sid];
            this.upsertSessionInDraft(draft, { ...current, lastSeq: rawSeq, gapAfterSnapshot: true });
          }
          draft.serverLastSeq[sid] = Math.max(draft.serverLastSeq[sid] ?? 0, rawSeq);
          draft.lastSeq[sid] = rawSeq;
          this.outOfOrder.delete(sid);
        }
      }
      for (const inc of Array.isArray(resp.approvals) ? resp.approvals : []) {
        if (!isApprovalLike(inc)) continue;
        this.mergeApprovalInto(draft, inc, true);
      }
      if (Array.isArray(resp.allowRules)) {
        this.replaceAllowRules(draft, resp.allowRules);
      }
      if (typeof resp.serverTs === "number") draft.serverTs = resp.serverTs;
      draft.cached = false;
    });
  }

  private async httpJson(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ ok: boolean; status: number; data: unknown }> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let res;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw new CoreActionError(
        "network_error",
        `请求失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  }

  private async runResync(reason: string): Promise<void> {
    if (this.state.connection !== "online") return;
    this.mutate((draft) => {
      draft.resyncInFlight = true;
    });
    let attempts = 0;
    try {
      while (attempts < 2) {
        attempts += 1;
        const afterSeq: Record<string, number> = {};
        for (const sid of Object.keys(this.state.sessions)) {
          afterSeq[sid] = this.state.lastSeq[sid] ?? 0;
        }
        for (const [sid, seq] of Object.entries(this.state.lastSeq)) {
          if (!(sid in afterSeq)) afterSeq[sid] = seq;
        }
        let result: { ok: boolean; status: number; data: unknown };
        try {
          result = await this.httpJson("POST", "/api/resync", { hostId: "*", afterSeq });
        } catch (err) {
          if (err instanceof CoreActionError && err.code === "auth_expired") {
            this.handleAuthRequired({ code: "auth_expired", message: err.message, at: this.now() });
            return;
          }
          this.setLastError({
            code: "network_error",
            message: `补拉失败: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
        if (!result.ok) {
          const info = extractErrorInfo(result.data, result.status);
          if (info.code === "auth_expired") {
            this.handleAuthRequired({
              code: "auth_expired",
              message: info.message,
              details: info.details,
              at: this.now(),
            });
            return;
          }
          this.setLastError({
            code: toCoreErrorCode(info.code),
            message: info.message,
            details: info.details,
          });
          return;
        }
        const resp = result.data as ResyncResponse & Record<string, any>;
        if (
          !resp ||
          typeof resp !== "object" ||
          (resp.mode !== "delta" && resp.mode !== "needSnapshot")
        ) {
          this.setLastError({ code: "internal_error", message: "resync 响应格式无效" });
          return;
        }
        if (typeof resp.serverTs === "number") {
          this.mutate((draft) => {
            draft.serverTs = resp.serverTs;
          });
        }
        if (resp.mode === "delta") {
          let gap = false;
          for (const rawEv of Array.isArray(resp.events) ? resp.events : []) {
            if (!isEventLike(rawEv)) continue;
            const res = this.applyLiveEvent(rawEv);
            if (res === "gap") gap = true;
          }
          this.drainBufferedEvents();
          this.mutate((draft) => {
            if (resp.lastSeq && typeof resp.lastSeq === "object") {
              for (const [sid, rawSeq] of Object.entries(resp.lastSeq)) {
                if (typeof rawSeq === "number" && Number.isFinite(rawSeq) && rawSeq >= 0) {
                  draft.serverLastSeq[sid] = Math.max(draft.serverLastSeq[sid] ?? 0, rawSeq);
                }
              }
            }
            if (Array.isArray(resp.allowRules)) {
              this.replaceAllowRules(draft, resp.allowRules);
            }
            draft.cached = false;
          });
          if (gap || this.hasBufferedGap()) {
            if (attempts >= 2) break;
            continue;
          }
          break;
        }
        this.applyResyncSnapshot(resp);
        this.drainBufferedEvents();
        break;
      }
    } finally {
      this.mutate((draft) => {
        if (draft.resyncInFlight) draft.resyncInFlight = false;
      });
    }
    void reason;
  }

  private ensureOnlineForAction(): void {
    if (
      this.state.connection === "online" &&
      this.ws &&
      this.ws.readyState === 1
    ) {
      return;
    }
    if (this.state.authRequired || this.state.connection === "auth_required") {
      throw new CoreActionError("auth_expired", "令牌已失效，请重新配对");
    }
    if (this.state.connection === "idle") {
      throw new CoreActionError("offline", "尚未连接网关");
    }
    throw new CoreActionError("offline", "连接不可用，操作未发送");
  }

  private issuedBy(): string {
    return this.state.me.clientId ?? (this.mode === "local" ? "local-web" : "core-sdk");
  }

  private resolveHostId(provided?: string, sessionId?: string | null): string | undefined {
    if (provided) return provided;
    if (sessionId) {
      const session = this.state.sessions[sessionId];
      if (session?.hostId) return session.hostId;
      for (const host of Object.values(this.state.hosts)) {
        if ((host.sessions ?? []).some((s) => s.sessionId === sessionId)) return host.hostId;
      }
    }
    if (this.hostIdOption) return this.hostIdOption;
    if (this.state.hostOrder.length === 1) return this.state.hostOrder[0];
    const hostKeys = Object.keys(this.state.hosts);
    if (hostKeys.length === 1) return hostKeys[0];
    if (this.state.me.hostIds.length === 1) return this.state.me.hostIds[0];
    return undefined;
  }

  private createPending(
    action: CommandAction,
    hostId: string,
    sessionId: string | null,
    args: Record<string, unknown>,
    setupOptimistic?: (entry: InternalPendingCommand, draft: CoreState) => void,
    opts: { retry?: boolean } = {},
  ): Promise<CommandAck> {
    this.ensureOnlineForAction();
    if (this.retryFingerprints.size > 0) this.pruneExpiredRetryFingerprints();
    const createdAt = this.now();
    const fingerprint = commandFingerprint(action, hostId, sessionId, args);
    const retry = opts.retry ? this.lookupRetryFingerprint(fingerprint) : undefined;
    const idempotencyKey = retry?.idempotencyKey ?? newId();
    const cmdId = newId();
    const envelopeId = newId();
    let resolveFn!: (ack: CommandAck) => void;
    let rejectFn!: (err: CoreActionError) => void;
    const promise = new Promise<CommandAck>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const entry: InternalPendingCommand = {
      idempotencyKey,
      cmdId,
      envelopeId,
      action,
      hostId,
      sessionId,
      args,
      issuedAt: createdAt,
      attempts: 1,
      status: "sending",
      createdAt,
      timer: null,
      resolve: resolveFn,
      reject: rejectFn,
    };
    this.pending.set(idempotencyKey, entry);
    this.mutate((draft) => {
      setupOptimistic?.(entry, draft);
      draft.pending[idempotencyKey] = this.toPendingState(entry);
    });
    entry.timer = setTimeout(() => this.handleCommandTimeout(idempotencyKey), this.commandTimeoutMs);
    unrefTimer(entry.timer);
    this.sendPendingCommand(entry, false);
    return promise;
  }

  private toPendingState(entry: InternalPendingCommand): PendingCommandState {
    return {
      idempotencyKey: entry.idempotencyKey,
      cmdId: entry.cmdId,
      action: entry.action,
      hostId: entry.hostId,
      sessionId: entry.sessionId,
      status: entry.status,
      attempts: entry.attempts,
      createdAt: entry.createdAt,
      ...(entry.lastSentAt !== undefined ? { lastSentAt: entry.lastSentAt } : {}),
    };
  }

  private sendPendingCommand(entry: InternalPendingCommand, isRetry: boolean): void {
    if (!this.pending.has(entry.idempotencyKey)) return;
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) {
      if (!isRetry) {
        this.settleCommandFailure(entry, {
          code: "offline",
          message: "连接不可用，命令未发送",
          at: this.now(),
        });
      }
      return;
    }
    if (isRetry) {
      entry.cmdId = newId();
      entry.envelopeId = newId();
      entry.attempts += 1;
      entry.status = "sending";
    }
    const command = {
      cmdId: entry.cmdId,
      idempotencyKey: entry.idempotencyKey,
      hostId: entry.hostId,
      sessionId: entry.sessionId,
      action: entry.action,
      args: entry.args,
      issuedBy: this.issuedBy(),
      issuedAt: entry.issuedAt,
    } as unknown as Command;
    const envelope = {
      v: 1,
      type: "command",
      id: entry.envelopeId,
      ts: this.now(),
      payload: command,
    };
    try {
      this.sendRaw(envelope);
    } catch (err) {
      this.settleCommandFailure(entry, {
        code: "offline",
        message: `发送命令失败: ${err instanceof Error ? err.message : String(err)}`,
        at: this.now(),
      });
      return;
    }
    entry.status = "awaiting_ack";
    entry.lastSentAt = this.now();
    this.mutate((draft) => {
      if (draft.pending[entry.idempotencyKey]) {
        draft.pending[entry.idempotencyKey] = this.toPendingState(entry);
      }
    });
  }

  private handleCommandTimeout(idempotencyKey: string): void {
    const entry = this.pending.get(idempotencyKey);
    if (!entry) return;
    this.pruneExpiredRetryFingerprints();
    if (entry.action === "send_message" || entry.action === "new_session") {
      const fingerprint = commandFingerprint(entry.action, entry.hostId, entry.sessionId, entry.args);
      this.retryFingerprints.set(fingerprint, {
        idempotencyKey: entry.idempotencyKey,
        ...(typeof entry.args.clientMessageId === "string"
          ? { clientMessageId: entry.args.clientMessageId }
          : {}),
        expiresAt: this.now() + COMMAND_RETRY_TTL_MS,
      });
    }
    this.settleCommandFailure(entry, {
      code: "timeout",
      message: "命令确认超时",
      details: { action: entry.action },
      at: this.now(),
    });
  }

  private pruneExpiredRetryFingerprints(): void {
    const now = this.now();
    for (const [fingerprint, record] of this.retryFingerprints) {
      if (record.expiresAt <= now) this.retryFingerprints.delete(fingerprint);
    }
  }

  private lookupRetryFingerprint(fingerprint: string): RetryFingerprint | undefined {
    const record = this.retryFingerprints.get(fingerprint);
    if (!record) return undefined;
    if (record.expiresAt <= this.now()) {
      this.retryFingerprints.delete(fingerprint);
      return undefined;
    }
    return record;
  }

  private clearRetryFingerprint(entry: InternalPendingCommand): void {
    const fingerprint = commandFingerprint(entry.action, entry.hostId, entry.sessionId, entry.args);
    const record = this.retryFingerprints.get(fingerprint);
    if (record?.idempotencyKey === entry.idempotencyKey) {
      this.retryFingerprints.delete(fingerprint);
    }
  }

  private handleAck(payload: any): void {
    if (!payload || typeof payload !== "object") return;
    const cmd = payload.command;
    if (cmd && typeof cmd === "object") {
      const idem = typeof cmd.idempotencyKey === "string" ? cmd.idempotencyKey : "";
      let entry = idem ? this.pending.get(idem) : undefined;
      if (!entry && typeof cmd.cmdId === "string") {
        for (const candidate of this.pending.values()) {
          if (candidate.cmdId === cmd.cmdId) {
            entry = candidate;
            break;
          }
        }
      }
      if (!entry && typeof payload.refId === "string") {
        for (const candidate of this.pending.values()) {
          if (candidate.envelopeId === payload.refId) {
            entry = candidate;
            break;
          }
        }
      }
      if (!entry) return;
      if (cmd.status === "rejected") {
        const errRaw = (cmd.error ?? payload.error ?? {}) as Record<string, unknown>;
        const code = typeof errRaw.code === "string" ? errRaw.code : "internal_error";
        const message = typeof errRaw.message === "string" ? errRaw.message : "命令被拒绝";
        const details = errRaw.details;
        let adopt: CoreApproval | undefined;
        if (details && typeof details === "object") {
          const approval = (details as Record<string, unknown>).approval;
          if (isApprovalLike(approval)) adopt = approval;
        }
        this.settleCommandFailure(
          entry,
          { code: toCoreErrorCode(code), message, details, at: this.now() },
          adopt,
        );
        return;
      }
      const ack: CommandAck = {
        cmdId: typeof cmd.cmdId === "string" ? cmd.cmdId : entry.cmdId,
        idempotencyKey: typeof cmd.idempotencyKey === "string" ? cmd.idempotencyKey : entry.idempotencyKey,
        status: cmd.status === "duplicate" ? "duplicate" : "accepted",
        ...(cmd.result !== undefined ? { result: cmd.result } : {}),
        ...(cmd.error ? { error: cmd.error } : {}),
      };
      this.settleCommandSuccess(entry, ack);
      return;
    }
    if (payload.result && typeof payload.result === "object") {
      const result = payload.result as Record<string, unknown>;
      if (result.kind === "session.update" && isSessionLike(result.session)) {
        this.mutate((draft) => {
          this.applySessionObjectToDraft(draft, result.session as Record<string, any>);
        });
      }
      return;
    }
    if (payload.ok === false && payload.error && typeof payload.error === "object") {
      const info = payload.error as Record<string, unknown>;
      const code = typeof info.code === "string" ? info.code : "internal_error";
      const message = typeof info.message === "string" ? info.message : "命令失败";
      if (code === "auth_expired") {
        this.handleAuthRequired({ code: "auth_expired", message, at: this.now() });
      } else {
        this.setLastError({ code: toCoreErrorCode(code), message, details: info.details });
      }
    }
  }

  private applySessionObjectToDraft(draft: CoreState, raw: Record<string, any>): Session | null {
    if (!isSessionLike(raw)) return null;
    const sid = raw.sessionId as string;
    const existing = draft.sessions[sid];
    let hostId = typeof raw.hostId === "string" ? raw.hostId : existing?.hostId;
    if (!hostId && draft.hostOrder.length === 1) hostId = draft.hostOrder[0];
    if (!hostId && draft.me.hostIds.length === 1) hostId = draft.me.hostIds[0];
    if (!hostId) hostId = "unknown";
    const merged: Session = {
      ...(existing ?? {}),
      ...raw,
      sessionId: sid,
      hostId,
      ...(existing?.gapAfterSnapshot && raw.gapAfterSnapshot === undefined
        ? { gapAfterSnapshot: true }
        : {}),
    } as Session;
    this.upsertSessionInDraft(draft, merged);
    return merged;
  }

  private settleCommandSuccess(entry: InternalPendingCommand, ack: CommandAck): void {
    if (!this.pending.has(entry.idempotencyKey)) return;
    this.pending.delete(entry.idempotencyKey);
    this.clearRetryFingerprint(entry);
    if (entry.timer !== null) clearTimeout(entry.timer);
    this.mutate((draft) => {
      delete draft.pending[entry.idempotencyKey];
      if (entry.optimisticMessageKey && entry.sessionId) {
        const data = draft.sessionData[entry.sessionId];
        if (data) {
          const idx = data.messages.findIndex(
            (m) => m.key === entry.optimisticMessageKey && m.optimistic,
          );
          if (idx >= 0) {
            const messages = [...data.messages];
            messages[idx] = { ...messages[idx], status: "confirmed" };
            draft.sessionData[entry.sessionId] = { ...data, messages };
          }
        }
      }
      const result = ack.result;
      if (result && typeof result === "object") {
        const obj = result as Record<string, any>;
        const approval = obj.approval;
        if (isApprovalLike(approval)) this.mergeApprovalInto(draft, approval, true);
        if (isSessionLike(obj.session)) this.applySessionObjectToDraft(draft, obj.session);
      }
    });
    entry.resolve(ack);
  }

  private settleCommandFailure(
    entry: InternalPendingCommand,
    error: CoreError,
    adoptApproval?: CoreApproval,
  ): void {
    if (!this.pending.has(entry.idempotencyKey)) return;
    this.pending.delete(entry.idempotencyKey);
    if (error.code !== "timeout") this.clearRetryFingerprint(entry);
    if (entry.timer !== null) clearTimeout(entry.timer);
    this.mutate((draft) => {
      delete draft.pending[entry.idempotencyKey];
      if (entry.optimisticMessageKey && entry.sessionId) {
        const data = draft.sessionData[entry.sessionId];
        if (data) {
          const messages = data.messages.filter(
            (m) => !(m.key === entry.optimisticMessageKey && m.optimistic),
          );
          if (messages.length !== data.messages.length) {
            draft.sessionData[entry.sessionId] = { ...data, messages };
          }
        }
      }
      if (adoptApproval && isApprovalLike(adoptApproval)) {
        const existing = draft.approvals[adoptApproval.approvalId];
        if (!existing || existing.optimistic || existing.revision <= adoptApproval.revision) {
          const copy: CoreApproval = { ...adoptApproval };
          delete copy.optimistic;
          draft.approvals[adoptApproval.approvalId] = copy;
        }
      } else if (entry.optimisticApproval) {
        const { approvalId, previous } = entry.optimisticApproval;
        const current = draft.approvals[approvalId];
        if (current && current.optimistic) {
          draft.approvals[approvalId] = previous;
        }
      }
      draft.lastError = { ...error, at: error.at ?? this.now() };
    });
    entry.reject(new CoreActionError(error.code, error.message, error.details));
  }

  private rejectAllPending(code: CoreErrorCode, message: string): void {
    const entries = [...this.pending.values()];
    for (const entry of entries) {
      this.settleCommandFailure(entry, { code, message, at: this.now() });
    }
  }

  async sendMessage(input: {
    hostId?: string;
    sessionId: string;
    text: string;
    attachments?: unknown[];
    clientMessageId?: string;
    retry?: boolean;
  }): Promise<CommandAck> {
    this.ensureOnlineForAction();
    if (!input || typeof input.sessionId !== "string" || !input.sessionId) {
      throw new CoreActionError("invalid_command", "缺少 sessionId");
    }
    const text = typeof input.text === "string" ? input.text : "";
    if (text.length === 0) throw new CoreActionError("invalid_command", "消息不能为空");
    if (text.length > 20_000) {
      throw new CoreActionError("input_too_large", "输入超出 20000 字符上限");
    }
    const hostId = this.resolveHostId(input.hostId, input.sessionId);
    if (!hostId) throw new CoreActionError("invalid_command", "无法确定目标主机");
    const probeArgs: Record<string, unknown> = { text };
    if (input.attachments) probeArgs.attachments = input.attachments;
    const retry = input.retry
      ? this.lookupRetryFingerprint(
          commandFingerprint("send_message", hostId, input.sessionId, probeArgs),
        )
      : undefined;
    const clientMessageId = retry?.clientMessageId ?? input.clientMessageId ?? newId();
    const args: Record<string, unknown> = { text, clientMessageId };
    if (input.attachments) args.attachments = input.attachments;
    return this.createPending(
      "send_message",
      hostId,
      input.sessionId,
      args,
      (entry, draft) => {
        const key = `local:${entry.idempotencyKey}`;
        entry.optimisticMessageKey = key;
        const data = cloneData(draft.sessionData[input.sessionId]);
        const record: MessageRecord = {
          key,
          messageId: `local_${clientMessageId}`,
          role: "user",
          content: text,
          final: true,
          interrupted: false,
          firstSeq: 0,
          lastSeq: 0,
          updatedAt: this.now(),
          optimistic: true,
          status: "sending",
          clientMessageId,
          ordinal: this.nextOrdinal++,
        };
        data.messages.push(record);
        draft.sessionData[input.sessionId] = {
          ...data,
          messages: sortMessages(data.messages),
        };
      },
      { retry: input.retry },
    );
  }

  private decideApproval(
    action: "approve" | "reject" | "always_allow",
    approvalId: string,
    extra?: Record<string, unknown>,
  ): Promise<CommandAck> {
    this.ensureOnlineForAction();
    if (typeof approvalId !== "string" || !approvalId) {
      throw new CoreActionError("invalid_command", "缺少 approvalId");
    }
    const approval = this.state.approvals[approvalId];
    if (!approval) {
      throw new CoreActionError("session_not_found", `审批不存在: ${approvalId}`);
    }
    if (approval.status !== "pending") {
      throw new CoreActionError(
        "approval_conflict",
        `审批已在另一处处理为 ${approval.status}`,
        { approval },
      );
    }
    if (approval.expiresAt <= this.now()) {
      this.mutate((draft) => {
        const current = draft.approvals[approvalId];
        if (current && current.status === "pending" && current.expiresAt <= this.now()) {
          draft.approvals[approvalId] = {
            ...current,
            status: "expired",
            revision: current.revision + 1,
            decidedOn: "expired",
            decidedBy: "host",
          };
          delete draft.approvals[approvalId].optimistic;
        }
      });
      throw new CoreActionError("approval_expired", "审批已过期");
    }
    if (action === "always_allow" && approval.risk === "high") {
      throw new CoreActionError(
        "invalid_command",
        "高危命令不可加入 always_allow 自动放行范围",
        { approval },
      );
    }
    if (
      action === "always_allow" &&
      String(approval.tool ?? "").toLowerCase() === "askuserquestion"
    ) {
      throw new CoreActionError(
        "invalid_command",
        "AskUserQuestion 不支持 always_allow 自动放行",
        { approval },
      );
    }
    const session = this.state.sessions[approval.sessionId];
    const hostId =
      session?.hostId ??
      this.resolveHostId(undefined, approval.sessionId) ??
      this.resolveHostId(undefined, null);
    if (!hostId) throw new CoreActionError("invalid_command", "无法确定审批所属主机");
    const previous: CoreApproval = { ...approval };
    const nextStatus = action === "reject" ? "rejected" : "approved";
    const args: Record<string, unknown> = {
      approvalId,
      expectedRevision: approval.revision,
      ...(extra ?? {}),
    };
    return this.createPending(action, hostId, approval.sessionId, args, (entry, draft) => {
      entry.optimisticApproval = { approvalId, previous };
      const current = draft.approvals[approvalId];
      if (current && current.status === "pending") {
        const optimistic: CoreApproval = {
          ...current,
          status: nextStatus,
          revision: current.revision + 1,
          decidedOn: action,
          decidedBy: this.issuedBy(),
          optimistic: true,
        };
        draft.approvals[approvalId] = optimistic;
      }
    });
  }

  async approve(
    approvalId: string,
    options?: { answers?: Record<string, string> },
  ): Promise<CommandAck> {
    return this.decideApproval(
      "approve",
      approvalId,
      options?.answers ? { answers: options.answers } : undefined,
    );
  }

  async reject(approvalId: string, reason?: string): Promise<CommandAck> {
    return this.decideApproval(
      "reject",
      approvalId,
      reason !== undefined ? { reason } : undefined,
    );
  }

  async alwaysAllow(
    approvalId: string,
    scope?: { tool?: string; commandPattern?: string },
  ): Promise<CommandAck> {
    return this.decideApproval(
      "always_allow",
      approvalId,
      scope ? { scope } : undefined,
    );
  }

  async stop(sessionId: string): Promise<CommandAck> {
    this.ensureOnlineForAction();
    const session = this.state.sessions[sessionId];
    if (!session) throw new CoreActionError("session_not_found", `会话不存在: ${sessionId}`);
    const hostId = this.resolveHostId(undefined, sessionId);
    if (!hostId) throw new CoreActionError("invalid_command", "无法确定目标主机");
    const args: Record<string, unknown> = {};
    if (canStopSession(session)) {
      args.expectedStatus = session.status;
    }
    return this.createPending("stop", hostId, sessionId, args);
  }

  async resumeSession(sessionId: string): Promise<CommandAck> {
    this.ensureOnlineForAction();
    const session = this.state.sessions[sessionId];
    if (!session) throw new CoreActionError("session_not_found", `会话不存在: ${sessionId}`);
    const hostId = this.resolveHostId(undefined, sessionId);
    if (!hostId) throw new CoreActionError("invalid_command", "无法确定目标主机");
    return this.createPending("resume", hostId, sessionId, {});
  }

  async newSession(input: {
    hostId?: string;
    agent: string;
    projectPath: string;
    title?: string;
    initialPrompt?: string;
    resumeNativeKey?: string;
    retry?: boolean;
  }): Promise<CommandAck> {
    this.ensureOnlineForAction();
    const agent = typeof input?.agent === "string" ? input.agent.trim() : "";
    const projectPath = typeof input?.projectPath === "string" ? input.projectPath.trim() : "";
    if (!agent) throw new CoreActionError("invalid_command", "请选择 Agent 适配器");
    if (!projectPath) throw new CoreActionError("invalid_command", "请填写项目路径");
    const hostId = this.resolveHostId(input.hostId, null);
    if (!hostId) throw new CoreActionError("invalid_command", "请先选择主机");
    const args: Record<string, unknown> = { agent, projectPath };
    if (input.title) args.title = input.title;
    if (input.initialPrompt) args.initialPrompt = input.initialPrompt;
    const resumeNativeKey =
      typeof input.resumeNativeKey === "string" ? input.resumeNativeKey.trim() : "";
    if (resumeNativeKey) args.resumeNativeKey = resumeNativeKey;
    return this.createPending("new_session", hostId, null, args, undefined, { retry: input.retry });
  }

  async revokeAllow(ruleId: string, sessionId?: string): Promise<CommandAck> {
    this.ensureOnlineForAction();
    if (typeof ruleId !== "string" || !ruleId) {
      throw new CoreActionError("invalid_command", "缺少 ruleId");
    }
    const rule = this.state.allowRules.find((r) => r.ruleId === ruleId);
    if (!rule) throw new CoreActionError("invalid_command", `放行规则不存在: ${ruleId}`);
    const sid = sessionId ?? rule.sessionId ?? null;
    const hostId = this.resolveHostId(undefined, sid);
    if (!hostId) throw new CoreActionError("invalid_command", "无法确定目标主机");
    return this.createPending("revoke_allow", hostId, sid, { ruleId });
  }

  canSendMessage(sessionId: string): boolean {
    return canSendToSession(this.state.sessions[sessionId], this.state.connection);
  }

  canApprove(approvalId: string): boolean {
    return canDecideApproval(this.state.approvals[approvalId], this.now());
  }

  canAlwaysAllow(approvalId: string): boolean {
    return canAlwaysAllowApproval(this.state.approvals[approvalId], this.now());
  }
}

function parseHostLocalSessionsMap(raw: unknown): Record<string, HostLocalSessions> {
  const out: Record<string, HostLocalSessions> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const parsed = HostLocalSessionsSchema.safeParse(item);
      if (parsed.success) out[parsed.data.hostId] = parsed.data;
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    for (const [hostId, value] of Object.entries(raw as Record<string, unknown>)) {
      const base = value && typeof value === "object" ? value : {};
      const parsed = HostLocalSessionsSchema.safeParse({ ...base, hostId });
      if (parsed.success) out[parsed.data.hostId] = parsed.data;
    }
  }
  return out;
}

export function createCore(options: CoreOptions): Core {
  return new Core(options);
}

export type { ApprovalDecision };
