import type { AskUserQuestionItem } from "@agent-console/protocol";

export interface LocalSessionApprovalInfo {
  approvalId: string;
  sessionId: string;
  tool: string;
  command: string;
  risk: string;
  status: string;
  revision: number;
  expiresAt: number;
  createdAt: number;
  reason?: string;
  decidedOn?: string;
  questions?: AskUserQuestionItem[];
  answers?: Record<string, string>;
}

export interface LocalExternalSessionOverlay {
  externalSessionId: string;
  hostSessionId: string;
  cli: string;
  title?: string;
  projectPath?: string;
  pid?: number;
  updatedAt: number;
  pendingApprovals: LocalSessionApprovalInfo[];
  lastApproval?: LocalSessionApprovalInfo;
}

export const LOCAL_CLI_IDS = [
  "claude",
  "cbc",
  "qodercli",
  "agy",
  "dsh",
  "opencode",
  "codex",
  "gemini",
] as const;

export type LocalCliId = (typeof LOCAL_CLI_IDS)[number];

export const LOCAL_CLI_DISPLAY_NAMES: Record<LocalCliId, string> = {
  claude: "Claude Code",
  cbc: "CodeBuddy Code (cbc)",
  qodercli: "Qoder CLI",
  agy: "Agy",
  dsh: "DeepSeek Harness (dsh)",
  opencode: "OpenCode",
  codex: "Codex CLI",
  gemini: "Gemini CLI",
};

export const LOCAL_SESSION_STATUSES = [
  "running",
  "waiting_approval",
  "waiting_input",
  "idle",
  "unknown",
] as const;

export type LocalSessionStatus = (typeof LOCAL_SESSION_STATUSES)[number];

export interface LocalSessionProgress {
  messageCount?: number;
  userMessageCount?: number;
  assistantMessageCount?: number;
  stepCount?: number;
  toolCallCount?: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
  lastSeq?: number;
}

export interface LocalSession {
  id: string;
  cli: LocalCliId;
  cliDisplayName: string;
  sessionId: string;
  title: string;
  projectPath?: string;
  cwd?: string;
  status: LocalSessionStatus;
  statusSource: string;
  evidence: string[];
  approvalKnown: boolean;
  needsApproval: boolean;
  approvalHint?: string;
  stale: boolean;
  updatedAt: number;
  lastActivityAt: number;
  createdAt?: number;
  sourcePath?: string;
  progress?: LocalSessionProgress;
  resumable: boolean;
  importBlockedReason?: string;
  notes?: string;
  origin?: "external-terminal";
  hostSessionId?: string;
  pendingApprovals?: LocalSessionApprovalInfo[];
  lastApproval?: LocalSessionApprovalInfo;
}

export interface ProcessEntry {
  pid: number;
  command: string;
}

export interface LocalSessionScanOptions {
  homeDir?: string;
  now?: number;
  clis?: string[];
  refresh?: boolean;
  maxPerCli?: number;
  pidAlive?: (pid: number) => boolean;
  listProcesses?: () => Promise<ProcessEntry[]>;
  limit?: number;
  offset?: number;
}

export interface LocalSessionScanError {
  cli: string;
  message: string;
}

export interface LocalSessionStatusCounts {
  total: number;
  running: number;
  waiting_approval: number;
  waiting_input: number;
  idle: number;
  unknown: number;
  stale: number;
  external: number;
}

export interface LocalSessionScanResult {
  generatedAt: number;
  sessions: LocalSession[];
  errors: LocalSessionScanError[];
  counts: Record<string, number>;
  statusCounts?: LocalSessionStatusCounts;
  partial: boolean;
  total: number;
  returned: number;
  offset: number;
  limit: number;
  truncated: boolean;
  hasMore: boolean;
}

export function isLocalCliId(value: string): value is LocalCliId {
  return (LOCAL_CLI_IDS as readonly string[]).includes(value);
}
