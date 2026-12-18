import { scanLocalSessions } from "./scanner.js";
import {
  LOCAL_CLI_DISPLAY_NAMES,
  type LocalCliId,
  type LocalExternalSessionOverlay,
  type LocalSession,
  type LocalSessionScanOptions,
  type LocalSessionScanResult,
  type LocalSessionStatusCounts,
} from "./types.js";

export const EXTERNAL_SESSION_BLOCK_REASON = "外部终端会话由终端进程管理，无法直接导入";

function approvalHintFor(overlay: LocalExternalSessionOverlay): string | undefined {
  const pending = overlay.pendingApprovals.find((a) => a.status === "pending");
  return pending ? `${pending.tool} · ${pending.command}` : undefined;
}

function applyExternalOverlay(session: LocalSession, overlay: LocalExternalSessionOverlay): LocalSession {
  const pending = overlay.pendingApprovals ?? [];
  const hasPending = pending.length > 0;
  const hint = approvalHintFor(overlay);
  return {
    ...session,
    ...(overlay.title ? { title: overlay.title } : {}),
    ...(overlay.projectPath ? { projectPath: overlay.projectPath, cwd: overlay.projectPath } : {}),
    origin: "external-terminal",
    hostSessionId: overlay.hostSessionId,
    pendingApprovals: pending,
    ...(overlay.lastApproval ? { lastApproval: overlay.lastApproval } : {}),
    resumable: false,
    importBlockedReason: EXTERNAL_SESSION_BLOCK_REASON,
    approvalKnown: true,
    needsApproval: hasPending,
    ...(hint ? { approvalHint: hint } : {}),
    status: hasPending ? "waiting_approval" : session.status,
    statusSource: "external-hook",
    stale: false,
    evidence: hasPending
      ? [...new Set([...session.evidence, "external-hook-approval"])]
      : [...new Set([...session.evidence, "external-hook"])],
  };
}

function buildExternalSyntheticSession(overlay: LocalExternalSessionOverlay): LocalSession {
  const pending = overlay.pendingApprovals ?? [];
  const hint = approvalHintFor(overlay);
  const cli = overlay.cli as LocalCliId;
  const projectPath = overlay.projectPath;
  return {
    id: `${overlay.cli}:${overlay.externalSessionId}`,
    cli,
    cliDisplayName: LOCAL_CLI_DISPLAY_NAMES[cli] ?? overlay.cli,
    sessionId: overlay.externalSessionId,
    title: overlay.title || "外部终端会话",
    ...(projectPath ? { projectPath, cwd: projectPath } : {}),
    status: pending.length > 0 ? "waiting_approval" : "running",
    statusSource: "external-hook",
    evidence: pending.length > 0 ? ["external-hook", "external-hook-approval"] : ["external-hook"],
    approvalKnown: true,
    needsApproval: pending.length > 0,
    ...(hint ? { approvalHint: hint } : {}),
    stale: false,
    updatedAt: overlay.updatedAt,
    lastActivityAt: overlay.updatedAt,
    createdAt: overlay.updatedAt,
    resumable: false,
    importBlockedReason: EXTERNAL_SESSION_BLOCK_REASON,
    origin: "external-terminal",
    hostSessionId: overlay.hostSessionId,
    pendingApprovals: pending,
    ...(overlay.lastApproval ? { lastApproval: overlay.lastApproval } : {}),
  };
}

function statusBucket(
  status: LocalSession["status"],
): Exclude<keyof LocalSessionStatusCounts, "total" | "stale" | "external"> {
  if (
    status === "running" ||
    status === "waiting_approval" ||
    status === "waiting_input" ||
    status === "idle"
  ) {
    return status;
  }
  return "unknown";
}

function adjustStatusCounts(
  counts: LocalSessionStatusCounts,
  session: LocalSession,
  delta: 1 | -1,
): void {
  if (session.origin === "external-terminal") {
    counts.external = Math.max(0, counts.external + delta);
  }
  if (session.stale) {
    counts.stale = Math.max(0, counts.stale + delta);
  } else {
    const bucket = statusBucket(session.status);
    counts[bucket] = Math.max(0, counts[bucket] + delta);
  }
}

export function mergeExternalOverlays(
  result: LocalSessionScanResult,
  overlays: LocalExternalSessionOverlay[],
  options: { clis?: string[] },
): LocalSessionScanResult {
  if (overlays.length === 0) return result;
  const allowedClis = options.clis?.length
    ? new Set(options.clis.map((c) => c.trim().toLowerCase()).filter(Boolean))
    : undefined;
  const relevant = overlays.filter(
    (overlay) => !allowedClis || allowedClis.has(overlay.cli.toLowerCase()),
  );
  if (relevant.length === 0) return result;

  const byKey = new Map<string, LocalExternalSessionOverlay>();
  for (const overlay of relevant) {
    byKey.set(`${overlay.cli}\u0000${overlay.externalSessionId}`, overlay);
  }
  const statusCounts = result.statusCounts ? { ...result.statusCounts } : undefined;
  const matched = new Set<LocalExternalSessionOverlay>();
  const sessions = result.sessions.map((session) => {
    const overlay = byKey.get(`${session.cli}\u0000${session.sessionId}`);
    if (!overlay) return session;
    matched.add(overlay);
    const overlaid = applyExternalOverlay(session, overlay);
    if (statusCounts) {
      adjustStatusCounts(statusCounts, session, -1);
      adjustStatusCounts(statusCounts, overlaid, 1);
    }
    return overlaid;
  });

  const offset = result.offset ?? 0;
  const synthetic: LocalSession[] = [];
  if (offset === 0) {
    for (const overlay of relevant) {
      if (matched.has(overlay)) continue;
      const built = buildExternalSyntheticSession(overlay);
      synthetic.push(built);
      if (statusCounts) {
        statusCounts.total += 1;
        adjustStatusCounts(statusCounts, built, 1);
      }
    }
  }
  if (synthetic.length === 0) {
    if (sessions.every((s, i) => s === result.sessions[i])) return result;
    return {
      ...result,
      sessions,
      ...(statusCounts ? { statusCounts } : {}),
    };
  }

  const mergedSessions = [...synthetic, ...sessions];
  const counts = { ...result.counts };
  for (const overlay of relevant) {
    if (matched.has(overlay)) continue;
    if (offset === 0) counts[overlay.cli] = (counts[overlay.cli] ?? 0) + 1;
  }
  const added = synthetic.length;
  const total = result.total + added;
  const returned = mergedSessions.length;
  counts.total = total;
  const hasMore = offset + returned < total;
  return {
    ...result,
    sessions: mergedSessions,
    counts,
    ...(statusCounts ? { statusCounts } : {}),
    total,
    returned,
    hasMore,
    truncated: result.truncated || hasMore,
  };
}

export interface CollectLocalSessionsOptions {
  homeDir?: string;
  clis?: string[];
  refresh?: boolean;
  limit?: number;
  offset?: number;
  overlays?: LocalExternalSessionOverlay[];
  scanner?: (options: LocalSessionScanOptions) => Promise<LocalSessionScanResult>;
}

export async function collectLocalSessions(
  options: CollectLocalSessionsOptions = {},
): Promise<LocalSessionScanResult> {
  const scanner = options.scanner ?? scanLocalSessions;
  const result = await scanner({
    homeDir: options.homeDir,
    clis: options.clis,
    refresh: options.refresh ?? false,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.offset !== undefined ? { offset: options.offset } : {}),
  });
  return mergeExternalOverlays(result, options.overlays ?? [], { clis: options.clis });
}
