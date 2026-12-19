import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { ScanContext } from "./context.js";
import { cachedKeyValue, sqliteFileSignature } from "./file-cache.js";
import { RECENT_ACTIVITY_MS } from "./claude.js";
import type { LocalSession, LocalSessionProgress } from "./types.js";
import { sqliteAll, sqliteTableColumns, sqliteTableExists, withReadOnlySqlite, type SqliteRow } from "./sqlite.js";
import { isFresh, makeLocalSession, maxTimestamp, normalizeTimestamp, safeStat, sanitizeTitle } from "./util.js";

function numberOrUndefined(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function computeSessionMessageCounts(
  db: DatabaseSyncType,
  sessionIds: string[],
): Map<string, { total: number; user?: number; assistant?: number }> {
  void sessionIds;
  const result = new Map<string, { total: number; user?: number; assistant?: number }>();
  if (!sqliteTableExists(db, "message")) return result;
  const columns = sqliteTableColumns(db, "message");
  const normalized = new Map(columns.map((col) => [col.toLowerCase(), col]));
  const sessionColumn =
    normalized.get("session_id") ?? normalized.get("sessionid") ?? normalized.get("session");
  if (!sessionColumn) return result;
  const rows = sqliteAll(
    db,
    `SELECT "${sessionColumn}" AS sid, COUNT(*) AS cnt FROM message GROUP BY "${sessionColumn}"`,
  );
  for (const row of rows) {
    const sid = row.sid;
    if (typeof sid !== "string") continue;
    const cnt = numberOrUndefined(row.cnt) ?? 0;
    if (cnt > 0) result.set(sid, { total: Math.floor(cnt) });
  }
  return result;
}

function latestEventTimes(db: DatabaseSyncType): Map<string, number> {
  const result = new Map<string, number>();
  if (!sqliteTableExists(db, "event")) return result;
  const columns = sqliteTableColumns(db, "event");
  const normalized = new Map(columns.map((col) => [col.toLowerCase(), col]));
  const sessionColumn =
    normalized.get("session_id") ?? normalized.get("sessionid") ?? normalized.get("aggregate_id");
  if (!sessionColumn) return result;
  const timeColumn =
    normalized.get("time") ??
    normalized.get("timestamp") ??
    normalized.get("created_at") ??
    normalized.get("createdat");
  if (!timeColumn) return result;
  const rows = sqliteAll(
    db,
    `SELECT "${sessionColumn}" AS sid, MAX("${timeColumn}") AS ts FROM event GROUP BY "${sessionColumn}"`,
  );
  for (const row of rows) {
    if (typeof row.sid !== "string") continue;
    const ts = normalizeTimestamp(row.ts);
    if (ts) result.set(row.sid, ts);
  }
  return result;
}

export async function scanOpencodeSessions(ctx: ScanContext): Promise<LocalSession[]> {
  const dbPath = path.join(ctx.homeDir, ".local", "share", "opencode", "opencode.db");
  const dbStat = await safeStat(dbPath);
  if (!dbStat) return [];
  const signature = await sqliteFileSignature(dbPath);
  if (!signature) return [];

  const snapshot = await cachedKeyValue(
    "opencode-sqlite",
    `${dbPath}|${ctx.maxPerCli}`,
    signature,
    async () =>
      withReadOnlySqlite(dbPath, (db) => {
        if (!sqliteTableExists(db, "session")) {
          return {
            rows: [] as SqliteRow[],
            messageCounts: new Map<string, { total: number; user?: number; assistant?: number }>(),
            eventTimes: new Map<string, number>(),
          };
        }
        const rows = sqliteAll(db, `SELECT * FROM session ORDER BY time_updated DESC LIMIT ${ctx.maxPerCli}`);
        const messageCounts = computeSessionMessageCounts(
          db,
          rows
            .map((row) => row.id)
            .filter((id): id is string => typeof id === "string"),
        );
        const eventTimes = latestEventTimes(db);
        return { rows, messageCounts, eventTimes };
      }),
  );

  const sessions: LocalSession[] = [];
  for (const row of snapshot.rows) {
    const sessionId =
      typeof row.id === "string"
        ? row.id
        : typeof row.session_id === "string"
          ? row.session_id
          : undefined;
    if (!sessionId) continue;
    const archivedAt = normalizeTimestamp(row.time_archived);
    const createdAt = normalizeTimestamp(row.time_created);
    const updatedField = normalizeTimestamp(row.time_updated);
    const lastEvent = snapshot.eventTimes.get(sessionId);
    const updatedAt = maxTimestamp(updatedField, createdAt, lastEvent);
    const archived = Boolean(archivedAt);
    const compacting = Boolean(row.time_compacting);
    const eventRecent = lastEvent !== undefined && isFresh(lastEvent, ctx.now, RECENT_ACTIVITY_MS);

    const tokens = [
      row.tokens_input,
      row.tokens_output,
      row.tokens_reasoning,
      row.tokens_cache_read,
      row.tokens_cache_write,
      row.tokensInput,
      row.tokensOutput,
    ]
      .map(numberOrUndefined)
      .filter((n): n is number => typeof n === "number" && n > 0);
    const totalTokens = tokens.reduce((sum, n) => sum + n, 0);
    const cost = numberOrUndefined(row.cost);

    const progress: LocalSessionProgress = {};
    const msgCount = snapshot.messageCounts.get(sessionId);
    if (msgCount?.total) progress.messageCount = msgCount.total;
    if (totalTokens > 0) progress.totalTokens = Math.floor(totalTokens);
    if (typeof cost === "number" && cost > 0) progress.estimatedCostUsd = cost;

    let status: LocalSession["status"];
    let statusSource: string;
    const evidence: string[] = ["sqlite-session-row"];
    if (archived) {
      status = "idle";
      statusSource = "sqlite-session-field";
      evidence.push("archived");
    } else if (eventRecent) {
      status = "running";
      statusSource = "sqlite-event";
      evidence.push("event-recent");
    } else if (lastEvent !== undefined) {
      status = "idle";
      statusSource = "sqlite-event";
      evidence.push("event-old");
    } else {
      status = "unknown";
      statusSource = "sqlite-session-field";
      if (compacting) evidence.push("compacting");
      evidence.push("no-event-evidence");
    }

    const directory =
      typeof row.directory === "string" && row.directory.trim() ? row.directory.trim() : undefined;

    sessions.push(
      makeLocalSession({
        cli: "opencode",
        sessionId,
        title: sanitizeTitle(row.title) || undefined,
        projectPath: directory,
        status,
        statusSource,
        evidence,
        approvalKnown: false,
        needsApproval: false,
        updatedAt,
        createdAt,
        sourcePath: dbPath,
        progress,
        now: ctx.now,
      }),
    );
  }
  return sessions;
}
