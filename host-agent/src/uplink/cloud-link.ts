import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_JITTER_MS,
  PROTOCOL_VERSION,
  encodeMessage,
  LocalSessionsReportSchema,
  makeMessage,
  protocolMismatchError,
  safeParseMessage,
  type Event,
  type LocalSessionsReport,
  type ProtocolMessage,
} from "@agent-console/protocol";
import type { HostCore } from "../core.js";
import type { LocalSessionScanResult } from "../local-sessions/types.js";

export interface PairingInfo {
  code: string;
  expiresAt: number;
}

export interface HostCloudLinkOptions {
  core: HostCore;
  gatewayUrl: string;
  dataDir: string;
  agentVersion: string;
  channel: "stable" | "beta";
  enrollSecret?: string;
  pairingProvider?: () => PairingInfo | Promise<PairingInfo>;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reconnectJitter?: number;
  heartbeatIntervalMs?: number;
  heartbeatJitterMs?: number;
  uploadBatchMs?: number;
  snapshotThrottleMs?: number;
  localSessionsProvider?: () => Promise<LocalSessionScanResult> | LocalSessionScanResult;
  localSessionsIntervalMs?: number;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
  log?: (message: string) => void;
}

interface StoredCredentials {
  gatewayUrl: string;
  hostId: string;
  hostToken: string;
}

export type CloudLinkStatus = "disconnected" | "connecting" | "connected" | "auth_error";

export interface RemoteDeviceInfo {
  deviceId: string;
  clientId: string;
  clientName: string | null;
  pairedAt: number;
  lastSeenAt: number;
  expiresAt: number;
  online: boolean;
}

export class HostCloudRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HostCloudRequestError";
    this.status = status;
  }
}

const CREDENTIALS_FILE = "cloud-credentials.json";

export class HostCloudLink {
  private ws: WebSocket | null = null;
  private status: CloudLinkStatus = "disconnected";
  private hostToken: string | null = null;
  private stopped = true;
  private reconnectAttempt = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private uploadTimer?: NodeJS.Timeout;
  private snapshotTimer?: NodeJS.Timeout;
  private pairingTimer?: NodeJS.Timeout;
  private localSessionsTimer?: NodeJS.Timeout;
  private localSessions: LocalSessionsReport | null = null;
  private localSessionsHash = "";
  private lastSentLocalSessionsHash = "";
  private lastSnapshotSignature = "";
  private localSessionsRefreshing = false;
  private lastGatewaySeen = 0;
  private lastUploadedPairingKey = "";
  private pendingEvents: Event[] = [];
  private outbox = new Map<string, Event[]>();
  private unsubscribeStore?: () => void;
  private helloOk = false;
  private forceRegister = false;
  private authErrorLogged = false;
  private revoked = false;
  private readonly httpBase: string;
  private readonly wsUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly wsImpl: typeof WebSocket;
  private readonly now: () => number;

  constructor(private readonly options: HostCloudLinkOptions) {
    const { httpBase, wsUrl } = normalizeGatewayUrl(options.gatewayUrl);
    this.httpBase = httpBase;
    this.wsUrl = wsUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.wsImpl = options.WebSocketImpl ?? WebSocket;
    this.now = options.now ?? (() => Date.now());
  }

  private log(message: string): void {
    (this.options.log ?? ((m) => console.log(`[cloud-link] ${m}`)))(message);
  }

  get currentStatus(): CloudLinkStatus {
    return this.status;
  }

  get isConnected(): boolean {
    return this.status === "connected";
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribeStore = this.options.core.store.subscribe((_session, event) => {
      if (event) {
        this.pendingEvents.push(event);
        this.scheduleUpload();
      }
      this.scheduleSnapshot();
    });
    this.pairingTimer = setInterval(() => {
      void this.refreshPairing().catch(() => {});
    }, 10_000);
    this.pairingTimer.unref?.();
    if (this.options.localSessionsProvider) {
      const intervalMs = Math.max(1000, this.options.localSessionsIntervalMs ?? 60_000);
      this.localSessionsTimer = setInterval(() => {
        if (!this.isConnected) return;
        void this.refreshLocalSessions().then(() => {
          if (this.isConnected) this.scheduleSnapshot();
        });
      }, intervalMs);
      this.localSessionsTimer.unref?.();
    }
    void this.connect().catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    if (this.uploadTimer) clearTimeout(this.uploadTimer);
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    if (this.pairingTimer) clearInterval(this.pairingTimer);
    if (this.localSessionsTimer) clearInterval(this.localSessionsTimer);
    this.pairingTimer = undefined;
    this.localSessionsTimer = undefined;
    this.localSessions = null;
    this.localSessionsHash = "";
    this.lastSentLocalSessionsHash = "";
    this.lastSnapshotSignature = "";
    this.unsubscribeStore?.();
    this.unsubscribeStore = undefined;
    this.outbox.clear();
    this.pendingEvents = [];
    const ws = this.ws;
    this.ws = null;
    this.helloOk = false;
    this.status = "disconnected";
    if (ws) {
      ws.removeAllListeners();
      try {
        ws.close(1000, "host shutdown");
      } catch {
        // ignore close failures
      }
    }
  }

  private credentialsPath(): string {
    return path.join(this.options.dataDir, CREDENTIALS_FILE);
  }

  private loadCredentials(): StoredCredentials | null {
    const file = this.credentialsPath();
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredCredentials>;
      if (
        parsed.hostId === this.options.core.hostId &&
        parsed.gatewayUrl === this.options.gatewayUrl &&
        typeof parsed.hostToken === "string" &&
        parsed.hostToken
      ) {
        return parsed as StoredCredentials;
      }
    } catch {
      // corrupted credentials file: re-register below
    }
    return null;
  }

  private saveCredentials(hostToken: string): void {
    const file = this.credentialsPath();
    mkdirSync(path.dirname(file), { recursive: true });
    const data: StoredCredentials = {
      gatewayUrl: this.options.gatewayUrl,
      hostId: this.options.core.hostId,
      hostToken,
    };
    writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  private async ensureRegistered(force = false): Promise<void> {
    if (!force) {
      const saved = this.loadCredentials();
      if (saved) {
        this.hostToken = saved.hostToken;
        return;
      }
    }
    const host = this.options.core.store.hostInfo();
    const res = await this.fetchImpl(`${this.httpBase}/api/host/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.options.enrollSecret ? { "x-enroll-secret": this.options.enrollSecret } : {}),
      },
      body: JSON.stringify({
        hostId: host.hostId,
        name: host.name,
        os: host.os,
        arch: host.arch,
        agentVersion: this.options.agentVersion,
        channel: this.options.channel,
        tags: host.tags,
        ...(this.options.enrollSecret ? { enrollSecret: this.options.enrollSecret } : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`注册主机失败 HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const data = (await res.json()) as { hostToken?: string };
    if (!data.hostToken) throw new Error("注册主机失败：服务端未返回 hostToken");
    this.hostToken = data.hostToken;
    this.saveCredentials(data.hostToken);
    this.forceRegister = false;
    this.lastUploadedPairingKey = "";
    this.log(`已注册到网关 ${this.httpBase} hostId=${host.hostId}`);
  }

  async refreshPairing(override?: PairingInfo): Promise<void> {
    if (this.stopped || this.revoked) return;
    const provider = this.options.pairingProvider;
    if (!override && !provider) return;
    const pairing = override ?? (await provider!());
    if (!pairing || pairing.expiresAt <= this.now()) return;
    const key = `${pairing.code}:${pairing.expiresAt}`;
    if (key === this.lastUploadedPairingKey) return;
    if (!this.hostToken) return;
    try {
      const res = await this.fetchImpl(`${this.httpBase}/api/host/pairing-code`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.hostToken}`,
        },
        body: JSON.stringify({ code: pairing.code, expiresAt: pairing.expiresAt }),
      });
      if (res.status === 401) {
        await this.ensureRegistered(true);
        const retry = await this.fetchImpl(`${this.httpBase}/api/host/pairing-code`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.hostToken}`,
          },
          body: JSON.stringify({ code: pairing.code, expiresAt: pairing.expiresAt }),
        });
        if (retry.ok) this.lastUploadedPairingKey = key;
        else if (retry.status !== 409) this.log(`上传配对码失败 HTTP ${retry.status}`);
        return;
      }
      if (res.ok) {
        this.lastUploadedPairingKey = key;
        this.log(`配对码已上报网关（有效期至 ${new Date(pairing.expiresAt).toISOString()}）`);
      } else if (res.status !== 409) {
        const text = await res.text().catch(() => "");
        this.log(`上传配对码失败 HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
    } catch (err) {
      this.log(`上传配对码失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async hostRequest(
    method: string,
    pathname: string,
    body?: unknown,
  ): Promise<{ status: number; ok: boolean; data: unknown }> {
    if (!this.hostToken) await this.ensureRegistered(this.forceRegister);
    const send = async () =>
      this.fetchImpl(`${this.httpBase}${pathname}`, {
        method,
        headers: {
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(this.hostToken ? { authorization: `Bearer ${this.hostToken}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    let res = await send();
    if (res.status === 401) {
      await this.ensureRegistered(true);
      res = await send();
    }
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { status: res.status, ok: res.ok, data };
  }

  private static requestErrorMessage(status: number, data: unknown, fallback: string): string {
    if (data && typeof data === "object") {
      const obj = data as Record<string, unknown>;
      const err = obj.error;
      if (err && typeof err === "object") {
        const e = err as Record<string, unknown>;
        if (typeof e.message === "string" && e.message) return e.message;
      } else if (typeof err === "string" && err) {
        return err;
      }
      if (typeof obj.message === "string" && obj.message) return obj.message;
    }
    return `${fallback}（HTTP ${status}）`;
  }

  async listDevices(): Promise<RemoteDeviceInfo[]> {
    const result = await this.hostRequest("GET", "/api/host/devices");
    if (!result.ok) {
      throw new HostCloudRequestError(
        result.status,
        HostCloudLink.requestErrorMessage(result.status, result.data, "获取已连接设备失败"),
      );
    }
    const rawList =
      result.data && typeof result.data === "object"
        ? (result.data as { devices?: unknown }).devices
        : undefined;
    if (!Array.isArray(rawList)) return [];
    const devices: RemoteDeviceInfo[] = [];
    for (const raw of rawList) {
      if (!raw || typeof raw !== "object") continue;
      const d = raw as Record<string, unknown>;
      if (typeof d.deviceId !== "string" || !d.deviceId) continue;
      devices.push({
        deviceId: d.deviceId,
        clientId: typeof d.clientId === "string" ? d.clientId : "",
        clientName: typeof d.clientName === "string" ? d.clientName : null,
        pairedAt: typeof d.pairedAt === "number" ? d.pairedAt : 0,
        lastSeenAt: typeof d.lastSeenAt === "number" ? d.lastSeenAt : 0,
        expiresAt: typeof d.expiresAt === "number" ? d.expiresAt : 0,
        online: d.online === true,
      });
    }
    return devices;
  }

  async revokeDevice(deviceId: string): Promise<{ ok: true; deviceId: string; revokedAt?: number }> {
    const trimmed = deviceId.trim();
    if (!trimmed) throw new HostCloudRequestError(400, "缺少 deviceId");
    const result = await this.hostRequest(
      "DELETE",
      `/api/host/devices/${encodeURIComponent(trimmed)}`,
    );
    if (!result.ok) {
      throw new HostCloudRequestError(
        result.status,
        HostCloudLink.requestErrorMessage(result.status, result.data, "移除设备失败"),
      );
    }
    const obj =
      result.data && typeof result.data === "object"
        ? (result.data as Record<string, unknown>)
        : {};
    return {
      ok: true,
      deviceId: typeof obj.deviceId === "string" ? obj.deviceId : trimmed,
      ...(typeof obj.revokedAt === "number" ? { revokedAt: obj.revokedAt } : {}),
    };
  }

  private send(message: ProtocolMessage): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(encodeMessage(message));
    } catch {
      // socket close handler triggers reconnect
    }
  }

  private scheduleUpload(): void {
    if (this.uploadTimer || this.stopped) return;
    this.uploadTimer = setTimeout(() => {
      this.uploadTimer = undefined;
      this.flushUpload();
    }, this.options.uploadBatchMs ?? 200);
    this.uploadTimer.unref?.();
  }

  private flushUpload(): void {
    if (!this.isConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    while (this.pendingEvents.length > 0) {
      const batch = this.pendingEvents.splice(0, 100);
      this.sendEventBatch(batch);
    }
  }

  private sendEventBatch(batch: Event[]): void {
    if (batch.length === 0) return;
    const msg = makeMessage("event", { events: batch });
    this.outbox.set(msg.id, batch);
    this.send(msg);
  }

  private replayEvents(replay: Record<string, number>): void {
    for (const [sessionId, afterSeq] of Object.entries(replay)) {
      if (!this.isConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const res = this.options.core.store.getEvents(sessionId, typeof afterSeq === "number" ? afterSeq : 0);
      if (res.needSnapshot) {
        this.log(`会话 ${sessionId} 事件环无法覆盖网关缺口，已降级为等待后续快照/重新同步`);
        continue;
      }
      for (let i = 0; i < res.events.length; i += 100) {
        this.sendEventBatch(res.events.slice(i, i + 100));
      }
    }
  }

  private scheduleSnapshot(immediate = false): void {
    if (this.stopped) return;
    if (immediate) {
      if (this.snapshotTimer) {
        clearTimeout(this.snapshotTimer);
        this.snapshotTimer = undefined;
      }
      this.sendSnapshot();
      return;
    }
    if (this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined;
      this.sendSnapshot();
    }, this.options.snapshotThrottleMs ?? 500);
    this.snapshotTimer.unref?.();
  }

  private async refreshLocalSessions(): Promise<void> {
    const provider = this.options.localSessionsProvider;
    if (!provider || this.localSessionsRefreshing) return;
    this.localSessionsRefreshing = true;
    try {
      const result = await provider();
      if (!result) return;
      const report = LocalSessionsReportSchema.parse(result);
      this.localSessions = report;
      this.localSessionsHash = createHash("sha256")
        .update(JSON.stringify({ ...report, generatedAt: 0 }))
        .digest("hex");
    } catch (err) {
      this.log(`刷新本机会话失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.localSessionsRefreshing = false;
    }
  }

  private sendSnapshot(): void {
    if (!this.isConnected) return;
    const host = this.options.core.store.hostInfo();
    const approvals = this.options.core.store.listApprovals();
    const allowRules = this.options.core.store.listAllowRules();
    const includeLocalSessions =
      Boolean(this.localSessions) && this.lastSentLocalSessionsHash !== this.localSessionsHash;
    const signature = createHash("sha256")
      .update(
        JSON.stringify({
          host: { ...host, lastSeenAt: 0 },
          approvals,
          allowRules,
          localSessionsHash: includeLocalSessions
            ? this.localSessionsHash
            : this.lastSentLocalSessionsHash,
        }),
      )
      .digest("hex");
    if (signature === this.lastSnapshotSignature) return;
    this.lastSnapshotSignature = signature;
    if (includeLocalSessions) this.lastSentLocalSessionsHash = this.localSessionsHash;
    this.send(
      makeMessage("snapshot", {
        host,
        approvals,
        allowRules,
        ...(includeLocalSessions && this.localSessions ? { localSessions: this.localSessions } : {}),
      }),
    );
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.revoked) return;
    this.status = "connecting";
    this.helloOk = false;
    try {
      await this.ensureRegistered(this.forceRegister);
    } catch (err) {
      this.log(`注册/读取凭证失败: ${err instanceof Error ? err.message : String(err)}`);
      this.scheduleReconnect();
      return;
    }
    if (this.stopped || this.revoked) return;
    const ws = new this.wsImpl(this.wsUrl);
    this.ws = ws;
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.lastGatewaySeen = this.now();
      this.helloOk = false;
      const host = this.options.core.store.hostInfo();
      this.send(
        makeMessage("hello", {
          role: "host",
          hostId: host.hostId,
          token: this.hostToken ?? undefined,
          name: host.name,
          os: host.os,
          arch: host.arch,
          agentVersion: this.options.agentVersion,
          channel: this.options.channel,
          lastSeq: this.options.core.store.lastSeqMap(),
          resume: true,
        }),
      );
    });
    ws.on("message", (data) => {
      if (this.ws !== ws) return;
      this.lastGatewaySeen = this.now();
      const raw = data.toString();
      const parsed = safeParseMessage(raw);
      if (!parsed.success) {
        let version: unknown;
        try {
          version = (JSON.parse(raw) as { v?: unknown }).v;
        } catch {
          version = undefined;
        }
        if (version !== undefined && version !== PROTOCOL_VERSION) {
          this.send(makeMessage("error", protocolMismatchError(PROTOCOL_VERSION)));
        }
        return;
      }
      void this.handleMessage(parsed.data).catch((err) => {
        this.log(`处理网关消息失败: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.helloOk = false;
      this.status = this.revoked ? "auth_error" : "disconnected";
      this.stopHeartbeat();
      this.restoreOutbox();
      if (!this.revoked) this.scheduleReconnect();
    });
    ws.on("error", (err) => {
      if (this.ws !== ws) return;
      this.log(`WebSocket 错误: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private restoreOutbox(): void {
    if (this.outbox.size === 0) return;
    const orphaned: Event[] = [];
    for (const batch of this.outbox.values()) orphaned.push(...batch);
    this.outbox.clear();
    this.pendingEvents = [...orphaned, ...this.pendingEvents].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  }

  private handleAck(payload: Extract<ProtocolMessage, { type: "ack" }>["payload"]): void {
    const refId = payload.refId;
    const batch = refId ? this.outbox.get(refId) : undefined;
    if (refId && batch) {
      const result = payload.result as
        | { accepted?: unknown; deduped?: unknown; invalid?: unknown }
        | undefined;
      const accepted = typeof result?.accepted === "number" ? result.accepted : 0;
      const deduped = typeof result?.deduped === "number" ? result.deduped : 0;
      const invalid =
        typeof result?.invalid === "number" && Number.isFinite(result.invalid) && result.invalid >= 0
          ? result.invalid
          : 0;
      const settled =
        typeof result?.accepted === "number" &&
        typeof result?.deduped === "number" &&
        accepted + deduped + invalid >= batch.length;
      if (payload.ok && settled) {
        this.outbox.delete(refId);
        if (invalid > 0) {
          this.log(`网关拒绝了 ${invalid} 个无效事件，已丢弃该批 outbox（batch=${batch.length}）`);
        }
      } else if (payload.ok) {
        this.log(
          `网关 ack 未完全确认事件批（accepted=${accepted}, deduped=${deduped}, invalid=${invalid}, batch=${batch.length}），保留 outbox 等待重发`,
        );
      } else if (payload.error?.code === "seq_gap") {
        this.outbox.delete(refId);
        const details = payload.error.details as
          | { gaps?: Array<{ sessionId?: unknown; lastSeq?: unknown }> }
          | undefined;
        const replay: Record<string, number> = {};
        for (const gap of details?.gaps ?? []) {
          if (
            typeof gap?.sessionId === "string" &&
            typeof gap?.lastSeq === "number" &&
            Number.isFinite(gap.lastSeq) &&
            gap.lastSeq >= 0
          ) {
            replay[gap.sessionId] = Math.max(replay[gap.sessionId] ?? 0, gap.lastSeq);
          }
        }
        const sessions = Object.keys(replay);
        if (sessions.length > 0) {
          this.log(
            `网关事件序号缺口，按 lastSeq 重放: ${sessions
              .map((sessionId) => `${sessionId}@${replay[sessionId]}`)
              .join(", ")}`,
          );
          this.replayEvents(replay);
        }
      }
    }
    if (!payload.ok && payload.error) {
      this.log(`网关 ack 错误: ${payload.error.code} ${payload.error.message}`);
    }
  }

  private async handleMessage(message: ProtocolMessage): Promise<void> {
    switch (message.type) {
      case "hello.ok": {
        this.helloOk = true;
        this.authErrorLogged = false;
        this.status = "connected";
        this.reconnectAttempt = 0;
        this.log(`已连接网关 connectionId=${message.payload.connectionId}`);
        if (message.payload.replay) this.replayEvents(message.payload.replay);
        this.flushUpload();
        this.lastSnapshotSignature = "";
        this.lastSentLocalSessionsHash = "";
        if (this.options.localSessionsProvider) {
          await this.refreshLocalSessions();
        }
        this.sendSnapshot();
        void this.refreshPairing().catch(() => {});
        this.startHeartbeat();
        return;
      }
      case "command": {
        const ack = await this.options.core.handleCommand(message.payload);
        this.send(
          makeMessage("ack", {
            refId: message.id,
            ok: ack.status !== "rejected",
            command: ack,
            ...(ack.error ? { error: ack.error } : {}),
          }),
        );
        return;
      }
      case "ack": {
        this.handleAck(message.payload);
        return;
      }
      case "ping": {
        this.send(makeMessage("pong", { ts: this.now(), echoTs: message.payload.ts }));
        return;
      }
      case "pong": {
        return;
      }
      case "error": {
        this.log(`网关错误: ${message.payload.code} ${message.payload.message}`);
        if (message.payload.code === "auth_expired" || message.payload.code === "host_revoked") {
          if (message.payload.code === "host_revoked") {
            this.revoked = true;
            this.status = "auth_error";
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
            if (this.pairingTimer) clearInterval(this.pairingTimer);
            this.pairingTimer = undefined;
            this.stopHeartbeat();
            if (!this.authErrorLogged) {
              this.authErrorLogged = true;
              this.log("主机已被网关吊销，已停止重连；请重新配对");
            }
          } else {
            this.status = "auth_error";
            this.forceRegister = true;
          }
          const ws = this.ws;
          if (ws) {
            try {
              ws.close(4003, message.payload.code);
            } catch {
              // ignore
            }
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const base = this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    const jitter = this.options.heartbeatJitterMs ?? HEARTBEAT_JITTER_MS;
    const tick = () => {
      if (this.stopped || !this.helloOk) return;
      const now = this.now();
      if (now - this.lastGatewaySeen > base * 3) {
        this.log("网关心跳超时，重连中");
        try {
          this.ws?.terminate();
        } catch {
          // ignore
        }
        return;
      }
      this.send(makeMessage("ping", { ts: now }));
      const delay = Math.max(1000, base + Math.round((Math.random() * 2 - 1) * jitter));
      this.heartbeatTimer = setTimeout(tick, delay);
      this.heartbeatTimer.unref?.();
    };
    const delay = Math.max(1000, base + Math.round((Math.random() * 2 - 1) * jitter));
    this.heartbeatTimer = setTimeout(tick, delay);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const base = this.options.reconnectBaseMs ?? 1000;
    const max = this.options.reconnectMaxMs ?? 60_000;
    const jitter = this.options.reconnectJitter ?? 0.3;
    const exp = Math.min(max, base * 2 ** Math.min(this.reconnectAttempt, 10));
    const delay = Math.max(50, Math.round(exp * (1 + (Math.random() * 2 - 1) * jitter)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect().catch(() => this.scheduleReconnect());
    }, delay);
    this.reconnectTimer.unref?.();
  }
}

export function normalizeGatewayUrl(input: string): { httpBase: string; wsUrl: string } {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (/^wss?:\/\//i.test(trimmed)) {
    const isSecure = /^wss:\/\//i.test(trimmed);
    const wsBase = trimmed.endsWith("/ws") ? trimmed : `${trimmed}/ws`;
    const httpBase = wsBase
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:")
      .replace(/\/ws$/, "");
    return { httpBase, wsUrl: isSecure ? wsBase.replace(/^ws:/i, "wss:") : wsBase };
  }
  const base = trimmed.replace(/\/ws$/i, "").replace(/\/+$/, "");
  const wsUrl = `${base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:")}/ws`;
  return { httpBase: base, wsUrl };
}
