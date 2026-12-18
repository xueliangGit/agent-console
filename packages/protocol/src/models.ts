import { z } from "zod";

export const PROTOCOL_VERSION = 1;

export const SESSION_STATUSES = [
  "starting",
  "idle",
  "running",
  "waiting_approval",
  "waiting_input",
  "done",
  "failed",
] as const;
export const SessionStatusSchema = z.enum(SESSION_STATUSES);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ALLOWED_SESSION_TRANSITIONS: Record<SessionStatus, readonly SessionStatus[]> = {
  starting: ["idle", "running", "failed"],
  idle: ["running", "done"],
  running: ["waiting_approval", "waiting_input", "idle", "done", "failed"],
  waiting_approval: ["running", "waiting_input", "idle", "done", "failed"],
  waiting_input: ["running", "waiting_approval", "idle", "done", "failed"],
  done: [],
  failed: [],
};

export function canTransitionSession(from: SessionStatus, to: SessionStatus): boolean {
  if (from === to) return true;
  return ALLOWED_SESSION_TRANSITIONS[from].includes(to);
}

export const HostStatusSchema = z.enum(["online", "offline"]);
export type HostStatus = z.infer<typeof HostStatusSchema>;

export const FidelitySchema = z.enum(["exact", "structured", "rough"]);
export type Fidelity = z.infer<typeof FidelitySchema>;

export const ApprovalModeSchema = z.enum(["native", "pty", "none"]);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const ApprovalShapeSchema = z.enum(["binomial", "trinomial"]);
export type ApprovalShape = z.infer<typeof ApprovalShapeSchema>;

export const CapabilitiesSchema = z
  .object({
    attachExisting: z.boolean().default(false),
    spawn: z.boolean().default(false),
    fidelity: FidelitySchema.default("rough"),
    approval: ApprovalModeSchema.default("none"),
    approvalShape: ApprovalShapeSchema.default("binomial"),
    diff: z.boolean().default(false),
    tokenUsage: z.boolean().default(false),
    modelSwitch: z.boolean().default(false),
    interrupt: z.boolean().default(false),
    resume: z.boolean().default(false),
    subagents: z.boolean().default(false),
  })
  .passthrough();
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const StepSchema = z
  .object({
    kind: z.string(),
    label: z.string().optional(),
    tool: z.string().optional(),
    detail: z.string().optional(),
    startedAt: z.number().int().nonnegative().optional(),
  })
  .passthrough();
export type Step = z.infer<typeof StepSchema>;

export const BlockedReasonSchema = z.enum([
  "auth_required",
  "login_expired",
  "subscription_expired",
  "quota_exhausted",
  "model_unavailable",
]);
export type BlockedReason = z.infer<typeof BlockedReasonSchema>;

export const UsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().optional(),
});
export type Usage = z.infer<typeof UsageSchema>;

export const TitleSourceSchema = z.enum(["user", "first_message", "auto"]);
export type TitleSource = z.infer<typeof TitleSourceSchema>;

export const SESSION_SEQ_RETENTION = 200;
export const IDEMPOTENCY_WINDOW = 100;
export const APPROVAL_TTL_MS = 8 * 60 * 1000;
export const ALWAYS_ALLOW_TTL_MS = 24 * 60 * 60 * 1000;
export const HEARTBEAT_INTERVAL_MS = 20_000;
export const HEARTBEAT_JITTER_MS = 5_000;
export const HOST_ONLINE_TTL_MS = 60_000;

export const SessionSchema = z
  .object({
    sessionId: z.string().min(1),
    hostId: z.string().min(1),
    agent: z.string().min(1),
    title: z.string(),
    projectPath: z.string(),
    projectId: z.string().min(1),
    remoteOrigin: z.string().optional(),
    status: SessionStatusSchema,
    step: StepSchema.nullable().optional(),
    model: z.string().optional(),
    contextUsage: z.number().min(0).max(1).default(0),
    startedAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    lastSeq: z.number().int().nonnegative().default(0),
    unread: z.number().int().nonnegative().default(0),
    pendingApprovals: z.array(z.string()).default([]),
    threadId: z.string().optional(),
    nativeKey: z.string().optional(),
    parentSessionId: z.string().optional(),
    titleSource: TitleSourceSchema.default("auto"),
    archivedAt: z.number().int().nonnegative().nullable().optional(),
    capabilities: CapabilitiesSchema,
    localUser: z.string().optional(),
    dangerMode: z.boolean().default(false),
    blockedReason: BlockedReasonSchema.nullable().optional(),
    gapAfterSnapshot: z.boolean().optional(),
    usage: UsageSchema.optional(),
    extra: z.record(z.unknown()).optional(),
  })
  .passthrough();
export type Session = z.infer<typeof SessionSchema>;

export const HostSchema = z
  .object({
    hostId: z.string().min(1),
    name: z.string().min(1),
    os: z.string().min(1),
    arch: z.string().min(1),
    agentVersion: z.string().min(1),
    status: HostStatusSchema,
    lastSeenAt: z.number().int().nonnegative(),
    ownerId: z.string().optional(),
    tags: z.array(z.string()).default([]),
    channel: z.enum(["stable", "beta"]).default("stable"),
    revokedAt: z.number().int().nonnegative().nullable().optional(),
    clockSkewMs: z.number().int().optional(),
    sessions: z.array(SessionSchema).default([]),
  })
  .passthrough();
export type Host = z.infer<typeof HostSchema>;

export const RISKS = ["low", "medium", "high"] as const;
export const RiskSchema = z.enum(RISKS);
export type Risk = z.infer<typeof RiskSchema>;

export const ApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "expired",
  "superseded",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const AskUserQuestionOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().default(""),
  preview: z.string().optional(),
});
export type AskUserQuestionOption = z.infer<typeof AskUserQuestionOptionSchema>;

export const AskUserQuestionItemSchema = z.object({
  question: z.string().min(1),
  header: z.string().default(""),
  options: z.array(AskUserQuestionOptionSchema).default([]),
  multiSelect: z.boolean().default(false),
});
export type AskUserQuestionItem = z.infer<typeof AskUserQuestionItemSchema>;

export const ApprovalSchema = z.object({
  approvalId: z.string().min(1),
  sessionId: z.string().min(1),
  tool: z.string().min(1),
  command: z.string(),
  risk: RiskSchema,
  status: ApprovalStatusSchema,
  expiresAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  revision: z.number().int().positive().default(1),
  decidedOn: z.string().optional(),
  decidedBy: z.string().optional(),
  reason: z.string().optional(),
  questions: z.array(AskUserQuestionItemSchema).optional(),
  answers: z.record(z.string(), z.string()).optional(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const AllowRuleSchema = z.object({
  ruleId: z.string().min(1),
  sessionId: z.string().optional(),
  tool: z.string().min(1),
  commandPattern: z.string(),
  sourceApprovalId: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable().optional(),
});
export type AllowRule = z.infer<typeof AllowRuleSchema>;

export const AttachmentRefSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  mime: z.string(),
  size: z.number().int().nonnegative(),
  hash: z.string(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const MessageFinalRoleSchema = z.enum(["assistant", "user", "system"]);
export type MessageFinalRole = z.infer<typeof MessageFinalRoleSchema>;

export const DiffFileSchema = z.object({
  path: z.string(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
});
export type DiffFile = z.infer<typeof DiffFileSchema>;

const eventBase = {
  seq: z.number().int().positive(),
  sessionId: z.string().min(1),
  ts: z.number().int().nonnegative(),
  receivedAt: z.number().int().nonnegative().optional(),
};

export const MessageDeltaEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.delta"),
  payload: z.object({
    messageId: z.string().min(1),
    delta: z.string(),
  }),
});

export const MessageFinalEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.final"),
  payload: z.object({
    messageId: z.string().min(1),
    content: z.string(),
    role: MessageFinalRoleSchema.default("assistant"),
    interrupted: z.boolean().optional(),
    clientMessageId: z.string().optional(),
  }),
});

export const ToolRequestedEventSchema = z.object({
  ...eventBase,
  type: z.literal("tool.requested"),
  payload: z.object({
    toolCallId: z.string().min(1),
    tool: z.string().min(1),
    input: z.unknown().optional(),
    command: z.string().optional(),
  }),
});

export const ToolResultEventSchema = z.object({
  ...eventBase,
  type: z.literal("tool.result"),
  payload: z.object({
    toolCallId: z.string().min(1),
    ok: z.boolean(),
    output: z.string().optional(),
    summary: z.string().optional(),
  }),
});

export const DiffUpdatedEventSchema = z.object({
  ...eventBase,
  type: z.literal("diff.updated"),
  payload: z.object({
    files: z.array(DiffFileSchema),
    summary: z.string().optional(),
  }),
});

export const ApprovalRequestedEventSchema = z.object({
  ...eventBase,
  type: z.literal("approval.requested"),
  payload: z.object({
    approval: ApprovalSchema,
  }),
});

export const ApprovalResolvedEventSchema = z.object({
  ...eventBase,
  type: z.literal("approval.resolved"),
  payload: z.object({
    approvalId: z.string().min(1),
    status: z.enum(["approved", "rejected", "expired", "superseded"]),
    revision: z.number().int().positive(),
    decidedOn: z.string().optional(),
    decidedBy: z.string().optional(),
    reason: z.string().optional(),
  }),
});

export const SessionStatusEventSchema = z.object({
  ...eventBase,
  type: z.literal("session.status"),
  payload: z.object({
    status: SessionStatusSchema,
    step: StepSchema.nullable().optional(),
    blockedReason: BlockedReasonSchema.nullable().optional(),
  }),
});

export const SessionEndedEventSchema = z.object({
  ...eventBase,
  type: z.literal("session.ended"),
  payload: z.object({
    reason: z.enum(["exit", "stopped", "completed", "error"]),
    exitCode: z.number().int().nullable().optional(),
    signal: z.string().nullable().optional(),
    summary: z.string().optional(),
  }),
});

export const HostStatusEventSchema = z.object({
  ...eventBase,
  type: z.literal("host.status"),
  payload: z.object({
    hostId: z.string().min(1),
    status: HostStatusSchema,
    lastSeenAt: z.number().int().nonnegative(),
    clockSkewMs: z.number().int().optional(),
  }),
});

export const SubagentSpawnedEventSchema = z.object({
  ...eventBase,
  type: z.literal("subagent.spawned"),
  payload: z.object({
    childSessionId: z.string().min(1),
    parentSessionId: z.string().min(1),
    nativeId: z.string().optional(),
    title: z.string().optional(),
  }),
});

export const MessageRejectedEventSchema = z.object({
  ...eventBase,
  type: z.literal("message.rejected"),
  payload: z.object({
    messageId: z.string().optional(),
    reason: z.enum(["input_too_large", "unsupported", "agent_auth_unavailable"]),
    actualLength: z.number().int().nonnegative().optional(),
    limit: z.number().int().nonnegative().optional(),
  }),
});

export const AllowListEventSchema = z.object({
  ...eventBase,
  type: z.literal("allow.list"),
  payload: z.object({
    rules: z.array(AllowRuleSchema),
  }),
});

export const EventSchema = z.discriminatedUnion("type", [
  MessageDeltaEventSchema,
  MessageFinalEventSchema,
  ToolRequestedEventSchema,
  ToolResultEventSchema,
  DiffUpdatedEventSchema,
  ApprovalRequestedEventSchema,
  ApprovalResolvedEventSchema,
  SessionStatusEventSchema,
  SessionEndedEventSchema,
  HostStatusEventSchema,
  SubagentSpawnedEventSchema,
  MessageRejectedEventSchema,
  AllowListEventSchema,
]);
export type Event = z.infer<typeof EventSchema>;
export type EventType = Event["type"];
export const EVENT_TYPES = [
  "message.delta",
  "message.final",
  "tool.requested",
  "tool.result",
  "diff.updated",
  "approval.requested",
  "approval.resolved",
  "session.status",
  "session.ended",
  "host.status",
  "subagent.spawned",
  "message.rejected",
  "allow.list",
] as const;

const commandBase = {
  cmdId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  hostId: z.string().min(1),
  sessionId: z.string().min(1).nullable().default(null),
  issuedBy: z.string().min(1),
  issuedAt: z.number().int().nonnegative(),
};

export const COMMAND_ACTIONS = [
  "send_message",
  "approve",
  "reject",
  "always_allow",
  "stop",
  "new_session",
  "resume",
  "revoke_allow",
] as const;
export type CommandAction = (typeof COMMAND_ACTIONS)[number];

export const CommandSchema = z.discriminatedUnion("action", [
  z.object({
    ...commandBase,
    action: z.literal("send_message"),
    args: z.object({
      text: z.string().min(1).max(20_000),
      attachments: z.array(AttachmentRefSchema).optional(),
      clientMessageId: z.string().optional(),
    }),
  }),
  z.object({
    ...commandBase,
    action: z.literal("approve"),
    args: z.object({
      approvalId: z.string().min(1),
      expectedRevision: z.number().int().positive().optional(),
      answers: z.record(z.string(), z.string()).optional(),
    }),
  }),
  z.object({
    ...commandBase,
    action: z.literal("reject"),
    args: z.object({
      approvalId: z.string().min(1),
      expectedRevision: z.number().int().positive().optional(),
      reason: z.string().optional(),
    }),
  }),
  z.object({
    ...commandBase,
    action: z.literal("always_allow"),
    args: z.object({
      approvalId: z.string().min(1),
      expectedRevision: z.number().int().positive().optional(),
      scope: z
        .object({
          tool: z.string().optional(),
          commandPattern: z.string().optional(),
        })
        .optional(),
    }),
  }),
  z.object({
    ...commandBase,
    action: z.literal("stop"),
    args: z
      .object({
        expectedStatus: z.enum(["running", "waiting_approval", "waiting_input", "idle"]).optional(),
      })
      .default({}),
  }),
  z.object({
    ...commandBase,
    action: z.literal("new_session"),
    args: z.object({
      agent: z.string().min(1),
      projectPath: z.string().min(1),
      title: z.string().optional(),
      initialPrompt: z.string().max(20_000).optional(),
      resumeNativeKey: z.string().min(1).optional(),
    }),
  }),
  z.object({
    ...commandBase,
    action: z.literal("resume"),
    args: z.object({}).passthrough().default({}),
  }),
  z.object({
    ...commandBase,
    action: z.literal("revoke_allow"),
    args: z.object({ ruleId: z.string().min(1) }),
  }),
]);
export type Command = z.infer<typeof CommandSchema>;

export const ErrorCodeSchema = z.enum([
  "auth_expired",
  "host_offline",
  "session_not_found",
  "approval_expired",
  "duplicate_command",
  "rate_limited",
  "protocol_mismatch",
  "approval_conflict",
  "upstream_throttled",
  "agent_auth_unavailable",
  "host_revoked",
  "seq_gap",
  "input_too_large",
  "invalid_command",
  "unsupported_capability",
  "internal_error",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ErrorInfoSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
  requiredVersion: z.number().int().optional(),
});
export type ErrorInfo = z.infer<typeof ErrorInfoSchema>;

export const CommandAckStatusSchema = z.enum(["accepted", "duplicate", "rejected"]);
export const CommandAckSchema = z.object({
  cmdId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  status: CommandAckStatusSchema,
  result: z.unknown().optional(),
  error: ErrorInfoSchema.optional(),
});
export type CommandAck = z.infer<typeof CommandAckSchema>;

export const LocalSessionStatusSchema = z.enum([
  "running",
  "waiting_approval",
  "waiting_input",
  "idle",
  "unknown",
]);
export type LocalSessionStatus = z.infer<typeof LocalSessionStatusSchema>;

export const LocalSessionProgressSchema = z
  .object({
    messageCount: z.number().int().nonnegative().optional(),
    userMessageCount: z.number().int().nonnegative().optional(),
    assistantMessageCount: z.number().int().nonnegative().optional(),
    stepCount: z.number().int().nonnegative().optional(),
    toolCallCount: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    estimatedCostUsd: z.number().nonnegative().optional(),
    lastSeq: z.number().int().nonnegative().optional(),
  })
  .passthrough();
export type LocalSessionProgress = z.infer<typeof LocalSessionProgressSchema>;

export const LocalSessionApprovalInfoSchema = z
  .object({
    approvalId: z.string().min(1),
    sessionId: z.string().default(""),
    tool: z.string().min(1),
    command: z.string().default(""),
    risk: z.string().default("low"),
    status: z.string().default("pending"),
    revision: z.number().int().positive().default(1),
    expiresAt: z.number().int().nonnegative().default(0),
    createdAt: z.number().int().nonnegative().default(0),
    reason: z.string().optional(),
    decidedOn: z.string().optional(),
    questions: z.array(AskUserQuestionItemSchema).optional(),
    answers: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();
export type LocalSessionApprovalInfo = z.infer<typeof LocalSessionApprovalInfoSchema>;

export const LocalSessionSchema = z
  .object({
    id: z.string().min(1),
    cli: z.string().min(1),
    cliDisplayName: z.string().default(""),
    sessionId: z.string().default(""),
    title: z.string().default(""),
    projectPath: z.string().optional(),
    cwd: z.string().optional(),
    status: LocalSessionStatusSchema.default("unknown"),
    statusSource: z.string().default(""),
    evidence: z.array(z.string()).default([]),
    approvalKnown: z.boolean().default(false),
    needsApproval: z.boolean().default(false),
    approvalHint: z.string().optional(),
    stale: z.boolean().default(false),
    updatedAt: z.number().int().nonnegative().default(0),
    lastActivityAt: z.number().int().nonnegative().default(0),
    createdAt: z.number().int().nonnegative().optional(),
    sourcePath: z.string().optional(),
    progress: LocalSessionProgressSchema.optional(),
    resumable: z.boolean().default(false),
    importBlockedReason: z.string().optional(),
    notes: z.string().optional(),
    origin: z.enum(["external-terminal"]).optional(),
    hostSessionId: z.string().optional(),
    pendingApprovals: z.array(LocalSessionApprovalInfoSchema).default([]),
    lastApproval: LocalSessionApprovalInfoSchema.optional(),
  })
  .passthrough();
export type LocalSession = z.infer<typeof LocalSessionSchema>;

export const LocalSessionScanErrorSchema = z.object({
  cli: z.string(),
  message: z.string(),
});
export type LocalSessionScanError = z.infer<typeof LocalSessionScanErrorSchema>;

export const LocalSessionStatusCountsSchema = z.object({
  total: z.number().int().nonnegative().default(0),
  running: z.number().int().nonnegative().default(0),
  waiting_approval: z.number().int().nonnegative().default(0),
  waiting_input: z.number().int().nonnegative().default(0),
  idle: z.number().int().nonnegative().default(0),
  unknown: z.number().int().nonnegative().default(0),
  stale: z.number().int().nonnegative().default(0),
  external: z.number().int().nonnegative().default(0),
});
export type LocalSessionStatusCounts = z.infer<typeof LocalSessionStatusCountsSchema>;

export const LocalSessionsReportSchema = z
  .object({
    generatedAt: z.number().int().nonnegative().default(0),
    sessions: z.array(LocalSessionSchema).default([]),
    errors: z.array(LocalSessionScanErrorSchema).default([]),
    counts: z.record(z.string(), z.number()).default({}),
    statusCounts: LocalSessionStatusCountsSchema.optional(),
    partial: z.boolean().default(false),
    total: z.number().int().nonnegative().default(0),
    returned: z.number().int().nonnegative().default(0),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().nonnegative().default(0),
    truncated: z.boolean().default(false),
    hasMore: z.boolean().default(false),
  })
  .passthrough();
export type LocalSessionsReport = z.infer<typeof LocalSessionsReportSchema>;

export const HostLocalSessionsSchema = LocalSessionsReportSchema.extend({
  hostId: z.string().min(1),
});
export type HostLocalSessions = z.infer<typeof HostLocalSessionsSchema>;

export const BootstrapSnapshotSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  serverTs: z.number().int().nonnegative(),
  host: HostSchema,
  hosts: z.array(HostSchema),
  approvals: z.array(ApprovalSchema).default([]),
  allowRules: z.array(AllowRuleSchema).default([]),
  localSessions: z.array(HostLocalSessionsSchema).default([]),
  lastSeq: z.record(z.number().int().nonnegative()).default({}),
  push: z.enum(["webpush", "none"]).default("none"),
  focusSessionId: z.string().optional(),
  focusApprovalId: z.string().optional(),
});
export type BootstrapSnapshot = z.infer<typeof BootstrapSnapshotSchema>;

export const ResyncRequestSchema = z.object({
  hostId: z.string().min(1),
  afterSeq: z.record(z.number().int().nonnegative()).default({}),
});
export type ResyncRequest = z.infer<typeof ResyncRequestSchema>;

export const ResyncResponseSchema = z.object({
  mode: z.enum(["delta", "needSnapshot"]),
  events: z.array(EventSchema).default([]),
  sessions: z.array(SessionSchema).optional(),
  approvals: z.array(ApprovalSchema).optional(),
  allowRules: z.array(AllowRuleSchema).optional(),
  lastSeq: z.record(z.number().int().nonnegative()).default({}),
  omittedCount: z.number().int().nonnegative().default(0),
  serverTs: z.number().int().nonnegative(),
});
export type ResyncResponse = z.infer<typeof ResyncResponseSchema>;
