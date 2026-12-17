import { execFile, spawn as spawnChild } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  CapabilitiesSchema,
  type Capabilities,
  type Session,
} from "@agent-console/protocol";
import {
  AdapterError,
  UnsupportedCapabilityError,
  type AdapterSession,
  type AgentAdapter,
  type ControlAction,
  type DiscoveredSession,
  type ProbeResult,
  type RawSignal,
  type RuntimeServices,
  type SignalSink,
  type SpawnOptions,
} from "./types.js";

const PTY_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
  attachExisting: true,
  spawn: true,
  fidelity: "rough",
  approval: "pty",
  approvalShape: "binomial",
  diff: false,
  tokenUsage: false,
  modelSwitch: false,
  interrupt: true,
  resume: false,
  subagents: false,
});

const ANSI_RE =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b\][\s\S]*?(?:\u0007|\u001b\\)|\u001b[P^_X][\s\S]*?(?:\u001b\\|\u0007)|\u001b[()][0-9A-Za-z]|\u001b[\x20-\x7e]/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_RE, "");
}

function sanitizePtyText(input: string): string {
  return stripAnsi(input)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

export function analyzePtyLine(line: string): {
  status: "waiting_approval" | "waiting_input" | "idle" | "running";
  detail?: string;
} {
  const text = sanitizePtyText(line).trim();
  if (!text) return { status: "running" };
  if (/(\(y\/n\)|\[y\/N\]|\(yes\/no\)|allow tool .*\?|approve\?)/i.test(text)) {
    return { status: "waiting_approval", detail: text.slice(-200) };
  }
  if (/(\?\s*$|enter .*:\s*$|password:\s*$)/i.test(text)) {
    return { status: "waiting_input", detail: text.slice(-200) };
  }
  if (/(^|[\s])[\w.-]*[>❯$#]\s*$/.test(text)) {
    return { status: "idle", detail: text.slice(-200) };
  }
  return { status: "running", detail: text.slice(-200) };
}

export class PtySignalAnalyzer {
  private lineBuf = "";
  private lastStatus: string | null = null;
  private lastDetail: string | null = null;

  constructor(sessionId: string, private readonly messageId = `pty_${sessionId}`) {}

  feed(chunk: string, sink: SignalSink): void {
    const clean = sanitizePtyText(chunk);
    if (!clean) return;
    sink({ kind: "raw", text: clean });
    sink({ kind: "message.delta", messageId: this.messageId, delta: clean });

    const parts = (this.lineBuf + clean).split("\n");
    this.lineBuf = parts.pop() ?? "";
    for (const part of parts) {
      if (part.trim()) this.classify(part, sink);
    }
    if (this.lineBuf.trim()) {
      const pending = analyzePtyLine(this.lineBuf);
      if (pending.status !== "running") this.classify(this.lineBuf, sink);
    }
  }

  private classify(line: string, sink: SignalSink): void {
    const result = analyzePtyLine(line);
    const detail = result.detail ?? null;
    if (result.status === this.lastStatus && detail === this.lastDetail && result.status !== "running") {
      return;
    }
    if (result.status === "running" && this.lastStatus === "running") return;
    this.lastStatus = result.status;
    this.lastDetail = detail;
    const step =
      result.status === "running"
        ? { kind: "output", detail: detail ?? undefined }
        : result.status === "waiting_approval"
          ? { kind: "approval", detail: detail ?? undefined }
          : result.status === "waiting_input"
            ? { kind: "input", detail: detail ?? undefined }
            : null;
    sink({ kind: "status", status: result.status, step });
  }
}

interface PtyBackend {
  readonly alive: boolean;
  onData(cb: (data: string) => void): void;
  onExit(cb: (info: { exitCode: number | null; signal: string | null }) => void): void;
  write(data: string): void;
  kill(signal?: string): void;
}

class NodePtyBackend implements PtyBackend {
  alive = true;
  private dataCb: ((data: string) => void) | null = null;
  private exitCb: ((info: { exitCode: number | null; signal: string | null }) => void) | null = null;
  private proc: import("node-pty").IPty;

  constructor(
    ptyModule: typeof import("node-pty"),
    command: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string> },
  ) {
    this.proc = ptyModule.spawn(command, args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: opts.cwd,
      env: opts.env,
    });
    this.proc.onData((d) => this.dataCb?.(d));
    this.proc.onExit(({ exitCode, signal }) => {
      this.alive = false;
      this.exitCb?.({ exitCode, signal: signal != null ? String(signal) : null });
    });
  }

  onData(cb: (data: string) => void): void {
    this.dataCb = cb;
  }
  onExit(cb: (info: { exitCode: number | null; signal: string | null }) => void): void {
    this.exitCb = cb;
  }
  write(data: string): void {
    if (this.alive) this.proc.write(data);
  }
  kill(signal?: string): void {
    if (!this.alive) return;
    try {
      this.proc.kill(signal ?? "SIGTERM");
    } catch {
      // ignore
    }
  }
}

class TmuxBackend implements PtyBackend {
  alive = true;
  private dataCb: ((data: string) => void) | null = null;
  private exitCb: ((info: { exitCode: number | null; signal: string | null }) => void) | null = null;
  private lastScreen = "";
  private timer: NodeJS.Timeout;

  constructor(
    readonly tmuxSession: string,
    opts: { cwd: string; command: string; args: string[]; env: Record<string, string>; create: boolean },
  ) {
    if (opts.create) {
      const full = [opts.command, ...opts.args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
      const res = spawnChild(
        "tmux",
        ["new-session", "-d", "-s", tmuxSession, "-x", "120", "-y", "30", "-c", opts.cwd, full],
        { env: opts.env, stdio: "ignore" },
      );
      res.on("error", () => this.finish(null, "error"));
    }
    this.timer = setInterval(() => this.poll(), 200);
    this.timer.unref?.();
    this.poll();
  }

  private poll(): void {
    execFile(
      "tmux",
      ["capture-pane", "-p", "-J", "-t", this.tmuxSession],
      { timeout: 1000, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err) {
          this.finish(null, "exit");
          return;
        }
        const screen = stdout;
        if (screen !== this.lastScreen) {
          const added = screen.startsWith(this.lastScreen)
            ? screen.slice(this.lastScreen.length)
            : screen;
          this.lastScreen = screen;
          if (added) this.dataCb?.(added);
        }
      },
    );
  }

  private finish(exitCode: number | null, signal: string | null): void {
    if (!this.alive) return;
    this.alive = false;
    clearInterval(this.timer);
    const cb = this.exitCb;
    this.dataCb = null;
    this.exitCb = null;
    cb?.({ exitCode, signal });
  }

  onData(cb: (data: string) => void): void {
    this.dataCb = cb;
  }
  onExit(cb: (info: { exitCode: number | null; signal: string | null }) => void): void {
    this.exitCb = cb;
  }
  write(data: string): void {
    if (!this.alive) return;
    const lines = data.split(/\r?\n/);
    const run = (text: string, thenEnter: boolean, done: () => void) => {
      if (text.length > 0) {
        execFile("tmux", ["send-keys", "-t", this.tmuxSession, "-l", text], () => {
          if (thenEnter) execFile("tmux", ["send-keys", "-t", this.tmuxSession, "Enter"], done);
          else done();
        });
      } else if (thenEnter) {
        execFile("tmux", ["send-keys", "-t", this.tmuxSession, "Enter"], done);
      } else done();
    };
    let i = 0;
    const step = () => {
      if (i >= lines.length) return;
      const text = lines[i++];
      run(text, i < lines.length, step);
    };
    step();
  }
  kill(signal?: string): void {
    if (signal === "SIGINT") {
      this.write("\x03");
      return;
    }
    execFile("tmux", ["kill-session", "-t", this.tmuxSession], () => this.finish(null, signal ?? "SIGTERM"));
  }
}

class PtyRuntime implements AdapterSession {
  readonly sessionId: string;
  alive = true;
  private stopped = false;
  private analyzer: PtySignalAnalyzer;
  private backend: PtyBackend;
  private sink: SignalSink;

  constructor(
    sessionId: string,
    backend: PtyBackend,
    sink: SignalSink,
    private readonly onReleased: () => void,
  ) {
    this.sessionId = sessionId;
    this.backend = backend;
    this.sink = sink;
    this.analyzer = new PtySignalAnalyzer(sessionId, `pty_${sessionId}_${randomUUID().slice(0, 8)}`);
    backend.onData((chunk) => this.analyzer.feed(chunk, this.sink));
    backend.onExit(({ exitCode, signal }) => {
      if (!this.alive) return;
      this.alive = false;
      this.onReleased();
      if (this.stopped) {
        this.sink({ kind: "session.ended", reason: "stopped", exitCode, signal });
      } else if (exitCode === 0) {
        this.sink({ kind: "session.ended", reason: "completed", exitCode, signal });
      } else {
        this.sink({ kind: "session.ended", reason: "exit", exitCode, signal });
      }
    });
  }

  get nativeKey(): string | undefined {
    return undefined;
  }

  async send(text: string): Promise<void> {
    if (!this.alive) throw new AdapterError("session_not_found", "PTY 进程已退出");
    this.sink({ kind: "status", status: "running", step: { kind: "thinking" } });
    this.backend.write(text.includes("\n") ? text : `${text}\r`);
  }

  async control(action: ControlAction): Promise<void> {
    if (action === "interrupt") {
      this.backend.write("\x03");
      return;
    }
    this.stopped = true;
    this.backend.kill("SIGTERM");
    setTimeout(() => {
      if (this.alive) this.backend.kill("SIGKILL");
    }, 1500).unref?.();
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    if (this.alive) this.backend.kill("SIGHUP");
  }
}

export class PtyAdapter implements AgentAdapter {
  readonly id = "pty";
  readonly displayName = "PTY 兜底";
  readonly capabilities = PTY_CAPABILITIES;
  private runtimes = new Map<string, PtyRuntime>();
  private nodePty: typeof import("node-pty") | null = null;

  private async loadNodePty(): Promise<typeof import("node-pty") | null> {
    if (this.nodePty) return this.nodePty;
    try {
      const mod = await import("node-pty");
      this.nodePty = (mod.default ?? mod) as typeof import("node-pty");
      return this.nodePty;
    } catch {
      return null;
    }
  }

  private tmuxAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      execFile("tmux", ["-V"], { timeout: 2000 }, (err) => resolve(!err));
    });
  }

  async probe(): Promise<ProbeResult> {
    const pty = await this.loadNodePty();
    if (pty) {
      return {
        available: true,
        binary: "node-pty",
        version: process.versions.node,
        fidelity: "rough",
        approval: "pty",
      };
    }
    if (await this.tmuxAvailable()) {
      return { available: true, binary: "tmux", fidelity: "rough", approval: "pty" };
    }
    return {
      available: false,
      fidelity: "rough",
      approval: "pty",
      reason: "node-pty 与 tmux 均不可用",
    };
  }

  async discover(): Promise<DiscoveredSession[]> {
    return new Promise((resolve) => {
      execFile("tmux", ["list-sessions", "-F", "#{session_name}"], (err, stdout) => {
        if (err) return resolve([]);
        const now = Date.now();
        const list = stdout
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => s.startsWith("ac_"))
          .map((name) => ({ nativeKey: `pty:${name}`, updatedAt: now }));
        resolve(list);
      });
    });
  }

  async spawn(opts: SpawnOptions): Promise<AdapterSession> {
    const custom = process.env.AGENT_CONSOLE_PTY_CMD;
    let command: string;
    let args: string[];
    if (custom) {
      command = "/bin/sh";
      args = ["-c", custom];
    } else {
      command = process.env.SHELL || "/bin/bash";
      args = [];
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
    const pty = await this.loadNodePty();
    let backend: PtyBackend;
    if (pty) {
      backend = new NodePtyBackend(pty, command, args, { cwd: opts.projectPath, env });
    } else if (await this.tmuxAvailable()) {
      const name = `ac_${opts.sessionId}`;
      backend = new TmuxBackend(name, { cwd: opts.projectPath, command, args, env, create: true });
    } else {
      throw new AdapterError("unsupported_capability", "node-pty 与 tmux 均不可用，无法启动 PTY");
    }
    const runtime = new PtyRuntime(opts.sessionId, backend, opts.sink, () => {
      if (this.runtimes.get(opts.sessionId) === runtime) this.runtimes.delete(opts.sessionId);
    });
    this.runtimes.set(opts.sessionId, runtime);
    return runtime;
  }

  async attach(session: Session, sink: SignalSink, _services: RuntimeServices): Promise<AdapterSession> {
    if (!this.capabilities.attachExisting) throw new UnsupportedCapabilityError(this.id, "attachExisting");
    const existing = this.runtimes.get(session.sessionId);
    if (existing?.alive) return existing;
    if (!(await this.tmuxAvailable())) {
      throw new AdapterError("unsupported_capability", "PTY 兜底仅支持通过 tmux attach 已有会话");
    }
    const name = session.nativeKey?.startsWith("pty:") ? session.nativeKey.slice(4) : `ac_${session.sessionId}`;
    const ok = await new Promise<boolean>((resolve) => {
      execFile("tmux", ["has-session", "-t", name], (err) => resolve(!err));
    });
    if (!ok) {
      throw new AdapterError("session_not_found", `tmux 会话不存在: ${name}`);
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
    const backend = new TmuxBackend(name, {
      cwd: session.projectPath,
      command: "/bin/sh",
      args: [],
      env,
      create: false,
    });
    const runtime = new PtyRuntime(session.sessionId, backend, sink, () => {
      if (this.runtimes.get(session.sessionId) === runtime) this.runtimes.delete(session.sessionId);
    });
    this.runtimes.set(session.sessionId, runtime);
    return runtime;
  }

  async send(sessionId: string, text: string): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || !runtime.alive) throw new AdapterError("session_not_found", "PTY 会话不在运行");
    await runtime.send(text);
  }

  async control(sessionId: string, action: ControlAction): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    await runtime.control(action);
  }
}

export function createPtyAdapter(): PtyAdapter {
  return new PtyAdapter();
}

export function ptySessionName(sessionId: string): string {
  if (sessionId.startsWith("ac_")) return sessionId;
  const hash = createHash("sha1").update(sessionId).digest("hex").slice(0, 12);
  return `ac_${hash}`;
}

export function ptyWorkingDir(projectPath: string): string {
  return path.resolve(projectPath);
}
