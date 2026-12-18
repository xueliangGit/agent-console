import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import {
  AllowRuleSchema,
  ApprovalSchema,
  BootstrapSnapshotSchema,
  CommandAckSchema,
  CommandSchema,
  ErrorInfoSchema,
  EventSchema,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_JITTER_MS,
  HostSchema,
  LocalSessionsReportSchema,
  PROTOCOL_VERSION,
  ResyncRequestSchema,
  SESSION_SEQ_RETENTION,
  SnapshotPayloadSchema,
  encodeMessage,
  makeMessage,
  protocolMismatchError,
  safeParseMessage,
  type AllowRule,
  type Approval,
  type BootstrapSnapshot,
  type Command,
  type CommandAck,
  type ErrorCode,
  type ErrorInfo,
  type Event,
  type Host,
  type HostLocalSessions,
  type LocalSessionsReport,
  type ProtocolMessage,
  type ResyncRequest,
  type ResyncResponse,
  type Session,
} from "@agent-console/protocol";
import { constantTimeEqual, generateToken, hashToken, isValidPairingCode } from "./auth.js";
import type { GatewayConfig } from "./config.js";
import {
  MemoryPersistentStore,
  MemoryStateStore,
  PgPersistentStore,
  RedisStateStore,
  SqlitePersistentStore,
  hostToPersisted,
  persistedHostToHost,
  type AuditRecord,
  type ClientTokenInfo,
  type GatewayStateStore,
  type PersistedDevice,
  type PersistentStore,
} from "./storage/index.js";

const RegisterSchema = z.object({
  hostId: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  os: z.string().min(1).max(100),
  arch: z.string().min(1).max(100),
  agentVersion: z.string().min(1).max(100),
  channel: z.enum(["stable", "beta"]).optional(),
  tags: z.array(z.string()).optional(),
  enrollSecret: z.string().optional(),
});

const PairingCodeSchema = z.object({
  code: z.string(),
  expiresAt: z.number().int().nonnegative(),
});

const PairSchema = z.object({
  code: z.string(),
  clientId: z.string().min(1).max(128).optional(),
  clientName: z.string().max(200).optional(),
});

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

interface HostConn {
  ws: WebSocket;
  hostId: string;
  connectionId: string;
  lastSeen: number;
  authed: true;
}

interface ClientConn {
  ws: WebSocket;
  connectionId: string;
  clientId: string;
  deviceId: string | null;
  tokenHash: string;
  token: ClientTokenInfo;
  lastSeen: number;
  lastDeviceTouch?: number;
  authed: true;
}

type ClientAuthResult =
  | { ok: true; tokenHash: string; info: ClientTokenInfo; device: PersistedDevice | null }
  | { ok: false; reason: "missing" | "invalid" | "expired" | "revoked"; device?: PersistedDevice | null };

interface PendingCommand {
  clientWs: WebSocket;
  refId: string;
  clientId: string;
  hostId: string;
  cmdId: string;
  idempotencyKey: string;
  action: string;
  sessionId: string | null;
  timer: NodeJS.Timeout;
}

type AnyConn =
  | { role: "host"; conn: HostConn; lastSeen: number }
  | { role: "client"; conn: ClientConn; lastSeen: number }
  | { role: "pending"; helloTimer: NodeJS.Timeout; lastSeen: number };

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
};

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,x-enroll-secret",
};

const SW_VERSION_PLACEHOLDER = "__AC_SW_VERSION__";

async function computeStaticVersion(dir: string): Promise<string> {
  const hash = createHash("sha256");
  const visit = async (current: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(full, rel);
      } else if (entry.isFile()) {
        hash.update(rel);
        hash.update("\0");
        try {
          hash.update(await readFile(full));
        } catch {
          hash.update("unreadable");
        }
        hash.update("\0");
      }
    }
  };
  await visit(dir, "");
  return hash.digest("hex").slice(0, 16);
}

function isNoCacheStaticAsset(rel: string, resolved: string): boolean {
  const ext = path.extname(resolved).toLowerCase();
  return (
    ext === ".html" ||
    ext === ".js" ||
    ext === ".mjs" ||
    ext === ".css" ||
    ext === ".webmanifest" ||
    rel === "/sw.js" ||
    path.basename(resolved) === "sw.js"
  );
}

export interface CloudGatewayOptions {
  config: GatewayConfig;
  stateStore?: GatewayStateStore;
  persistentStore?: PersistentStore;
  now?: () => number;
}

export interface GatewayAddress {
  host: string;
  port: number;
  url: string;
  wsUrl: string;
}

export class CloudGateway {
  readonly config: GatewayConfig;
  readonly state: GatewayStateStore;
  readonly persistent: PersistentStore;
  readonly gatewayId = `gw_${randomBytes(6).toString("hex")}`;
  private nowFn: () => number;
  private server: Server;
  private wss: WebSocketServer;
  private connections = new Map<WebSocket, AnyConn>();
  private hostConns = new Map<string, HostConn>();
  private clientConns = new Map<WebSocket, ClientConn>();
  private pendingCommands = new Map<string, PendingCommand>();
  private hostStatusSeq = new Map<string, number>();
  private heartbeatTimer?: NodeJS.Timeout;
  private offlineTimer?: NodeJS.Timeout;
  private persistTimer?: NodeJS.Timeout;
  private unsubscribeRelay?: () => void;
  private started = false;

  constructor(private readonly options: CloudGatewayOptions) {
    this.config = options.config;
    this.state = options.stateStore ?? this.createStateStore(this.config);
    this.persistent = options.persistentStore ?? this.createPersistentStore(this.config);
    this.nowFn = options.now ?? (() => Date.now());

    this.server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (res.headersSent) return;
        if (err instanceof HttpError) {
          this.sendErrorRes(res, err.status, err.code, err.message, err.details);
        } else {
          this.sendErrorRes(
            res,
            500,
            "internal_error",
            err instanceof Error ? err.message : String(err),
          );
        }
      });
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws" && url.pathname !== "/ws/") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.handleConnection(ws));
    });
  }

  private createStateStore(config: GatewayConfig): GatewayStateStore {
    if (config.stateBackend === "redis") {
      if (!config.redisUrl) throw new Error("GATEWAY_STATE=redis 需要设置 REDIS_URL");
      return new RedisStateStore(config.redisUrl, { keyPrefix: config.redisKeyPrefix });
    }
    return new MemoryStateStore();
  }

  private createPersistentStore(config: GatewayConfig): PersistentStore {
    if (config.persistentBackend === "postgres") {
      if (!config.databaseUrl) throw new Error("GATEWAY_DB=postgres 需要设置 DATABASE_URL");
      return new PgPersistentStore(config.databaseUrl);
    }
    if (config.persistentBackend === "sqlite") {
      return new SqlitePersistentStore(config.sqlitePath ?? ":memory:");
    }
    return new MemoryPersistentStore();
  }

  private now(): number {
    return this.nowFn();
  }

  async start(): Promise<GatewayAddress> {
    if (this.started) throw new Error("gateway already started");
    await this.state.init();
    await this.persistent.init();

    if (this.config.relayEnabled) {
      this.unsubscribeRelay = await this.state.subscribe(this.config.relayChannel, (msg) => {
        void this.handleRelay(msg).catch(() => {});
      });
    }

    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.config.port, this.config.host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    if (!addr || typeof addr === "string") throw new Error("gateway listen failed");
    const host = addr.address === "::" || addr.address === "0.0.0.0" ? "127.0.0.1" : addr.address;
    const port = addr.port;

    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatTick().catch(() => {});
    }, this.config.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
    this.offlineTimer = setInterval(() => {
      void this.sweepOffline().catch(() => {});
    }, this.config.offlineSweepMs);
    this.offlineTimer.unref?.();
    this.persistTimer = setInterval(() => {
      void this.flushActiveSessions().catch(() => {});
    }, this.config.periodicPersistMs);
    this.persistTimer.unref?.();
    this.started = true;

    return { host, port, url: `http://${host}:${port}`, wsUrl: `ws://${host}:${port}/ws` };
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.offlineTimer) clearInterval(this.offlineTimer);
    if (this.persistTimer) clearInterval(this.persistTimer);
    for (const hostId of [...this.hostConns.keys()]) {
      this.hostConns.delete(hostId);
      await this.markHostOffline(hostId).catch(() => {});
    }
    this.unsubscribeRelay?.();
    this.unsubscribeRelay = undefined;
    for (const pending of this.pendingCommands.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingCommands.clear();
    for (const conn of this.connections.values()) {
      if (conn.role === "pending") clearTimeout(conn.helloTimer);
    }
    for (const ws of [...this.connections.keys()]) {
      try {
        ws.close(1001, "shutdown");
      } catch {
        // ignore close failures during shutdown
      }
    }
    this.connections.clear();
    this.hostConns.clear();
    this.clientConns.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.state.close().catch(() => {});
    await this.persistent.close().catch(() => {});
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...(extraHeaders ?? {}),
    });
    res.end(JSON.stringify(body));
  }

  private sendErrorRes(res: ServerResponse, status: number, code: ErrorCode, message: string, details?: unknown): void {
    this.sendJson(res, status, {
      error: { code, message, ...(details !== undefined ? { details } : {}) },
    });
  }

  private readJsonBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(new HttpError(413, "invalid_command", "请求体过大"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (!raw.trim()) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new HttpError(400, "invalid_command", "请求体不是合法 JSON"));
        }
      });
      req.on("error", (err) => reject(err));
    });
  }

  private bearerToken(req: IncomingMessage): string | null {
    const raw = req.headers.authorization;
    if (!raw) return null;
    const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
    return match ? match[1].trim() : null;
  }

  private requireBearer(req: IncomingMessage): string {
    const token = this.bearerToken(req);
    if (!token) throw new HttpError(401, "auth_expired", "缺少 Authorization Bearer token");
    return token;
  }

  private clientIp(req: IncomingMessage): string {
    if (this.config.trustProxy) {
      const fwd = req.headers["x-forwarded-for"];
      if (typeof fwd === "string" && fwd.trim()) {
        const parts = fwd.split(",").map((part) => part.trim()).filter(Boolean);
        if (parts.length > 0) return parts[parts.length - 1];
      }
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  private async requireHost(req: IncomingMessage): Promise<{ hostId: string; tokenHash: string }> {
    const token = this.requireBearer(req);
    const tokenHash = hashToken(token);
    const host = await this.persistent.findHostByTokenHash(tokenHash);
    if (!host) throw new HttpError(401, "auth_expired", "Host 凭证无效");
    if (host.revokedAt) throw new HttpError(403, "host_revoked", `主机已被吊销: ${host.hostId}`);
    return { hostId: host.hostId, tokenHash };
  }

  private deviceToTokenInfo(device: PersistedDevice): ClientTokenInfo {
    return {
      clientId: device.clientId,
      clientName: device.clientName ?? undefined,
      hostIds: [...device.hostIds],
      createdAt: device.pairedAt,
      expiresAt: device.expiresAt,
      deviceId: device.deviceId,
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt,
    };
  }

  private deviceView(device: PersistedDevice, online?: boolean) {
    const isOnline =
      online ?? [...this.clientConns.values()].some((conn) => conn.deviceId === device.deviceId);
    return {
      deviceId: device.deviceId,
      clientId: device.clientId,
      clientName: device.clientName ?? null,
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt,
      expiresAt: device.expiresAt,
      online: isOnline,
      hostIds: [...device.hostIds],
    };
  }

  private async migrateStateToken(tokenHash: string, info: ClientTokenInfo): Promise<PersistedDevice | null> {
    const now = this.now();
    const device: PersistedDevice = {
      deviceId: info.deviceId ?? `dev_${randomBytes(6).toString("hex")}`,
      clientId: info.clientId,
      clientName: info.clientName ?? null,
      tokenHash,
      hostIds: [...info.hostIds],
      pairedAt: info.pairedAt ?? info.createdAt ?? now,
      lastSeenAt: info.lastSeenAt ?? now,
      expiresAt: info.expiresAt,
      revokedAt: null,
      createdAt: info.createdAt ?? now,
      updatedAt: now,
    };
    try {
      await this.persistent.saveDevice(device);
    } catch {
      return null;
    }
    await this.state.deleteClientToken(tokenHash).catch(() => {});
    return device;
  }

  private async authenticateClientToken(token: string | undefined): Promise<ClientAuthResult> {
    if (!token) return { ok: false, reason: "missing" };
    const tokenHash = hashToken(token);
    const now = this.now();
    const device = await this.persistent.findDeviceByTokenHash(tokenHash);
    if (device) {
      if (device.revokedAt) return { ok: false, reason: "revoked", device };
      if (device.expiresAt <= now) return { ok: false, reason: "expired", device };
      return { ok: true, tokenHash, info: this.deviceToTokenInfo(device), device };
    }
    const info = await this.state.getClientToken(tokenHash);
    if (!info) return { ok: false, reason: "invalid" };
    if (info.expiresAt <= now) {
      await this.state.deleteClientToken(tokenHash);
      return { ok: false, reason: "expired" };
    }
    const migrated = await this.migrateStateToken(tokenHash, info);
    if (migrated) {
      return { ok: true, tokenHash, info: this.deviceToTokenInfo(migrated), device: migrated };
    }
    return { ok: true, tokenHash, info, device: null };
  }

  private async requireClient(req: IncomingMessage): Promise<{ tokenHash: string; info: ClientTokenInfo; device: PersistedDevice | null }> {
    const token = this.requireBearer(req);
    const auth = await this.authenticateClientToken(token);
    if (!auth.ok) {
      if (auth.reason === "revoked") {
        throw new HttpError(401, "auth_expired", "此设备已被移除，配对凭据已失效，请重新配对", {
          reason: "device_revoked",
          ...(auth.device ? { deviceId: auth.device.deviceId } : {}),
        });
      }
      throw new HttpError(401, "auth_expired", "客户端会话令牌无效或已过期，请重新配对");
    }
    return auth;
  }

  private closeClientConn(conn: ClientConn, message: string, closeReason: string, details?: unknown): void {
    this.clientConns.delete(conn.ws);
    this.connections.delete(conn.ws);
    this.sendError(conn.ws, {
      code: "auth_expired",
      message,
      ...(details !== undefined ? { details } : {}),
    });
    try {
      conn.ws.close(4003, closeReason);
    } catch {
      // ignore close failures
    }
  }

  private closeClientConnsForToken(
    tokenHash: string,
    _code: "auth_expired",
    message: string,
    closeReason: string,
    details?: unknown,
  ): void {
    for (const conn of [...this.clientConns.values()]) {
      if (conn.tokenHash === tokenHash) {
        this.closeClientConn(conn, message, closeReason, details);
      }
    }
  }

  private closeClientConnsForDevice(
    deviceId: string,
    message: string,
    closeReason: string,
    details?: unknown,
  ): void {
    for (const conn of [...this.clientConns.values()]) {
      if (conn.deviceId === deviceId) {
        this.closeClientConn(conn, message, closeReason, details);
      }
    }
  }

  private async ensureClientConnValid(conn: ClientConn): Promise<boolean> {
    const now = this.now();
    if (conn.deviceId) {
      const device = await this.persistent.getDevice(conn.deviceId);
      if (!device) {
        this.closeClientConn(conn, "会话令牌已过期或已失效，请重新配对", "token revoked");
        return false;
      }
      if (device.revokedAt) {
        this.closeClientConn(conn, "此设备已被移除，配对凭据已失效，请重新配对", "device revoked", {
          reason: "device_revoked",
          deviceId: device.deviceId,
        });
        return false;
      }
      if (device.expiresAt <= now) {
        this.closeClientConn(conn, "会话令牌已过期或已失效，请重新配对", "token expired");
        return false;
      }
      if (device.tokenHash !== conn.tokenHash) {
        this.closeClientConn(conn, "令牌已被新配对替换", "token rotated");
        return false;
      }
      if (!conn.lastDeviceTouch || now - conn.lastDeviceTouch > 30_000) {
        conn.lastDeviceTouch = now;
        await this.persistent.touchDevice(device.deviceId, now).catch(() => {});
        device.lastSeenAt = now;
      }
      conn.token = this.deviceToTokenInfo(device);
      return true;
    }
    const stillValid = await this.state.getClientToken(conn.tokenHash);
    if (!stillValid || stillValid.expiresAt <= now) {
      if (stillValid) await this.state.deleteClientToken(conn.tokenHash).catch(() => {});
      this.closeClientConn(
        conn,
        "会话令牌已过期或已失效，请重新配对",
        stillValid ? "token expired" : "token revoked",
      );
      return false;
    }
    conn.token = stillValid;
    return true;
  }

  private async audit(record: AuditRecord): Promise<void> {
    try {
      await this.persistent.appendAudit(record);
    } catch (err) {
      // audit failures must not break protocol handling, but should be visible in logs
      console.error(
        `[gateway] audit append failed action=${record.action} outcome=${record.outcome}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS_HEADERS).end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/healthz") {
      this.sendJson(res, 200, {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        serverTs: this.now(),
        stateBackend: this.config.stateBackend,
        persistentBackend: this.config.persistentBackend,
        hostsConnected: this.hostConns.size,
        clientsConnected: this.clientConns.size,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/host/register") {
      const body = RegisterSchema.safeParse(await this.readJsonBody(req));
      if (!body.success) {
        throw new HttpError(400, "invalid_command", "注册参数无效", body.error.issues);
      }
      if (this.config.enrollSecret) {
        const headerSecret = req.headers["x-enroll-secret"];
        const provided =
          (typeof headerSecret === "string" ? headerSecret : undefined) ?? body.data.enrollSecret ?? "";
        if (!constantTimeEqual(provided, this.config.enrollSecret)) {
          await this.audit({
            ts: this.now(),
            actor: "unknown",
            actorType: "host",
            action: "host_register",
            outcome: "denied",
          });
          throw new HttpError(401, "auth_expired", "注册密钥无效");
        }
      }
      const now = this.now();
      const hostToken = generateToken("ac_host");
      const tokenHash = hashToken(hostToken);
      const existing = await this.persistent.getHost(body.data.hostId);
      const hostModel = HostSchema.parse({
        hostId: body.data.hostId,
        name: body.data.name,
        os: body.data.os,
        arch: body.data.arch,
        agentVersion: body.data.agentVersion,
        status: "offline",
        lastSeenAt: now,
        tags: body.data.tags ?? [],
        channel: body.data.channel ?? "stable",
        sessions: [],
      });
      const persisted = hostToPersisted(hostModel, tokenHash, existing);
      await this.persistent.saveHost(persisted);
      const existingSnap = await this.state.getHostSnapshot(body.data.hostId);
      const nextSnap: Host = existingSnap
        ? {
            ...existingSnap,
            name: hostModel.name,
            os: hostModel.os,
            arch: hostModel.arch,
            agentVersion: hostModel.agentVersion,
            tags: hostModel.tags,
            channel: hostModel.channel,
            status: existingSnap.status,
          }
        : persistedHostToHost(persisted, []);
      await this.state.setHostSnapshot(nextSnap);
      await this.audit({
        ts: now,
        actor: body.data.hostId,
        actorType: "host",
        hostId: body.data.hostId,
        action: "host_register",
        outcome: "ok",
      });
      this.sendJson(res, 200, { hostToken, hostId: body.data.hostId, createdAt: persisted.createdAt });
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/host/pairing-code") {
      const host = await this.requireHost(req);
      const body = PairingCodeSchema.safeParse(await this.readJsonBody(req));
      if (!body.success || !isValidPairingCode(body.data.code)) {
        throw new HttpError(400, "invalid_command", "配对码需为 6 位数字");
      }
      const now = this.now();
      const ttl = Math.min(body.data.expiresAt - now, this.config.pairingTtlMs);
      if (ttl <= 0) throw new HttpError(400, "auth_expired", "配对码已过期");
      const stored = await this.state.setPairingCode(body.data.code, host.hostId, ttl);
      if (!stored) throw new HttpError(409, "invalid_command", "配对码冲突，请更换配对码");
      this.sendJson(res, 200, { ok: true, hostId: host.hostId, expiresAt: now + ttl });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pair") {
      const ip = this.clientIp(req);
      const attempts = await this.state.incrRateLimit(`pair:ip:${ip}`, this.config.pairingRateWindowMs);
      if (attempts > this.config.pairingRateMax) {
        await this.audit({
          ts: this.now(),
          actor: ip,
          actorType: "client",
          action: "pair",
          outcome: "rate_limited",
        });
        throw new HttpError(429, "rate_limited", "配对尝试过于频繁，请稍后再试");
      }
      const body = PairSchema.safeParse(await this.readJsonBody(req));
      if (!body.success || !isValidPairingCode(body.data.code)) {
        throw new HttpError(400, "invalid_command", "配对码需为 6 位数字");
      }
      const authAttempt = await this.authenticateClientToken(this.bearerToken(req) ?? undefined);
      const existingAuth = authAttempt.ok ? authAttempt : null;
      const peekedHostId = await this.state.peekPairingCode(body.data.code);
      if (!peekedHostId) {
        await this.audit({
          ts: this.now(),
          actor: ip,
          actorType: "client",
          action: "pair",
          outcome: "invalid_code",
        });
        throw new HttpError(401, "auth_expired", "配对码无效或已过期");
      }
      const persistedHost = await this.persistent.getHost(peekedHostId);
      if (!persistedHost) {
        throw new HttpError(404, "host_offline", "配对码对应主机不存在");
      }
      if (persistedHost.revokedAt) {
        throw new HttpError(403, "host_revoked", "主机已被吊销");
      }
      const hostId = await this.state.consumePairingCode(body.data.code);
      if (!hostId) {
        await this.audit({
          ts: this.now(),
          actor: ip,
          actorType: "client",
          action: "pair",
          outcome: "invalid_code",
        });
        throw new HttpError(401, "auth_expired", "配对码无效或已过期");
      }
      const now = this.now();
      const ttlMs = this.config.clientTokenTtlMs;
      const expiresAt = now + ttlMs;
      const token = generateToken("ac_cli");
      const tokenHash = hashToken(token);
      let device: PersistedDevice;
      if (existingAuth) {
        const existingDevice =
          existingAuth.device ??
          (existingAuth.info.deviceId ? await this.persistent.getDevice(existingAuth.info.deviceId) : null);
        if (existingDevice && !existingDevice.revokedAt) {
          device = {
            ...existingDevice,
            clientName: body.data.clientName ?? existingDevice.clientName ?? null,
            tokenHash,
            hostIds: Array.from(new Set([...existingDevice.hostIds, hostId])),
            lastSeenAt: now,
            expiresAt,
            updatedAt: now,
          };
        } else {
          device = {
            deviceId: existingAuth.info.deviceId ?? `dev_${randomBytes(6).toString("hex")}`,
            clientId: existingAuth.info.clientId,
            clientName: body.data.clientName ?? existingAuth.info.clientName ?? null,
            tokenHash,
            hostIds: Array.from(new Set([...existingAuth.info.hostIds, hostId])),
            pairedAt: existingAuth.info.pairedAt ?? existingAuth.info.createdAt ?? now,
            lastSeenAt: now,
            expiresAt,
            revokedAt: null,
            createdAt: existingAuth.info.createdAt ?? now,
            updatedAt: now,
          };
        }
      } else {
        device = {
          deviceId: `dev_${randomBytes(6).toString("hex")}`,
          clientId: body.data.clientId ?? `cli_${randomBytes(4).toString("hex")}`,
          clientName: body.data.clientName ?? null,
          tokenHash,
          hostIds: [hostId],
          pairedAt: now,
          lastSeenAt: now,
          expiresAt,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        };
      }
      await this.persistent.saveDevice(device);
      if (existingAuth) {
        await this.state.deleteClientToken(existingAuth.tokenHash).catch(() => {});
        this.closeClientConnsForToken(
          existingAuth.tokenHash,
          "auth_expired",
          "令牌已被新配对替换",
          "token rotated",
        );
      }
      await this.audit({
        ts: now,
        actor: device.clientId,
        actorType: "client",
        hostId,
        action: "pair",
        outcome: "ok",
        detail: { clientName: device.clientName ?? null, deviceId: device.deviceId },
      });
      const hostView = await this.getHostView(hostId);
      this.sendJson(res, 200, {
        token,
        tokenType: "Bearer",
        clientId: device.clientId,
        hostIds: device.hostIds,
        expiresAt,
        deviceId: device.deviceId,
        device: this.deviceView(device, false),
        host: hostView,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/me") {
      const auth = await this.requireClient(req);
      if (auth.device) {
        const now = this.now();
        auth.device.lastSeenAt = now;
        auth.info.lastSeenAt = now;
        await this.persistent.touchDevice(auth.device.deviceId, now).catch(() => {});
        for (const conn of this.clientConns.values()) {
          if (conn.deviceId === auth.device.deviceId) {
            conn.token.lastSeenAt = now;
            conn.lastDeviceTouch = now;
          }
        }
      }
      const visibleHostIds = await this.filterActiveHostIds(auth.info.hostIds);
      const hosts = await this.listHostViews(visibleHostIds);
      this.sendJson(res, 200, {
        clientId: auth.info.clientId,
        clientName: auth.info.clientName,
        deviceId: auth.info.deviceId,
        pairedAt: auth.info.pairedAt,
        lastSeenAt: auth.info.lastSeenAt,
        hostIds: visibleHostIds,
        expiresAt: auth.info.expiresAt,
        hosts: hosts.map((h) => ({
          hostId: h.hostId,
          name: h.name,
          os: h.os,
          arch: h.arch,
          agentVersion: h.agentVersion,
          status: h.status,
          lastSeenAt: h.lastSeenAt,
          channel: h.channel,
          tags: h.tags,
        })),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/revoke") {
      const auth = await this.requireClient(req);
      const now = this.now();
      if (auth.device) {
        await this.persistent.revokeDevice(auth.device.deviceId, now);
        await this.state.deleteClientToken(auth.tokenHash).catch(() => {});
        this.closeClientConnsForDevice(auth.device.deviceId, "令牌已撤销", "revoked", {
          reason: "device_revoked",
          deviceId: auth.device.deviceId,
        });
      } else {
        await this.state.deleteClientToken(auth.tokenHash);
        this.closeClientConnsForToken(auth.tokenHash, "auth_expired", "令牌已撤销", "revoked");
      }
      await this.audit({
        ts: now,
        actor: auth.info.clientId,
        actorType: "client",
        action: "revoke_token",
        outcome: "ok",
        ...(auth.device ? { detail: { deviceId: auth.device.deviceId } } : {}),
      });
      this.sendJson(res, 200, { ok: true, deviceId: auth.device?.deviceId ?? null, revokedAt: now });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/refresh") {
      const auth = await this.requireClient(req);
      const now = this.now();
      const expiresAt = now + this.config.clientTokenTtlMs;
      let device = auth.device;
      if (!device) {
        device = await this.migrateStateToken(auth.tokenHash, auth.info);
      }
      if (!device) {
        throw new HttpError(401, "auth_expired", "客户端会话令牌无效或已过期，请重新配对");
      }
      const updated: PersistedDevice = {
        ...device,
        lastSeenAt: now,
        expiresAt,
        updatedAt: now,
      };
      await this.persistent.saveDevice(updated);
      for (const conn of this.clientConns.values()) {
        if (conn.deviceId === updated.deviceId) {
          conn.token = this.deviceToTokenInfo(updated);
          conn.lastDeviceTouch = now;
        }
      }
      await this.audit({
        ts: now,
        actor: updated.clientId,
        actorType: "client",
        action: "refresh_token",
        outcome: "ok",
        detail: { deviceId: updated.deviceId },
      });
      this.sendJson(res, 200, {
        ok: true,
        deviceId: updated.deviceId,
        expiresAt,
        device: this.deviceView(updated),
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/host/devices") {
      const host = await this.requireHost(req);
      const now = this.now();
      const devices = (await this.persistent.listDevices(host.hostId))
        .filter((d) => d.hostIds.includes(host.hostId) && !d.revokedAt && d.expiresAt > now)
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt || b.pairedAt - a.pairedAt);
      this.sendJson(res, 200, {
        devices: devices.map((d) => ({
          deviceId: d.deviceId,
          clientId: d.clientId,
          clientName: d.clientName ?? null,
          pairedAt: d.pairedAt,
          lastSeenAt: d.lastSeenAt,
          expiresAt: d.expiresAt,
          online: [...this.clientConns.values()].some((conn) => conn.deviceId === d.deviceId),
        })),
      });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/host/devices/")) {
      const host = await this.requireHost(req);
      let deviceId: string;
      try {
        deviceId = decodeURIComponent(url.pathname.slice("/api/host/devices/".length));
      } catch {
        throw new HttpError(400, "invalid_command", "deviceId 无效");
      }
      if (!deviceId || deviceId.includes("/")) {
        throw new HttpError(400, "invalid_command", "缺少 deviceId");
      }
      const device = await this.persistent.getDevice(deviceId);
      if (!device || !device.hostIds.includes(host.hostId)) {
        throw new HttpError(404, "invalid_command", "设备不存在");
      }
      const now = this.now();
      if (device.revokedAt) {
        this.sendJson(res, 200, { ok: true, deviceId, revokedAt: device.revokedAt, alreadyRevoked: true });
        return;
      }
      const message = "此设备已被移除，配对凭据已失效，请重新配对";
      await this.persistent.revokeDevice(deviceId, now);
      await this.state.deleteClientToken(device.tokenHash).catch(() => {});
      this.closeClientConnsForDevice(deviceId, message, "device revoked", {
        reason: "device_revoked",
        deviceId,
      });
      await this.publishRelay({ kind: "device_revoked", origin: this.gatewayId, deviceId, message });
      await this.audit({
        ts: now,
        actor: host.hostId,
        actorType: "host",
        hostId: host.hostId,
        action: "device_revoke",
        outcome: "ok",
        detail: { deviceId },
      });
      this.sendJson(res, 200, { ok: true, deviceId, revokedAt: now });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      const auth = await this.requireClient(req);
      const snapshot = await this.buildBootstrap(auth.info, {
        hostId: url.searchParams.get("hostId") ?? undefined,
        focusSessionId: url.searchParams.get("focusSessionId") ?? undefined,
        focusApprovalId: url.searchParams.get("focusApprovalId") ?? undefined,
      });
      if (!snapshot) throw new HttpError(404, "host_offline", "尚未注册可访问的主机");
      this.sendJson(res, 200, snapshot);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/resync") {
      const auth = await this.requireClient(req);
      const body = ResyncRequestSchema.safeParse(await this.readJsonBody(req));
      if (!body.success) {
        throw new HttpError(400, "invalid_command", "resync 参数无效", body.error.issues);
      }
      const result = await this.resyncForToken(auth.info, body.data);
      this.sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && /^\/api\/hosts\/[^/]+\/revoke$/.test(url.pathname)) {
      if (!this.config.adminToken) {
        throw new HttpError(403, "invalid_command", "未配置 GATEWAY_ADMIN_TOKEN，主机吊销接口未启用");
      }
      const provided = this.requireBearer(req);
      if (!constantTimeEqual(provided, this.config.adminToken)) {
        throw new HttpError(401, "auth_expired", "管理员凭证无效");
      }
      const hostId = decodeURIComponent(url.pathname.split("/")[3] ?? "");
      if (!hostId) throw new HttpError(400, "invalid_command", "缺少 hostId");
      await this.revokeHost(hostId);
      this.sendJson(res, 200, { ok: true, hostId, revokedAt: (await this.persistent.getHost(hostId))?.revokedAt ?? this.now() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/hosts") {
      const auth = await this.requireClient(req);
      const hosts = (await Promise.all(auth.info.hostIds.map((id) => this.getHostView(id)))).filter(
        (h): h is Host => Boolean(h),
      );
      this.sendJson(res, 200, { hosts });
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      this.sendErrorRes(res, 404, "invalid_command", "接口不存在");
      return;
    }

    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(204, CORS_HEADERS).end();
      return;
    }

    if (req.method === "GET") {
      await this.serveStatic(res, url.pathname);
      return;
    }

    this.sendErrorRes(res, 404, "invalid_command", "not found");
  }

  private async serveStatic(res: ServerResponse, rawPath: string): Promise<void> {
    let pathname: string;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      res.writeHead(400).end("bad path");
      return;
    }
    if (pathname === "/sdk/core-sdk.js") {
      try {
        const data = await readFile(this.config.sdkBundlePath);
        res.writeHead(200, {
          "content-type": MIME[".js"],
          "cache-control": "no-cache",
          ...CORS_HEADERS,
        });
        res.end(data);
        return;
      } catch {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS });
        res.end("core-sdk bundle not built; run pnpm build");
        return;
      }
    }
    let rel = pathname === "/" ? "/index.html" : pathname;
    const base = path.resolve(this.config.staticDir);
    let resolved = path.resolve(base, `.${rel}`);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      res.writeHead(403, CORS_HEADERS).end("forbidden");
      return;
    }
    try {
      const info = await stat(resolved);
      if (info.isDirectory()) resolved = path.join(resolved, "index.html");
    } catch {
      if (!path.extname(rel)) resolved = path.join(base, "index.html");
    }
    try {
      const data = await readFile(resolved);
      const ext = path.extname(resolved);
      const body =
        path.basename(resolved) === "sw.js" && data.includes(SW_VERSION_PLACEHOLDER)
          ? Buffer.from(
              data
                .toString("utf8")
                .replaceAll(SW_VERSION_PLACEHOLDER, await computeStaticVersion(base)),
            )
          : data;
      const cacheControl = isNoCacheStaticAsset(rel, resolved) ? "no-cache" : "public, max-age=300";
      res.writeHead(200, {
        "content-type": MIME[ext] ?? "application/octet-stream",
        "cache-control": cacheControl,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...CORS_HEADERS,
      });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS });
      res.end("not found");
    }
  }

  private async getHostView(hostId: string): Promise<Host | null> {
    const persisted = await this.persistent.getHost(hostId);
    if (persisted?.revokedAt) return null;
    const online = await this.state.isHostOnline(hostId);
    const snap = await this.state.getHostSnapshot(hostId);
    if (snap) {
      return { ...snap, status: online ? "online" : "offline" };
    }
    if (!persisted) return null;
    const sessions = await this.persistent.listSessions(hostId);
    const host = persistedHostToHost(persisted, sessions);
    return { ...host, status: online ? "online" : "offline" };
  }

  private async listHostViews(hostIds: string[]): Promise<Host[]> {
    const views = await Promise.all(hostIds.map((id) => this.getHostView(id)));
    return views.filter((h): h is Host => Boolean(h));
  }

  private async filterActiveHostIds(hostIds: string[]): Promise<string[]> {
    const active: string[] = [];
    for (const hostId of hostIds) {
      const persisted = await this.persistent.getHost(hostId);
      if (persisted?.revokedAt) continue;
      active.push(hostId);
    }
    return active;
  }

  private async notifyHostRevokedClients(hostId: string, message: string): Promise<void> {
    for (const conn of [...this.clientConns.values()]) {
      if (!conn.token.hostIds.includes(hostId)) continue;
      this.sendError(conn.ws, { code: "host_revoked", message, details: { hostId } });
      const remaining = await this.filterActiveHostIds(conn.token.hostIds);
      if (remaining.length === 0) {
        this.clientConns.delete(conn.ws);
        try {
          conn.ws.close(4003, "host revoked");
        } catch {
          // ignore close failures
        }
      }
    }
  }

  private async forceCloseHostConn(hostId: string, message: string, closeReason: string): Promise<void> {
    const conn = this.hostConns.get(hostId);
    this.hostConns.delete(hostId);
    this.rejectPendingForHost(hostId);
    await this.state.clearHostOnline(hostId).catch(() => {});
    const snap = await this.state.getHostSnapshot(hostId);
    if (snap) {
      const now = this.now();
      await this.state.setHostSnapshot({ ...snap, status: "offline", revokedAt: now });
      await this.persistent
        .updateHostStatus(hostId, "offline", snap.lastSeenAt ?? now, snap.clockSkewMs)
        .catch(() => {});
      await this.broadcastHostStatus(hostId, "offline", snap.lastSeenAt ?? now, snap.clockSkewMs);
    }
    await this.notifyHostRevokedClients(hostId, message);
    await this.publishRelay({ kind: "host_revoked", origin: this.gatewayId, hostId, message });
    if (conn) {
      this.sendError(conn.ws, { code: "host_revoked", message });
      try {
        conn.ws.close(4003, closeReason);
      } catch {
        // ignore close failures
      }
    }
  }

  private async revokeHost(hostId: string): Promise<void> {
    const host = await this.persistent.getHost(hostId);
    if (!host) throw new HttpError(404, "host_offline", `主机不存在: ${hostId}`);
    const now = this.now();
    if (!host.revokedAt) {
      await this.persistent.saveHost({ ...host, revokedAt: now, status: "offline", updatedAt: now });
    }
    await this.forceCloseHostConn(hostId, "主机已被吊销", "host revoked");
    await this.audit({
      ts: now,
      actor: "admin",
      actorType: "system",
      hostId,
      action: "host_revoke",
      outcome: "ok",
    });
  }

  private async handleHostRevoked(conn: HostConn): Promise<boolean> {
    const persisted = await this.persistent.getHost(conn.hostId);
    if (!persisted?.revokedAt) return false;
    await this.audit({
      ts: this.now(),
      actor: conn.hostId,
      actorType: "host",
      hostId: conn.hostId,
      action: "host_connect",
      outcome: "revoked",
    });
    await this.forceCloseHostConn(conn.hostId, "主机已被吊销", "host revoked");
    return true;
  }

  private limitApprovals(values: Approval[]): Approval[] {
    const approvalValues = values
      .filter((a) => !(a.status === "pending" && a.expiresAt <= this.now()))
      .sort((a, b) => a.createdAt - b.createdAt);
    const pendingApprovals = approvalValues.filter((a) => a.status === "pending");
    const resolvedApprovals = approvalValues.filter((a) => a.status !== "pending");
    const approvalLimit = 200;
    const cappedResolved = resolvedApprovals.slice(-Math.max(0, approvalLimit - pendingApprovals.length));
    return [...pendingApprovals, ...cappedResolved]
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, approvalLimit);
  }

  private async buildBootstrap(
    info: ClientTokenInfo,
    opts?: { hostId?: string; focusSessionId?: string; focusApprovalId?: string },
  ): Promise<BootstrapSnapshot | null> {
    const hosts: Host[] = [];
    const lastSeq: Record<string, number> = {};
    const activeHostIds = await this.filterActiveHostIds(info.hostIds);
    for (const hostId of activeHostIds) {
      const view = await this.getHostView(hostId);
      if (!view) continue;
      const sessions: Session[] = [];
      for (const s of view.sessions) {
        const snapS = await this.state.getSessionSnapshot(s.sessionId);
        const base = snapS && snapS.updatedAt >= s.updatedAt ? snapS : s;
        const ring = await this.state.getEventsAfter(base.sessionId, 0);
        const seq = Math.max(base.lastSeq, ring.lastSeq);
        const session = { ...base, lastSeq: seq };
        sessions.push(session);
        lastSeq[session.sessionId] = seq;
      }
      hosts.push({ ...view, sessions });
    }
    if (!hosts.length) return null;
    const primary =
      (opts?.hostId && hosts.find((h) => h.hostId === opts.hostId)) || hosts[0];

    const localSessions: HostLocalSessions[] = [];
    for (const host of hosts) {
      const report = await this.state.getHostLocalSessions(host.hostId);
      if (report) localSessions.push({ ...report, hostId: host.hostId });
    }

    const approvals = new Map<string, Approval>();
    const persistedApprovals = await this.persistent.listApprovals(activeHostIds);
    for (const a of persistedApprovals) approvals.set(a.approvalId, a);
    for (const hostId of activeHostIds) {
      for (const a of await this.state.getHostApprovals(hostId)) {
        approvals.set(a.approvalId, a);
      }
    }

    const limitedApprovals = this.limitApprovals([...approvals.values()]);

    const allowRules = new Map<string, AllowRule>();
    for (const r of await this.persistent.listAllowRules(activeHostIds)) allowRules.set(r.ruleId, r);
    for (const hostId of activeHostIds) {
      for (const r of await this.state.getHostAllowRules(hostId)) allowRules.set(r.ruleId, r);
    }

    return BootstrapSnapshotSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      serverTs: this.now(),
      host: primary,
      hosts,
      approvals: limitedApprovals,
      allowRules: [...allowRules.values()].sort((a, b) => a.createdAt - b.createdAt),
      localSessions,
      lastSeq,
      push: "none",
      focusSessionId: opts?.focusSessionId,
      focusApprovalId: opts?.focusApprovalId,
    });
  }

  private async resyncForToken(info: ClientTokenInfo, req: ResyncRequest): Promise<ResyncResponse> {
    const activeHostIds = await this.filterActiveHostIds(info.hostIds);
    let targetHostIds: string[];
    if (req.hostId === "*") {
      targetHostIds = activeHostIds;
    } else {
      if (!info.hostIds.includes(req.hostId)) {
        throw new HttpError(403, "invalid_command", "无权访问该主机");
      }
      if (!activeHostIds.includes(req.hostId)) {
        throw new HttpError(403, "host_revoked", "主机已被吊销");
      }
      targetHostIds = [req.hostId];
    }
    if (targetHostIds.length === 0) {
      return {
        mode: "delta",
        events: [],
        allowRules: [],
        lastSeq: {},
        omittedCount: 0,
        serverTs: this.now(),
      };
    }
    const sessions: Session[] = [];
    const lastSeq: Record<string, number> = {};
    const approvals = new Map<string, Approval>();
    const allowRules = new Map<string, AllowRule>();
    let events: Event[] = [];
    let needSnapshot = false;
    let omittedCount = 0;

    for (const hostId of targetHostIds) {
      const view = await this.getHostView(hostId);
      if (!view) continue;
      for (const s of view.sessions) {
        const snapS = await this.state.getSessionSnapshot(s.sessionId);
        const base = snapS && snapS.updatedAt >= s.updatedAt ? snapS : s;
        const after = req.afterSeq[base.sessionId] ?? 0;
        const ring = await this.state.getEventsAfter(base.sessionId, after);
        const seq = Math.max(base.lastSeq, ring.lastSeq);
        const session = { ...base, lastSeq: seq };
        sessions.push(session);
        lastSeq[session.sessionId] = seq;
        if (after > seq) {
          needSnapshot = true;
        } else if (seq > after && (ring.earliestSeq === null || ring.earliestSeq > after + 1)) {
          needSnapshot = true;
          omittedCount += Math.max(0, seq - after - ring.events.length);
        } else {
          events.push(...ring.events);
        }
      }
      for (const a of await this.state.getHostApprovals(hostId)) {
        approvals.set(a.approvalId, a);
      }
      for (const r of await this.state.getHostAllowRules(hostId)) {
        allowRules.set(r.ruleId, r);
      }
    }
    const persistedApprovals = await this.persistent.listApprovals(targetHostIds);
    for (const a of persistedApprovals) {
      if (!approvals.has(a.approvalId)) approvals.set(a.approvalId, a);
    }
    const persistedRules = await this.persistent.listAllowRules(targetHostIds);
    for (const r of persistedRules) {
      if (!allowRules.has(r.ruleId)) allowRules.set(r.ruleId, r);
    }
    const ruleList = [...allowRules.values()].sort((a, b) => a.createdAt - b.createdAt);

    if (needSnapshot) {
      return {
        mode: "needSnapshot",
        events: [],
        sessions,
        approvals: this.limitApprovals([...approvals.values()]),
        allowRules: ruleList,
        lastSeq,
        omittedCount,
        serverTs: this.now(),
      };
    }
    const dedup = new Map<string, Event>();
    for (const e of events) dedup.set(`${e.sessionId}:${e.seq}`, e);
    const sorted = [...dedup.values()].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return {
      mode: "delta",
      events: sorted,
      allowRules: ruleList,
      lastSeq,
      omittedCount: 0,
      serverTs: this.now(),
    };
  }

  private sendRaw(ws: WebSocket, message: ProtocolMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(encodeMessage(message));
    } catch {
      // closed sockets are cleaned up by close handlers
    }
  }

  private sendError(ws: WebSocket, payload: ErrorInfo, refId?: string): void {
    const msg = makeMessage("error", payload);
    if (refId) {
      msg.payload.details = {
        ...(typeof msg.payload.details === "object" && msg.payload.details !== null ? msg.payload.details : {}),
        refId,
      };
    }
    this.sendRaw(ws, msg);
  }

  private sendAck(
    ws: WebSocket,
    opts: { refId?: string; ok: boolean; command?: CommandAck; error?: ErrorInfo; result?: unknown },
  ): void {
    this.sendRaw(
      ws,
      makeMessage("ack", {
        ...(opts.refId ? { refId: opts.refId } : {}),
        ok: opts.ok,
        ...(opts.command ? { command: opts.command } : {}),
        ...(opts.error ? { error: opts.error } : {}),
        ...(opts.result !== undefined ? { result: opts.result } : {}),
      }),
    );
  }

  private handleConnection(ws: WebSocket): void {
    const helloTimer = setTimeout(() => {
      const entry = this.connections.get(ws);
      if (entry && entry.role === "pending") ws.close(4001, "hello timeout");
    }, this.config.helloTimeoutMs);
    helloTimer.unref?.();
    this.connections.set(ws, { role: "pending", helloTimer, lastSeen: this.now() });

    ws.on("message", (data: RawData) => {
      const entry = this.connections.get(ws);
      if (entry) entry.lastSeen = this.now();
      void this.handleWsMessage(ws, data).catch((err) => {
        this.sendError(ws, {
          code: "internal_error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
    });

    ws.on("close", () => {
      const entry = this.connections.get(ws);
      if (entry?.role === "pending") clearTimeout(entry.helloTimer);
      this.connections.delete(ws);
      const hostConn = this.hostConns.get(entry?.role === "host" ? entry.conn.hostId : "");
      if (entry?.role === "host" && hostConn && hostConn.ws === ws) {
        this.hostConns.delete(entry.conn.hostId);
        this.rejectPendingForHost(entry.conn.hostId);
        void this.markHostOffline(entry.conn.hostId).catch(() => {});
      }
      if (entry?.role === "client") {
        this.clientConns.delete(ws);
      }
    });

    ws.on("error", () => {
      this.connections.delete(ws);
    });
  }

  private async handleWsMessage(ws: WebSocket, data: RawData): Promise<void> {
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
        this.sendError(ws, protocolMismatchError(PROTOCOL_VERSION));
      } else {
        this.sendError(ws, { code: "invalid_command", message: "消息不符合协议 v1" });
      }
      return;
    }
    const message = parsed.data;
    const entry = this.connections.get(ws);
    if (!entry) return;

    if (entry.role === "pending") {
      if (message.type !== "hello") {
        this.sendError(ws, { code: "auth_expired", message: "请先发送 hello" });
        return;
      }
      clearTimeout(entry.helloTimer);
      if (message.payload.role === "host") {
        await this.handleHostHello(ws, message);
      } else {
        await this.handleClientHello(ws, message);
      }
      return;
    }

    if (entry.role === "host") {
      entry.conn.lastSeen = this.now();
      await this.state.touchHostOnline(entry.conn.hostId, this.config.hostOnlineTtlMs).catch(() => {});
      await this.handleHostMessage(entry.conn, message);
      return;
    }

    entry.conn.lastSeen = this.now();
    await this.handleClientMessage(entry.conn, message);
  }

  private async handleHostHello(ws: WebSocket, message: Extract<ProtocolMessage, { type: "hello" }>): Promise<void> {
    const payload = message.payload;
    if (!payload.token) {
      this.sendError(ws, { code: "auth_expired", message: "Host 缺少凭证" });
      ws.close(4003, "auth required");
      return;
    }
    const tokenHash = hashToken(payload.token);
    const host = await this.persistent.findHostByTokenHash(tokenHash);
    if (!host || (payload.hostId && payload.hostId !== host.hostId)) {
      this.sendError(ws, { code: "auth_expired", message: "Host 凭证无效" });
      ws.close(4003, "invalid host token");
      return;
    }
    if (host.revokedAt) {
      this.sendError(ws, { code: "host_revoked", message: "主机已被吊销" });
      await this.audit({
        ts: this.now(),
        actor: host.hostId,
        actorType: "host",
        hostId: host.hostId,
        action: "host_connect",
        outcome: "revoked",
      });
      ws.close(4003, "host revoked");
      return;
    }
    const existing = this.hostConns.get(host.hostId);
    if (existing && existing.ws !== ws) {
      try {
        existing.ws.close(4004, "replaced");
      } catch {
        // ignore
      }
    }
    const now = this.now();
    const skew = Math.abs(message.ts - now) > 60_000 ? message.ts - now : undefined;
    const conn: HostConn = {
      ws,
      hostId: host.hostId,
      connectionId: `conn_${randomBytes(4).toString("hex")}`,
      lastSeen: now,
      authed: true,
    };
    const prev = this.connections.get(ws);
    if (prev?.role === "pending") clearTimeout(prev.helloTimer);
    this.connections.set(ws, { role: "host", conn, lastSeen: now });
    this.hostConns.set(host.hostId, conn);
    await this.state.setHostOnline(host.hostId, this.config.hostOnlineTtlMs);
    await this.state.touchConn(`host:${host.hostId}`, 30_000).catch(() => {});
    await this.persistent.updateHostStatus(host.hostId, "online", now, skew ?? null).catch(() => {});

    const snap = await this.state.getHostSnapshot(host.hostId);
    if (snap) {
      if (snap.status !== "online") {
        const nextSnap: Host = { ...snap, status: "online", lastSeenAt: now, clockSkewMs: skew };
        await this.state.setHostSnapshot(nextSnap);
        await this.broadcastHostStatus(host.hostId, "online", now, skew);
      } else {
        await this.state.setHostSnapshot({ ...snap, lastSeenAt: now, clockSkewMs: skew });
      }
    } else {
      const sessions = await this.persistent.listSessions(host.hostId);
      const hostView = persistedHostToHost(host, sessions);
      const nextSnap: Host = { ...hostView, status: "online", lastSeenAt: now, clockSkewMs: skew };
      await this.state.setHostSnapshot(nextSnap);
      await this.broadcastHostStatus(host.hostId, "online", now, skew);
    }
    await this.audit({
      ts: now,
      actor: host.hostId,
      actorType: "host",
      hostId: host.hostId,
      action: "host_connect",
      outcome: "ok",
    });
    const replay: Record<string, number> = {};
    if (payload.lastSeq) {
      for (const [sessionId, hostSeq] of Object.entries(payload.lastSeq)) {
        if (typeof hostSeq !== "number" || hostSeq <= 0) continue;
        const ring = await this.state.getEventsAfter(sessionId, 0);
        if (hostSeq > ring.lastSeq) replay[sessionId] = ring.lastSeq;
      }
    }
    const hasReplay = Object.keys(replay).length > 0;
    this.sendRaw(
      ws,
      makeMessage("hello.ok", {
        protocolVersion: PROTOCOL_VERSION,
        hostId: host.hostId,
        connectionId: conn.connectionId,
        heartbeatIntervalMs: this.config.heartbeatIntervalMs,
        heartbeatJitterMs: HEARTBEAT_JITTER_MS,
        push: "none",
        resume: !hasReplay,
        ...(hasReplay ? { replay } : {}),
      }),
    );
  }

  private async handleClientHello(ws: WebSocket, message: Extract<ProtocolMessage, { type: "hello" }>): Promise<void> {
    const payload = message.payload;
    const auth = await this.authenticateClientToken(payload.token);
    if (!auth.ok) {
      if (auth.reason === "revoked") {
        this.sendError(ws, {
          code: "auth_expired",
          message: "此设备已被移除，配对凭据已失效，请重新配对",
          details: { reason: "device_revoked", ...(auth.device ? { deviceId: auth.device.deviceId } : {}) },
        });
        ws.close(4003, "device revoked");
        return;
      }
      this.sendError(ws, { code: "auth_expired", message: "客户端令牌无效或已过期" });
      ws.close(4003, "invalid client token");
      return;
    }
    const now = this.now();
    let device = auth.device;
    let info = auth.info;
    if (device) {
      const refreshed: PersistedDevice = {
        ...device,
        lastSeenAt: now,
        expiresAt: now + this.config.clientTokenTtlMs,
        updatedAt: now,
      };
      await this.persistent.saveDevice(refreshed).catch(() => {});
      device = refreshed;
      info = this.deviceToTokenInfo(refreshed);
    }
    const conn: ClientConn = {
      ws,
      connectionId: `conn_${randomBytes(4).toString("hex")}`,
      clientId: info.clientId,
      deviceId: device?.deviceId ?? null,
      tokenHash: auth.tokenHash,
      token: info,
      lastSeen: now,
      ...(device ? { lastDeviceTouch: now } : {}),
      authed: true,
    };
    const prev = this.connections.get(ws);
    if (prev?.role === "pending") clearTimeout(prev.helloTimer);
    this.connections.set(ws, { role: "client", conn, lastSeen: now });
    this.clientConns.set(ws, conn);
    await this.state.touchConn(info.clientId, 30_000).catch(() => {});
    const snapshot = await this.buildBootstrap(info);
    this.sendRaw(
      ws,
      makeMessage("hello.ok", {
        protocolVersion: PROTOCOL_VERSION,
        connectionId: conn.connectionId,
        heartbeatIntervalMs: this.config.heartbeatIntervalMs,
        heartbeatJitterMs: HEARTBEAT_JITTER_MS,
        push: "none",
        ...(snapshot ? { snapshot } : {}),
        ...(device ? { device: this.deviceView(device, true) } : {}),
      }),
    );
  }

  private async handleHostMessage(conn: HostConn, message: ProtocolMessage): Promise<void> {
    if (await this.handleHostRevoked(conn)) return;
    switch (message.type) {
      case "snapshot": {
        const parsed = SnapshotPayloadSchema.safeParse(message.payload);
        if (!parsed.success) {
          this.sendError(conn.ws, { code: "invalid_command", message: "snapshot 格式无效" });
          return;
        }
        if (parsed.data.host.hostId !== conn.hostId) {
          this.sendError(conn.ws, { code: "invalid_command", message: "snapshot hostId 不匹配" });
          return;
        }
        await this.applyHostSnapshot(
          conn.hostId,
          parsed.data.host,
          parsed.data.approvals ?? [],
          parsed.data.allowRules ?? [],
          parsed.data.localSessions,
        );
        return;
      }
      case "event": {
        const events = message.payload.events;
        const now = this.now();
        const accepted: Event[] = [];
        const gaps: Array<{ sessionId: string; expectedSeq: number; gotSeq: number; lastSeq: number }> = [];
        let deduped = 0;
        let invalid = 0;
        for (const rawEvent of events) {
          const parsed = EventSchema.safeParse(rawEvent);
          if (!parsed.success) {
            invalid += 1;
            continue;
          }
          const event = { ...parsed.data, receivedAt: now } as Event;
          const status = await this.state.appendEvent(
            event.sessionId,
            event,
            this.config.eventRingTtlMs,
            this.config.eventRingMax,
          );
          if (status === "appended") {
            accepted.push(event);
          } else if (status === "duplicate") {
            deduped += 1;
          } else {
            if (!gaps.some((g) => g.sessionId === event.sessionId)) {
              const ring = await this.state.getEventsAfter(event.sessionId, 0);
              gaps.push({
                sessionId: event.sessionId,
                expectedSeq: ring.lastSeq + 1,
                gotSeq: event.seq,
                lastSeq: ring.lastSeq,
              });
            }
          }
        }
        if (accepted.length > 0) {
          const outMsg = makeMessage("event", { events: accepted });
          await this.broadcastToHostClients(conn.hostId, outMsg);
          await this.publishRelay({ kind: "event", origin: this.gatewayId, hostId: conn.hostId, events: accepted });
        }
        if (gaps.length > 0) {
          this.sendAck(conn.ws, {
            refId: message.id,
            ok: false,
            result: {
              accepted: accepted.length,
              deduped,
              ...(invalid > 0 ? { invalid } : {}),
              gaps,
            },
            error: {
              code: "seq_gap",
              message: "事件序号不连续，需要按 lastSeq 重放",
              details: { gaps },
            },
          });
          return;
        }
        this.sendAck(conn.ws, {
          refId: message.id,
          ok: true,
          result: {
            accepted: accepted.length,
            deduped,
            ...(invalid > 0 ? { invalid } : {}),
          },
        });
        return;
      }
      case "ack": {
        if (message.payload.command) {
          await this.routeCommandAck(message.payload.ok, message.payload.command, message.payload.error);
        }
        return;
      }
      case "ping": {
        this.sendRaw(conn.ws, makeMessage("pong", { ts: this.now(), echoTs: message.payload.ts }));
        return;
      }
      case "pong": {
        return;
      }
      case "error": {
        return;
      }
      default: {
        this.sendError(conn.ws, { code: "invalid_command", message: `host 不应发送 ${message.type}` });
      }
    }
  }

  private async applyHostSnapshot(
    hostId: string,
    host: Host,
    approvals: Approval[],
    allowRules: AllowRule[] = [],
    localSessions?: LocalSessionsReport,
  ): Promise<void> {
    const now = this.now();
    const prevSnap = await this.state.getHostSnapshot(hostId);
    const prevApprovals = await this.state.getHostApprovals(hostId);
    const persistedApprovals = await this.persistent.listApprovals([hostId]);
    const knownApprovals = new Map<string, Approval>();
    for (const a of [...persistedApprovals, ...prevApprovals]) knownApprovals.set(a.approvalId, a);
    const incomingIds = new Set(approvals.map((a) => a.approvalId));
    const superseded: Approval[] = [];
    for (const prev of knownApprovals.values()) {
      if (prev.status === "pending" && !incomingIds.has(prev.approvalId)) {
        superseded.push({
          ...prev,
          status: "superseded",
          revision: prev.revision + 1,
          decidedOn: "superseded",
          decidedBy: "host",
          reason: "主机快照中已不存在该待审批项",
        });
      }
    }
    const nextApprovals = [...approvals, ...superseded];
    const appHost: Host = HostSchema.parse({
      ...host,
      hostId,
      status: "online",
      lastSeenAt: now,
    });
    await this.state.setHostSnapshot(appHost);
    await this.state.setHostOnline(hostId, this.config.hostOnlineTtlMs);
    await this.state.setHostApprovals(hostId, nextApprovals);
    if (localSessions !== undefined) {
      await this.state.setHostLocalSessions(hostId, localSessions);
    } else {
      localSessions = (await this.state.getHostLocalSessions(hostId)) ?? undefined;
    }

    const prevAllowRules = await this.state.getHostAllowRules(hostId);
    const persistedAllowRules = await this.persistent.listAllowRules([hostId]);
    const knownAllowRules = new Map<string, AllowRule>();
    for (const r of [...persistedAllowRules, ...prevAllowRules]) knownAllowRules.set(r.ruleId, r);
    await this.state.setHostAllowRules(hostId, allowRules);
    for (const rule of allowRules) {
      const prev = knownAllowRules.get(rule.ruleId);
      if (
        !prev ||
        prev.revokedAt !== rule.revokedAt ||
        prev.expiresAt !== rule.expiresAt ||
        prev.tool !== rule.tool ||
        prev.commandPattern !== rule.commandPattern
      ) {
        await this.persistent.saveAllowRule(rule, hostId);
      }
    }

    const persistedHost = await this.persistent.getHost(hostId);
    if (persistedHost) {
      const metadataChanged =
        persistedHost.name !== appHost.name ||
        persistedHost.os !== appHost.os ||
        persistedHost.arch !== appHost.arch ||
        persistedHost.agentVersion !== appHost.agentVersion ||
        persistedHost.channel !== appHost.channel ||
        JSON.stringify(persistedHost.tags) !== JSON.stringify(appHost.tags);
      if (metadataChanged) {
        await this.persistent.saveHost(hostToPersisted(appHost, persistedHost.tokenHash, persistedHost));
      }
    }

    const prevSessions = new Map((prevSnap?.sessions ?? []).map((s) => [s.sessionId, s]));
    for (const session of appHost.sessions) {
      await this.state.setSessionSnapshot(session, this.config.sessionSnapshotTtlMs);
      const prev = prevSessions.get(session.sessionId);
      if (
        !prev ||
        prev.status !== session.status ||
        (prev.archivedAt ?? null) !== (session.archivedAt ?? null)
      ) {
        await this.persistent.saveSession(session);
      }
    }

    const prevApprovalMap = new Map(knownApprovals);
    for (const approval of nextApprovals) {
      const prev = prevApprovalMap.get(approval.approvalId);
      if (!prev || prev.status !== approval.status || prev.revision !== approval.revision) {
        await this.persistent.saveApproval(approval, hostId);
      }
    }

    const outMsg = makeMessage("snapshot", {
      host: appHost,
      approvals: nextApprovals,
      allowRules,
      ...(localSessions ? { localSessions } : {}),
    });
    await this.broadcastToHostClients(hostId, outMsg);
    await this.publishRelay({
      kind: "snapshot",
      origin: this.gatewayId,
      hostId,
      host: appHost,
      approvals: nextApprovals,
      allowRules,
      ...(localSessions ? { localSessions } : {}),
    });

    if (!prevSnap || prevSnap.status !== "online") {
      await this.broadcastHostStatus(hostId, "online", now);
    }
  }

  private async handleClientMessage(conn: ClientConn, message: ProtocolMessage): Promise<void> {
    if (!(await this.ensureClientConnValid(conn))) return;
    switch (message.type) {
      case "command": {
        await this.forwardClientCommand(conn, message.payload, message.id);
        return;
      }
      case "ping": {
        await this.state.touchConn(conn.clientId, 30_000).catch(() => {});
        this.sendRaw(conn.ws, makeMessage("pong", { ts: this.now(), echoTs: message.payload.ts }));
        return;
      }
      case "pong": {
        await this.state.touchConn(conn.clientId, 30_000).catch(() => {});
        return;
      }
      case "error": {
        return;
      }
      default: {
        this.sendError(conn.ws, { code: "invalid_command", message: `client 不应发送 ${message.type}` });
      }
    }
  }

  private rejectCommandAck(cmd: { cmdId: string; idempotencyKey: string }, error: ErrorInfo): CommandAck {
    return {
      cmdId: cmd.cmdId,
      idempotencyKey: cmd.idempotencyKey,
      status: "rejected",
      error,
    };
  }

  private async forwardClientCommand(
    conn: ClientConn,
    commandInput: Command,
    clientEnvelopeId: string,
  ): Promise<void> {
    const commandParsed = CommandSchema.safeParse(commandInput);
    if (!commandParsed.success) {
      this.sendAck(conn.ws, {
        refId: clientEnvelopeId,
        ok: false,
        error: { code: "invalid_command", message: "命令格式不合法", details: commandParsed.error.issues },
      });
      return;
    }
    const command = commandParsed.data;
    const cmdRef = { cmdId: command.cmdId, idempotencyKey: command.idempotencyKey };
    if (!conn.token.hostIds.includes(command.hostId)) {
      const ack = this.rejectCommandAck(cmdRef, {
        code: "auth_expired",
        message: "当前会话无权访问该主机",
      });
      this.sendAck(conn.ws, { refId: clientEnvelopeId, ok: false, command: ack, error: ack.error });
      return;
    }
    const commandHost = await this.persistent.getHost(command.hostId);
    if (commandHost?.revokedAt) {
      const ack = this.rejectCommandAck(cmdRef, {
        code: "host_revoked",
        message: "主机已被吊销",
      });
      this.sendAck(conn.ws, { refId: clientEnvelopeId, ok: false, command: ack, error: ack.error });
      return;
    }
    const rate = await this.state.incrRateLimit(
      `cmd:${conn.clientId}`,
      this.config.commandRateWindowMs,
    );
    if (rate > this.config.commandRateMax) {
      const ack = this.rejectCommandAck(cmdRef, {
        code: "rate_limited",
        message: "命令发送过于频繁，请稍后再试",
      });
      await this.audit({
        ts: this.now(),
        actor: conn.clientId,
        actorType: "client",
        hostId: command.hostId,
        sessionId: command.sessionId,
        action: command.action,
        outcome: "rate_limited",
        detail: { cmdId: command.cmdId },
      });
      this.sendAck(conn.ws, { refId: clientEnvelopeId, ok: false, command: ack, error: ack.error });
      return;
    }
    if (this.pendingCommands.has(command.cmdId)) {
      const ack = this.rejectCommandAck(cmdRef, {
        code: "duplicate_command",
        message: "同一 cmdId 命令正在处理中",
      });
      this.sendAck(conn.ws, { refId: clientEnvelopeId, ok: false, command: ack, error: ack.error });
      return;
    }

    const hostWs = this.hostConns.get(command.hostId)?.ws;
    const hostOnline = await this.state.isHostOnline(command.hostId);
    if (!hostWs && !hostOnline) {
      const ack = this.rejectCommandAck(cmdRef, {
        code: "host_offline",
        message: `主机离线: ${command.hostId}`,
      });
      await this.audit({
        ts: this.now(),
        actor: conn.clientId,
        actorType: "client",
        hostId: command.hostId,
        sessionId: command.sessionId,
        action: command.action,
        outcome: "host_offline",
        detail: { cmdId: command.cmdId },
      });
      this.sendAck(conn.ws, { refId: clientEnvelopeId, ok: false, command: ack, error: ack.error });
      return;
    }
    if (!hostWs && !this.config.relayEnabled) {
      const ack = this.rejectCommandAck(cmdRef, {
        code: "host_offline",
        message: "主机不在当前网关实例且未启用跨实例中继",
      });
      this.sendAck(conn.ws, { refId: clientEnvelopeId, ok: false, command: ack, error: ack.error });
      return;
    }

    const timer = setTimeout(() => {
      const pending = this.pendingCommands.get(command.cmdId);
      if (!pending) return;
      this.pendingCommands.delete(command.cmdId);
      const ack = this.rejectCommandAck(
        { cmdId: pending.cmdId, idempotencyKey: pending.idempotencyKey },
        { code: "host_offline", message: "主机响应超时" },
      );
      this.sendAck(pending.clientWs, {
        refId: pending.refId,
        ok: false,
        command: ack,
        error: ack.error,
      });
      void this.audit({
        ts: this.now(),
        actor: pending.clientId,
        actorType: "client",
        hostId: pending.hostId,
        sessionId: pending.sessionId,
        action: pending.action,
        outcome: "timeout",
        detail: { cmdId: pending.cmdId },
      });
    }, 15_000);
    timer.unref?.();
    const pending: PendingCommand = {
      clientWs: conn.ws,
      refId: clientEnvelopeId,
      clientId: conn.clientId,
      hostId: command.hostId,
      cmdId: command.cmdId,
      idempotencyKey: command.idempotencyKey,
      action: command.action,
      sessionId: command.sessionId,
      timer,
    };
    this.pendingCommands.set(command.cmdId, pending);
    await this.audit({
      ts: this.now(),
      actor: conn.clientId,
      actorType: "client",
      hostId: command.hostId,
      sessionId: command.sessionId,
      action: command.action,
      outcome: "forwarded",
      detail: { cmdId: command.cmdId, idempotencyKey: command.idempotencyKey },
    });

    if (hostWs && hostWs.readyState === WebSocket.OPEN) {
      this.sendRaw(hostWs, makeMessage("command", command));
    } else {
      await this.publishRelay({
        kind: "command",
        origin: this.gatewayId,
        hostId: command.hostId,
        command,
      });
    }
  }

  private async routeCommandAck(ok: boolean, command: CommandAck, error?: ErrorInfo): Promise<void> {
    const pending = this.pendingCommands.get(command.cmdId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(command.cmdId);
      this.sendAck(pending.clientWs, {
        refId: pending.refId,
        ok,
        command,
        ...(error ? { error } : {}),
      });
      await this.audit({
        ts: this.now(),
        actor: pending.clientId,
        actorType: "client",
        hostId: pending.hostId,
        sessionId: pending.sessionId,
        action: pending.action,
        outcome: command.status,
        detail: { cmdId: command.cmdId, errorCode: command.error?.code },
      });
      return;
    }
    if (this.config.relayEnabled) {
      await this.publishRelay({
        kind: "command_ack",
        origin: this.gatewayId,
        ok,
        command,
        error,
      });
    }
  }

  private rejectPendingForHost(hostId: string): void {
    for (const [cmdId, pending] of [...this.pendingCommands.entries()]) {
      if (pending.hostId !== hostId) continue;
      clearTimeout(pending.timer);
      this.pendingCommands.delete(cmdId);
      const ack = this.rejectCommandAck(
        { cmdId: pending.cmdId, idempotencyKey: pending.idempotencyKey },
        { code: "host_offline", message: `主机连接已断开: ${hostId}` },
      );
      this.sendAck(pending.clientWs, {
        refId: pending.refId,
        ok: false,
        command: ack,
        error: ack.error,
      });
      void this.audit({
        ts: this.now(),
        actor: pending.clientId,
        actorType: "client",
        hostId: pending.hostId,
        sessionId: pending.sessionId,
        action: pending.action,
        outcome: "host_disconnected",
        detail: { cmdId: pending.cmdId },
      });
    }
  }

  private async broadcastToHostClients(hostId: string, message: ProtocolMessage): Promise<void> {
    const wire = encodeMessage(message);
    for (const conn of [...this.clientConns.values()]) {
      if (!conn.token.hostIds.includes(hostId)) continue;
      if (conn.ws.readyState !== WebSocket.OPEN) continue;
      if (!(await this.ensureClientConnValid(conn))) continue;
      try {
        conn.ws.send(wire);
      } catch {
        // ignore send failures
      }
    }
  }

  private async broadcastHostStatus(
    hostId: string,
    status: Host["status"],
    lastSeenAt: number,
    clockSkewMs?: number | null,
  ): Promise<void> {
    const seq = (this.hostStatusSeq.get(hostId) ?? 0) + 1;
    this.hostStatusSeq.set(hostId, seq);
    const now = this.now();
    const event: Event = {
      seq,
      sessionId: `host:${hostId}`,
      type: "host.status",
      ts: now,
      receivedAt: now,
      payload: {
        hostId,
        status,
        lastSeenAt,
        ...(clockSkewMs !== null && clockSkewMs !== undefined ? { clockSkewMs } : {}),
      },
    } as Event;
    const msg = makeMessage("event", { events: [event] });
    await this.broadcastToHostClients(hostId, msg);
    await this.publishRelay({
      kind: "host_status",
      origin: this.gatewayId,
      hostId,
      event,
    });
  }

  private async publishRelay(message: Record<string, unknown>): Promise<void> {
    if (!this.config.relayEnabled) return;
    try {
      await this.state.publish(this.config.relayChannel, message);
    } catch {
      // relay failures shouldn't break local processing; multi-instance routing will degrade
    }
  }

  private async handleRelay(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    if (msg.origin === this.gatewayId) return;
    switch (msg.kind) {
      case "event": {
        const hostId = String(msg.hostId ?? "");
        const events = Array.isArray(msg.events) ? (msg.events as Event[]) : [];
        if (!hostId || !events.length) return;
        await this.broadcastToHostClients(hostId, makeMessage("event", { events }));
        return;
      }
      case "snapshot": {
        const hostId = String(msg.hostId ?? "");
        const host = HostSchema.safeParse(msg.host);
        const approvals = z.array(ApprovalSchema).safeParse(msg.approvals ?? []);
        const allowRules = z.array(AllowRuleSchema).safeParse(msg.allowRules ?? []);
        if (!hostId || !host.success || !approvals.success || !allowRules.success) return;
        let localSessions: LocalSessionsReport | undefined;
        if (msg.localSessions !== undefined && msg.localSessions !== null) {
          const parsedLocal = LocalSessionsReportSchema.safeParse(msg.localSessions);
          if (!parsedLocal.success) return;
          localSessions = parsedLocal.data;
        }
        await this.broadcastToHostClients(
          hostId,
          makeMessage("snapshot", {
            host: host.data,
            approvals: approvals.data,
            allowRules: allowRules.data,
            ...(localSessions ? { localSessions } : {}),
          }),
        );
        return;
      }
      case "host_status": {
        const hostId = String(msg.hostId ?? "");
        const ev = EventSchema.safeParse(msg.event);
        if (!hostId || !ev.success) return;
        await this.broadcastToHostClients(hostId, makeMessage("event", { events: [ev.data] }));
        return;
      }
      case "command": {
        const hostId = String(msg.hostId ?? "");
        const command = CommandSchema.safeParse(msg.command);
        if (!hostId || !command.success) return;
        const hostWs = this.hostConns.get(hostId)?.ws;
        if (hostWs && hostWs.readyState === WebSocket.OPEN) {
          this.sendRaw(hostWs, makeMessage("command", command.data));
        }
        return;
      }
      case "command_ack": {
        const command = CommandAckSchema.safeParse(msg.command);
        const error = ErrorInfoSchema.safeParse(msg.error);
        if (!command.success) return;
        const pending = this.pendingCommands.get(command.data.cmdId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingCommands.delete(command.data.cmdId);
        this.sendAck(pending.clientWs, {
          refId: pending.refId,
          ok: msg.ok === true,
          command: command.data,
          ...(error.success ? { error: error.data } : {}),
        });
        await this.audit({
          ts: this.now(),
          actor: pending.clientId,
          actorType: "client",
          hostId: pending.hostId,
          sessionId: pending.sessionId,
          action: pending.action,
          outcome: command.data.status,
          detail: { cmdId: command.data.cmdId, errorCode: command.data.error?.code },
        });
        return;
      }
      case "host_revoked": {
        const hostId = typeof msg.hostId === "string" ? msg.hostId : "";
        if (!hostId) return;
        const message = typeof msg.message === "string" && msg.message ? msg.message : "主机已被吊销";
        await this.notifyHostRevokedClients(hostId, message);
        return;
      }
      case "device_revoked": {
        const deviceId = typeof msg.deviceId === "string" ? msg.deviceId : "";
        if (!deviceId) return;
        const message =
          typeof msg.message === "string" && msg.message
            ? msg.message
            : "此设备已被移除，配对凭据已失效，请重新配对";
        this.closeClientConnsForDevice(deviceId, message, "device revoked", {
          reason: "device_revoked",
          deviceId,
        });
        return;
      }
      default:
        return;
    }
  }

  private async heartbeatTick(): Promise<void> {
    const now = this.now();
    for (const [ws, entry] of [...this.connections.entries()]) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (entry.role === "client") {
        if (!(await this.ensureClientConnValid(entry.conn))) continue;
      }
      if (entry.role === "host" && (await this.handleHostRevoked(entry.conn))) continue;
      if (entry.role !== "pending" && now - entry.lastSeen > this.config.heartbeatIntervalMs * 3) {
        ws.terminate();
        continue;
      }
      this.sendRaw(ws, makeMessage("ping", { ts: now }));
    }
  }

  private async markHostOffline(hostId: string, snapOverride?: Host): Promise<void> {
    if (this.hostConns.has(hostId)) return;
    await this.state.clearHostOnline(hostId).catch(() => {});
    const snap = snapOverride ?? (await this.state.getHostSnapshot(hostId));
    if (!snap || snap.status === "offline") return;
    const now = this.now();
    const offlineSnap: Host = { ...snap, status: "offline" };
    await this.state.setHostSnapshot(offlineSnap);
    await this.persistent
      .updateHostStatus(hostId, "offline", snap.lastSeenAt ?? now, snap.clockSkewMs)
      .catch(() => {});
    await this.broadcastHostStatus(hostId, "offline", snap.lastSeenAt ?? now, snap.clockSkewMs);
    await this.audit({
      ts: now,
      actor: hostId,
      actorType: "host",
      hostId,
      action: "host_offline",
      outcome: "ok",
    });
  }

  private async sweepOffline(): Promise<void> {
    const snapshots = await this.state.listHostSnapshots();
    for (const snap of snapshots) {
      if (snap.status === "offline") continue;
      if (this.hostConns.has(snap.hostId)) continue;
      if (await this.state.isHostOnline(snap.hostId)) continue;
      await this.markHostOffline(snap.hostId, snap);
    }
  }

  private async flushActiveSessions(): Promise<void> {
    const snapshots = await this.state.listHostSnapshots();
    for (const host of snapshots) {
      for (const session of host.sessions) {
        if (["starting", "running", "waiting_approval", "waiting_input"].includes(session.status)) {
          await this.persistent.saveSession(session).catch(() => {});
        }
      }
    }
  }
}

export { SESSION_SEQ_RETENTION, HEARTBEAT_INTERVAL_MS };
