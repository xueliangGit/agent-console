import { readdir } from "node:fs/promises";
import path from "node:path";
import type { ScanContext } from "./context.js";
import { cachedFileValue } from "./file-cache.js";
import type { LocalSession, LocalSessionProgress, LocalSessionStatus } from "./types.js";
import {
  countJsonl,
  extractText,
  isFresh,
  makeLocalSession,
  maxTimestamp,
  normalizeTimestamp,
  parseJsonlText,
  pathExists,
  readHeadJsonl,
  readTailJsonl,
  safeReadJson,
  safeReadText,
  safeStat,
  sanitizeTitle,
  walkFiles,
} from "./util.js";

export const CLAUDE_ACTIVE_TTL_MS = 30 * 60 * 1000;
export const RECENT_ACTIVITY_MS = 2 * 60 * 1000;

interface ClaudeActiveInfo {
  sessionId: string;
  cwd?: string;
  name?: string;
  statusRaw?: string;
  waitingFor?: string;
  pid?: number;
  updatedAt: number;
  startedAt?: number;
  sourcePath: string;
  staleReasons: string[];
  socketChecked: boolean;
  socketExists: boolean;
}

async function loadHistoryTitles(historyPath: string): Promise<Map<string, string>> {
  return cachedFileValue("claude-history", historyPath, async () => {
    const map = new Map<string, string>();
    const text = await safeReadText(historyPath, 2 * 1024 * 1024);
    if (!text) return map;
    for (const record of parseJsonlText(text)) {
      const sessionId =
        typeof record.sessionId === "string"
          ? record.sessionId
          : typeof record.session_id === "string"
            ? record.session_id
            : typeof record.id === "string"
              ? record.id
              : undefined;
      if (!sessionId) continue;
      const display = sanitizeTitle(
        typeof record.display === "string"
          ? record.display
          : typeof record.title === "string"
            ? record.title
            : typeof record.prompt === "string"
              ? record.prompt
              : "",
      );
      if (display) map.set(sessionId, display);
    }
    return map;
  });
}

function firstUserText(records: Record<string, unknown>[]): string {
  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "";
    const message = (record.message ?? {}) as Record<string, unknown>;
    const role = typeof message.role === "string" ? message.role : typeof record.role === "string" ? record.role : "";
    if (type !== "user" && role !== "user") continue;
    const content = message.content ?? record.content;
    let text = extractText(content);
    if (!text) continue;
    text = text.replace(/<[^>]+>/g, " ").trim();
    if (!text) continue;
    return text;
  }
  return "";
}

function lastTimestamp(records: Record<string, unknown>[]): number | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    const ts = normalizeTimestamp(
      record.timestamp ?? record.time ?? record.createdAt ?? (record.message as any)?.timestamp,
    );
    if (ts) return ts;
  }
  return undefined;
}

function lastUsageTokens(records: Record<string, unknown>[]): number | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const message = (records[i].message ?? {}) as Record<string, unknown>;
    const usage = (message.usage ?? records[i].usage) as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") continue;
    const input = Number(usage.input_tokens ?? usage.inputTokens ?? 0) || 0;
    const output = Number(usage.output_tokens ?? usage.outputTokens ?? 0) || 0;
    const total = input + output;
    if (total > 0) return total;
  }
  return undefined;
}

function classifyClaudeRecord(record: Record<string, unknown>): string | string[] | undefined {
  const type = typeof record.type === "string" ? record.type : "";
  const message = (record.message ?? {}) as Record<string, unknown>;
  const role = typeof message.role === "string" ? message.role : typeof record.role === "string" ? record.role : type;
  const tags: string[] = [];
  if (role === "user") tags.push("user");
  if (role === "assistant") tags.push("assistant");
  const content = message.content ?? record.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === "object" && (block as any).type === "tool_use") {
        tags.push("tool");
        break;
      }
    }
  }
  return tags;
}

function resolveActiveStatus(info: ClaudeActiveInfo): {
  status: LocalSessionStatus;
  statusSource: string;
  evidence: string[];
  approvalKnown: boolean;
  needsApproval: boolean;
  approvalHint?: string;
} {
  const raw = (info.statusRaw ?? "").toLowerCase();
  const waitingFor = (info.waitingFor ?? "").trim();
  const evidence = ["status-field", "pid-alive"];
  if (info.socketChecked && info.socketExists) evidence.push("socket-exists");
  if (raw === "waiting") {
    if (/permission|approval|allow|confirm/i.test(waitingFor)) {
      evidence.push("waiting-for-permission");
      return {
        status: "waiting_approval",
        statusSource: "claude-session-status",
        evidence,
        approvalKnown: true,
        needsApproval: true,
        approvalHint: waitingFor || "permission prompt",
      };
    }
    evidence.push("waiting-for-other");
    return {
      status: "waiting_input",
      statusSource: "claude-session-status",
      evidence,
      approvalKnown: false,
      needsApproval: false,
    };
  }
  if (["running", "active", "busy", "thinking", "working", "executing"].includes(raw)) {
    return {
      status: "running",
      statusSource: "claude-session-status",
      evidence,
      approvalKnown: true,
      needsApproval: false,
    };
  }
  if (["idle", "ready", "done"].includes(raw)) {
    return {
      status: "idle",
      statusSource: "claude-session-status",
      evidence,
      approvalKnown: true,
      needsApproval: false,
    };
  }
  return {
    status: "unknown",
    statusSource: "claude-session-status",
    evidence,
    approvalKnown: false,
    needsApproval: false,
  };
}

export async function scanClaudeSessions(ctx: ScanContext): Promise<LocalSession[]> {
  const root = path.join(ctx.homeDir, ".claude");
  const projectsRoot = path.join(root, "projects");
  const sessionsRoot = path.join(root, "sessions");
  const historyTitles = await loadHistoryTitles(path.join(root, "history.jsonl"));

  const activeMap = new Map<string, ClaudeActiveInfo>();
  let sessionFiles: string[] = [];
  try {
    sessionFiles = (await readdir(sessionsRoot)).filter((name) => name.endsWith(".json"));
  } catch {
    sessionFiles = [];
  }
  for (const name of sessionFiles) {
    const full = path.join(sessionsRoot, name);
    const st = await safeStat(full);
    const parsed = await cachedFileValue("claude-active", full, () => safeReadJson(full), st);
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    const sessionId = typeof record.sessionId === "string" ? record.sessionId : undefined;
    if (!sessionId) continue;
    const pid = typeof record.pid === "number" ? record.pid : Number(record.pid) || undefined;
    const updatedAt =
      normalizeTimestamp(record.updatedAt) ?? normalizeTimestamp(record.updated_at) ?? st?.mtimeMs ?? ctx.now;
    const startedAt = normalizeTimestamp(record.startedAt) ?? normalizeTimestamp(record.started_at);
    const socketPath = typeof record.messagingSocketPath === "string" ? record.messagingSocketPath : undefined;
    const statusRaw = typeof record.status === "string" ? record.status : undefined;
    const waitingFor = typeof record.waitingFor === "string" ? record.waitingFor : undefined;
    const pidAlive = Boolean(pid && ctx.pidAlive(pid));
    const waitingPermission =
      (statusRaw ?? "").toLowerCase() === "waiting" &&
      /permission|approval|allow|confirm/i.test(waitingFor ?? "");
    const staleReasons: string[] = [];
    if (!pidAlive) staleReasons.push("pid-dead");
    let socketChecked = false;
    let socketExists = false;
    if (socketPath) {
      socketChecked = true;
      socketExists = await pathExists(socketPath);
      if (!socketExists) staleReasons.push("socket-missing");
    }
    const activeEvidence = pidAlive && (socketExists || waitingPermission);
    if (!activeEvidence && !isFresh(updatedAt, ctx.now, CLAUDE_ACTIVE_TTL_MS)) {
      staleReasons.push("heartbeat-stale");
    }
    const info: ClaudeActiveInfo = {
      sessionId,
      cwd: typeof record.cwd === "string" ? record.cwd : undefined,
      name: typeof record.name === "string" ? record.name : undefined,
      statusRaw,
      waitingFor,
      pid,
      updatedAt,
      startedAt,
      sourcePath: full,
      staleReasons,
      socketChecked,
      socketExists,
    };
    const existing = activeMap.get(sessionId);
    if (!existing || (existing.staleReasons.length > 0 && info.staleReasons.length === 0) || info.updatedAt > existing.updatedAt) {
      activeMap.set(sessionId, info);
    }
  }

  const transcripts = (await walkFiles(projectsRoot, (name) => name.endsWith(".jsonl"), { maxDepth: 2 }))
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, ctx.maxPerCli);

  const sessions: LocalSession[] = [];
  const seen = new Set<string>();

  for (const item of transcripts) {
    const sessionId = path.basename(item.path).replace(/\.jsonl$/, "");
    if (!sessionId) continue;
    seen.add(sessionId);
    try {
      const summary = await cachedFileValue(
        "claude-transcript",
        item.path,
        async () => {
          const head = await readHeadJsonl(item.path, 60, 96 * 1024);
          const tail = await readTailJsonl(item.path, 25, 128 * 1024);
          let headCwd: string | undefined;
          let headWorkspace: string | undefined;
          for (const record of head) {
            if (!headCwd && typeof record.cwd === "string" && record.cwd.trim()) {
              headCwd = record.cwd.trim();
            }
            if (!headWorkspace) {
              const workspace = record.workspace ?? record.projectPath;
              if (typeof workspace === "string" && workspace.trim()) {
                headWorkspace = workspace.trim();
              }
            }
          }
          return {
            headCwd,
            headWorkspace,
            firstUser: firstUserText(head),
            counts: await countJsonl(item.path, classifyClaudeRecord, 4 * 1024 * 1024),
            tokens: lastUsageTokens(tail),
            lastTs: lastTimestamp(tail),
            createdAt: normalizeTimestamp(head[0]?.timestamp),
          };
        },
        item.stat,
      );
      const active = activeMap.get(sessionId);
      const cwd = summary.headCwd || active?.cwd || summary.headWorkspace;
      const title =
        (active?.name && sanitizeTitle(active.name)) ||
        historyTitles.get(sessionId) ||
        sanitizeTitle(summary.firstUser) ||
        undefined;
      const { counts, tokens, lastTs } = summary;
      const updatedAt = maxTimestamp(item.stat.mtimeMs, lastTs, active?.updatedAt);

      const progress: LocalSessionProgress = {};
      if (!counts.truncated) {
        const user = counts.counts.user ?? 0;
        const assistant = counts.counts.assistant ?? 0;
        if (user + assistant > 0) {
          progress.userMessageCount = user;
          progress.assistantMessageCount = assistant;
          progress.messageCount = user + assistant;
        }
        if ((counts.counts.tool ?? 0) > 0) progress.toolCallCount = counts.counts.tool;
      }
      if (tokens) progress.totalTokens = tokens;

      let status: LocalSessionStatus;
      let statusSource: string;
      let evidence: string[];
      let approvalKnown = false;
      let needsApproval = false;
      let approvalHint: string | undefined;
      let stale = false;

      if (active && active.staleReasons.length === 0) {
        const resolved = resolveActiveStatus(active);
        status = resolved.status;
        statusSource = resolved.statusSource;
        evidence = resolved.evidence;
        approvalKnown = resolved.approvalKnown;
        needsApproval = resolved.needsApproval;
        approvalHint = resolved.approvalHint;
      } else if (active && active.staleReasons.length > 0) {
        status = "idle";
        statusSource = "stale-session-file";
        evidence = [...active.staleReasons, "file-mtime"];
        stale = true;
      } else if (isFresh(maxTimestamp(item.stat.mtimeMs, lastTs), ctx.now, RECENT_ACTIVITY_MS)) {
        status = "unknown";
        statusSource = "file-mtime";
        evidence = ["file-mtime-recent"];
      } else {
        status = "idle";
        statusSource = "file-mtime";
        evidence = ["file-mtime"];
      }

      sessions.push(
        makeLocalSession({
          cli: "claude",
          sessionId,
          title,
          projectPath: cwd,
          status,
          statusSource,
          evidence,
          approvalKnown,
          needsApproval,
          approvalHint,
          stale,
          updatedAt,
          createdAt: active?.startedAt ?? summary.createdAt,
          sourcePath: item.path,
          progress,
          now: ctx.now,
        }),
      );
    } catch {
      // skip unreadable transcript; scanning continues
    }
  }

  for (const [sessionId, active] of activeMap) {
    if (seen.has(sessionId)) continue;
    if (active.staleReasons.length > 0) continue;
    const resolved = resolveActiveStatus(active);
    sessions.push(
      makeLocalSession({
        cli: "claude",
        sessionId,
        title: active.name,
        projectPath: active.cwd,
        status: resolved.status,
        statusSource: resolved.statusSource,
        evidence: resolved.evidence,
        approvalKnown: resolved.approvalKnown,
        needsApproval: resolved.needsApproval,
        approvalHint: resolved.approvalHint,
        stale: false,
        updatedAt: active.updatedAt,
        createdAt: active.startedAt,
        sourcePath: active.sourcePath,
        now: ctx.now,
      }),
    );
  }

  return sessions;
}
