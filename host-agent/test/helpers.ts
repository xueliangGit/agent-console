import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command, CommandAck, Session } from "@agent-console/protocol";
import { CapabilitiesSchema, EventSchema } from "@agent-console/protocol";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type {
  AdapterSession,
  AgentAdapter,
  ApprovalRequest,
  ControlAction,
  DiscoveredSession,
  ProbeResult,
  RawSignal,
  RuntimeServices,
  SignalSink,
  SpawnOptions,
} from "../src/adapters/types.js";
import { HostCore, type HostCoreOptions } from "../src/core.js";
import { HostDatabase } from "../src/storage/db.js";

export const TEST_HOST_ID = "h_test";

export function tempDir(prefix = "agent-console-test-"): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

export function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function createCore(opts?: {
  dir?: string;
  registry?: AdapterRegistry;
  approvalTtlMs?: number;
  alwaysAllowTtlMs?: number;
  maxConcurrentSessions?: number;
  hostId?: string;
  logRaw?: (sessionId: string, text: string) => void;
}): { core: HostCore; dir: string; db: HostDatabase } {
  const dir = opts?.dir ?? tempDir();
  const db = new HostDatabase(path.join(dir, "test.sqlite"));
  const core = new HostCore({
    db,
    identity: {
      hostId: opts?.hostId ?? TEST_HOST_ID,
      name: "test-host",
      os: process.platform,
      arch: process.arch,
      agentVersion: "0.1.0",
      channel: "stable",
      tags: [],
    },
    registry: opts?.registry ?? new AdapterRegistry(),
    approvalTtlMs: opts?.approvalTtlMs,
    alwaysAllowTtlMs: opts?.alwaysAllowTtlMs,
    maxConcurrentSessions: opts?.maxConcurrentSessions,
    logRaw: opts?.logRaw,
  });
  return { core, dir, db };
}

export function makeCommand(
  over: Partial<Command> & { action: Command["action"]; args: unknown },
  sessionId: string | null = null,
  hostId = TEST_HOST_ID,
): Command {
  return {
    cmdId: `cmd_${Math.random().toString(36).slice(2, 10)}`,
    idempotencyKey: `idem_${Math.random().toString(36).slice(2, 10)}`,
    hostId,
    sessionId,
    issuedBy: "tester",
    issuedAt: Date.now(),
    ...over,
  } as Command;
}

export async function waitFor<T>(
  fn: () => T | undefined | null | false,
  opts?: { timeout?: number; interval?: number; label?: string },
): Promise<T> {
  const timeout = opts?.timeout ?? 5000;
  const interval = opts?.interval ?? 20;
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) {
      throw new Error(`waitFor timeout${opts?.label ? `: ${opts.label}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

export function assertEventsValid(events: unknown[]): void {
  for (const e of events) EventSchema.parse(e);
}

export const fakeCapabilities = CapabilitiesSchema.parse({
  attachExisting: false,
  spawn: true,
  fidelity: "exact",
  approval: "native",
  approvalShape: "trinomial",
  diff: true,
  tokenUsage: true,
  modelSwitch: true,
  interrupt: true,
  resume: false,
  subagents: false,
});

export class FakeAdapter implements AgentAdapter {
  readonly id = "fake";
  readonly displayName = "Fake Agent";
  readonly capabilities = fakeCapabilities;
  sessions = new Map<
    string,
    {
      sink: SignalSink;
      services: RuntimeServices;
      alive: boolean;
      stopped: boolean;
      texts: string[];
    }
  >();
  probeResult: ProbeResult = { available: true, version: "1.0.0", binary: "fake" };
  approvalRequests: ApprovalRequest[] = [];
  spawnOptions = new Map<string, SpawnOptions>();

  async probe(): Promise<ProbeResult> {
    return this.probeResult;
  }

  async discover(): Promise<DiscoveredSession[]> {
    return [];
  }

  async attach(session: Session, sink: SignalSink, services: RuntimeServices): Promise<AdapterSession> {
    return this.spawn({
      sessionId: session.sessionId,
      projectPath: session.projectPath,
      sink,
      services,
    });
  }

  async spawn(opts: SpawnOptions): Promise<AdapterSession> {
    this.spawnOptions.set(opts.sessionId, opts);
    const state = {
      sink: opts.sink,
      services: opts.services,
      alive: true,
      stopped: false,
      texts: [] as string[],
    };
    this.sessions.set(opts.sessionId, state);
    const runtime: AdapterSession = {
      sessionId: opts.sessionId,
      alive: true,
      send: async (text: string) => {
        state.texts.push(text);
        const messageId = `m_${state.texts.length}`;
        setTimeout(() => {
          if (!state.alive) return;
          opts.sink({ kind: "status", status: "running", step: { kind: "thinking" } });
          opts.sink({ kind: "message.delta", messageId, delta: text });
          void (async () => {
            if (text.includes("need-approval")) {
              const req: ApprovalRequest = {
                tool: "Bash",
                command: text.includes("danger") ? "rm -rf /tmp/x" : text.includes("write") ? "demo.txt" : "ls -la",
              };
              this.approvalRequests.push(req);
              const decision = await opts.services.requestApproval(req);
              if (decision === "reject") {
                opts.sink({ kind: "message.final", messageId, content: "denied", role: "assistant" });
                opts.sink({ kind: "status", status: "idle", step: null });
                return;
              }
            }
            if (!state.alive) return;
            opts.sink({ kind: "message.final", messageId, content: `echo:${text}`, role: "assistant" });
            opts.sink({ kind: "status", status: "idle", step: null });
          })();
        }, 0);
      },
      control: async (action: ControlAction) => {
        if (action === "stop") {
          state.stopped = true;
          state.alive = false;
          runtime.alive = false;
          opts.sink({ kind: "session.ended", reason: "stopped", exitCode: 0 });
        }
      },
      dispose: async () => {
        state.alive = false;
        runtime.alive = false;
      },
    };
    this.sessions.set(opts.sessionId, state);
    return runtime;
  }

  async send(sessionId: string, text: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error("not found");
    await new Promise<void>((resolve) => {
      state.sink({ kind: "status", status: "running" });
      state.sink({ kind: "message.final", messageId: `m_${Date.now()}`, content: `echo:${text}`, role: "assistant" });
      state.sink({ kind: "status", status: "idle", step: null });
      resolve();
    });
  }

  async control(sessionId: string, action: ControlAction): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (state && action === "stop") {
      state.stopped = true;
      state.alive = false;
      state.sink({ kind: "session.ended", reason: "stopped", exitCode: 0 });
    }
  }
}

export function mockCliPath(): string {
  return fileURLToPath(new URL("../scripts/mock-claude-cli.mjs", import.meta.url));
}

export function lastAckStatus(ack: CommandAck): CommandAck["status"] {
  return ack.status;
}
