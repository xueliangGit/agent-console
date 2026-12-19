import path from "node:path";
import type { ScanContext } from "./context.js";
import { cachedFileValue, cachedKeyValue, sqliteFileSignature } from "./file-cache.js";
import type { LocalSession, LocalSessionProgress } from "./types.js";
import { sqliteAll, sqliteTableExists, withReadOnlySqlite, type SqliteRow } from "./sqlite.js";
import {
  makeLocalSession,
  normalizeTimestamp,
  parseJsonlText,
  safeReadText,
  safeStat,
  sanitizeTitle,
  walkFiles,
} from "./util.js";

function decodeWorkspaceUri(value: unknown): string | undefined {
  const rawList: string[] = [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === "string") rawList.push(item);
          }
        }
      } catch {
        rawList.push(trimmed);
      }
    } else {
      rawList.push(trimmed);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") rawList.push(item);
    }
  }
  for (const raw of rawList) {
    let candidate = raw.trim();
    if (!candidate) continue;
    if (candidate.startsWith("file://")) {
      try {
        candidate = decodeURIComponent(new URL(candidate).pathname);
      } catch {
        candidate = candidate.replace(/^file:\/\//, "");
      }
    }
    if (candidate) return candidate;
  }
  return undefined;
}

function mapAgyStatus(raw: unknown): {
  status: LocalSession["status"];
  evidence: string;
} {
  const value = typeof raw === "string" ? raw.toUpperCase() : "";
  if (!value) return { status: "unknown", evidence: "sqlite-row" };
  if (/RUNNING|IN_PROGRESS|ACTIVE|EXECUTING/.test(value) && !/IDLE|STOPPED|COMPLETE/.test(value)) {
    return { status: "running", evidence: "sqlite-status-field" };
  }
  if (/IDLE|COMPLETE|FINISHED|DONE|STOPPED|CANCELLED|CANCELED|FAILED|ERROR/.test(value)) {
    return { status: "idle", evidence: "sqlite-status-field" };
  }
  return { status: "unknown", evidence: "sqlite-status-field" };
}

async function loadAgyHistory(root: string): Promise<Map<string, { title?: string; workspace?: string }>> {
  const historyPath = path.join(root, "history.jsonl");
  return cachedFileValue("agy-history", historyPath, async () => {
    const map = new Map<string, { title?: string; workspace?: string }>();
    const text = await safeReadText(historyPath, 2 * 1024 * 1024);
    if (!text) return map;
    for (const record of parseJsonlText(text)) {
      const id =
        typeof record.conversationId === "string"
          ? record.conversationId
          : typeof record.conversation_id === "string"
            ? record.conversation_id
            : undefined;
      if (!id) continue;
      const title = sanitizeTitle(typeof record.display === "string" ? record.display : "");
      const workspace = typeof record.workspace === "string" ? record.workspace : undefined;
      if (title || workspace) map.set(id, { title: title || undefined, workspace });
    }
    return map;
  });
}

export async function scanAgySessions(ctx: ScanContext): Promise<LocalSession[]> {
  const roots = [
    path.join(ctx.homeDir, ".gemini", "antigravity"),
    path.join(ctx.homeDir, ".gemini", "antigravity-cli"),
  ];
  const sessions: LocalSession[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const history = await loadAgyHistory(root);
    const dbPath = path.join(root, "conversation_summaries.db");
    const dbStat = await safeStat(dbPath);
    if (dbStat) {
      try {
        const signature = await sqliteFileSignature(dbPath);
        const rows = signature
          ? await cachedKeyValue("agy-sqlite", dbPath, signature, async () =>
              withReadOnlySqlite(dbPath, (db) => {
                if (!sqliteTableExists(db, "conversation_summaries")) return [] as SqliteRow[];
                return sqliteAll(db, "SELECT * FROM conversation_summaries ORDER BY last_modified_time DESC");
              }),
            )
          : [];
        for (const row of rows) {
          const conversationId =
            typeof row.conversation_id === "string"
              ? row.conversation_id
              : typeof row.conversationId === "string"
                ? row.conversationId
                : undefined;
          if (!conversationId || seen.has(conversationId)) continue;
          seen.add(conversationId);
          const historyInfo = history.get(conversationId);
          const title =
            sanitizeTitle(row.title) ||
            historyInfo?.title ||
            sanitizeTitle(row.preview) ||
            undefined;
          const cwd = decodeWorkspaceUri(row.workspace_uris) ?? historyInfo?.workspace;
          const mapped = mapAgyStatus(row.status);
          const stepCount = Number(row.step_count);
          const progress: LocalSessionProgress = {};
          if (Number.isFinite(stepCount) && stepCount > 0) progress.stepCount = Math.floor(stepCount);
          const updatedAt =
            normalizeTimestamp(row.last_modified_time) ??
            normalizeTimestamp(row.lastModifiedTime) ??
            dbStat.mtimeMs;

          sessions.push(
            makeLocalSession({
              cli: "agy",
              sessionId: conversationId,
              title,
              projectPath: cwd,
              status: mapped.status,
              statusSource: mapped.evidence === "sqlite-status-field" ? "sqlite-status-field" : "sqlite-row",
              evidence: [mapped.evidence],
              approvalKnown: false,
              needsApproval: false,
              updatedAt,
              sourcePath: dbPath,
              progress,
              now: ctx.now,
            }),
          );
        }
        if (rows.length > 0) continue;
      } catch {
        // fall through to per-conversation db discovery
      }
    }

    const conversationDbs = await walkFiles(
      root,
      (name) => name.endsWith(".db"),
      { maxDepth: 4, skipDir: (name) => name === "node_modules" },
    );
    for (const item of conversationDbs) {
      if (path.basename(item.path) === "conversation_summaries.db") continue;
      const base = path.basename(item.path).replace(/\.db$/, "");
      if (!base || seen.has(base)) continue;
      seen.add(base);
      const historyInfo = history.get(base);
      sessions.push(
        makeLocalSession({
          cli: "agy",
          sessionId: base,
          title: historyInfo?.title,
          projectPath: historyInfo?.workspace,
          status: "unknown",
          statusSource: "file-mtime",
          evidence: ["file-mtime"],
          approvalKnown: false,
          needsApproval: false,
          updatedAt: item.stat.mtimeMs,
          sourcePath: item.path,
          now: ctx.now,
        }),
      );
    }
  }
  return sessions;
}
