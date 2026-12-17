import { CapabilitiesSchema, type Capabilities } from "@agent-console/protocol";
import { TurnAgentAdapter, extractUsage, type TurnEventTarget } from "./turn-based.js";

const DSH_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
  attachExisting: true,
  spawn: true,
  fidelity: "structured",
  approval: "none",
  approvalShape: "binomial",
  diff: false,
  tokenUsage: false,
  modelSwitch: false,
  interrupt: false,
  resume: true,
  subagents: false,
});

function stringify(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

function handleDshEvent(event: Record<string, any>, target: TurnEventTarget): void {
  const type = typeof event.type === "string" ? event.type : "";
  const sid = event.session_id ?? event.sessionId;
  if (typeof sid === "string" && sid) target.setSessionId(sid);

  if (type === "tool_use" || type === "tool_call" || type === "tool") {
    const id = String(event.id ?? event.tool_call_id ?? event.call_id ?? `tool_${Date.now()}`);
    const tool = String(event.name ?? event.tool_name ?? event.tool ?? "unknown");
    let input = event.input ?? event.arguments ?? event.args ?? {};
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        input = { raw: input };
      }
    }
    target.toolRequested(id, tool, (input ?? {}) as Record<string, unknown>);
    return;
  }
  if (type === "tool_result") {
    const id = String(event.tool_call_id ?? event.tool_use_id ?? event.id ?? "");
    const ok = event.is_error !== true && event.ok !== false && event.status !== "error";
    target.toolResult(id, ok, stringify(event.content ?? event.output ?? event.result));
    return;
  }
  if (type === "error") {
    target.error(String(event.message ?? event.error ?? "dsh error"));
    return;
  }
  if (type === "result" || type === "final" || type === "done") {
    const usage = extractUsage(event.usage ?? event.tokens);
    if (usage) target.usage(usage);
    const err = event.error;
    if (typeof err === "string" && err) target.error(err);
    const text = event.result ?? event.text ?? event.content ?? event.final;
    if (typeof text === "string" && text) target.final(text);
    return;
  }
  if (type.includes("delta") || typeof event.delta === "string") {
    const delta = typeof event.delta === "string" ? event.delta : event.text ?? event.content;
    if (typeof delta === "string" && delta) target.delta(delta);
    return;
  }
  if (type === "message" || type === "assistant" || type === "text" || type === "output") {
    if (event.role && event.role !== "assistant") return;
    const text = event.text ?? event.content ?? event.message;
    if (typeof text === "string" && text) target.final(text);
    return;
  }
  target.raw(event);
}

export function createDshAdapter(): TurnAgentAdapter {
  return new TurnAgentAdapter({
    id: "dsh",
    displayName: "DeepSeek Harness (dsh)",
    nativePrefix: "dsh",
    envVar: "DSH_BIN",
    binNames: ["dsh"],
    capabilities: DSH_CAPABILITIES,
    buildInvocation: (ctx) => {
      const args = ["headless", "--json"];
      if (ctx.isResume && ctx.nativeSessionId) args.push("--session-id", ctx.nativeSessionId);
      return { args, stdin: ctx.text };
    },
    handleEvent: handleDshEvent,
  });
}
