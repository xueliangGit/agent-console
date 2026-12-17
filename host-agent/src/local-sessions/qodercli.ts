import path from "node:path";
import type { ScanContext } from "./context.js";
import { RECENT_ACTIVITY_MS } from "./claude.js";
import type { LocalSession, LocalSessionProgress } from "./types.js";
import {
  countJsonl,
  extractText,
  isFresh,
  makeLocalSession,
  maxTimestamp,
  normalizeTimestamp,
  pathExists,
  readHeadJsonl,
  readTailJsonl,
  safeReadJson,
  safeStat,
  sanitizeTitle,
  walkFiles,
} from "./util.js";

function workspacePath(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = workspacePath(item);
      if (found) return found;
    }
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["path", "uri", "directory", "root", "cwd", "workspace"]) {
      const found = workspacePath(record[key]);
      if (found) return found;
    }
  }
  return undefined;
}

function firstUserText(records: Record<string, unknown>[]): string {
  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "";
    const message = (record.message ?? {}) as Record<string, unknown>;
    const role = typeof message.role === "string" ? message.role : typeof record.role === "string" ? record.role : "";
    if (type === "last-prompt") {
      const prompt = extractText(record.prompt ?? record.content ?? record.display ?? record.text);
      if (prompt.trim()) return prompt;
    }
    if (type !== "user" && role !== "user") continue;
    const text = extractText(message.content ?? record.content);
    if (text.trim()) return text;
  }
  return "";
}

function classifyQoderRecord(record: Record<string, unknown>): string | string[] | undefined {
  const type = typeof record.type === "string" ? record.type : "";
  const message = (record.message ?? {}) as Record<string, unknown>;
  const role = typeof message.role === "string" ? message.role : typeof record.role === "string" ? record.role : "";
  const tags: string[] = [];
  if (type === "user" || role === "user") tags.push("user");
  if (type === "assistant" || role === "assistant") tags.push("assistant");
  return tags;
}

function lastTimestamp(records: Record<string, unknown>[]): number | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const ts = normalizeTimestamp(
      records[i].timestamp ?? records[i].time ?? (records[i].message as any)?.timestamp,
    );
    if (ts) return ts;
  }
  return undefined;
}

async function findStateFile(dir: string, sessionId: string): Promise<string | undefined> {
  const candidates = [
    path.join(dir, `${sessionId}.state.json`),
    path.join(dir, sessionId, "state.json"),
    path.join(dir, `${sessionId}.json.state`),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return undefined;
}

export async function scanQodercliSessions(ctx: ScanContext): Promise<LocalSession[]> {
  const projectsRoot = path.join(ctx.homeDir, ".qoder", "projects");
  const transcripts = (await walkFiles(projectsRoot, (name) => name.endsWith(".jsonl"), { maxDepth: 2 }))
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, ctx.maxPerCli);

  const sessions: LocalSession[] = [];
  for (const item of transcripts) {
    const sessionId = path.basename(item.path).replace(/\.jsonl$/, "");
    if (!sessionId) continue;
    try {
      const dir = path.dirname(item.path);
      const head = await readHeadJsonl(item.path, 60, 96 * 1024);
      const tail = await readTailJsonl(item.path, 25, 128 * 1024);
      let cwd: string | undefined;
      let recordSessionId = sessionId;
      for (const record of head) {
        if (!cwd) {
          const fromWorkspace = workspacePath(
            record["workspace-directories"] ?? record.workspaceDirectories ?? record.workspace,
          );
          if (fromWorkspace) cwd = fromWorkspace;
        }
        if (!cwd && typeof record.cwd === "string" && record.cwd.trim()) cwd = record.cwd.trim();
        if (!cwd && typeof (record.message as any)?.cwd === "string") cwd = String((record.message as any).cwd);
        if (typeof record.sessionId === "string" && record.sessionId.trim()) recordSessionId = record.sessionId.trim();
        if (!cwd && typeof (record.message as any)?.sessionId === "string") {
          recordSessionId = String((record.message as any).sessionId);
        }
      }
      const statePath = await findStateFile(dir, sessionId) ?? (await findStateFile(dir, recordSessionId));
      const stateRaw = statePath ? await safeReadJson(statePath) : null;
      const state =
        stateRaw && typeof stateRaw === "object" ? (stateRaw as Record<string, unknown>) : undefined;
      const stateUpdatedAt =
        normalizeTimestamp(state?.updatedAt) ?? normalizeTimestamp(state?.updated_at);
      const stateCreatedAt =
        normalizeTimestamp(state?.createdAt) ?? normalizeTimestamp(state?.created_at);
      const stateItems = Array.isArray(state?.items) ? state.items : undefined;
      const title = sanitizeTitle(firstUserText(head)) || undefined;
      const counts = await countJsonl(item.path, classifyQoderRecord, 4 * 1024 * 1024);
      const lastTs = lastTimestamp(tail);
      const effectiveTs = maxTimestamp(item.stat.mtimeMs, lastTs, stateUpdatedAt);
      const recent = isFresh(effectiveTs, ctx.now, RECENT_ACTIVITY_MS);
      const progress: LocalSessionProgress = {};
      if (!counts.truncated) {
        const user = counts.counts.user ?? 0;
        const assistant = counts.counts.assistant ?? 0;
        if (user + assistant > 0) {
          progress.userMessageCount = user;
          progress.assistantMessageCount = assistant;
          progress.messageCount = user + assistant;
        }
      }
      if (stateItems) progress.stepCount = stateItems.length;

      sessions.push(
        makeLocalSession({
          cli: "qodercli",
          sessionId: recordSessionId,
          title,
          projectPath: cwd,
          status: recent ? "running" : "idle",
          statusSource: state ? "state-updatedAt" : "file-mtime",
          evidence: state ? ["state-updatedAt", "file-mtime"] : ["file-mtime"],
          approvalKnown: false,
          needsApproval: false,
          updatedAt: effectiveTs,
          createdAt: stateCreatedAt ?? normalizeTimestamp(head[0]?.timestamp),
          sourcePath: item.path,
          progress,
          now: ctx.now,
        }),
      );
    } catch {
      // skip unreadable qoder session
    }
  }
  return sessions;
}
