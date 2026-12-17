import { CapabilitiesSchema, type Capabilities } from "@agent-console/protocol";
import { createClaudeCompatAdapter, type ClaudeCompatAdapter } from "./claude-compat.js";

const CBC_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
  attachExisting: true,
  spawn: true,
  fidelity: "structured",
  approval: "native",
  approvalShape: "trinomial",
  diff: true,
  tokenUsage: true,
  modelSwitch: false,
  interrupt: true,
  resume: true,
  subagents: false,
});

export function createCbcAdapter(): ClaudeCompatAdapter {
  return createClaudeCompatAdapter({
    id: "cbc",
    displayName: "CodeBuddy Code (cbc)",
    nativePrefix: "cbc",
    envVar: "CBC_BIN",
    binNames: ["cbc", "codebuddy", "codebuddy-code"],
    capabilities: CBC_CAPABILITIES,
    baseArgs: [
      "-p",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
      "--include-partial-messages",
    ],
    supportsHooks: true,
    acceptsModel: false,
    dangerEnvVar: "CBC_DANGEROUS_MODE",
    hooksNote: "复用 Claude Code hooks 设置格式（--settings），真实 cbc 的 hooks 字段兼容性未真机验证",
  });
}
