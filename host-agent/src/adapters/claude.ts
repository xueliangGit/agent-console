import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  CapabilitiesSchema,
  type Capabilities,
  type DiffFile,
  type Session,
  type Usage,
} from "@agent-console/protocol";
import { buildHookOutput } from "./hook-format.js";
import {
  isAskUserQuestionTool,
  summarizeApprovalInput,
} from "../ask-user-question.js";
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

const FORWARDER_PATH = fileURLToPath(new URL("../../scripts/claude-hook-forwarder.mjs", import.meta.url));

const CLAUDE_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
  attachExisting: true,
  spawn: true,
  fidelity: "structured",
  approval: "native",
  approvalShape: "trinomial",
  diff: true,
  tokenUsage: true,
  modelSwitch: true,
  interrupt: true,
  resume: true,
  subagents: true,
});

interface ResolvedBinary {
  command: string;
  prefixArgs: string[];
  display: string;
}

export function resolveClaudeBinary(): ResolvedBinary {
  const configured = process.env.CLAUDE_BIN || "claude";
  if (/\.(mjs|cjs|js)$/.test(configured)) {
    return { command: process.execPath, prefixArgs: [configured], display: configured };
  }
  return { command: configured, prefixArgs: [], display: configured };
}

interface ToolInputRecord {
  tool: string;
  input: Record<string, unknown>;
}

function stringifyContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : JSON.stringify(part)))
      .join("\n");
  }
  if (content == null) return "";
  return JSON.stringify(content);
}

class ClaudeRuntime implements AdapterSession {
  readonly sessionId: string;
  nativeSessionId: string | undefined;
  alive = true;
  private stopped = false;
  private disposed = false;
  private turn = 0;
  private assistantMessagesThisTurn = 0;
  private currentMessageId = "";
  private streamedText = "";
  private finalEmittedThisTurn = false;
  private turnActive = false;
  private readonly generation = randomUUID().slice(0, 8);
  private toolInputs = new Map<string, ToolInputRecord>();
  private stderrTail: string[] = [];
  private exited = false;
  private child: ChildProcessWithoutNullStreams;

  constructor(
    private readonly adapter: ClaudeCodeAdapter,
    opts: {
      sessionId: string;
      projectPath: string;
      nativeSessionId?: string;
      model?: string;
      sink: SignalSink;
      services: RuntimeServices;
      hookUrl: string;
      hookToken: string;
      settingsPath: string;
      dangerMode: boolean;
      binary: ResolvedBinary;
    },
  ) {
    this.sessionId = opts.sessionId;
    this.nativeSessionId = opts.nativeSessionId;
    this.sink = opts.sink;
    this.services = opts.services;
    this.settingsPath = opts.settingsPath;
    this.dangerMode = opts.dangerMode;

    const args = [
      ...opts.binary.prefixArgs,
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--settings",
      opts.settingsPath,
    ];
    if (opts.nativeSessionId) args.push("--resume", opts.nativeSessionId);
    if (opts.model) args.push("--model", opts.model);
    if (opts.dangerMode) args.push("--dangerously-skip-permissions");

    this.child = spawn(opts.binary.command, args, {
      cwd: opts.projectPath,
      env: {
        ...process.env,
        HOST_AGENT_HOOK_URL: opts.hookUrl,
        HOST_AGENT_HOOK_TOKEN: opts.hookToken,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.on("error", (err) => {
      this.alive = false;
      this.sink({
        kind: "session.ended",
        reason: "error",
        summary: `启动失败: ${err.message}`,
      });
      this.cleanup();
    });
    this.child.on("exit", (code, signal) => this.onExit(code, signal));
    this.child.stdin.on("error", () => {
      // ignore broken pipe; exit handler reports state
    });

    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.onStdoutLine(line));
    const errRl = readline.createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
      this.sink({ kind: "raw", text: line });
    });
  }

  private sink: SignalSink;
  private services: RuntimeServices;
  private cleanupCallbacks: (() => void)[] = [];
  private settingsPath: string;
  private dangerMode: boolean;

  onCleanup(fn: () => void): void {
    this.cleanupCallbacks.push(fn);
  }

  private onStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.sink({ kind: "raw", text: trimmed });
      return;
    }
    try {
      this.handleMessage(msg);
    } catch (err) {
      this.sink({
        kind: "message.rejected",
        reason: "unsupported",
        actualLength: trimmed.length,
      });
      this.sink({ kind: "raw", text: `adapter parse error: ${String(err)}` });
    }
  }

  private nextMessageId(): string {
    const base = this.messageIdForTurn(this.turn || 1);
    return this.assistantMessagesThisTurn === 0 ? base : `${base}_${this.assistantMessagesThisTurn + 1}`;
  }

  private emitTextDelta(text: string): void {
    if (!text) return;
    if (!this.currentMessageId) this.currentMessageId = this.nextMessageId();
    this.streamedText += text;
    this.sink({ kind: "message.delta", messageId: this.currentMessageId, delta: text });
  }

  private emitAssistantText(text: string): void {
    if (!this.currentMessageId) this.currentMessageId = this.nextMessageId();
    this.sink({ kind: "message.final", messageId: this.currentMessageId, content: text, role: "assistant" });
    this.assistantMessagesThisTurn += 1;
    this.finalEmittedThisTurn = true;
    this.currentMessageId = "";
    this.streamedText = "";
  }

  private handleMessage(msg: Record<string, any>): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "system" && msg.subtype === "init") {
      const sid = typeof msg.session_id === "string" ? msg.session_id : undefined;
      if (sid) this.nativeSessionId = sid;
      const model = typeof msg.model === "string" ? msg.model : undefined;
      this.sink({
        kind: "meta",
        nativeKey: sid ? `claude:${sid}` : undefined,
        model,
        ...(this.dangerMode ? { dangerMode: true, capabilities: { approval: "none" } } : {}),
      });
      if (!this.turnActive) this.sink({ kind: "status", status: "idle", step: null });
      return;
    }
    if (type === "stream_event") {
      const ev = msg.event;
      if (ev?.type === "content_block_delta" && ev?.delta?.type === "text_delta") {
        this.emitTextDelta(String(ev.delta.text ?? ""));
      }
      return;
    }
    if (type === "assistant") {
      const content = msg.message?.content ?? msg.content;
      if (typeof content === "string") {
        this.emitAssistantText(content);
        return;
      }
      if (!Array.isArray(content)) return;
      const textParts: string[] = [];
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block?.type === "tool_use") {
          const toolCallId = String(block.id ?? `toolu_${randomUUID()}`);
          const tool = String(block.name ?? "unknown");
          const input = (block.input ?? {}) as Record<string, unknown>;
          this.toolInputs.set(toolCallId, { tool, input });
          const command =
            typeof input.command === "string"
              ? input.command
              : typeof input.file_path === "string"
                ? input.file_path
                : undefined;
          this.sink({ kind: "tool.requested", toolCallId, tool, command, input });
        }
      }
      if (textParts.length > 0) this.emitAssistantText(textParts.join(""));
      return;
    }
    if (type === "user") {
      const content = msg.message?.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (block?.type !== "tool_result") continue;
        const toolCallId = String(block.tool_use_id ?? "");
        const ok = !block.is_error;
        const output = stringifyContent(block.content);
        this.sink({ kind: "tool.result", toolCallId, ok, output });
        const record = this.toolInputs.get(toolCallId);
        if (ok && record && ["Write", "Edit", "NotebookEdit", "MultiEdit"].includes(record.tool)) {
          const filePath =
            typeof record.input.file_path === "string"
              ? record.input.file_path
              : typeof record.input.path === "string"
                ? record.input.path
                : "unknown";
          const content = typeof record.input.content === "string" ? record.input.content : "";
          const additions = content ? content.split("\n").length : 1;
          const file: DiffFile = {
            path: filePath,
            additions,
            deletions: record.tool === "Write" ? 0 : 1,
            summary: `${record.tool} ${filePath}`,
          };
          this.sink({ kind: "diff.updated", files: [file], summary: `${record.tool} ${filePath}` });
        }
      }
      return;
    }
    if (type === "result") {
      const usageRaw = msg.usage ?? {};
      const inputTokens = Number(usageRaw.input_tokens ?? 0);
      const outputTokens = Number(usageRaw.output_tokens ?? 0);
      const usage: Usage = {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        ...(typeof msg.total_cost_usd === "number" ? { estimatedCostUsd: msg.total_cost_usd } : {}),
      };
      this.sink({ kind: "usage", usage });
      const isError = msg.is_error === true || (typeof msg.subtype === "string" && msg.subtype.startsWith("error"));
      if (!this.finalEmittedThisTurn && this.currentMessageId && this.streamedText) {
        this.sink({
          kind: "message.final",
          messageId: this.currentMessageId,
          content: this.streamedText,
          role: "assistant",
          ...(isError ? { interrupted: true } : {}),
        });
        this.finalEmittedThisTurn = true;
        this.currentMessageId = "";
        this.streamedText = "";
      } else if (!this.finalEmittedThisTurn && !isError && typeof msg.result === "string" && msg.result) {
        this.emitAssistantText(msg.result);
      }
      this.turnActive = false;
      this.sink({ kind: "status", status: "idle", step: null });
      return;
    }
    if (type === "control_response") {
      return;
    }
  }

  private messageIdForTurn(turn: number): string {
    return `m_${this.sessionId}_${this.generation}_${turn}`;
  }

  async send(text: string): Promise<void> {
    if (!this.alive || this.exited) {
      throw new AdapterError("session_not_found", "CLI 进程已退出，无法发送消息");
    }
    this.turn += 1;
    this.assistantMessagesThisTurn = 0;
    this.currentMessageId = this.messageIdForTurn(this.turn);
    this.streamedText = "";
    this.finalEmittedThisTurn = false;
    this.turnActive = true;
    this.sink({ kind: "status", status: "running", step: { kind: "thinking" } });
    const payload = {
      type: "user",
      session_id: this.nativeSessionId,
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text }] },
    };
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  async control(action: ControlAction, _args?: Record<string, unknown>): Promise<void> {
    if (!this.alive) return;
    if (action === "interrupt") {
      if (!this.adapter.capabilities.interrupt) {
        throw new UnsupportedCapabilityError(this.adapter.id, "interrupt");
      }
      this.child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: randomUUID(),
          request: { subtype: "interrupt" },
        }) + "\n",
      );
      return;
    }
    if (action === "stop") {
      this.stopped = true;
      this.child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (!this.exited) this.child.kill("SIGKILL");
      }, 2000);
      timer.unref?.();
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.alive = false;
    this.cleanup();
    if (this.stopped) {
      this.sink({ kind: "session.ended", reason: "stopped", exitCode: code, signal });
    } else if (code === 0) {
      this.sink({ kind: "session.ended", reason: "completed", exitCode: code, signal });
    } else {
      const summary = this.stderrTail.slice(-20).join("\n") || `进程退出 code=${code} signal=${signal}`;
      this.sink({ kind: "session.ended", reason: "exit", exitCode: code, signal, summary });
    }
  }

  private cleanup(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    try {
      rmSync(path.dirname(this.settingsPath), { recursive: true, force: true });
    } catch {
      // ignore
    }
    for (const fn of this.cleanupCallbacks) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    this.cleanupCallbacks = [];
    this.adapter.releaseRuntime(this.sessionId, this);
  }

  async dispose(): Promise<void> {
    if (!this.alive) return;
    this.stopped = true;
    this.child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.exited) this.child.kill("SIGKILL");
        resolve();
      }, 1500);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = "claude";
  readonly displayName = "Claude Code";
  readonly capabilities = CLAUDE_CAPABILITIES;
  private runtimes = new Map<string, ClaudeRuntime>();

  releaseRuntime(sessionId: string, runtime: ClaudeRuntime): void {
    if (this.runtimes.get(sessionId) === runtime) this.runtimes.delete(sessionId);
  }

  async probe(): Promise<ProbeResult> {
    const binary = resolveClaudeBinary();
    return new Promise((resolve) => {
      execFile(
        binary.command,
        [...binary.prefixArgs, "--version"],
        { timeout: 4000 },
        (err, stdout, stderr) => {
          if (err) {
            resolve({
              available: false,
              binary: binary.display,
              fidelity: this.capabilities.fidelity,
              approval: this.capabilities.approval,
              reason: err.code === "ENOENT" ? `未找到可执行文件: ${binary.display}` : err.message,
            });
            return;
          }
          const out = `${stdout}`.trim() || `${stderr}`.trim();
          const versionMatch = /(\d+\.\d+(?:\.\d+)?)/.exec(out);
          resolve({
            available: true,
            binary: binary.display,
            version: versionMatch ? versionMatch[1] : out.split(/\s+/)[0],
            fidelity: this.capabilities.fidelity,
            approval: this.capabilities.approval,
          });
        },
      );
    });
  }

  async discover(): Promise<DiscoveredSession[]> {
    const root = path.join(homedir(), ".claude", "projects");
    if (!existsSync(root)) return [];
    const found: DiscoveredSession[] = [];
    try {
      for (const projDir of readdirSync(root)) {
        const dir = path.join(root, projDir);
        let names: string[] = [];
        try {
          names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
        } catch {
          continue;
        }
        for (const file of names) {
          const full = path.join(dir, file);
          try {
            const st = statSync(full);
            const nativeId = file.replace(/\.jsonl$/, "");
            let projectPath: string | undefined;
            const firstLine = readFileSync(full, "utf8").split("\n", 1)[0];
            try {
              const first = JSON.parse(firstLine);
              projectPath = typeof first.cwd === "string" ? first.cwd : undefined;
            } catch {
              // ignore unreadable transcript line
            }
            found.push({
              nativeKey: `claude:${nativeId}`,
              projectPath,
              updatedAt: st.mtimeMs,
            });
          } catch {
            // ignore
          }
        }
      }
    } catch {
      return [];
    }
    return found.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 50);
  }

  private async startHookBridge(services: RuntimeServices): Promise<{
    server: Server;
    url: string;
    token: string;
  }> {
    const token = randomUUID();
    const server = createServer((req, res) => {
      if (req.method !== "POST" || !req.url?.startsWith("/hook")) {
        res.writeHead(404).end("{}");
        return;
      }
      if (req.headers["x-hook-token"] !== token) {
        res.writeHead(403).end("{}");
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          let payload: Record<string, any> = {};
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          } catch {
            payload = {};
          }
          const eventName = payload.hook_event_name;
          if (eventName === "PreToolUse" || eventName === "PermissionRequest") {
            const tool = String(payload.tool_name ?? "unknown");
            const input = (payload.tool_input ?? {}) as Record<string, unknown>;
            const command = summarizeApprovalInput(tool, input);
            let decision: "approve" | "reject" | "always_allow" = "reject";
            let answers: Record<string, string> | undefined;
            try {
              if (services.requestApprovalResult) {
                const result = await services.requestApprovalResult({ tool, command, input });
                decision = result.decision;
                answers = result.answers;
              } else {
                decision = await services.requestApproval({ tool, command, input });
              }
            } catch {
              decision = "reject";
            }
            const updatedInput =
              decision !== "reject" && isAskUserQuestionTool(tool) && answers
                ? { ...input, answers }
                : undefined;
            const out = buildHookOutput(eventName, decision, undefined, updatedInput);
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
          } else {
            res.writeHead(200, { "content-type": "application/json" }).end("{}");
          }
        })();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("hook bridge listen failed");
    return { server, url: `http://127.0.0.1:${addr.port}/hook`, token };
  }

  private writeSettings(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "agent-console-hook-"));
    const settingsPath = path.join(dir, "settings.json");
    const hookCommand = `"${process.execPath}" "${FORWARDER_PATH}"`;
    const hook = [{ type: "command", command: hookCommand }];
    const settings = {
      hooks: {
        PreToolUse: [{ matcher: "*", hooks: hook }],
        PermissionRequest: [{ matcher: "*", hooks: hook }],
        SessionStart: [{ hooks: hook }],
        Stop: [{ hooks: hook }],
      },
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    return settingsPath;
  }

  private async launch(opts: {
    sessionId: string;
    projectPath: string;
    nativeSessionId?: string;
    model?: string;
    sink: SignalSink;
    services: RuntimeServices;
    resume: boolean;
  }): Promise<ClaudeRuntime> {
    const dangerMode = process.env.CLAUDE_DANGEROUS_MODE === "1";
    const hook = await this.startHookBridge(opts.services);
    const settingsPath = this.writeSettings();
    const binary = resolveClaudeBinary();
    let runtime: ClaudeRuntime;
    try {
      runtime = new ClaudeRuntime(this, {
        sessionId: opts.sessionId,
        projectPath: opts.projectPath,
        nativeSessionId: opts.nativeSessionId,
        model: opts.model,
        sink: opts.sink,
        services: opts.services,
        hookUrl: hook.url,
        hookToken: hook.token,
        settingsPath,
        dangerMode,
        binary,
      });
    } catch (err) {
      hook.server.close();
      rmSync(path.dirname(settingsPath), { recursive: true, force: true });
      throw err;
    }
    runtime.onCleanup(() => hook.server.close());
    this.runtimes.set(opts.sessionId, runtime);
    return runtime;
  }

  async spawn(opts: SpawnOptions): Promise<AdapterSession> {
    if (!this.capabilities.spawn) throw new UnsupportedCapabilityError(this.id, "spawn");
    const existing = this.runtimes.get(opts.sessionId);
    if (existing?.alive) return existing;
    const native = opts.resumeNativeKey?.replace(/^claude:/, "");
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
    const native = session.nativeKey?.startsWith("claude:")
      ? session.nativeKey.slice("claude:".length)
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

  async control(
    sessionId: string,
    action: ControlAction,
    args?: Record<string, unknown>,
  ): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return;
    await runtime.control(action, args);
  }
}

export function createClaudeAdapter(): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter();
}
