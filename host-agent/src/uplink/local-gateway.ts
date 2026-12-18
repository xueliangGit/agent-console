import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_JITTER_MS,
  PROTOCOL_VERSION,
  ResyncRequestSchema,
  encodeMessage,
  makeMessage,
  protocolMismatchError,
  safeParseMessage,
  type ProtocolMessage,
  type Session,
} from "@agent-console/protocol";
import type { HostCore } from "../core.js";
import { collectLocalSessions } from "../local-sessions/collect.js";
import { scanLocalSessions } from "../local-sessions/scanner.js";
import type {
  LocalExternalSessionOverlay,
  LocalSessionScanOptions,
  LocalSessionScanResult,
} from "../local-sessions/types.js";

export interface LocalGatewayOptions {
  core: HostCore;
  host?: string;
  port: number;
  staticDir?: string;
  sdkBundlePath?: string;
  localToken?: string;
  allowedOrigins?: string[];
  heartbeatIntervalMs?: number;
  heartbeatJitterMs?: number;
  homeDir?: string;
  localSessionsScanner?: (options: LocalSessionScanOptions) => Promise<LocalSessionScanResult>;
  externalSessionOverlay?: () => LocalExternalSessionOverlay[];
  includeLocalSessionsInBootstrap?: boolean;
  remoteDevices?: {
    listDevices: () => Promise<unknown[]>;
    revokeDevice: (deviceId: string) => Promise<{ ok: boolean; deviceId?: string; revokedAt?: number }>;
  };
}

export interface LocalGatewayAddress {
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  token: string;
}

interface ClientState {
  connectionId: string;
  ready: boolean;
  lastSeen: number;
  helloReceived: boolean;
}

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

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export class LocalGateway {
  private server: Server;
  private wss: WebSocketServer;
  private clients = new Map<WebSocket, ClientState>();
  private unsubscribe?: () => void;
  private heartbeatTimer?: NodeJS.Timeout;
  private helloTimeoutMs = 5000;
  readonly localToken: string;

  constructor(private readonly options: LocalGatewayOptions) {
    this.localToken =
      options.localToken && options.localToken.trim()
        ? options.localToken.trim()
        : randomBytes(24).toString("base64url");
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws") {
        socket.destroy();
        return;
      }
      if (!this.isTrustedHost(req)) {
        this.rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      if (!this.isTrustedOrigin(req)) {
        this.rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      if (!this.isValidToken(this.tokenFromRequest(req, url))) {
        this.rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.handleConnection(ws));
    });
  }

  private collectSessions(options: {
    clis?: string[];
    refresh?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<LocalSessionScanResult> {
    return collectLocalSessions({
      homeDir: this.options.homeDir,
      clis: options.clis,
      refresh: options.refresh ?? false,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.offset !== undefined ? { offset: options.offset } : {}),
      overlays: this.options.externalSessionOverlay?.() ?? [],
      scanner: this.options.localSessionsScanner ?? scanLocalSessions,
    });
  }

  private rejectUpgrade(socket: import("node:stream").Duplex, status: number, text: string): void {
    try {
      socket.write(
        `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`,
      );
    } catch {
      // ignore write failures
    }
    socket.destroy();
  }

  private hostnameFromHostHeader(req: IncomingMessage): string | null {
    const raw = req.headers.host;
    if (!raw) return null;
    try {
      const parsed = new URL(`http://${raw}`);
      return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    } catch {
      return null;
    }
  }

  private configuredAllowedHosts(): Set<string> {
    const out = new Set<string>();
    for (const origin of this.options.allowedOrigins ?? []) {
      try {
        out.add(new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, ""));
      } catch {
        // ignore invalid configured origin
      }
    }
    const bound = this.options.host ?? "127.0.0.1";
    const normalizedBound = bound.toLowerCase().replace(/^\[|\]$/g, "");
    if (normalizedBound !== "0.0.0.0" && normalizedBound !== "::") {
      out.add(normalizedBound);
    }
    return out;
  }

  private isTrustedHost(req: IncomingMessage): boolean {
    const hostname = this.hostnameFromHostHeader(req);
    if (!hostname) return false;
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
      return true;
    }
    return this.configuredAllowedHosts().has(hostname);
  }

  private isTrustedOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return false;
    }
    const rawHost = req.headers.host?.toLowerCase();
    if (rawHost && originUrl.host.toLowerCase() === rawHost) return true;
    const normalized = `${originUrl.protocol}//${originUrl.host}`.toLowerCase();
    return (this.options.allowedOrigins ?? []).some((o) => {
      try {
        const u = new URL(o);
        return `${u.protocol}//${u.host}`.toLowerCase() === normalized;
      } catch {
        return false;
      }
    });
  }

  private tokenFromRequest(req: IncomingMessage, url?: URL): string | null {
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
      const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (match) return match[1].trim();
    }
    const headerToken = req.headers["x-agent-console-token"];
    if (typeof headerToken === "string" && headerToken.trim()) return headerToken.trim();
    const queryToken = url?.searchParams.get("token");
    if (queryToken && queryToken.trim()) return queryToken.trim();
    return null;
  }

  private isValidToken(candidate: string | null): boolean {
    if (!candidate) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.localToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (!origin) return;
    if (!this.isTrustedOrigin(req)) return;
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader(
      "access-control-allow-headers",
      "content-type, authorization, x-agent-console-token",
    );
  }

  private injectLocalToken(html: string): string {
    const meta = `<meta name="agent-console-local-token" content="${escapeHtmlAttribute(this.localToken)}" />`;
    if (html.includes('name="agent-console-local-token"')) return html;
    if (/<head[^>]*>/i.test(html)) {
      return html.replace(/<head[^>]*>/i, (head) => `${head}\n  ${meta}`);
    }
    return `${meta}\n${html}`;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!this.isTrustedHost(req)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden host" }));
      return;
    }
    if (req.headers.origin && !this.isTrustedOrigin(req)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden origin" }));
      return;
    }
    this.applyCorsHeaders(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          hostId: this.options.core.hostId,
          protocolVersion: PROTOCOL_VERSION,
          host: this.options.core.store.hostInfo(),
          adapters: this.options.core.registry.list().map((a) => ({
            id: a.id,
            displayName: a.displayName,
            capabilities: a.capabilities,
            fallback: this.options.core.registry.isFallback(a.id),
          })),
        }),
      );
      return;
    }
    if (
      url.pathname === "/api/probes" ||
      url.pathname === "/api/local-sessions" ||
      url.pathname === "/api/bootstrap" ||
      url.pathname === "/api/resync" ||
      url.pathname === "/api/devices" ||
      url.pathname.startsWith("/api/devices/")
    ) {
      if (!this.isValidToken(this.tokenFromRequest(req, url))) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }
    if (req.method === "GET" && url.pathname === "/api/probes") {
      const list = await Promise.all(
        this.options.core.registry.list().map(async (a) => ({
          id: a.id,
          displayName: a.displayName,
          capabilities: a.capabilities,
          probe: await a.probe(),
          discovered: await a.discover().catch(() => []),
        })),
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ adapters: list }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/local-sessions") {
      const cliParam = url.searchParams.get("cli") ?? undefined;
      const clis = cliParam
        ? cliParam
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean)
        : undefined;
      const refreshParam = (url.searchParams.get("refresh") ?? "").toLowerCase();
      const refresh = refreshParam === "1" || refreshParam === "true" || refreshParam === "yes";
      const parseInteger = (raw: string | null): number | undefined => {
        if (!raw || !/^-?\d+$/.test(raw.trim())) return undefined;
        const n = Number(raw);
        return Number.isFinite(n) ? Math.floor(n) : undefined;
      };
      const limit = parseInteger(url.searchParams.get("limit"));
      const offset = parseInteger(url.searchParams.get("offset"));
      const result = await this.collectSessions({
        clis,
        refresh,
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      const snapshot = this.options.core.store.bootstrapSnapshot({
        focusSessionId: url.searchParams.get("focusSessionId") ?? undefined,
        focusApprovalId: url.searchParams.get("focusApprovalId") ?? undefined,
      });
      let localSessions: LocalSessionScanResult | null = null;
      const includeBootstrapLocalSessions =
        this.options.includeLocalSessionsInBootstrap ??
        Boolean(
          this.options.homeDir ||
            this.options.localSessionsScanner ||
            this.options.externalSessionOverlay,
        );
      if (includeBootstrapLocalSessions) {
        try {
          localSessions = await this.collectSessions({ limit: 300 });
        } catch {
          localSessions = null;
        }
      }
      const body = {
        ...snapshot,
        ...(localSessions
          ? {
              localSessions: [
                {
                  ...localSessions,
                  hostId: snapshot.host.hostId,
                },
              ],
            }
          : {}),
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/resync") {
      const body = await this.readBody(req);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid json" }));
        return;
      }
      const parsed = ResyncRequestSchema.safeParse(parsedJson);
      if (!parsed.success) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid resync request", issues: parsed.error.issues }));
        return;
      }
      const result = this.options.core.store.resync(parsed.data);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/devices") {
      if (!this.options.remoteDevices) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "未配置云网关连接，无法获取已连接设备" }));
        return;
      }
      try {
        const devices = await this.options.remoteDevices.listDevices();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ devices }));
      } catch (err) {
        const status =
          err && typeof err === "object" && typeof (err as { status?: unknown }).status === "number"
            ? ((err as { status: number }).status >= 400 && (err as { status: number }).status < 600
                ? (err as { status: number }).status
                : 502)
            : 502;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/api/devices/")) {
      if (!this.options.remoteDevices) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "未配置云网关连接，无法移除设备" }));
        return;
      }
      let deviceId: string;
      try {
        deviceId = decodeURIComponent(url.pathname.slice("/api/devices/".length));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "deviceId 无效" }));
        return;
      }
      if (!deviceId.trim()) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "缺少 deviceId" }));
        return;
      }
      try {
        const result = await this.options.remoteDevices.revokeDevice(deviceId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (err) {
        const status =
          err && typeof err === "object" && typeof (err as { status?: unknown }).status === "number"
            ? ((err as { status: number }).status >= 400 && (err as { status: number }).status < 600
                ? (err as { status: number }).status
                : 502)
            : 502;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/sdk/core-sdk.js") {
      if (!this.options.sdkBundlePath) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("core-sdk bundle not configured");
        return;
      }
      try {
        const data = await readFile(this.options.sdkBundlePath);
        res.writeHead(200, {
          "content-type": MIME[".js"],
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
        });
        res.end(data);
        return;
      } catch {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("core-sdk bundle not built; run pnpm build");
        return;
      }
    }
    if (req.method === "GET" && this.options.staticDir) {
      const base = path.resolve(this.options.staticDir);
      const rel = url.pathname === "/" ? "/index.html" : url.pathname;
      let resolved = path.resolve(base, `.${rel}`);
      if (resolved !== base && !resolved.startsWith(base + path.sep)) {
        res.writeHead(403).end("forbidden");
        return;
      }
      try {
        const data = await readFile(resolved);
        const ext = path.extname(resolved);
        let body: Buffer | string = data;
        if (ext === ".html") {
          body = this.injectLocalToken(data.toString("utf8"));
        } else if (path.basename(resolved) === "sw.js" && data.includes(SW_VERSION_PLACEHOLDER)) {
          body = data
            .toString("utf8")
            .replaceAll(SW_VERSION_PLACEHOLDER, await computeStaticVersion(base));
        }
        res.writeHead(200, {
          "content-type": MIME[ext] ?? "application/octet-stream",
          "cache-control": isNoCacheStaticAsset(rel, resolved) ? "no-cache" : "public, max-age=300",
          "x-content-type-options": "nosniff",
        });
        res.end(body);
        return;
      } catch {
        if (!path.extname(rel)) {
          try {
            const fallback = await readFile(path.join(base, "index.html"));
            res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-cache" });
            res.end(this.injectLocalToken(fallback.toString("utf8")));
            return;
          } catch {
            // fall through
          }
        }
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 1024 * 1024) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private sendRaw(ws: WebSocket, message: ProtocolMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(encodeMessage(message));
  }

  private sendError(ws: WebSocket, payload: Parameters<typeof makeMessage<"error">>[1], refId?: string): void {
    const msg = makeMessage("error", payload);
    if (refId) msg.payload.details = { refId, ...(typeof msg.payload.details === "object" ? msg.payload.details : {}) };
    this.sendRaw(ws, msg);
  }

  private handleConnection(ws: WebSocket): void {
    const state: ClientState = {
      connectionId: `conn_${Math.random().toString(36).slice(2, 10)}`,
      ready: false,
      lastSeen: Date.now(),
      helloReceived: false,
    };
    this.clients.set(ws, state);
    const helloTimer = setTimeout(() => {
      if (!state.helloReceived) ws.close(4001, "hello timeout");
    }, this.helloTimeoutMs);
    helloTimer.unref?.();

    ws.on("message", (data) => {
      state.lastSeen = Date.now();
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
      if (!state.helloReceived && message.type !== "hello") {
        this.sendError(ws, { code: "auth_expired", message: "请先发送 hello" });
        return;
      }
      void this.handleMessage(ws, state, message).catch((err) => {
        this.sendError(ws, {
          code: "internal_error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      this.clients.delete(ws);
    });
    ws.on("error", () => {
      this.clients.delete(ws);
    });
  }

  private async handleMessage(
    ws: WebSocket,
    state: ClientState,
    message: ProtocolMessage,
  ): Promise<void> {
    switch (message.type) {
      case "hello": {
        if (message.payload.role !== "client") {
          this.sendError(ws, { code: "invalid_command", message: "本地调试网关仅接受 client 角色" });
          ws.close(4002, "role not supported");
          return;
        }
        state.helloReceived = true;
        state.ready = true;
        const snapshot = this.options.core.store.bootstrapSnapshot();
        this.sendRaw(
          ws,
          makeMessage("hello.ok", {
            protocolVersion: PROTOCOL_VERSION,
            hostId: this.options.core.hostId,
            connectionId: state.connectionId,
            heartbeatIntervalMs: this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
            heartbeatJitterMs: this.options.heartbeatJitterMs ?? HEARTBEAT_JITTER_MS,
            push: "none",
            snapshot,
          }),
        );
        return;
      }
      case "ping": {
        this.sendRaw(ws, makeMessage("pong", { ts: Date.now(), echoTs: message.payload.ts }));
        return;
      }
      case "pong": {
        state.lastSeen = Date.now();
        return;
      }
      case "command": {
        const cmd = message.payload;
        const ack = await this.options.core.handleCommand(cmd);
        this.sendRaw(
          ws,
          makeMessage("ack", {
            refId: message.id,
            ok: ack.status !== "rejected",
            command: ack,
            ...(ack.error ? { error: ack.error } : {}),
          }),
        );
        return;
      }
      case "event":
      case "hello.ok":
      case "ack":
      case "snapshot":
      case "error": {
        this.sendError(ws, { code: "invalid_command", message: `client 不应发送 ${message.type}` });
        return;
      }
    }
  }

  private broadcast(message: ProtocolMessage): void {
    const wire = encodeMessage(message);
    for (const [ws, state] of this.clients) {
      if (state.ready && ws.readyState === WebSocket.OPEN) ws.send(wire);
    }
  }

  private broadcastSessionUpdate(session: Session): void {
    this.broadcast(
      makeMessage("ack", {
        refId: "session.update",
        ok: true,
        result: { kind: "session.update", session },
      }),
    );
  }

  async start(): Promise<LocalGatewayAddress> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port, this.options.host ?? "127.0.0.1", () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === "string") throw new Error("gateway listen failed");
    const host = this.options.host ?? "127.0.0.1";
    const port = addr.port;

    this.unsubscribe = this.options.core.store.subscribe((session, event) => {
      if (event) {
        this.broadcast(makeMessage("event", { events: [event] }));
      } else {
        this.broadcastSessionUpdate(session);
      }
    });

    const interval = this.options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [ws, state] of this.clients) {
        if (!state.ready) continue;
        if (now - state.lastSeen > interval * 3) {
          ws.terminate();
          continue;
        }
        this.sendRaw(ws, makeMessage("ping", { ts: now }));
      }
    }, interval);
    this.heartbeatTimer.unref?.();

    return {
      host,
      port,
      url: `http://${host}:${port}`,
      wsUrl: `ws://${host}:${port}/ws`,
      token: this.localToken,
    };
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.unsubscribe?.();
    for (const ws of this.clients.keys()) ws.close(1001, "shutdown");
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
