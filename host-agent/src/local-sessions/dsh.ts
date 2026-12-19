import path from "node:path";
import type { ScanContext } from "./context.js";
import { cachedFileValue } from "./file-cache.js";
import { RECENT_ACTIVITY_MS } from "./claude.js";
import type { LocalSession, LocalSessionProgress } from "./types.js";
import {
  extractText,
  isFresh,
  makeLocalSession,
  maxTimestamp,
  normalizeTimestamp,
  parseJsonlText,
  safeReadJson,
  safeStat,
  sanitizeTitle,
  walkFiles,
} from "./util.js";
import { readZstdHeadText } from "./zstd.js";

function findTitleDeep(value: unknown, depth = 0, seen = new Set<unknown>()): string | undefined {
  if (!value || typeof value !== "object" || depth > 5 || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTitleDeep(item, depth + 1, seen);
      if (found) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["title", "name", "display", "summary", "topic"]) {
    const raw = record[key];
    if (typeof raw === "string") {
      const title = sanitizeTitle(raw);
      if (title) return title;
    } else if (raw && typeof raw === "object") {
      const nested = raw as Record<string, unknown>;
      for (const nestedKey of ["val", "value", "text"]) {
        if (typeof nested[nestedKey] === "string") {
          const title = sanitizeTitle(nested[nestedKey]);
          if (title) return title;
        }
      }
    }
  }
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === "object") {
      const found = findTitleDeep(nested, depth + 1, seen);
      if (found) return found;
    }
  }
  return undefined;
}

interface DshProjcache {
  title?: string;
  cwd?: string;
  createdAt?: number;
  updatedAt?: number;
}

async function readProjcache(
  file: string,
  stat?: Awaited<ReturnType<typeof safeStat>>,
): Promise<DshProjcache | null> {
  return cachedFileValue(
    "dsh-projcache",
    file,
    async () => {
      const raw = await safeReadJson(file);
      if (!raw || typeof raw !== "object") return null;
      const record = raw as Record<string, unknown>;
      const identity =
        record.identity && typeof record.identity === "object"
          ? (record.identity as Record<string, unknown>)
          : undefined;
      const title = findTitleDeep(record.rows) ?? findTitleDeep(record.metadata) ?? findTitleDeep(record);
      return {
        title,
        cwd: typeof identity?.cwd === "string" ? identity.cwd : undefined,
        createdAt: normalizeTimestamp(identity?.createdAt),
        updatedAt: normalizeTimestamp(record.updatedAt ?? record.updated_at),
      };
    },
    stat,
  );
}

function eventText(record: Record<string, unknown>): string {
  const data = record.data;
  if (typeof data === "string") return data;
  if (!data || typeof data !== "object") return "";
  const rec = data as Record<string, unknown>;
  for (const key of ["title", "prompt", "text", "message", "content"]) {
    const value = rec[key];
    if (typeof value === "string" && value.trim()) return value;
    if (value && typeof value === "object") {
      const text = extractText(value);
      if (text.trim()) return text;
    }
  }
  return "";
}

function titleFromEvent(record: Record<string, unknown>): string {
  const data = record.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    const direct = rec.title ?? rec.name ?? rec.display;
    if (typeof direct === "string") return sanitizeTitle(direct);
    if (direct && typeof direct === "object") {
      const nested = direct as Record<string, unknown>;
      for (const key of ["val", "value", "text"]) {
        if (typeof nested[key] === "string") return sanitizeTitle(nested[key]);
      }
    }
  }
  return sanitizeTitle(eventText(record));
}

function sourceKind(record: Record<string, unknown>): string {
  const data = record.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return "";
  const source = (data as Record<string, unknown>).source;
  if (!source || typeof source !== "object") return "";
  const kind = (source as Record<string, unknown>).kind;
  return typeof kind === "string" ? kind : "";
}

interface DshHeadSummary {
  header?: Record<string, unknown>;
  messageCount: number;
  userMessageCount: number;
  assistantMessageCount: number;
  toolCallCount: number;
  stepCount: number;
  lastSeq: number;
  lastTime: number;
  titleCandidate: string;
  explicitTitle: string;
}

function summarizeHead(text: string): DshHeadSummary {
  const records = parseJsonlText(text);
  let header: Record<string, unknown> | undefined;
  let messageCount = 0;
  let userMessageCount = 0;
  let assistantMessageCount = 0;
  let toolCallCount = 0;
  let stepCount = 0;
  let lastSeq = 0;
  let lastTime = 0;
  let titleCandidate = "";
  let userTitleCandidate = "";
  let explicitTitle = "";
  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "";
    const seq = Number(record.seq);
    if (Number.isFinite(seq) && seq > lastSeq) lastSeq = Math.floor(seq);
    const time = normalizeTimestamp(record.time ?? record.timestamp);
    if (time && time > lastTime) lastTime = time;
    if (
      !header &&
      (type === "header" ||
        type === "session" ||
        (typeof record.id === "string" && record.createdAt !== undefined) ||
        (typeof record.id === "string" && typeof record.cwd === "string"))
    ) {
      header = record;
      continue;
    }
    if (type === "session/title") {
      const title = titleFromEvent(record);
      if (title) explicitTitle = title;
      continue;
    }
    const data =
      record.data && typeof record.data === "object" && !Array.isArray(record.data)
        ? (record.data as Record<string, unknown>)
        : {};
    const message =
      data.message && typeof data.message === "object" && !Array.isArray(data.message)
        ? (data.message as Record<string, unknown>)
        : undefined;
    const role =
      typeof data.role === "string"
        ? data.role
        : typeof message?.role === "string"
          ? String(message.role)
          : typeof record.role === "string"
            ? record.role
            : "";
    const isUser =
      type === "user/message" ||
      type === "user_message" ||
      type === "user" ||
      (type === "" && role === "user");
    const isAssistant =
      type === "assistant/message" ||
      type === "assistant_message" ||
      type === "assistant" ||
      type === "assistant_delta" ||
      (type === "" && role === "assistant");
    if (isUser) {
      userMessageCount += 1;
      if (!titleCandidate || !userTitleCandidate) {
        const textValue = sanitizeTitle(eventText(record));
        if (textValue) {
          if (!titleCandidate) titleCandidate = textValue;
          if (!userTitleCandidate && /user|human|prompt/i.test(sourceKind(record))) {
            userTitleCandidate = textValue;
          }
        }
      }
    }
    if (isAssistant) assistantMessageCount += 1;
    if (isUser || isAssistant) messageCount += 1;
    if (type === "step/start") stepCount += 1;
    if (
      type === "tool/call" ||
      type === "tool_call" ||
      type === "tool_use" ||
      (/tool/i.test(type) && !/result/i.test(type) && type !== "tool/result")
    ) {
      toolCallCount += 1;
    }
  }
  return {
    header,
    messageCount,
    userMessageCount,
    assistantMessageCount,
    toolCallCount,
    stepCount,
    lastSeq,
    lastTime,
    titleCandidate: userTitleCandidate || titleCandidate,
    explicitTitle,
  };
}

export async function scanDshSessions(ctx: ScanContext): Promise<LocalSession[]> {
  const root = path.join(ctx.homeDir, ".dsh");
  const sessionsRoot = path.join(root, "sessions");
  const cacheRoot = path.join(root, "storages", "session_projcache", "sessions");
  const files = (
    await walkFiles(
      sessionsRoot,
      (name) => name.endsWith(".jsonl.zstd") || name.endsWith(".jsonl.zst"),
      { maxDepth: 5 },
    )
  )
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, ctx.maxPerCli);

  const sessions: LocalSession[] = [];
  const seen = new Set<string>();

  for (const item of files) {
    const dirName = path.basename(path.dirname(item.path));
    const baseName = path.basename(item.path).replace(/\.jsonl\.(zstd|zst)$/, "");
    const fallbackId = dirName || baseName;
    if (!fallbackId) continue;
    try {
      const summary = await cachedFileValue(
        "dsh-summary",
        item.path,
        async () => {
          const { text } = await readZstdHeadText(item.path, 512 * 1024);
          return summarizeHead(text);
        },
        item.stat,
      );
      const header = summary.header;
      const sessionId =
        (typeof header?.id === "string" && header.id.trim()) || fallbackId;
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      const cachePath = path.join(cacheRoot, `${sessionId}.json`);
      const cacheFileStat = await safeStat(cachePath);
      const cache = cacheFileStat ? await readProjcache(cachePath, cacheFileStat) : null;
      const cacheStat = cache ? cacheFileStat : null;
      const cwd =
        (typeof header?.cwd === "string" && header.cwd.trim()) || cache?.cwd || undefined;
      const createdAt =
        normalizeTimestamp(header?.createdAt) ?? cache?.createdAt ?? item.stat.birthtimeMs;
      const updatedAt = maxTimestamp(item.stat.mtimeMs, summary.lastTime, cache?.updatedAt, cacheStat?.mtimeMs);
      const recent = isFresh(updatedAt, ctx.now, RECENT_ACTIVITY_MS);
      const progress: LocalSessionProgress = {};
      if (summary.messageCount > 0) {
        progress.messageCount = summary.messageCount;
        progress.userMessageCount = summary.userMessageCount;
        progress.assistantMessageCount = summary.assistantMessageCount;
      }
      if (summary.toolCallCount > 0) progress.toolCallCount = summary.toolCallCount;
      if (summary.stepCount > 0) progress.stepCount = summary.stepCount;
      if (summary.lastSeq > 0) progress.lastSeq = summary.lastSeq;

      sessions.push(
        makeLocalSession({
          cli: "dsh",
          sessionId,
          title:
            summary.explicitTitle ||
            cache?.title ||
            sanitizeTitle(header?.title) ||
            summary.titleCandidate ||
            undefined,
          projectPath: cwd,
          status: recent ? "running" : "idle",
          statusSource: "file-mtime",
          evidence: recent ? ["zstd-session", "file-mtime-recent"] : ["zstd-session", "file-mtime"],
          approvalKnown: false,
          needsApproval: false,
          updatedAt,
          createdAt,
          sourcePath: item.path,
          progress,
          now: ctx.now,
        }),
      );
    } catch {
      // unreadable or corrupt compressed transcript: skip this session
    }
  }
  return sessions;
}
