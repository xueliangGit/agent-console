import path from "node:path";
import type { ScanContext } from "./context.js";
import { cachedFileValue, cachedKeyValue, sqliteFileSignature } from "./file-cache.js";
import { RECENT_ACTIVITY_MS } from "./claude.js";
import type { LocalSession, LocalSessionProgress } from "./types.js";
import { sqliteAll, sqliteTableExists, withReadOnlySqlite } from "./sqlite.js";
import {
  countJsonl,
  extractText,
  isFresh,
  makeLocalSession,
  maxTimestamp,
  normalizeTimestamp,
  parseJsonlText,
  readHeadJsonl,
  readTailJsonl,
  safeReadText,
  safeStat,
  sanitizeTitle,
  walkFiles,
} from "./util.js";

interface CodexIndexEntry {
  threadName?: string;
  updatedAt?: number;
}

async function loadSessionIndex(file: string): Promise<Map<string, CodexIndexEntry>> {
  return cachedFileValue("codex-index", file, async () => {
    const map = new Map<string, CodexIndexEntry>();
    const text = await safeReadText(file, 2 * 1024 * 1024);
    if (!text) return map;
    for (const record of parseJsonlText(text)) {
      const id = typeof record.id === "string" ? record.id : undefined;
      if (!id) continue;
      const threadName = sanitizeTitle(record.thread_name);
      const updatedAt = normalizeTimestamp(record.updated_at);
      if (threadName || updatedAt) {
        map.set(id, { threadName: threadName || undefined, updatedAt });
      }
    }
    return map;
  });
}

function classifyCodexRecord(record: Record<string, unknown>): string | string[] | undefined {
  const type = typeof record.type === "string" ? record.type : "";
  const payload = (record.payload ?? {}) as Record<string, unknown>;
  const payloadType = typeof payload.type === "string" ? payload.type : "";
  const tags: string[] = [];
  if (type === "response_item" || type === "event_msg") {
    const role = typeof payload.role === "string" ? payload.role : "";
    if (payloadType === "user_message" || role === "user") tags.push("user");
    if (payloadType === "agent_message" || role === "assistant") tags.push("assistant");
    if (payloadType === "function_call" || payloadType === "tool_call") tags.push("tool");
    if (role === "user" || role === "assistant") tags.push("message");
  }
  if (type === "event_msg" && payloadType === "task_started") tags.push("turn");
  return tags;
}

function firstUserMessageFromRollout(records: Record<string, unknown>[]): string {
  for (const record of records) {
    const payload = (record.payload ?? {}) as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    const payloadType = typeof payload.type === "string" ? payload.type : "";
    const role = typeof payload.role === "string" ? payload.role : "";
    if (type === "event_msg" && payloadType === "user_message") {
      const text = extractText(payload.message ?? payload.text ?? payload.content);
      if (text.trim()) return text;
    }
    if (type === "response_item" && role === "user") {
      const text = extractText(payload.content ?? payload.message);
      if (text.trim()) return text;
    }
    if (role === "user") {
      const text = extractText(payload.content ?? record.content);
      if (text.trim()) return text;
    }
  }
  return "";
}

function lastTimestampCodex(records: Record<string, unknown>[]): number | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    const ts =
      normalizeTimestamp(record.timestamp ?? record.time ?? record.created_at ?? record.createdAt) ??
      normalizeTimestamp((record.payload as Record<string, unknown> | undefined)?.timestamp);
    if (ts) return ts;
  }
  return undefined;
}

interface RolloutSummary {
  sessionId?: string;
  cwd?: string;
  titleCandidate?: string;
  createdAt?: number;
  lastTs?: number;
  progress: LocalSessionProgress;
}

async function summarizeRollout(
  file: string,
  stat?: Awaited<ReturnType<typeof safeStat>>,
): Promise<RolloutSummary> {
  return cachedFileValue(
    "codex-rollout",
    file,
    async () => {
      const head = await readHeadJsonl(file, 80, 96 * 1024);
      const tail = await readTailJsonl(file, 30, 128 * 1024);
      let sessionId: string | undefined;
      let cwd: string | undefined;
      let createdAt: number | undefined;
      const meta = head.find((record) => record.type === "session_meta");
      const metaPayload = (meta?.payload ?? meta ?? {}) as Record<string, unknown>;
      if (typeof metaPayload.session_id === "string") sessionId = metaPayload.session_id;
      else if (typeof metaPayload.id === "string") sessionId = metaPayload.id;
      if (typeof metaPayload.cwd === "string" && metaPayload.cwd.trim()) cwd = metaPayload.cwd.trim();
      createdAt = normalizeTimestamp(metaPayload.timestamp ?? meta?.timestamp);
      const titleCandidate = firstUserMessageFromRollout(head);
      const counts = await countJsonl(file, classifyCodexRecord, 4 * 1024 * 1024);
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
      return {
        sessionId,
        cwd,
        titleCandidate: titleCandidate ? sanitizeTitle(titleCandidate) : undefined,
        createdAt,
        lastTs: lastTimestampCodex(tail),
        progress,
      };
    },
    stat,
  );
}

function pickSessionTitle(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    const title = sanitizeTitle(candidate);
    if (title) return title;
  }
  return undefined;
}

async function scanFromSqlite(
  ctx: ScanContext,
  dbPath: string,
  index: Map<string, CodexIndexEntry>,
): Promise<LocalSession[]> {
  const sessions: LocalSession[] = [];
  const signature = await sqliteFileSignature(dbPath);
  if (!signature) return [];
  const rows = await cachedKeyValue(
    "codex-sqlite",
    `${dbPath}|${ctx.maxPerCli}`,
    signature,
    async () =>
      withReadOnlySqlite(dbPath, (db) => {
        if (!sqliteTableExists(db, "threads")) return [];
        return sqliteAll(db, `SELECT * FROM threads ORDER BY updated_at DESC LIMIT ${ctx.maxPerCli}`);
      }),
  );
  for (const row of rows) {
    const sessionId = typeof row.id === "string" ? row.id.trim() : "";
    if (!sessionId) continue;
    const rolloutPath =
      typeof row.rollout_path === "string" && row.rollout_path.trim()
        ? row.rollout_path.trim()
        : undefined;
    const rolloutStat = rolloutPath ? await safeStat(rolloutPath) : null;
    const rolloutExists = Boolean(rolloutStat);
    let rollout: RolloutSummary | undefined;
    if (rolloutExists && rolloutPath && rolloutStat) {
      try {
        rollout = await summarizeRollout(rolloutPath, rolloutStat);
      } catch {
        rollout = undefined;
      }
    }
    const indexEntry = index.get(sessionId);
    const createdAt =
      normalizeTimestamp(row.created_at) ?? rollout?.createdAt ?? rolloutStat?.birthtimeMs;
    const updatedAt = maxTimestamp(
      normalizeTimestamp(row.updated_at),
      rollout?.lastTs,
      rolloutStat?.mtimeMs,
      indexEntry?.updatedAt,
      createdAt,
    );
    const archived = Boolean(Number(row.archived) || row.archived === true);
    const recent = !archived && isFresh(updatedAt, ctx.now, RECENT_ACTIVITY_MS);
    const cwd =
      (typeof row.cwd === "string" && row.cwd.trim()) || rollout?.cwd || undefined;
    const title = pickSessionTitle(
      row.title,
      indexEntry?.threadName,
      row.first_user_message,
      rollout?.titleCandidate,
    );
    const progress: LocalSessionProgress = { ...(rollout?.progress ?? {}) };

    let status: LocalSession["status"];
    let statusSource: string;
    const evidence: string[] = ["sqlite-thread-row"];
    if (archived) {
      status = "idle";
      statusSource = "sqlite-thread-field";
      evidence.push("archived");
    } else if (recent) {
      status = "running";
      statusSource = "sqlite-thread-updated";
      evidence.push("updated-recent");
    } else {
      status = "idle";
      statusSource = "sqlite-thread-updated";
      evidence.push("updated");
    }

    sessions.push(
      makeLocalSession({
        cli: "codex",
        sessionId,
        title,
        projectPath: cwd,
        status,
        statusSource,
        evidence,
        approvalKnown: false,
        needsApproval: false,
        updatedAt,
        createdAt,
        sourcePath: rolloutPath && rolloutExists ? rolloutPath : dbPath,
        progress,
        now: ctx.now,
      }),
    );
  }
  return sessions;
}

async function scanFromRolloutFiles(ctx: ScanContext, index: Map<string, CodexIndexEntry>): Promise<LocalSession[]> {
  const root = path.join(ctx.homeDir, ".codex", "sessions");
  const files = (
    await walkFiles(root, (name) => /^rollout-.*\.jsonl$/.test(name), { maxDepth: 4 })
  )
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, ctx.maxPerCli);
  const sessions: LocalSession[] = [];
  for (const item of files) {
    try {
      const nameMatch = path
        .basename(item.path)
        .replace(/^rollout-/, "")
        .replace(/\.jsonl$/, "");
      const uuidMatch = nameMatch.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
      const rollout = await summarizeRollout(item.path, item.stat);
      const sessionId = rollout.sessionId || uuidMatch?.[1];
      if (!sessionId) continue;
      const indexEntry = index.get(sessionId);
      const updatedAt = maxTimestamp(item.stat.mtimeMs, rollout.lastTs, indexEntry?.updatedAt);
      const recent = isFresh(updatedAt, ctx.now, RECENT_ACTIVITY_MS);
      sessions.push(
        makeLocalSession({
          cli: "codex",
          sessionId,
          title: pickSessionTitle(indexEntry?.threadName, rollout.titleCandidate),
          projectPath: rollout.cwd,
          status: recent ? "running" : "idle",
          statusSource: "file-mtime",
          evidence: recent ? ["rollout-jsonl", "file-mtime-recent"] : ["rollout-jsonl", "file-mtime"],
          approvalKnown: false,
          needsApproval: false,
          updatedAt,
          createdAt: rollout.createdAt,
          sourcePath: item.path,
          progress: rollout.progress,
          now: ctx.now,
        }),
      );
    } catch {
      // skip corrupt rollout
    }
  }
  return sessions;
}

export async function scanCodexSessions(ctx: ScanContext): Promise<LocalSession[]> {
  const root = path.join(ctx.homeDir, ".codex");
  const index = await loadSessionIndex(path.join(root, "session_index.jsonl"));
  const dbPath = path.join(root, "state_5.sqlite");
  const dbStat = await safeStat(dbPath);
  let sqliteSessions: LocalSession[] = [];
  if (dbStat) {
    try {
      sqliteSessions = await scanFromSqlite(ctx, dbPath, index);
    } catch {
      sqliteSessions = [];
    }
  }
  const rolloutSessions = await scanFromRolloutFiles(ctx, index);
  const byId = new Map<string, LocalSession>();
  for (const session of [...rolloutSessions, ...sqliteSessions]) {
    byId.set(session.sessionId, session);
  }
  return [...byId.values()].slice(0, ctx.maxPerCli);
}
