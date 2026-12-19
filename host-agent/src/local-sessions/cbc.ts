import { readdir } from "node:fs/promises";
import path from "node:path";
import type { ScanContext } from "./context.js";
import { cachedFileValue } from "./file-cache.js";
import { RECENT_ACTIVITY_MS } from "./claude.js";
import type { LocalSession, LocalSessionProgress } from "./types.js";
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
  safeReadJson,
  safeReadText,
  safeStat,
  sanitizeTitle,
  stripInjectedBlocks,
  walkFiles,
} from "./util.js";

export const CBC_HEARTBEAT_TTL_MS = 5 * 60 * 1000;

interface CbcActiveInfo {
  sessionId: string;
  cwd?: string;
  pid?: number;
  lastHeartbeat: number;
  url?: string;
  sourcePath: string;
  staleReasons: string[];
  endpointPresent: boolean;
}

async function loadHistoryTitles(historyPath: string): Promise<Map<string, string>> {
  return cachedFileValue("cbc-history", historyPath, async () => {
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
        cleanCbcUserText(
          typeof record.display === "string"
            ? record.display
            : typeof record.title === "string"
              ? record.title
              : "",
        ),
      );
      if (display) map.set(sessionId, display);
    }
    return map;
  });
}

function cleanCbcUserText(raw: string): string {
  let text = stripInjectedBlocks(raw, ["system-reminder", "command-caveat"]);
  text = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  text = text.replace(/^Caveat:\s*/i, "").trim();
  return text;
}

function firstUserText(records: Record<string, unknown>[]): string {
  for (const record of records) {
    const role =
      typeof record.role === "string"
        ? record.role
        : typeof (record.message as Record<string, unknown> | undefined)?.role === "string"
          ? String((record.message as Record<string, unknown>).role)
          : typeof record.type === "string"
            ? record.type
            : "";
    if (role !== "user") continue;
    const text = cleanCbcUserText(extractText(record.content ?? (record.message as any)?.content));
    if (text) return text;
  }
  return "";
}

function classifyCbcRecord(record: Record<string, unknown>): string | string[] | undefined {
  const type = typeof record.type === "string" ? record.type : "";
  const message = (record.message ?? {}) as Record<string, unknown>;
  const role = typeof record.role === "string" ? record.role : typeof message.role === "string" ? message.role : "";
  const tags: string[] = [];
  if (type === "message" || role) {
    if (role === "user") tags.push("user");
    else if (role === "assistant") tags.push("assistant");
  }
  if (type === "reasoning") tags.push("reasoning");
  return tags;
}

function lastTimestamp(records: Record<string, unknown>[]): number | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const ts = normalizeTimestamp(records[i].timestamp ?? records[i].time ?? records[i].createdAt);
    if (ts) return ts;
  }
  return undefined;
}

export async function scanCbcSessions(ctx: ScanContext): Promise<LocalSession[]> {
  const root = path.join(ctx.homeDir, ".codebuddy");
  const projectsRoot = path.join(root, "projects");
  const sessionsRoot = path.join(root, "sessions");
  const historyTitles = await loadHistoryTitles(path.join(root, "history.jsonl"));

  const activeMap = new Map<string, CbcActiveInfo>();
  let sessionFiles: string[] = [];
  try {
    sessionFiles = (await readdir(sessionsRoot)).filter((name) => name.endsWith(".json"));
  } catch {
    sessionFiles = [];
  }
  for (const name of sessionFiles) {
    const full = path.join(sessionsRoot, name);
    const st = await safeStat(full);
    const parsed = await cachedFileValue("cbc-active", full, () => safeReadJson(full), st);
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    const sessionId =
      typeof record.sessionId === "string"
        ? record.sessionId
        : typeof record.session_id === "string"
          ? record.session_id
          : undefined;
    if (!sessionId) continue;
    const pid = typeof record.pid === "number" ? record.pid : Number(record.pid) || undefined;
    const lastHeartbeat =
      normalizeTimestamp(record.lastHeartbeat) ??
      normalizeTimestamp(record.last_heartbeat) ??
      normalizeTimestamp(record.updatedAt) ??
      st?.mtimeMs ??
      ctx.now;
    const url =
      typeof record.url === "string"
        ? record.url
        : typeof record.endpoint === "string"
          ? record.endpoint
          : undefined;
    const staleReasons: string[] = [];
    if (!pid || !ctx.pidAlive(pid)) staleReasons.push("pid-dead");
    if (!isFresh(lastHeartbeat, ctx.now, CBC_HEARTBEAT_TTL_MS)) staleReasons.push("heartbeat-stale");
    const info: CbcActiveInfo = {
      sessionId,
      cwd: typeof record.cwd === "string" ? record.cwd : undefined,
      pid,
      lastHeartbeat,
      url,
      sourcePath: full,
      staleReasons,
      endpointPresent: Boolean(url),
    };
    const existing = activeMap.get(sessionId);
    if (!existing || (existing.staleReasons.length > 0 && info.staleReasons.length === 0) || info.lastHeartbeat > existing.lastHeartbeat) {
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
        "cbc-transcript",
        item.path,
        async () => {
          const head = await readHeadJsonl(item.path, 60, 96 * 1024);
          const tail = await readTailJsonl(item.path, 25, 128 * 1024);
          let headCwd: string | undefined;
          for (const record of head) {
            const candidate =
              typeof record.cwd === "string"
                ? record.cwd
                : typeof (record.message as any)?.cwd === "string"
                  ? String((record.message as any).cwd)
                  : undefined;
            if (candidate && candidate.trim()) {
              headCwd = candidate.trim();
              break;
            }
          }
          return {
            headCwd,
            firstUser: firstUserText(head),
            counts: await countJsonl(item.path, classifyCbcRecord, 4 * 1024 * 1024),
            lastTs: lastTimestamp(tail),
          };
        },
        item.stat,
      );
      const active = activeMap.get(sessionId);
      const cwd = summary.headCwd || active?.cwd;
      const title =
        historyTitles.get(sessionId) || sanitizeTitle(summary.firstUser) || undefined;
      const { counts, lastTs } = summary;
      const updatedAt = maxTimestamp(item.stat.mtimeMs, lastTs, active?.lastHeartbeat);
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

      let status: LocalSession["status"];
      let statusSource: string;
      let evidence: string[];
      let stale = false;
      let approvalKnown = false;
      if (active && active.staleReasons.length === 0) {
        status = "running";
        statusSource = "file-heartbeat";
        evidence = ["pid-alive", "heartbeat-fresh"];
        if (active.endpointPresent) evidence.push("http-endpoint");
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
          cli: "cbc",
          sessionId,
          title,
          projectPath: cwd,
          status,
          statusSource,
          evidence,
          approvalKnown,
          needsApproval: false,
          stale,
          updatedAt,
          sourcePath: item.path,
          progress,
          now: ctx.now,
        }),
      );
    } catch {
      // skip individual broken transcript
    }
  }

  for (const [sessionId, active] of activeMap) {
    if (seen.has(sessionId) || active.staleReasons.length > 0) continue;
    const evidence = ["pid-alive", "heartbeat-fresh"];
    if (active.endpointPresent) evidence.push("http-endpoint");
    sessions.push(
      makeLocalSession({
        cli: "cbc",
        sessionId,
        projectPath: active.cwd,
        status: "running",
        statusSource: "file-heartbeat",
        evidence,
        approvalKnown: false,
        needsApproval: false,
        updatedAt: active.lastHeartbeat,
        sourcePath: active.sourcePath,
        now: ctx.now,
      }),
    );
  }

  return sessions;
}
