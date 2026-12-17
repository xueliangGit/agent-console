import { CapabilitiesSchema, type Capabilities } from "@agent-console/protocol";
import { createClaudeCompatAdapter, type ClaudeCompatAdapter } from "./claude-compat.js";

const AGY_CAPABILITIES: Capabilities = CapabilitiesSchema.parse({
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

export function createAgyAdapter(): ClaudeCompatAdapter {
  return createClaudeCompatAdapter({
    id: "agy",
    displayName: "Agy (agy)",
    nativePrefix: "agy",
    envVar: "AGY_BIN",
    binNames: ["agy"],
    capabilities: AGY_CAPABILITIES,
    baseArgs: ["--output-format", "stream-json", "--input-format", "stream-json", "-p="],
    supportsHooks: false,
    acceptsModel: false,
    dangerEnvVar: "AGY_DANGEROUS_MODE",
    hooksNote: "help 未列出 --settings/hooks；不注入审批桥，approval=none",
  });
}
