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
  readHeadJsonl,
  readTailJsonl,
  safeReadJson,
  safeReadText,
  safeStat,
  sanitizeTitle,
  stripInjectedBlocks,
} from "./util.js";

function resolveProjectsMap(value: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!value || typeof value !== "object") return map;
  const record = value as Record<string, unknown>;
  const projects = record.projects ?? value;
  if (Array.isArray(projects)) {
    for (const item of projects) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" ? rec.name : typeof rec.id === "string" ? rec.id : undefined;
      const root =
        typeof rec.path === "string"
          ? rec.path
          : typeof rec.root === "string"
            ? rec.root
            : typeof rec.projectRoot === "string"
              ? rec.projectRoot
              : undefined;
      if (name && root) map.set(name, root);
      if (root) map.set(root, root);
      const base = root ? path.basename(root) : undefined;
      if (base && root) map.set(base, root);
    }
    return map;
  }
  if (projects && typeof projects === "object") {
    for (const [key, val] of Object.entries(projects as Record<string, unknown>)) {
      if (typeof val === "string") {
        map.set(key, val);
      } else if (val && typeof val === "object") {
        const rec = val as Record<string, unknown>;
        const root =
          typeof rec.path === "string"
            ? rec.path
            : typeof rec.root === "string"
              ? rec.root
              : typeof rec.projectRoot === "string"
                ? rec.projectRoot
                : undefined;
        if (root) map.set(key, root);
        if (typeof rec.name === "string" && root) map.set(rec.name, root);
        if (!root && key.startsWith("/")) {
          map.set(key, key);
          map.set(path.basename(key), key);
        }
      }
    }
  }
  return map;
}

async function resolveGeminiProjects(ctx: ScanContext): Promise<Map<string, string>> {
  const root = path.join(ctx.homeDir, ".gemini");
  const projectsFile = path.join(root, "projects.json");
  const cachedMap = await cachedFileValue("gemini-projects", projectsFile, async () =>
    resolveProjectsMap(await safeReadJson(projectsFile)),
  );
  const map = new Map(cachedMap);
  let projectDirs: string[] = [];
  try {
    projectDirs = (await readdir(path.join(root, "tmp"), { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    projectDirs = [];
  }
  for (const name of projectDirs) {
    if (map.has(name)) continue;
    const projectRootFile = path.join(root, "history", name, ".project_root");
    const projectRoot = await cachedFileValue(
      "gemini-project-root",
      projectRootFile,
      () => safeReadText(projectRootFile, 4096),
    );
    const trimmed = projectRoot?.trim();
    if (trimmed) map.set(name, trimmed);
  }
  return map;
}

function classifyGeminiRecord(record: Record<string, unknown>): string | string[] | undefined {
  const patch =
    record.$set && typeof record.$set === "object"
      ? (record.$set as Record<string, unknown>)
      : undefined;
  const type =
    typeof record.type === "string"
      ? record.type
      : typeof patch?.type === "string"
        ? String(patch.type)
        : typeof record.role === "string"
          ? record.role
          : "";
  const tags: string[] = [];
  if (type === "user" || type === "human") tags.push("user");
  if (type === "assistant" || type === "model" || type === "gemini") tags.push("assistant");
  if (type === "tool" || type === "function_call" || type === "function_response") tags.push("tool");
  return tags;
}

function cleanGeminiUserText(raw: string): string {
  let text = stripInjectedBlocks(raw, ["session_context", "system-reminder", "environment_context"]);
  text = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (/^This is the Gemini CLI\b/i.test(text)) return "";
  return text;
}

function firstUserText(records: Record<string, unknown>[]): string {
  for (const record of records) {
    const patch =
      record.$set && typeof record.$set === "object"
        ? (record.$set as Record<string, unknown>)
        : undefined;
    const type =
      typeof record.type === "string"
        ? record.type
        : typeof patch?.type === "string"
          ? String(patch.type)
          : typeof record.role === "string"
            ? record.role
            : "";
    if (type !== "user" && type !== "human") continue;
    const content = patch?.content ?? record.content ?? record.message ?? record.parts;
    const text = cleanGeminiUserText(extractText(content));
    if (text) return text;
  }
  return "";
}

function lastTimestampGemini(records: Record<string, unknown>[]): number | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const patch = (records[i].$set ?? {}) as Record<string, unknown>;
    const ts = normalizeTimestamp(
      records[i].timestamp ?? records[i].time ?? patch.timestamp ?? patch.lastUpdated,
    );
    if (ts) return ts;
  }
  return undefined;
}

export async function scanGeminiSessions(ctx: ScanContext): Promise<LocalSession[]> {
  const tmpRoot = path.join(ctx.homeDir, ".gemini", "tmp");
  const projects = await resolveGeminiProjects(ctx);
  let projectDirs: string[] = [];
  try {
    projectDirs = (await readdir(tmpRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const sessionFiles: Array<{ path: string; stat: NonNullable<Awaited<ReturnType<typeof safeStat>>>; projectName: string }> = [];
  for (const projectName of projectDirs) {
    const chatsDir = path.join(tmpRoot, projectName, "chats");
    let names: string[] = [];
    try {
      names = await readdir(chatsDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^session-.*\.jsonl$/.test(name)) continue;
      const full = path.join(chatsDir, name);
      const st = await safeStat(full);
      if (st?.isFile()) sessionFiles.push({ path: full, stat: st, projectName });
    }
  }
  sessionFiles.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

  const sessions: LocalSession[] = [];
  const seen = new Set<string>();
  for (const item of sessionFiles) {
    if (sessions.length >= ctx.maxPerCli) break;
    try {
      const summary = await cachedFileValue(
        "gemini-transcript",
        item.path,
        async () => {
          const head = await readHeadJsonl(item.path, 80, 96 * 1024);
          const tail = await readTailJsonl(item.path, 30, 128 * 1024);
          const header = head.find((record) => typeof record.sessionId === "string") ?? head[0];
          const reportedSessionId =
            header && typeof header.sessionId === "string" && header.sessionId.trim()
              ? header.sessionId.trim()
              : undefined;
          return {
            reportedSessionId,
            firstUser: firstUserText(head),
            counts: await countJsonl(item.path, classifyGeminiRecord, 4 * 1024 * 1024),
            lastTs: lastTimestampGemini(tail),
            createdAt: normalizeTimestamp(header?.startTime ?? header?.timestamp),
            headerUpdated: normalizeTimestamp(header?.lastUpdated),
          };
        },
        item.stat,
      );
      const fallbackId = path.basename(item.path).replace(/^session-/, "").replace(/\.jsonl$/, "");
      const sessionId = summary.reportedSessionId || fallbackId;
      if (!sessionId || seen.has(sessionId)) continue;
      seen.add(sessionId);
      const title = sanitizeTitle(summary.firstUser) || undefined;
      const { counts, lastTs, createdAt, headerUpdated } = summary;
      const updatedAt = maxTimestamp(item.stat.mtimeMs, lastTs, headerUpdated);
      const recent = isFresh(updatedAt, ctx.now, RECENT_ACTIVITY_MS);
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
      const projectPath = projects.get(item.projectName);

      sessions.push(
        makeLocalSession({
          cli: "gemini",
          sessionId,
          title,
          projectPath,
          status: recent ? "running" : "idle",
          statusSource: "file-mtime",
          evidence: recent
            ? ["session-jsonl", "file-mtime-recent"]
            : ["session-jsonl", "file-mtime"],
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
      // skip corrupt gemini session
    }
  }
  return sessions;
}
