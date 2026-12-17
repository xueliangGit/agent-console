import { CapabilitiesSchema, type Capabilities } from "@agent-console/protocol";
import { TurnAgentAdapter, extractUsage, type TurnEventTarget } from "./turn-based.js";

const OPENCODE_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
  attachExisting: true,
  spawn: true,
  fidelity: "structured",
  approval: "none",
  approvalShape: "binomial",
  diff: false,
  tokenUsage: false,
  modelSwitch: true,
  interrupt: false,
  resume: true,
  subagents: false,
});

function stringify(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function handleOpencodeEvent(event: Record<string, any>, target: TurnEventTarget): void {
  const sid = event.sessionID ?? event.session_id ?? event.sessionId ?? event.session;
  if (typeof sid === "string" && sid) target.setSessionId(sid);
  const type = typeof event.type === "string" ? event.type : "";
  const part = event.part && typeof event.part === "object" ? event.part : undefined;
  const partType = typeof part?.type === "string" ? part.type : "";

  if (type === "tool" || type === "tool_use" || type === "tool_call" || partType === "tool") {
    const toolPart = partType === "tool" ? part : undefined;
    const id = String(
      event.id ?? event.tool_call_id ?? event.callID ?? toolPart?.callID ?? toolPart?.id ?? `tool_${Date.now()}`,
    );
    const name = String(
      event.name ?? event.tool ?? event.tool_name ?? toolPart?.tool ?? toolPart?.name ?? "unknown",
    );
    let input = event.input ?? event.arguments ?? toolPart?.state?.input ?? toolPart?.input ?? {};
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        input = { raw: input };
      }
    }
    target.toolRequested(id, name, (input ?? {}) as Record<string, unknown>);
    return;
  }
  if (type === "tool_result" || type === "tool.result" || partType === "tool_result") {
    const id = String(
      event.tool_call_id ?? event.tool_use_id ?? event.callID ?? event.id ?? part?.callID ?? "",
    );
    const ok = event.is_error !== true && event.ok !== false && event.status !== "error";
    target.toolResult(id, ok, stringify(event.output ?? event.content ?? event.result ?? part?.output));
    return;
  }
  if (type === "error" || partType === "error") {
    target.error(String(event.error ?? event.message ?? part?.message ?? "opencode error"));
    return;
  }
  if (type === "result" || type === "done" || type === "finish" || type === "step_finish") {
    const usage = extractUsage(event.usage ?? event.tokens ?? event.part?.tokens);
    if (usage) target.usage(usage);
    if (typeof event.error === "string" && event.error) target.error(event.error);
    const text = event.result ?? event.text ?? event.content;
    if (typeof text === "string" && text) target.final(text);
    return;
  }
  if (type.includes("delta")) {
    const delta = event.delta ?? event.text ?? event.content;
    if (typeof delta === "string" && delta) target.delta(delta);
    return;
  }
  if (partType === "text" && typeof part.text === "string") {
    if (event.delta === true || type.includes("delta")) target.delta(part.text);
    else target.final(part.text);
    return;
  }
  if (type === "text" || type === "message" || type === "assistant") {
    if (event.role && event.role !== "assistant") return;
    const text = event.text ?? event.content ?? event.message;
    if (typeof text === "string" && text) target.final(text);
    return;
  }
  if (type === "session" || type === "init" || type === "step_start") return;
  target.raw(event);
}

export function createOpencodeAdapter(): TurnAgentAdapter {
  return new TurnAgentAdapter({
    id: "opencode",
    displayName: "OpenCode (opencode)",
    nativePrefix: "opencode",
    envVar: "OPENCODE_BIN",
    binNames: ["opencode"],
    capabilities: OPENCODE_CAPABILITIES,
    dangerEnvVar: "OPENCODE_DANGEROUS_MODE",
    allowBufferedJson: true,
    buildInvocation: (ctx) => {
      const args = ["run", "--format", "json"];
      if (ctx.model) args.push("--model", ctx.model);
      if (ctx.isResume && ctx.nativeSessionId) args.push("-s", ctx.nativeSessionId);
      if (ctx.dangerMode) args.push("--dangerously-skip-permissions");
      args.push(ctx.text);
      return { args };
    },
    handleEvent: handleOpencodeEvent,
  });
}
