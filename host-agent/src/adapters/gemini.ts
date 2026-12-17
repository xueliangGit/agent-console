import { CapabilitiesSchema, type Capabilities, type Usage } from "@agent-console/protocol";
import { TurnAgentAdapter, extractUsage, type TurnEventTarget } from "./turn-based.js";

const GEMINI_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
  attachExisting: true,
  spawn: true,
  fidelity: "structured",
  approval: "none",
  approvalShape: "binomial",
  diff: false,
  tokenUsage: true,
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

function geminiUsage(stats: unknown): Usage | undefined {
  if (!stats || typeof stats !== "object") return undefined;
  const direct = extractUsage(stats);
  if (direct) return direct;
  const obj = stats as Record<string, any>;
  if (obj.models && typeof obj.models === "object") {
    let input = 0;
    let output = 0;
    let total = 0;
    for (const model of Object.values(obj.models as Record<string, any>)) {
      const usage = model?.tokens ?? model?.usage ?? model;
      input += Number(usage?.prompt ?? usage?.input ?? usage?.input_tokens ?? 0) || 0;
      output += Number(usage?.candidates ?? usage?.output ?? usage?.output_tokens ?? 0) || 0;
      total += Number(usage?.total ?? usage?.total_tokens ?? 0) || 0;
    }
    if (input || output || total) {
      return {
        inputTokens: input,
        outputTokens: output,
        totalTokens: total || input + output,
      };
    }
  }
  return undefined;
}

function handleGeminiEvent(event: Record<string, any>, target: TurnEventTarget): void {
  const type = typeof event.type === "string" ? event.type : "";
  if (type === "init") {
    const sid = event.session_id ?? event.sessionId;
    if (typeof sid === "string" && sid) target.setSessionId(sid);
    return;
  }
  if (type === "message") {
    const role = event.role ?? "assistant";
    if (role !== "assistant") return;
    const text = event.content ?? event.text ?? event.message;
    if (typeof text !== "string" || !text) return;
    if (event.delta === true) target.delta(text);
    else target.final(text);
    return;
  }
  if (type === "tool_use" || type === "tool_call") {
    const id = String(event.tool_id ?? event.id ?? event.tool_call_id ?? `tool_${Date.now()}`);
    const name = String(event.tool_name ?? event.name ?? event.tool ?? "unknown");
    let input = event.parameters ?? event.input ?? event.arguments ?? {};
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
  if (type === "tool_result") {
    const id = String(event.tool_id ?? event.tool_use_id ?? event.id ?? "");
    const ok = event.status ? event.status === "success" : event.ok !== false;
    target.toolResult(id, ok, stringify(event.output ?? event.result ?? event.content));
    return;
  }
  if (type === "error") {
    target.error(String(event.message ?? event.error ?? "gemini error"));
    return;
  }
  if (type === "result") {
    const usage = geminiUsage(event.stats ?? event.usage);
    if (usage) target.usage(usage);
    if (event.status === "error" || typeof event.error === "string") {
      target.error(String(event.error ?? event.message ?? "gemini failed"));
    }
    const text = event.result ?? event.response;
    if (typeof text === "string" && text) target.final(text);
    return;
  }
  target.raw(event);
}

export function createGeminiAdapter(): TurnAgentAdapter {
  return new TurnAgentAdapter({
    id: "gemini",
    displayName: "Gemini CLI (gemini)",
    nativePrefix: "gemini",
    envVar: "GEMINI_BIN",
    binNames: ["gemini"],
    capabilities: GEMINI_CAPABILITIES,
    dangerEnvVar: "GEMINI_DANGEROUS_MODE",
    generateSessionIdOnSpawn: true,
    buildInvocation: (ctx) => {
      const args = ["-p", ctx.text, "-o", "stream-json", "--skip-trust"];
      if (ctx.isResume && ctx.nativeSessionId) {
        args.push("--resume", ctx.nativeSessionId);
      } else if (ctx.nativeSessionId) {
        args.push("--session-id", ctx.nativeSessionId);
      }
      if (ctx.dangerMode) {
        args.push("--approval-mode", "yolo");
      } else if (process.env.GEMINI_APPROVAL_MODE) {
        args.push("--approval-mode", process.env.GEMINI_APPROVAL_MODE);
      }
      if (process.env.GEMINI_SANDBOX && process.env.GEMINI_SANDBOX !== "0") {
        args.push("--sandbox");
      }
      return { args };
    },
    handleEvent: handleGeminiEvent,
  });
}
