import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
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

export interface LocalGatewayOptions {
  core: HostCore;
  host?: string;
  port: number;
  staticDir?: string;
  sdkBundlePath?: string;
  heartbeatIntervalMs?: number;
  heartbeatJitterMs?: number;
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

export class LocalGateway {
  private server: Server;
  private wss: WebSocketServer;
  private clients = new Map<WebSocket, ClientState>();
  private unsubscribe?: () => void;
  private heartbeatTimer?: NodeJS.Timeout;
  private helloTimeoutMs = 5000;

  constructor(private readonly options: LocalGatewayOptions) {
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
      this.wss.handleUpgrade(req, socket, head, (ws) => this.handleConnection(ws));
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type, authorization");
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
    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      const snapshot = this.options.core.store.bootstrapSnapshot({
        focusSessionId: url.searchParams.get("focusSessionId") ?? undefined,
        focusApprovalId: url.searchParams.get("focusApprovalId") ?? undefined,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(snapshot));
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
        res.writeHead(200, {
          "content-type": MIME[ext] ?? "application/octet-stream",
          "cache-control": rel === "/index.html" || rel === "/sw.js" ? "no-cache" : "public, max-age=300",
          "x-content-type-options": "nosniff",
        });
        res.end(data);
        return;
      } catch {
        if (!path.extname(rel)) {
          try {
            const fallback = await readFile(path.join(base, "index.html"));
            res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-cache" });
            res.end(fallback);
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

  async start(): Promise<{ host: string; port: number; url: string; wsUrl: string }> {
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

    return { host, port, url: `http://${host}:${port}`, wsUrl: `ws://${host}:${port}/ws` };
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
