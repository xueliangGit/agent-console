import type {
  AskUserQuestionItem,
  BlockedReason,
  Capabilities,
  DiffFile,
  Risk,
  Session,
  SessionStatus,
  Step,
  Usage,
} from "@agent-console/protocol";

export type ApprovalDecision = "approve" | "reject" | "always_allow";

export interface ApprovalRequest {
  tool: string;
  command: string;
  risk?: Risk;
  input?: unknown;
}

export interface ApprovalResult {
  decision: ApprovalDecision;
  approvalId: string;
  questions?: AskUserQuestionItem[];
  answers?: Record<string, string>;
}

export interface RuntimeServices {
  requestApproval(req: ApprovalRequest): Promise<ApprovalDecision>;
  requestApprovalResult?(req: ApprovalRequest): Promise<ApprovalResult>;
}

export type RawSignal =
  | { kind: "status"; status: SessionStatus; step?: Step | null; blockedReason?: BlockedReason | null }
  | { kind: "message.delta"; messageId: string; delta: string }
  | { kind: "message.final"; messageId: string; content: string; role?: "assistant" | "user" | "system"; interrupted?: boolean; clientMessageId?: string }
  | { kind: "tool.requested"; toolCallId: string; tool: string; command?: string; input?: unknown }
  | { kind: "tool.result"; toolCallId: string; ok: boolean; output?: string; summary?: string }
  | { kind: "diff.updated"; files: DiffFile[]; summary?: string }
  | { kind: "approval.requested"; tool: string; command: string; risk?: Risk; input?: unknown }
  | {
      kind: "session.ended";
      reason: "exit" | "stopped" | "completed" | "error";
      exitCode?: number | null;
      signal?: string | null;
      summary?: string;
    }
  | { kind: "subagent.spawned"; nativeId?: string; title?: string }
  | { kind: "message.rejected"; reason: "input_too_large" | "unsupported" | "agent_auth_unavailable"; actualLength?: number; limit?: number }
  | { kind: "usage"; usage: Usage; model?: string; contextUsage?: number }
  | { kind: "meta"; nativeKey?: string; model?: string; dangerMode?: boolean; capabilities?: Partial<Capabilities> }
  | { kind: "raw"; text: string };

export type SignalSink = (signal: RawSignal) => void;

export interface ProbeResult {
  available: boolean;
  version?: string;
  binary?: string;
  fidelity?: Capabilities["fidelity"];
  approval?: Capabilities["approval"];
  reason?: string;
}

export interface DiscoveredSession {
  nativeKey: string;
  title?: string;
  projectPath?: string;
  updatedAt?: number;
}

export interface SpawnOptions {
  sessionId: string;
  projectPath: string;
  title?: string;
  initialPrompt?: string;
  resumeNativeKey?: string;
  model?: string;
  sink: SignalSink;
  services: RuntimeServices;
}

export type ControlAction = "interrupt" | "stop";

export interface AdapterSession {
  sessionId: string;
  readonly nativeKey?: string;
  readonly alive: boolean;
  send(text: string): Promise<void>;
  control(action: ControlAction, args?: Record<string, unknown>): Promise<void>;
  dispose(): Promise<void>;
}

export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: Capabilities;
  probe(): Promise<ProbeResult>;
  discover(): Promise<DiscoveredSession[]>;
  attach(session: Session, sink: SignalSink, services: RuntimeServices): Promise<AdapterSession>;
  send(sessionId: string, text: string): Promise<void>;
  control(sessionId: string, action: ControlAction, args?: Record<string, unknown>): Promise<void>;
  spawn(opts: SpawnOptions): Promise<AdapterSession>;
}

export class UnsupportedCapabilityError extends Error {
  readonly code = "unsupported_capability" as const;
  constructor(agent: string, capability: string) {
    super(`${agent} 不支持能力: ${capability}`);
    this.name = "UnsupportedCapabilityError";
  }
}

export class AdapterError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}
