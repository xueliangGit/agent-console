import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import readline from "node:readline";
import type { Capabilities, Session, Usage } from "@agent-console/protocol";
import {
  AdapterError,
  UnsupportedCapabilityError,
  type AdapterSession,
  type AgentAdapter,
  type ControlAction,
  type DiscoveredSession,
  type ProbeResult,
  type RuntimeServices,
  type SignalSink,
  type SpawnOptions,
} from "./types.js";
import { probeAgentBinary, resolveAgentBinary, type ResolvedBinary } from "./binary.js";

export interface TurnInvocationContext {
  nativeSessionId?: string;
  projectPath: string;
  sessionId: string;
  model?: string;
  dangerMode: boolean;
  text: string;
  turn: number;
  isResume: boolean;
}

export interface TurnInvocation {
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
}

export interface TurnEventTarget {
  delta(text: string): void;
  final(text: string): void;
  setSessionId(id: string): void;
  toolRequested(id: string, tool: string, input: Record<string, unknown>): void;
  toolResult(id: string, ok: boolean, output?: string): void;
  usage(usage: Usage): void;
  error(message: string): void;
  raw(payload: unknown): void;
}

export interface TurnAdapterConfig {
  id: string;
  displayName: string;
  nativePrefix: string;
  envVar: string;
  binNames: string[];
  extraBinDirs?: string[];
  capabilities: Capabilities;
  dangerEnvVar?: string;
  generateSessionIdOnSpawn?: boolean;
  allowBufferedJson?: boolean;
  buildInvocation(ctx: TurnInvocationContext): TurnInvocation;
  handleEvent(event: Record<string, any>, target: TurnEventTarget): void;
}

function toolCommandFromInput(input: Record<string, unknown>): string | undefined {
  if (typeof input.command === "string") return input.command;
  if (typeof input.file_path === "string") return input.file_path;
  if (typeof input.path === "string") return input.path;
  return undefined;
}

export function extractUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, any>;
  const inputTokens = Number(obj.input_tokens ?? obj.inputTokens ?? obj.prompt_tokens ?? obj.input ?? 0);
  const outputTokens = Number(
    obj.output_tokens ?? obj.outputTokens ?? obj.completion_tokens ?? obj.output ?? 0,
  );
  const totalRaw = Number(obj.total_tokens ?? obj.totalTokens ?? obj.total ?? 0);
  const totalTokens = totalRaw > 0 ? totalRaw : inputTokens + outputTokens;
  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) return undefined;
  const cost = obj.total_cost_usd ?? obj.cost_usd ?? obj.cost;
  return {
    inputTokens: Number.isFinite(inputTokens) ? Math.max(0, Math.floor(inputTokens)) : 0,
    outputTokens: Number.isFinite(outputTokens) ? Math.max(0, Math.floor(outputTokens)) : 0,
    totalTokens: Number.isFinite(totalTokens) ? Math.max(0, Math.floor(totalTokens)) : 0,
    ...(typeof cost === "number" ? { estimatedCostUsd: cost } : {}),
  };
}

class TurnRuntime implements AdapterSession {
  readonly sessionId: string;
  nativeSessionId: string | undefined;
  alive = true;
  private stopped = false;
  private disposed = false;
  private exited = false;
  private child: ChildProcessWithoutNullStreams | undefined;
  private busy = false;
  private turn = 0;
  private readonly generation = randomUUID().slice(0, 8);
  private currentMessageId = "";
  private streamed = "";
  private hasDelta = false;
  private finalCount = 0;
  private finalSent = false;
  private turnError: string | undefined;
  private stderrTail: string[] = [];
  private unparsedBuffer: string[] = [];
  private readonly initialResume: boolean;
  private readonly dangerMode: boolean;
  private readonly binary: ResolvedBinary;

  constructor(
    private readonly adapter: TurnAgentAdapter,
    opts: {
      sessionId: string;
      projectPath: string;
      nativeSessionId?: string;
      model?: string;
      sink: SignalSink;
      services: RuntimeServices;
      resume: boolean;
      binary: ResolvedBinary;
    },
  ) {
    this.sessionId = opts.sessionId;
    this.nativeSessionId = opts.nativeSessionId;
    this.initialResume = opts.resume;
    this.projectPath = opts.projectPath;
    this.model = opts.model;
    this.sink = opts.sink;
    this.binary = opts.binary;
    this.dangerMode = adapter.config.dangerEnvVar
      ? process.env[adapter.config.dangerEnvVar] === "1"
      : false;
    this.sink({
      kind: "meta",
      ...(this.nativeSessionId
        ? { nativeKey: `${this.adapter.config.nativePrefix}:${this.nativeSessionId}` }
        : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(this.dangerMode ? { dangerMode: true } : {}),
    });
    this.sink({ kind: "status", status: "idle", step: null });
  }

  private readonly projectPath: string;
  private readonly model: string | undefined;
  private sink: SignalSink;

  get nativeKey(): string | undefined {
    return this.nativeSessionId
      ? `${this.adapter.config.nativePrefix}:${this.nativeSessionId}`
      : undefined;
  }

  private messageIdForTurn(turn: number): string {
    return `m_${this.sessionId}_${this.generation}_${turn}`;
  }

  private target(): TurnEventTarget {
    return {
      delta: (text) => this.pushDelta(text),
      final: (text) => this.pushFinal(text),
      setSessionId: (id) => this.updateSessionId(id),
      toolRequested: (id, tool, input) => {
        this.sink({
          kind: "tool.requested",
          toolCallId: id,
          tool,
          command: toolCommandFromInput(input),
          input,
        });
      },
      toolResult: (id, ok, output) => {
        this.sink({ kind: "tool.result", toolCallId: id, ok, output });
      },
      usage: (usage) => this.sink({ kind: "usage", usage }),
      error: (message) => {
        this.turnError = message;
      },
      raw: (payload) => {
        if (typeof payload === "string") this.sink({ kind: "raw", text: payload });
        else this.sink({ kind: "raw", text: JSON.stringify(payload) });
      },
    };
  }

  private pushDelta(text: string): void {
    if (!text) return;
    if (!this.currentMessageId) this.currentMessageId = this.messageIdForTurn(this.turn || 1);
    this.hasDelta = true;
    this.streamed += text;
    this.sink({ kind: "message.delta", messageId: this.currentMessageId, delta: text });
  }

  private pushFinal(text: string): void {
    if (text == null) return;
    this.finalCount += 1;
    let messageId = this.messageIdForTurn(this.turn || 1);
    if (this.finalCount === 1 && this.hasDelta) messageId = this.currentMessageId;
    else if (this.finalCount > 1) messageId = `${messageId}_${this.finalCount}`;
    if (this.finalCount === 1) this.finalSent = true;
    this.streamed = text;
    this.sink({ kind: "message.final", messageId, content: text, role: "assistant" });
  }

  private updateSessionId(id: string): void {
    if (!id || id === this.nativeSessionId) return;
    this.nativeSessionId = id;
    this.sink({
      kind: "meta",
      nativeKey: `${this.adapter.config.nativePrefix}:${id}`,
    });
  }

  async send(text: string): Promise<void> {
    if (!this.alive || this.exited) {
      throw new AdapterError("session_not_found", "CLI 进程已结束，无法发送消息");
    }
    if (this.busy || this.child) {
      throw new AdapterError("invalid_command", "上一轮仍在执行，请等待完成或先停止");
    }
    this.turn += 1;
    this.busy = true;
    this.currentMessageId = this.messageIdForTurn(this.turn);
    this.streamed = "";
    this.hasDelta = false;
    this.finalCount = 0;
    this.finalSent = false;
    this.turnError = undefined;
    this.stderrTail = [];
    this.unparsedBuffer = [];
    this.sink({ kind: "status", status: "running", step: { kind: "thinking" } });

    let invocation: TurnInvocation;
    try {
      invocation = this.adapter.config.buildInvocation({
        nativeSessionId: this.nativeSessionId,
        projectPath: this.projectPath,
        sessionId: this.sessionId,
        model: this.model,
        dangerMode: this.dangerMode,
        text,
        turn: this.turn,
        isResume: this.initialResume || this.turn > 1,
      });
    } catch (err) {
      this.busy = false;
      this.sink({
        kind: "session.ended",
        reason: "error",
        summary: err instanceof Error ? err.message : String(err),
      });
      this.alive = false;
      this.adapter.releaseRuntime(this.sessionId, this);
      throw err;
    }

    const args = [...this.binary.prefixArgs, ...invocation.args];
    const hasStdin = invocation.stdin !== undefined;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.binary.command, args, {
        cwd: this.projectPath,
        env: { ...process.env, ...(invocation.env ?? {}) },
        stdio: hasStdin ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      this.busy = false;
      this.alive = false;
      this.sink({
        kind: "session.ended",
        reason: "error",
        summary: `启动失败: ${err instanceof Error ? err.message : String(err)}`,
      });
      this.adapter.releaseRuntime(this.sessionId, this);
      return;
    }
    this.child = child;
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.busy = false;
      this.child = undefined;
      this.alive = false;
      this.sink({ kind: "session.ended", reason: "error", summary: `启动失败: ${err.message}` });
      this.adapter.releaseRuntime(this.sessionId, this);
    });
    child.on("close", (code, signal) => this.onClose(child, code, signal));
    child.stdin?.on("error", () => {
      // ignore broken pipe; close handler reports state
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.onStdoutLine(line));
    const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
      this.sink({ kind: "raw", text: line });
    });

    if (hasStdin && child.stdin) {
      child.stdin.write(invocation.stdin);
      child.stdin.end();
    }
  }

  private onStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (this.adapter.config.allowBufferedJson) {
        this.unparsedBuffer.push(line);
      } else {
        this.sink({ kind: "raw", text: trimmed });
      }
      return;
    }
    this.handleParsed(parsed);
  }

  private handleParsed(parsed: unknown): void {
    if (Array.isArray(parsed)) {
      for (const item of parsed) this.handleParsed(item);
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    try {
      this.adapter.config.handleEvent(parsed as Record<string, any>, this.target());
    } catch (err) {
      this.sink({ kind: "raw", text: `adapter parse error: ${String(err)}` });
    }
  }

  private flushBuffered(): void {
    if (this.unparsedBuffer.length === 0) return;
    const text = this.unparsedBuffer.join("\n");
    this.unparsedBuffer = [];
    try {
      this.handleParsed(JSON.parse(text));
      return;
    } catch {
      // fall through to individual lines
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        this.handleParsed(JSON.parse(trimmed));
      } catch {
        this.sink({ kind: "raw", text: trimmed });
      }
    }
  }

  private onClose(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.flushBuffered();
    this.child = undefined;
    this.busy = false;
    if (this.stopped) {
      this.alive = false;
      this.sink({ kind: "session.ended", reason: "stopped", exitCode: code, signal });
      this.adapter.releaseRuntime(this.sessionId, this);
      return;
    }
    if (code === 0) {
      if (this.hasDelta && !this.finalSent && this.streamed) {
        this.finalSent = true;
        this.sink({
          kind: "message.final",
          messageId: this.currentMessageId || this.messageIdForTurn(this.turn),
          content: this.streamed,
          role: "assistant",
        });
      }
      this.sink({ kind: "status", status: "idle", step: null });
      return;
    }
    this.alive = false;
    const parts = [...this.stderrTail];
    if (this.turnError) parts.unshift(this.turnError);
    const summary = parts.slice(-20).join("\n") || `进程退出 code=${code} signal=${signal}`;
    this.sink({ kind: "session.ended", reason: "exit", exitCode: code, signal, summary });
    this.adapter.releaseRuntime(this.sessionId, this);
  }

  async control(action: ControlAction, _args?: Record<string, unknown>): Promise<void> {
    if (!this.alive) return;
    if (action === "interrupt") {
      if (!this.adapter.capabilities.interrupt) {
        throw new UnsupportedCapabilityError(this.adapter.id, "interrupt");
      }
      this.child?.kill("SIGINT");
      return;
    }
    this.stopped = true;
    if (this.child) {
      const child = this.child;
      child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (this.child === child) child.kill("SIGKILL");
      }, 2000);
      timer.unref?.();
      return;
    }
    this.alive = false;
    this.sink({ kind: "session.ended", reason: "stopped" });
    this.adapter.releaseRuntime(this.sessionId, this);
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (!child) {
      this.alive = false;
      this.adapter.releaseRuntime(this.sessionId, this);
      return;
    }
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.child === child) child.kill("SIGKILL");
        resolve();
      }, 1500);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.adapter.releaseRuntime(this.sessionId, this);
  }
}

export class TurnAgentAdapter implements AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: Capabilities;
  readonly config: TurnAdapterConfig;
  private runtimes = new Map<string, TurnRuntime>();

  constructor(config: TurnAdapterConfig) {
    this.config = config;
    this.id = config.id;
    this.displayName = config.displayName;
    this.capabilities = config.capabilities;
  }

  releaseRuntime(sessionId: string, runtime: TurnRuntime): void {
    if (this.runtimes.get(sessionId) === runtime) this.runtimes.delete(sessionId);
  }

  resolveBinary(): ResolvedBinary {
    return resolveAgentBinary({
      envVar: this.config.envVar,
      names: this.config.binNames,
      extraDirs: this.config.extraBinDirs,
    });
  }

  async probe(): Promise<ProbeResult> {
    return probeAgentBinary(this.resolveBinary(), this.capabilities);
  }

  async discover(): Promise<DiscoveredSession[]> {
    return [];
  }

  private launch(opts: {
    sessionId: string;
    projectPath: string;
    nativeSessionId?: string;
    model?: string;
    sink: SignalSink;
    services: RuntimeServices;
    resume: boolean;
  }): TurnRuntime {
    const generated = !opts.nativeSessionId && this.config.generateSessionIdOnSpawn;
    const nativeSessionId = opts.nativeSessionId ?? (generated ? randomUUID() : undefined);
    const runtime = new TurnRuntime(this, {
      sessionId: opts.sessionId,
      projectPath: opts.projectPath,
      nativeSessionId,
      model: opts.model,
      sink: opts.sink,
      services: opts.services,
      resume: opts.resume,
      binary: this.resolveBinary(),
    });
    this.runtimes.set(opts.sessionId, runtime);
    return runtime;
  }

  async spawn(opts: SpawnOptions): Promise<AdapterSession> {
    if (!this.capabilities.spawn) throw new UnsupportedCapabilityError(this.id, "spawn");
    const existing = this.runtimes.get(opts.sessionId);
    if (existing?.alive) return existing;
    const prefix = `${this.config.nativePrefix}:`;
    const native = opts.resumeNativeKey?.startsWith(prefix)
      ? opts.resumeNativeKey.slice(prefix.length)
      : undefined;
    return this.launch({
      sessionId: opts.sessionId,
      projectPath: opts.projectPath,
      nativeSessionId: native,
      model: opts.model,
      sink: opts.sink,
      services: opts.services,
      resume: Boolean(native),
    });
  }

  async attach(session: Session, sink: SignalSink, services: RuntimeServices): Promise<AdapterSession> {
    if (!this.capabilities.attachExisting) throw new UnsupportedCapabilityError(this.id, "attachExisting");
    const existing = this.runtimes.get(session.sessionId);
    if (existing?.alive) return existing;
    const prefix = `${this.config.nativePrefix}:`;
    const native = session.nativeKey?.startsWith(prefix)
      ? session.nativeKey.slice(prefix.length)
      : undefined;
    if (!native) {
      throw new AdapterError("unsupported_capability", "缺少 nativeKey，无法重新附着该会话");
    }
    return this.launch({
      sessionId: session.sessionId,
      projectPath: session.projectPath,
      nativeSessionId: native,
      model: session.model,
      sink,
      services,
      resume: true,
    });
  }

  async send(sessionId: string, text: string): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime || !runtime.alive) {
      throw new AdapterError("session_not_found", "会话进程不在运行");
    }
    await runtime.send(text);
  }

  async control(sessionId: string, action: ControlAction, args?: Record<string, unknown>): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    await runtime.control(action, args);
  }
}
