import { z } from "zod";
import {
  AllowRuleSchema,
  ApprovalSchema,
  BootstrapSnapshotSchema,
  CommandAckSchema,
  CommandSchema,
  ErrorInfoSchema,
  EventSchema,
  HostSchema,
  LocalSessionsReportSchema,
  PROTOCOL_VERSION,
  type ErrorInfo,
} from "./models.js";

const envelopeBase = {
  v: z.literal(PROTOCOL_VERSION),
  id: z.string().min(1),
  ts: z.number().int().nonnegative(),
};

export const HelloPayloadSchema = z.object({
  role: z.enum(["host", "client"]),
  hostId: z.string().optional(),
  name: z.string().optional(),
  os: z.string().optional(),
  arch: z.string().optional(),
  agentVersion: z.string().optional(),
  channel: z.enum(["stable", "beta"]).optional(),
  token: z.string().optional(),
  lastSeq: z.record(z.number().int().nonnegative()).optional(),
  resume: z.boolean().optional(),
});
export type HelloPayload = z.infer<typeof HelloPayloadSchema>;

export const DeviceInfoSchema = z.object({
  deviceId: z.string().min(1),
  clientId: z.string().optional(),
  clientName: z.string().nullable().optional(),
  pairedAt: z.number().int().nonnegative().optional(),
  lastSeenAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
  online: z.boolean().optional(),
  hostIds: z.array(z.string()).optional(),
});
export type DeviceInfo = z.infer<typeof DeviceInfoSchema>;

export const HelloOkPayloadSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  hostId: z.string().optional(),
  connectionId: z.string().min(1),
  heartbeatIntervalMs: z.number().int().positive().default(20_000),
  heartbeatJitterMs: z.number().int().nonnegative().default(5_000),
  push: z.enum(["webpush", "none"]).default("none"),
  resume: z.boolean().optional(),
  replay: z.record(z.number().int().nonnegative()).optional(),
  snapshot: BootstrapSnapshotSchema.optional(),
  device: DeviceInfoSchema.optional(),
});
export type HelloOkPayload = z.infer<typeof HelloOkPayloadSchema>;

export const EventMessagePayloadSchema = z.object({
  events: z.array(EventSchema).min(1),
});
export type EventMessagePayload = z.infer<typeof EventMessagePayloadSchema>;

export const CommandMessagePayloadSchema = CommandSchema;

export const AckPayloadSchema = z.object({
  refId: z.string().optional(),
  ok: z.boolean(),
  command: CommandAckSchema.optional(),
  error: ErrorInfoSchema.optional(),
  result: z.unknown().optional(),
});
export type AckPayload = z.infer<typeof AckPayloadSchema>;

export const PingPayloadSchema = z.object({
  ts: z.number().int().nonnegative(),
});
export type PingPayload = z.infer<typeof PingPayloadSchema>;

export const PongPayloadSchema = z.object({
  ts: z.number().int().nonnegative(),
  echoTs: z.number().int().nonnegative().optional(),
});
export type PongPayload = z.infer<typeof PongPayloadSchema>;

export const SnapshotPayloadSchema = z.object({
  host: HostSchema,
  approvals: z.array(ApprovalSchema).default([]),
  allowRules: z.array(AllowRuleSchema).default([]),
  localSessions: LocalSessionsReportSchema.optional(),
});
export type SnapshotPayload = z.infer<typeof SnapshotPayloadSchema>;

export const ErrorPayloadSchema = ErrorInfoSchema;
export type ErrorPayload = ErrorInfo;

export const HelloMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("hello"),
  payload: HelloPayloadSchema,
});
export const HelloOkMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("hello.ok"),
  payload: HelloOkPayloadSchema,
});
export const EventMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("event"),
  payload: EventMessagePayloadSchema,
});
export const CommandMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("command"),
  payload: CommandMessagePayloadSchema,
});
export const AckMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("ack"),
  payload: AckPayloadSchema,
});
export const PingMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("ping"),
  payload: PingPayloadSchema,
});
export const PongMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("pong"),
  payload: PongPayloadSchema,
});
export const ErrorMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("error"),
  payload: ErrorPayloadSchema,
});
export const SnapshotMessageSchema = z.object({
  ...envelopeBase,
  type: z.literal("snapshot"),
  payload: SnapshotPayloadSchema,
});

export const ProtocolMessageSchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  HelloOkMessageSchema,
  EventMessageSchema,
  CommandMessageSchema,
  AckMessageSchema,
  PingMessageSchema,
  PongMessageSchema,
  ErrorMessageSchema,
  SnapshotMessageSchema,
]);
export type ProtocolMessage = z.infer<typeof ProtocolMessageSchema>;
export type ProtocolMessageType = ProtocolMessage["type"];

export type MessageOf<T extends ProtocolMessageType> = Extract<ProtocolMessage, { type: T }>;

export function makeMessage<T extends ProtocolMessageType>(
  type: T,
  payload: MessageOf<T>["payload"],
  opts?: { id?: string; ts?: number },
): MessageOf<T> {
  return {
    v: PROTOCOL_VERSION,
    type,
    id: opts?.id ?? globalThis.crypto.randomUUID(),
    ts: opts?.ts ?? Date.now(),
    payload,
  } as MessageOf<T>;
}

export function parseMessage(raw: unknown): ProtocolMessage {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return ProtocolMessageSchema.parse(value);
}

export function safeParseMessage(
  raw: unknown,
): { success: true; data: ProtocolMessage } | { success: false; error: z.ZodError | Error } {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    const parsed = ProtocolMessageSchema.safeParse(value);
    if (!parsed.success) return { success: false, error: parsed.error };
    return { success: true, data: parsed.data };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

export function encodeMessage(message: ProtocolMessage): string {
  return JSON.stringify(message);
}

export function protocolMismatchError(requiredVersion: number): ErrorInfo {
  return {
    code: "protocol_mismatch",
    message: `协议版本不匹配，需要 v${requiredVersion}`,
    requiredVersion,
  };
}
