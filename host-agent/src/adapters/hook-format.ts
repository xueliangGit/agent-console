import type { ApprovalDecision } from "./types.js";

export interface HookOutput {
  hookSpecificOutput: Record<string, unknown>;
}

function hookDecisionReason(decision: ApprovalDecision): string {
  if (decision === "reject") return "rejected or expired on host";
  if (decision === "always_allow") return "always_allow on host";
  return "approved on host";
}

export function buildHookOutput(
  eventName: string,
  decision: ApprovalDecision,
  reason?: string,
  updatedInput?: Record<string, unknown>,
): HookOutput {
  const allowed = decision !== "reject";
  const message = reason ?? hookDecisionReason(decision);
  if (eventName === "PermissionRequest") {
    return {
      hookSpecificOutput: {
        hookEventName: eventName,
        decision: allowed
          ? {
              behavior: "allow",
              ...(updatedInput ? { updatedInput } : {}),
            }
          : { behavior: "deny", message },
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: eventName,
      permissionDecision: allowed ? "allow" : "deny",
      permissionDecisionReason: message,
      ...(allowed && updatedInput ? { updatedInput } : {}),
    },
  };
}
