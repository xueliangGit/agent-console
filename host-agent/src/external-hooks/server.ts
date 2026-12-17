import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { CapabilitiesSchema, type Approval, type Session } from "@agent-console/protocol";
import { buildHookOutput } from "../adapters/hook-format.js";
import type { HostCore } from "../core.js";
import type {
  LocalExternalSessionOverlay,
  LocalSessionApprovalInfo,
} from "../local-sessions/types.js";

const EXTERNAL_SOURCE = "external-terminal";
const EXTERNAL_AGENT = "claude";
const DISCOVERY_FILE = "external-hooks.json";
const TOKEN_FILE = "external-hooks-token";
const MAX_BODY_BYTES = 1024 * 1024;
const OVERLAY_RECENT_MS = 15 * 60 * 1000;

export interface ExternalHookServerOptions {
  core: HostCore;
  dataDir: string;
  port?: number;
  log?: (message: string) => void;
  now?: () => number;
}

export interface ExternalHookAddress {
  host: string;
  port: number;
  url: string;
  discoveryPath: string;
  tokenPath: string;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

export function redactSensitiveText(text: string): string {
  let out = String(text ?? "");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1***");
  out = out.replace(
    /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
    "***",
  );
  out = out.replace(
    /((?:[A-Z0-9_]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API[_-]?KEY|AUTHORIZATION|CREDENTIAL)[A-Z0-9_]*)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1***",
  );
  out = out.replace(
    /(--?(?:token|password|passwd|secret|api[-_]?key)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,
    "$1***",
  );
  out = out.replace(/([?&](?:token|access_token|api_key|apikey|key|secret)=)[^&\s]+/gi, "$1***");
  return out;
}

export function summarizeToolInput(tool: string, input: Record<string, unknown>): string {
  if (typeof input.command === "string" && input.command.trim()) return input.command;
  if (typeof input.file_path === "string" && input.file_path.trim()) {
    const description =
      typeof input.description === "string" && input.description.trim()
        ? ` — ${input.description.trim()}`
        : "";
    return `${input.file_path}${description}`;
  }
  if (typeof input.path === "string" && input.path.trim()) return input.path;
  if (typeof input.url === "string" && input.url.trim()) return input.url;
  if (typeof input.pattern === "string" && input.pattern.trim()) {
    return `${tool}: ${input.pattern}`;
  }
  try {
    return JSON.stringify(input);
  } catch {
    return tool;
  }
}

function approvalInfo(approval: Approval): LocalSessionApprovalInfo {
  return {
    approvalId: approval.approvalId,
    sessionId: approval.sessionId,
    tool: approval.tool,
    command: approval.command,
    risk: approval.risk,
    status: approval.status,
    revision: approval.revision,
    expiresAt: approval.expiresAt,
    createdAt: approval.createdAt,
    ...(approval.reason !== undefined ? { reason: approval.reason } : {}),
    ...(approval.decidedOn !== undefined ? { decidedOn: approval.decidedOn } : {}),
  };
}

function isExternalSession(session: Session | undefined): session is Session {
  return Boolean(session && (session.extra as Record<string, unknown> | undefined)?.source === EXTERNAL_SOURCE);
}

function tokenMatches(candidate: string | null, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function parsePid(raw: unknown): number | undefined {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

export class ExternalHookServer {
  private readonly core: HostCore;
  private readonly dataDir: string;
  private readonly portOption: number;
  private readonly log: ((message: string) => void) | undefined;
  private readonly now: () => number;
  private server: Server | null = null;
  private readonly token = randomBytes(24).toString("base64url");
  readonly discoveryPath: string;
  readonly tokenPath: string;
  private address: ExternalHookAddress | null = null;
  private readonly byExact = new Map<string, string>();
  private readonly byLoose = new Map<string, string>();

  constructor(options: ExternalHookServerOptions) {
    this.core = options.core;
    this.dataDir = options.dataDir;
    this.portOption = options.port ?? 0;
    this.log = options.log;
    this.now = options.now ?? Date.now;
    this.discoveryPath = path.join(this.dataDir, DISCOVERY_FILE);
    this.tokenPath = path.join(this.dataDir, TOKEN_FILE);
    for (const session of this.core.store.listSessions()) {
      if (!isExternalSession(session)) continue;
      const extra = session.extra as Record<string, unknown>;
      const externalSessionId = typeof extra.externalSessionId === "string" ? extra.externalSessionId : undefined;
      const cwd = typeof extra.cwd === "string" ? extra.cwd : undefined;
      const pid = parsePid(extra.pid);
      if (!externalSessionId && !cwd) continue;
      this.rememberIdentity(externalSessionId, cwd, pid, session.sessionId);
    }
  }

  private rememberIdentity(
    externalSessionId: string | undefined,
    cwd: string | undefined,
    pid: number | undefined,
    hostSessionId: string,
  ): void {
    const sid = externalSessionId ?? "";
    const dir = cwd ?? "";
    this.byLoose.set(`${sid}\u0000${dir}`, hostSessionId);
    this.byExact.set(`${sid}\u0000${dir}\u0000${pid ?? ""}`, hostSessionId);
  }

  private lookupHostSessionId(
    externalSessionId: string | undefined,
    cwd: string | undefined,
    pid: number | undefined,
  ): string | undefined {
    const sid = externalSessionId ?? "";
    const dir = cwd ?? "";
    return (
      this.byExact.get(`${sid}\u0000${dir}\u0000${pid ?? ""}`) ??
      this.byLoose.get(`${sid}\u0000${dir}`)
    );
  }

  async start(): Promise<ExternalHookAddress> {
    if (this.address) return this.address;
    const server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        if (!res.writableEnded) res.end("{}");
        this.log?.(
          `[external-hooks] request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.portOption, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("external hook server listen failed");
    }
    this.server = server;
    this.address = {
      host: "127.0.0.1",
      port: addr.port,
      url: `http://127.0.0.1:${addr.port}/hook`,
      discoveryPath: this.discoveryPath,
      tokenPath: this.tokenPath,
    };
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(this.tokenPath, this.token, { mode: 0o600 });
    try {
      chmodSync(this.tokenPath, 0o600);
    } catch {
      // best effort permission tightening
    }
    const discovery = {
      version: 1,
      protocol: "agent-console-external-hooks-v1",
      url: this.address.url,
      tokenFile: TOKEN_FILE,
      tokenPath: this.tokenPath,
      pid: process.pid,
      startedAt: this.now(),
      supportedEvents: ["PermissionRequest", "PreToolUse"],
    };
    const tmpPath = `${this.discoveryPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(discovery, null, 2), { mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // best effort permission tightening
    }
    renameSync(tmpPath, this.discoveryPath);
    try {
      chmodSync(this.discoveryPath, 0o600);
    } catch {
      // best effort permission tightening
    }
    return this.address;
  }

  async stop(): Promise<void> {
    for (const approval of this.core.store.listPendingApprovals()) {
      const session = this.core.store.getSession(approval.sessionId);
      if (isExternalSession(session)) this.core.approvals.expireApproval(approval.approvalId);
    }
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
    this.address = null;
    try {
      if (existsSync(this.discoveryPath)) {
        const parsed = JSON.parse(readFileSync(this.discoveryPath, "utf8")) as { pid?: number };
        if (parsed.pid === process.pid) unlinkSync(this.discoveryPath);
      }
    } catch {
      // best effort cleanup
    }
    try {
      if (existsSync(this.tokenPath) && readFileSync(this.tokenPath, "utf8") === this.token) {
        unlinkSync(this.tokenPath);
      }
    } catch {
      // best effort cleanup
    }
  }

  private getTokenFromRequest(req: IncomingMessage): string | null {
    const header = req.headers["x-agent-console-hook-token"];
    if (typeof header === "string" && header.trim()) return header.trim();
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
      const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (match) return match[1].trim();
    }
    return null;
  }

  private readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "POST" || (url.pathname !== "/hook" && url.pathname !== "/v1/hook")) {
      res.writeHead(404, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (req.headers.origin) {
      res.writeHead(403, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (!tokenMatches(this.getTokenFromRequest(req), this.token)) {
      res.writeHead(401, { "content-type": "application/json" }).end("{}");
      return;
    }
    let body: string;
    try {
      body = await this.readBody(req);
    } catch {
      res.writeHead(413, { "content-type": "application/json" }).end("{}");
      return;
    }
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(body || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
      payload = parsed as Record<string, unknown>;
    } catch {
      res.writeHead(400, { "content-type": "application/json" }).end("{}");
      return;
    }
    const eventName = typeof payload.hook_event_name === "string" ? payload.hook_event_name : "";
    if (eventName !== "PermissionRequest" && eventName !== "PreToolUse") {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }

    const sessionIdRaw = typeof payload.session_id === "string" ? payload.session_id.trim() : undefined;
    const cwdRaw =
      typeof payload.cwd === "string" && payload.cwd.trim()
        ? payload.cwd.trim()
        : typeof payload.working_directory === "string" && payload.working_directory.trim()
          ? payload.working_directory.trim()
          : undefined;
    const pid = parsePid(payload.pid ?? payload.process_id);
    if (!sessionIdRaw && !cwdRaw && !pid) {
      res.writeHead(400, { "content-type": "application/json" }).end("{}");
      return;
    }

    const session = this.ensureExternalSession({
      externalSessionId: sessionIdRaw,
      cwd: cwdRaw,
      pid,
    });

    if (eventName === "PreToolUse") {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }

    const tool = typeof payload.tool_name === "string" && payload.tool_name.trim()
      ? payload.tool_name.trim()
      : "unknown";
    const input =
      payload.tool_input && typeof payload.tool_input === "object" && !Array.isArray(payload.tool_input)
        ? (payload.tool_input as Record<string, unknown>)
        : {};
    const rawSummary = summarizeToolInput(tool, input);
    const risk = this.core.approvals.assessRisk(tool, rawSummary);
    const command = truncate(redactSensitiveText(rawSummary), 500);

    let approvalId: string | undefined;
    let responded = false;
    let cancelled = false;
    res.on("close", () => {
      if (responded) return;
      cancelled = true;
      if (approvalId) this.core.approvals.expireApproval(approvalId);
    });

    const sendJson = (status: number, data: unknown) => {
      if (responded || res.writableEnded) return;
      responded = true;
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };
    const sendEmpty = (status: number) => {
      if (responded || res.writableEnded) return;
      responded = true;
      res.writeHead(status).end();
    };

    try {
      const outcome = await this.core.approvals.requestApprovalDetailed(
        session.sessionId,
        { tool, command, risk },
        {
          onCreated: (approval) => {
            approvalId = approval.approvalId;
            if (cancelled) this.core.approvals.expireApproval(approval.approvalId);
          },
        },
      );
      if (cancelled) return;
      if (outcome.decision === "expired") {
        sendEmpty(204);
        return;
      }
      if (outcome.decision === "reject") {
        const reason = outcome.approval.reason || "rejected on host";
        sendJson(200, buildHookOutput("PermissionRequest", "reject", reason));
        return;
      }
      sendJson(200, buildHookOutput("PermissionRequest", "approve"));
    } catch (err) {
      this.log?.(
        `[external-hooks] approval failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      sendJson(500, {});
    }
  }

  private ensureExternalSession(info: {
    externalSessionId?: string;
    cwd?: string;
    pid?: number;
  }): Session {
    const existingId = this.lookupHostSessionId(info.externalSessionId, info.cwd, info.pid);
    let session = existingId ? this.core.store.getSession(existingId) : undefined;
    if (session && !isExternalSession(session)) session = undefined;
    if (session && (session.status === "done" || session.status === "failed")) {
      session = undefined;
    }
    if (session) {
      this.reconcilePendingApprovals(session);
      const extra = { ...(session.extra as Record<string, unknown>) };
      if (
        (info.cwd && extra.cwd !== info.cwd) ||
        (info.pid !== undefined && extra.pid !== info.pid) ||
        (info.externalSessionId && extra.externalSessionId !== info.externalSessionId)
      ) {
        const patchExtra: Record<string, unknown> = {
          ...extra,
          ...(info.cwd ? { cwd: info.cwd } : {}),
          ...(info.pid !== undefined ? { pid: info.pid } : {}),
          ...(info.externalSessionId ? { externalSessionId: info.externalSessionId } : {}),
        };
        session = this.core.store.applyMeta(session.sessionId, { extra: patchExtra }) ?? session;
      }
      if (info.externalSessionId || info.cwd) {
        this.rememberIdentity(info.externalSessionId, info.cwd, info.pid, session.sessionId);
      }
      return this.core.store.getSession(session.sessionId) ?? session;
    }

    const sid = info.externalSessionId ?? "";
    const dir = info.cwd ?? "";
    const loose = `${sid}\u0000${dir}`;
    const deterministicId = `s_ext_${createHash("sha256").update(loose).digest("hex").slice(0, 12)}`;
    let hostSessionId = deterministicId;
    if (this.core.store.getSession(hostSessionId)) {
      hostSessionId = `${deterministicId}_${randomBytes(3).toString("hex")}`;
    }
    const projectPath = info.cwd || "external";
    const projectId = `ext_${createHash("sha256").update(projectPath).digest("hex").slice(0, 12)}`;
    const baseName = info.cwd ? path.basename(info.cwd) : "";
    const title = truncate(
      redactSensitiveText(`外部终端 · ${baseName || "会话"}`),
      80,
    );
    const capabilities = CapabilitiesSchema.parse({
      attachExisting: false,
      spawn: false,
      fidelity: "structured",
      approval: "native",
      approvalShape: "trinomial",
      diff: false,
      tokenUsage: false,
      modelSwitch: false,
      interrupt: false,
      resume: false,
      subagents: false,
    });
    const created = this.core.store.createSession({
      sessionId: hostSessionId,
      agent: EXTERNAL_AGENT,
      title,
      titleSource: "auto",
      projectPath,
      projectId,
      status: "running",
      step: { kind: "external", label: "外部终端会话" },
      nativeKey: info.externalSessionId ? `${EXTERNAL_AGENT}:${info.externalSessionId}` : undefined,
      capabilities,
      localUser: process.env.USER ?? process.env.LOGNAME,
      extra: {
        source: EXTERNAL_SOURCE,
        ...(info.externalSessionId ? { externalSessionId: info.externalSessionId } : {}),
        ...(info.cwd ? { cwd: info.cwd } : {}),
        ...(info.pid !== undefined ? { pid: info.pid } : {}),
      },
    });
    this.rememberIdentity(info.externalSessionId, info.cwd, info.pid, created.sessionId);
    return created;
  }

  private reconcilePendingApprovals(session: Session): void {
    if (!session.pendingApprovals.length) return;
    for (const approvalId of [...session.pendingApprovals]) {
      const approval = this.core.store.getApproval(approvalId);
      if (approval && approval.status === "pending") continue;
      const current = this.core.store.getSession(session.sessionId);
      if (!current || !current.pendingApprovals.includes(approvalId)) continue;
      try {
        this.core.store.emit(session.sessionId, "approval.resolved", {
          approvalId,
          status:
            approval && approval.status !== "pending"
              ? approval.status
              : "expired",
          revision: approval?.revision ?? 1,
          decidedOn: approval?.decidedOn ?? "expired",
          decidedBy: approval?.decidedBy ?? "host",
          ...(approval?.reason ? { reason: approval.reason } : {}),
        });
      } catch {
        // ignore reconciliation failure
      }
    }
  }

  getOverlays(now = this.now()): LocalExternalSessionOverlay[] {
    const sessions = this.core.store.listSessions().filter(isExternalSession);
    if (sessions.length === 0) return [];
    const approvals = this.core.store.listApprovals();
    const overlays: LocalExternalSessionOverlay[] = [];
    for (const session of sessions) {
      const extra = session.extra as Record<string, unknown>;
      const externalSessionId =
        typeof extra.externalSessionId === "string"
          ? extra.externalSessionId
          : session.nativeKey?.replace(new RegExp(`^${EXTERNAL_AGENT}:`), "") ?? "";
      if (!externalSessionId) continue;
      const own = approvals
        .filter((a) => a.sessionId === session.sessionId)
        .sort((a, b) => a.createdAt - b.createdAt);
      const pending = own.filter((a) => a.status === "pending");
      const last = own[own.length - 1];
      const recent = last && now - last.createdAt <= OVERLAY_RECENT_MS;
      if (pending.length === 0 && !recent) continue;
      overlays.push({
        externalSessionId,
        hostSessionId: session.sessionId,
        cli: session.agent,
        title: session.title,
        projectPath: session.projectPath,
        ...(typeof extra.pid === "number" ? { pid: extra.pid } : {}),
        updatedAt: Math.max(session.updatedAt, last?.createdAt ?? 0, ...pending.map((a) => a.createdAt)),
        pendingApprovals: pending.map(approvalInfo),
        ...(last ? { lastApproval: approvalInfo(last) } : {}),
      });
    }
    return overlays;
  }
}
