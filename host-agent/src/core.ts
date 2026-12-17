import {
  CapabilitiesSchema,
  type CommandAck,
  type Session,
} from "@agent-console/protocol";
import type { AdapterRegistry } from "./adapters/registry.js";
import type { RawSignal, RuntimeServices, SignalSink } from "./adapters/types.js";
import { ApprovalManager } from "./executor/approval-manager.js";
import { CommandRunner } from "./executor/command-runner.js";
import type { HostDatabase } from "./storage/db.js";
import { SessionStore, type HostIdentity } from "./state/session-store.js";

export interface HostCoreOptions {
  db: HostDatabase;
  identity: HostIdentity;
  registry: AdapterRegistry;
  maxConcurrentSessions?: number;
  resolveProject?: ConstructorParameters<typeof CommandRunner>[4]["resolveProject"];
  approvalTtlMs?: number;
  alwaysAllowTtlMs?: number;
  logRaw?: (sessionId: string, text: string) => void;
}

export class HostCore {
  readonly store: SessionStore;
  readonly approvals: ApprovalManager;
  readonly runner: CommandRunner;
  readonly registry: AdapterRegistry;
  readonly hostId: string;

  constructor(private readonly options: HostCoreOptions) {
    this.registry = options.registry;
    this.hostId = options.identity.hostId;
    this.store = new SessionStore(options.db, options.identity);
    this.approvals = new ApprovalManager(this.store, {
      ttlMs: options.approvalTtlMs,
      alwaysAllowTtlMs: options.alwaysAllowTtlMs,
    });
    this.runner = new CommandRunner(
      this.store,
      options.registry,
      this.approvals,
      options.identity.hostId,
      {
        createSink: (sessionId) => this.createSink(sessionId),
        servicesFor: (sessionId) => this.servicesFor(sessionId),
        resolveProject: options.resolveProject,
        maxConcurrentSessions: options.maxConcurrentSessions,
        db: options.db,
      },
    );
  }

  createSink(sessionId: string): SignalSink {
    return (signal: RawSignal) => this.handleSignal(sessionId, signal);
  }

  servicesFor(sessionId: string): RuntimeServices {
    return {
      requestApproval: (req) => this.approvals.requestApproval(sessionId, req),
      requestApprovalResult: async (req) => {
        const outcome = await this.approvals.requestApprovalDetailed(sessionId, req);
        const decision = outcome.decision === "expired" ? "reject" : outcome.decision;
        return {
          decision,
          approvalId: outcome.approval.approvalId,
          ...(outcome.approval.questions ? { questions: outcome.approval.questions } : {}),
          ...(outcome.approval.answers ? { answers: outcome.approval.answers } : {}),
        };
      },
    };
  }

  handleSignal(sessionId: string, signal: RawSignal): void {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    switch (signal.kind) {
      case "status": {
        this.store.emit(sessionId, "session.status", {
          status: signal.status,
          ...(signal.step !== undefined ? { step: signal.step } : {}),
          ...(signal.blockedReason !== undefined ? { blockedReason: signal.blockedReason } : {}),
        });
        break;
      }
      case "message.delta": {
        this.store.emit(sessionId, "message.delta", {
          messageId: signal.messageId,
          delta: signal.delta,
        });
        break;
      }
      case "message.final": {
        this.store.emit(sessionId, "message.final", {
          messageId: signal.messageId,
          content: signal.content,
          ...(signal.role ? { role: signal.role } : {}),
          ...(signal.interrupted ? { interrupted: true } : {}),
          ...(signal.clientMessageId ? { clientMessageId: signal.clientMessageId } : {}),
        });
        break;
      }
      case "tool.requested": {
        this.store.emit(sessionId, "tool.requested", {
          toolCallId: signal.toolCallId,
          tool: signal.tool,
          ...(signal.command !== undefined ? { command: signal.command } : {}),
          ...(signal.input !== undefined ? { input: signal.input } : {}),
        });
        break;
      }
      case "tool.result": {
        this.store.emit(sessionId, "tool.result", {
          toolCallId: signal.toolCallId,
          ok: signal.ok,
          ...(signal.output !== undefined ? { output: signal.output } : {}),
          ...(signal.summary !== undefined ? { summary: signal.summary } : {}),
        });
        break;
      }
      case "diff.updated": {
        this.store.emit(sessionId, "diff.updated", {
          files: signal.files,
          ...(signal.summary !== undefined ? { summary: signal.summary } : {}),
        });
        break;
      }
      case "approval.requested": {
        void this.approvals.requestApproval(sessionId, {
          tool: signal.tool,
          command: signal.command,
          risk: signal.risk,
          input: signal.input,
        });
        break;
      }
      case "session.ended": {
        this.approvals.cancelForSession(sessionId);
        this.store.emit(sessionId, "session.ended", {
          reason: signal.reason,
          ...(signal.exitCode !== undefined ? { exitCode: signal.exitCode } : {}),
          ...(signal.signal !== undefined ? { signal: signal.signal } : {}),
          ...(signal.summary !== undefined ? { summary: signal.summary } : {}),
        });
        this.runner.dropHandle(sessionId);
        break;
      }
      case "subagent.spawned": {
        const childSessionId = session.sessionId.replace(/^s_/, "s_sub");
        this.store.emit(sessionId, "subagent.spawned", {
          childSessionId: `${childSessionId.slice(0, 8)}${Math.random().toString(36).slice(2, 6)}`,
          parentSessionId: sessionId,
          ...(signal.nativeId ? { nativeId: signal.nativeId } : {}),
          ...(signal.title ? { title: signal.title } : {}),
        });
        break;
      }
      case "message.rejected": {
        this.store.emit(sessionId, "message.rejected", {
          reason: signal.reason,
          ...(signal.actualLength !== undefined ? { actualLength: signal.actualLength } : {}),
          ...(signal.limit !== undefined ? { limit: signal.limit } : {}),
        });
        break;
      }
      case "usage": {
        const patch: Partial<Session> = { usage: signal.usage };
        if (signal.model) patch.model = signal.model;
        if (signal.contextUsage !== undefined) patch.contextUsage = Math.min(1, Math.max(0, signal.contextUsage));
        this.store.applyMeta(sessionId, patch);
        break;
      }
      case "meta": {
        const patch: Partial<Session> = {};
        if (signal.nativeKey) patch.nativeKey = signal.nativeKey;
        if (signal.model) patch.model = signal.model;
        if (signal.dangerMode !== undefined) patch.dangerMode = signal.dangerMode;
        if (signal.capabilities) {
          const merged = CapabilitiesSchema.parse({
            ...session.capabilities,
            ...signal.capabilities,
          });
          patch.capabilities = merged;
          if (signal.dangerMode === undefined && merged.approval === "none") patch.dangerMode = true;
        }
        if (Object.keys(patch).length > 0) this.store.applyMeta(sessionId, patch);
        break;
      }
      case "raw": {
        const line = signal.text.replace(/[\r\n]+/g, " ").trim();
        if (!line) break;
        const truncated = line.length > 1000 ? `${line.slice(0, 1000)}...` : line;
        const logger =
          this.options.logRaw ??
          ((sid: string, text: string) => console.error(`[host-agent] raw[${sid}] ${text}`));
        try {
          logger(sessionId, truncated);
        } catch {
          // ignore logging failures
        }
        break;
      }
    }
  }

  async handleCommand(input: unknown): Promise<CommandAck> {
    return this.runner.handleCommand(input);
  }

  async dispose(): Promise<void> {
    this.approvals.dispose();
    for (const s of this.store.listSessions()) {
      const handle = this.runner.getHandle(s.sessionId);
      if (handle) {
        try {
          await handle.dispose();
        } catch {
          // best effort
        }
      }
    }
  }
}
