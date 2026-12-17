import {
  CommandSchema,
  IDEMPOTENCY_WINDOW,
  autoTitle,
  generateSessionId,
  generateUserMessageId,
  resolveProjectIdentity,
  titleFromFirstMessage,
  type Command,
  type CommandAck,
  type ErrorCode,
  type ErrorInfo,
  type Session,
} from "@agent-console/protocol";
import type { AdapterRegistry } from "../adapters/registry.js";
import {
  AdapterError,
  UnsupportedCapabilityError,
  type AdapterSession,
  type RuntimeServices,
  type SignalSink,
} from "../adapters/types.js";
import type { SessionStore } from "../state/session-store.js";
import type { HostDatabase } from "../storage/db.js";
import { ApprovalManager } from "./approval-manager.js";

export interface RunnerOps {
  createSink(sessionId: string): SignalSink;
  servicesFor(sessionId: string): RuntimeServices;
  resolveProject?: typeof resolveProjectIdentity;
  maxConcurrentSessions?: number;
  db?: HostDatabase;
}

interface RuntimeEntry {
  adapterId: string;
  handle: AdapterSession;
}

function errorInfo(code: ErrorCode, message: string, details?: unknown): ErrorInfo {
  return { code, message, details };
}

function isAck(value: Session | CommandAck): value is CommandAck {
  return (value as CommandAck).idempotencyKey !== undefined;
}

function commandAck(
  cmd: { cmdId: string; idempotencyKey: string },
  status: CommandAck["status"],
  result?: unknown,
  error?: ErrorInfo,
): CommandAck {
  return {
    cmdId: cmd.cmdId,
    idempotencyKey: cmd.idempotencyKey,
    status,
    result,
    error,
  };
}

export class CommandRunner {
  private runtimes = new Map<string, RuntimeEntry>();
  private idempotency = new Map<string, CommandAck>();
  private idempotencyOrder: string[] = [];
  private inFlight = new Map<string, Promise<CommandAck>>();

  constructor(
    private readonly store: SessionStore,
    private readonly registry: AdapterRegistry,
    private readonly approvals: ApprovalManager,
    private readonly hostId: string,
    private readonly ops: RunnerOps,
  ) {
    if (ops.db) {
      try {
        for (const entry of ops.db.loadCommandIdempotency(IDEMPOTENCY_WINDOW)) {
          this.idempotency.set(entry.key, entry.ack);
          this.idempotencyOrder.push(entry.key);
        }
      } catch (err) {
        console.error(
          "[runner] 加载命令幂等缓存失败:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  private remember(key: string, ack: CommandAck): void {
    if (!this.idempotency.has(key)) this.idempotencyOrder.push(key);
    this.idempotency.set(key, ack);
    try {
      this.ops.db?.saveCommandIdempotency(key, ack);
    } catch (err) {
      console.error(
        "[runner] 持久化命令幂等结果失败:",
        err instanceof Error ? err.message : String(err),
      );
    }
    while (this.idempotencyOrder.length > IDEMPOTENCY_WINDOW) {
      const oldest = this.idempotencyOrder.shift();
      if (oldest !== undefined) {
        this.idempotency.delete(oldest);
        try {
          this.ops.db?.deleteCommandIdempotency(oldest);
        } catch {
          // best effort cleanup
        }
      }
    }
  }

  dropHandle(sessionId: string): void {
    this.runtimes.delete(sessionId);
  }

  getHandle(sessionId: string): AdapterSession | undefined {
    return this.runtimes.get(sessionId)?.handle;
  }

  activeSessionCount(): number {
    return this.store
      .listSessions()
      .filter((s) => ["starting", "running", "waiting_approval", "waiting_input"].includes(s.status)).length;
  }

  async handleCommand(input: unknown): Promise<CommandAck> {
    const parsed = CommandSchema.safeParse(input);
    if (!parsed.success) {
      const raw = (input ?? {}) as Record<string, unknown>;
      return commandAck(
        {
          cmdId: typeof raw.cmdId === "string" ? raw.cmdId : "invalid",
          idempotencyKey: typeof raw.idempotencyKey === "string" ? raw.idempotencyKey : "invalid",
        },
        "rejected",
        undefined,
        errorInfo("invalid_command", "命令格式不合法", parsed.error.issues),
      );
    }
    const cmd = parsed.data;

    if (cmd.idempotencyKey) {
      const cached = this.idempotency.get(cmd.idempotencyKey);
      if (cached) {
        return { ...cached, status: "duplicate", cmdId: cmd.cmdId };
      }
      const inflight = this.inFlight.get(cmd.idempotencyKey);
      if (inflight) {
        const ack = await inflight;
        return { ...ack, status: "duplicate", cmdId: cmd.cmdId };
      }
    }

    const pending = (async () => {
      let ack: CommandAck;
      if (cmd.hostId !== this.hostId) {
        ack = commandAck(
          cmd,
          "rejected",
          undefined,
          errorInfo("host_offline", `命令目标主机不匹配: ${cmd.hostId}`),
        );
      } else {
        try {
          ack = await this.execute(cmd);
        } catch (err) {
          if (err instanceof UnsupportedCapabilityError) {
            ack = commandAck(cmd, "rejected", undefined, errorInfo("unsupported_capability", err.message));
          } else if (err instanceof AdapterError) {
            ack = commandAck(
              cmd,
              "rejected",
              undefined,
              errorInfo(err.code as ErrorCode, err.message, err.details),
            );
          } else {
            ack = commandAck(
              cmd,
              "rejected",
              undefined,
              errorInfo("internal_error", err instanceof Error ? err.message : String(err)),
            );
          }
        }
      }
      this.remember(cmd.idempotencyKey, ack);
      return ack;
    })();

    if (cmd.idempotencyKey) this.inFlight.set(cmd.idempotencyKey, pending);
    try {
      return await pending;
    } finally {
      if (cmd.idempotencyKey && this.inFlight.get(cmd.idempotencyKey) === pending) {
        this.inFlight.delete(cmd.idempotencyKey);
      }
    }
  }

  private requireSession(cmd: Command, sessionId: string | null): Session | CommandAck {
    if (!sessionId) {
      return commandAck(cmd, "rejected", undefined, errorInfo("session_not_found", "缺少 sessionId"));
    }
    const session = this.store.getSession(sessionId);
    if (!session) {
      return commandAck(cmd, "rejected", undefined, errorInfo("session_not_found", `会话不存在: ${sessionId}`));
    }
    return session;
  }

  private async execute(cmd: Command): Promise<CommandAck> {
    switch (cmd.action) {
      case "new_session":
        return this.handleNewSession(cmd);
      case "send_message":
        return this.handleSendMessage(cmd);
      case "approve":
      case "reject":
      case "always_allow": {
        const res = this.approvals.decide(cmd);
        if (!res.ok) return commandAck(cmd, "rejected", undefined, res.error);
        return commandAck(cmd, "accepted", { approval: res.approval });
      }
      case "stop":
        return this.handleStop(cmd);
      case "resume":
        return this.handleResume(cmd);
      case "revoke_allow": {
        const res = this.approvals.revokeRule(cmd.args.ruleId);
        if (!res.ok) return commandAck(cmd, "rejected", undefined, res.error);
        return commandAck(cmd, "accepted", { ruleId: cmd.args.ruleId });
      }
    }
  }

  private async handleNewSession(cmd: Extract<Command, { action: "new_session" }>): Promise<CommandAck> {
    const adapter = this.registry.get(cmd.args.agent);
    if (!adapter) {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("invalid_command", `未知 Agent 适配器: ${cmd.args.agent}`, {
          available: this.registry.list().map((a) => a.id),
        }),
      );
    }
    if (!adapter.capabilities.spawn) {
      return commandAck(cmd, "rejected", undefined, errorInfo("unsupported_capability", `${adapter.id} 不支持新建会话`));
    }
    const max = this.ops.maxConcurrentSessions ?? 5;
    if (this.activeSessionCount() >= max) {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("rate_limited", `并发会话已达上限 ${max}，请先停止或等待结束`),
      );
    }

    const identity = await (this.ops.resolveProject ?? resolveProjectIdentity)(cmd.args.projectPath);
    const conflict = this.store
      .listSessions()
      .find(
        (s) =>
          s.agent === adapter.id &&
          s.projectId === identity.projectId &&
          ["starting", "running", "waiting_approval", "waiting_input"].includes(s.status),
      );
    if (conflict) {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("invalid_command", "同项目同 Agent 已有运行中的会话；请先等待完成或显式停止", {
          sessionId: conflict.sessionId,
        }),
      );
    }

    const sessionId = generateSessionId();
    const title = cmd.args.title ?? autoTitle(identity.normalizedPath);
    const session = this.store.createSession({
      sessionId,
      agent: adapter.id,
      title,
      titleSource: cmd.args.title ? "user" : "auto",
      projectPath: identity.normalizedPath,
      projectId: identity.projectId,
      remoteOrigin: identity.remoteOrigin,
      status: "starting",
      capabilities: adapter.capabilities,
      localUser: process.env.USER ?? process.env.LOGNAME,
    });

    let spawned: AdapterSession | undefined;
    try {
      const handle = await adapter.spawn({
        sessionId,
        projectPath: identity.normalizedPath,
        title,
        initialPrompt: cmd.args.initialPrompt,
        resumeNativeKey: cmd.args.resumeNativeKey,
        sink: this.ops.createSink(sessionId),
        services: this.ops.servicesFor(sessionId),
      });
      spawned = handle;
      this.runtimes.set(sessionId, { adapterId: adapter.id, handle });
      if (cmd.args.initialPrompt) {
        await this.sendIntoSession(session, cmd.args.initialPrompt);
      }
      return commandAck(cmd, "accepted", {
        sessionId,
        session: this.store.getSession(sessionId) ?? session,
      });
    } catch (err) {
      if (spawned) {
        try {
          await spawned.dispose();
        } catch {
          // best effort cleanup
        }
      }
      this.runtimes.delete(sessionId);
      const message = err instanceof Error ? err.message : String(err);
      this.store.emit(sessionId, "session.ended", { reason: "error", summary: message });
      return commandAck(cmd, "rejected", { sessionId }, errorInfo("internal_error", message));
    }
  }

  private async sendIntoSession(session: Session, text: string, clientMessageId?: string): Promise<void> {
    const entry = this.runtimes.get(session.sessionId);
    if (!entry || !entry.handle.alive) {
      throw new AdapterError("session_not_found", "会话进程未在运行");
    }
    await entry.handle.send(text);
    if (session.titleSource !== "user" && session.titleSource !== "first_message") {
      this.store.applyMeta(session.sessionId, {
        title: titleFromFirstMessage(text),
        titleSource: "first_message",
      });
    }
    this.store.emit(session.sessionId, "message.final", {
      messageId: generateUserMessageId(),
      content: text,
      role: "user",
      ...(clientMessageId ? { clientMessageId } : {}),
    });
  }

  private async handleSendMessage(cmd: Extract<Command, { action: "send_message" }>): Promise<CommandAck> {
    const session = this.requireSession(cmd, cmd.sessionId);
    if (isAck(session)) return session;
    const s = session;

    const extra = s.extra && typeof s.extra === "object" ? s.extra : {};
    if (extra.source === "external-terminal") {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("invalid_command", "外部终端会话不在控制台托管，不能发消息，仅转发审批"),
      );
    }
    if (extra.readOnly === true || extra.source === "local-discovery" || extra.origin === "local-discovery") {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("invalid_command", "本机发现会话为只读，不能直接发送消息，请先导入/续聊"),
      );
    }
    if (s.archivedAt) {
      return commandAck(cmd, "rejected", undefined, errorInfo("invalid_command", "会话已归档，不能发送消息"));
    }
    if (s.blockedReason && ["auth_required", "login_expired", "subscription_expired"].includes(s.blockedReason)) {
      this.store.emit(s.sessionId, "message.rejected", {
        reason: "agent_auth_unavailable",
        actualLength: cmd.args.text.length,
      });
      return commandAck(cmd, "rejected", undefined, errorInfo("agent_auth_unavailable", "Agent 需要重新登录，消息未注入"));
    }
    if (s.status === "done" || s.status === "failed") {
      return commandAck(cmd, "rejected", undefined, errorInfo("invalid_command", "会话已结束，请 resume 或新建会话"));
    }
    if (s.blockedReason) {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("invalid_command", `会话受限（${s.blockedReason}），不能发送消息`),
      );
    }
    if (cmd.args.text.length > 20_000) {
      this.store.emit(s.sessionId, "message.rejected", {
        reason: "input_too_large",
        actualLength: cmd.args.text.length,
        limit: 20_000,
      });
      return commandAck(cmd, "rejected", undefined, errorInfo("input_too_large", "输入超出 20000 字符上限"));
    }
    const adapter = this.registry.get(s.agent);
    if (!adapter) {
      return commandAck(cmd, "rejected", undefined, errorInfo("invalid_command", `未知适配器: ${s.agent}`));
    }
    const entry = this.runtimes.get(s.sessionId);
    if (!entry || !entry.handle.alive) {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("session_not_found", "会话进程不在运行；可使用 resume 重新附着"),
      );
    }
    try {
      await this.sendIntoSession(s, cmd.args.text, cmd.args.clientMessageId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.emit(s.sessionId, "message.rejected", {
        reason: "unsupported",
        actualLength: cmd.args.text.length,
      });
      return commandAck(cmd, "rejected", undefined, errorInfo("invalid_command", message));
    }
    return commandAck(cmd, "accepted", { sessionId: s.sessionId });
  }

  private async handleStop(cmd: Extract<Command, { action: "stop" }>): Promise<CommandAck> {
    const session = this.requireSession(cmd, cmd.sessionId);
    if (isAck(session)) return session;
    const s = session;
    if (cmd.args.expectedStatus && s.status !== cmd.args.expectedStatus) {
      return commandAck(
        cmd,
        "rejected",
        undefined,
        errorInfo("invalid_command", `会话状态为 ${s.status}，与 expectedStatus 不一致`, { session: s }),
      );
    }
    const entry = this.runtimes.get(s.sessionId);
    if (entry && entry.handle.alive) {
      await entry.handle.control("stop");
    } else if (s.status !== "done" && s.status !== "failed") {
      this.store.emit(s.sessionId, "session.ended", { reason: "stopped" });
    }
    return commandAck(cmd, "accepted", { sessionId: s.sessionId });
  }

  private async handleResume(cmd: Extract<Command, { action: "resume" }>): Promise<CommandAck> {
    const session = this.requireSession(cmd, cmd.sessionId);
    if (isAck(session)) return session;
    const s = session;
    const existing = this.runtimes.get(s.sessionId);
    if (existing && existing.handle.alive) {
      return commandAck(cmd, "accepted", { sessionId: s.sessionId, alreadyRunning: true });
    }
    const adapter = this.registry.get(s.agent);
    if (!adapter) {
      return commandAck(cmd, "rejected", undefined, errorInfo("invalid_command", `未知适配器: ${s.agent}`));
    }
    if (!adapter.capabilities.resume && !adapter.capabilities.attachExisting) {
      return commandAck(cmd, "rejected", undefined, errorInfo("unsupported_capability", `${adapter.id} 不支持 resume`));
    }
    const handle = await adapter.attach(s, this.ops.createSink(s.sessionId), this.ops.servicesFor(s.sessionId));
    this.runtimes.set(s.sessionId, { adapterId: adapter.id, handle });
    this.store.emit(s.sessionId, "session.status", {
      status: "idle",
      step: null,
      blockedReason: null,
    });
    return commandAck(cmd, "accepted", { sessionId: s.sessionId });
  }
}
