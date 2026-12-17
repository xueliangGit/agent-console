import { CapabilitiesSchema, type Capabilities } from "@agent-console/protocol";
import { TurnAgentAdapter, extractUsage, type TurnEventTarget } from "./turn-based.js";

const CODEX_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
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

function handleCodexEvent(event: Record<string, any>, target: TurnEventTarget): void {
  const type = typeof event.type === "string" ? event.type : "";
  const sid = event.thread_id ?? event.threadId ?? event.session_id;
  if (typeof sid === "string" && sid) target.setSessionId(sid);

  if (type === "thread.started") {
    if (typeof sid === "string" && sid) target.setSessionId(sid);
    return;
  }
  if (type === "error" || type === "turn.failed") {
    const err = event.error?.message ?? event.error ?? event.message ?? "codex error";
    target.error(String(err));
    return;
  }
  if (type === "turn.completed") {
    const usage = extractUsage(event.usage);
    if (usage) target.usage(usage);
    return;
  }
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = event.item && typeof event.item === "object" ? event.item : {};
    const itemType = typeof item.type === "string" ? item.type : "";
    const id = String(item.id ?? `item_${Date.now()}`);
    if (itemType === "agent_message" || itemType === "message") {
      const text = item.text ?? item.content;
      if (typeof text === "string" && text) {
        if (type === "item.completed" || event.delta === false) target.final(text);
        else if (typeof item.delta === "string") target.delta(item.delta);
        else target.delta(text);
      }
      return;
    }
    if (itemType === "command_execution" || itemType === "mcp_tool_call" || itemType === "file_change" || itemType === "function_call") {
      const name =
        itemType === "command_execution"
          ? "shell"
          : itemType === "file_change"
            ? "file_change"
            : String(item.name ?? item.tool ?? itemType);
      let input: Record<string, unknown> = {};
      if (typeof item.command === "string") input = { command: item.command };
      else if (Array.isArray(item.changes)) input = { changes: item.changes };
      else if (item.arguments != null) input = { arguments: item.arguments };
      else if (item.input != null && typeof item.input === "object") input = item.input;
      if (type === "item.started") {
        target.toolRequested(id, name, input);
      } else if (type === "item.completed") {
        const ok = item.exit_code == null ? item.status !== "error" : item.exit_code === 0;
        const output = stringify(item.aggregated_output ?? item.output ?? item.result ?? item.text);
        target.toolResult(id, ok, output);
      }
      return;
    }
    if (itemType === "reasoning") return;
    return;
  }
  if (type === "message.delta" || type === "item.delta" || typeof event.delta === "string") {
    const delta = event.delta ?? event.text;
    if (typeof delta === "string" && delta) target.delta(delta);
    return;
  }
  if (type === "agent_message" || type === "message") {
    const text = event.text ?? event.content ?? event.message;
    if (typeof text === "string" && text) target.final(text);
    return;
  }
  target.raw(event);
}

export function createCodexAdapter(): TurnAgentAdapter {
  return new TurnAgentAdapter({
    id: "codex",
    displayName: "Codex CLI (codex)",
    nativePrefix: "codex",
    envVar: "CODEX_BIN",
    binNames: ["codex"],
    capabilities: CODEX_CAPABILITIES,
    dangerEnvVar: "CODEX_DANGEROUS_MODE",
    buildInvocation: (ctx) => {
      const top: string[] = [];
      const execFlags = ["--json", "--skip-git-repo-check", "-C", ctx.projectPath];
      if (ctx.dangerMode) {
        top.push("--dangerously-bypass-approvals-and-sandbox");
      } else {
        top.push("-a", "never");
        const sandbox = process.env.CODEX_SANDBOX || "workspace-write";
        execFlags.push("-s", sandbox);
      }
      const args = [...top];
      if (ctx.isResume && ctx.nativeSessionId) {
        args.push("exec", "resume", ctx.nativeSessionId, ...execFlags, ctx.text);
      } else {
        args.push("exec", ...execFlags, ctx.text);
      }
      return { args };
    },
    handleEvent: handleCodexEvent,
  });
}
