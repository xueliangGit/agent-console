import { execFile } from "node:child_process";
import { createReadStream, type Stats } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  LOCAL_CLI_DISPLAY_NAMES,
  type LocalCliId,
  type LocalSession,
  type LocalSessionProgress,
  type LocalSessionStatus,
  type ProcessEntry,
} from "./types.js";

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted]"],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret)\s*[:=]\s*[^\s,;]{4,}/gi, "$1=[redacted]"],
];

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function sanitizeTitle(input: unknown, maxLength = 120): string {
  if (typeof input !== "string") return "";
  const cleaned = redactSensitiveText(
    input
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  if (!cleaned) return "";
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

export function stripInjectedBlocks(input: string, tags: string[]): string {
  let out = input;
  for (const tag of tags) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`<${escaped}\\b[^>]*>[\\s\\S]*?<\\/${escaped}>`, "gi"), " ");
    out = out.replace(new RegExp(`<${escaped}\\b[^>]*\\/>`, "gi"), " ");
    out = out.replace(new RegExp(`<${escaped}\\b[^>]*>[\\s\\S]*$`, "gi"), " ");
  }
  return out;
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
        else if (typeof record.content === "string") parts.push(record.content);
        else if (Array.isArray(record.content)) parts.push(extractText(record.content));
        else if (record.content && typeof record.content === "object") {
          const nested = extractText(record.content);
          if (nested) parts.push(nested);
        }
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object") {
    const record = content as Record<string, unknown>;
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    if (Array.isArray(record.content)) return extractText(record.content);
    if (Array.isArray(record.parts)) return extractText(record.parts);
  }
  return "";
}

export function normalizeTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    let n = value;
    if (n >= 1e17) n = Math.floor(n / 1e6);
    else if (n >= 1e14) n = Math.floor(n / 1000);
    if (n < 1e11) n *= 1000;
    return Math.round(n);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return normalizeTimestamp(Number(trimmed));
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export async function listProcesses(): Promise<ProcessEntry[]> {
  return new Promise((resolve) => {
    try {
      execFile(
        "ps",
        ["-axo", "pid=,command="],
        { timeout: 1500, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve([]);
            return;
          }
          const entries: ProcessEntry[] = [];
          for (const rawLine of String(stdout).split(/\r?\n/)) {
            const match = rawLine.match(/^\s*(\d+)\s+(.+)$/);
            if (!match) continue;
            const pid = Number(match[1]);
            if (!Number.isFinite(pid) || pid <= 0) continue;
            entries.push({ pid, command: match[2].trim() });
          }
          resolve(entries);
        },
      );
    } catch {
      resolve([]);
    }
  });
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export async function safeStat(file: string): Promise<Stats | null> {
  try {
    return await stat(file);
  } catch {
    return null;
  }
}

export async function pathExists(file: string): Promise<boolean> {
  return (await safeStat(file)) !== null;
}

export async function safeReadJson(file: string): Promise<unknown | null> {
  try {
    const fh = await open(file, "r");
    try {
      const st = await fh.stat();
      const length = Math.min(st.size, 2 * 1024 * 1024);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, 0);
      return JSON.parse(buf.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function safeReadText(file: string, maxBytes = 256 * 1024): Promise<string | null> {
  try {
    const fh = await open(file, "r");
    try {
      const st = await fh.stat();
      const length = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function readSlice(file: string, start: number, length: number): Promise<Buffer> {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export function parseJsonlText(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // skip corrupt or truncated line
    }
  }
  return out;
}

export async function readHeadJsonl(
  file: string,
  maxLines = 50,
  maxBytes = 64 * 1024,
): Promise<Record<string, unknown>[]> {
  const st = await safeStat(file);
  if (!st || st.size === 0) return [];
  const length = Math.min(st.size, maxBytes);
  const buf = await readSlice(file, 0, length);
  const records = parseJsonlText(buf.toString("utf8"));
  return records.slice(0, maxLines);
}

export async function readTailJsonl(
  file: string,
  maxLines = 50,
  maxBytes = 128 * 1024,
): Promise<Record<string, unknown>[]> {
  const st = await safeStat(file);
  if (!st || st.size === 0) return [];
  const start = Math.max(0, st.size - maxBytes);
  const buf = await readSlice(file, start, Math.min(st.size, maxBytes));
  let text = buf.toString("utf8");
  if (start > 0) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    else text = "";
  }
  const records = parseJsonlText(text);
  return records.slice(-maxLines);
}

export interface JsonlCountResult {
  lineCount: number;
  counts: Record<string, number>;
  truncated: boolean;
}

export async function countJsonl(
  file: string,
  classify: (record: Record<string, unknown>) => string | string[] | undefined,
  maxBytes = 4 * 1024 * 1024,
): Promise<JsonlCountResult> {
  const st = await safeStat(file);
  const counts: Record<string, number> = {};
  if (!st || st.size === 0) return { lineCount: 0, counts, truncated: false };
  const limit = Math.min(st.size, maxBytes);
  const truncated = st.size > limit;
  const fh = await open(file, "r");
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(256 * 1024);
  let position = 0;
  let residual = "";
  let lineCount = 0;

  const consume = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      lineCount += 1;
      const tags = classify(parsed as Record<string, unknown>);
      if (!tags) return;
      for (const tag of Array.isArray(tags) ? tags : [tags]) {
        if (!tag) continue;
        counts[tag] = (counts[tag] ?? 0) + 1;
      }
    } catch {
      // ignore corrupt line
    }
  };

  try {
    while (position < limit) {
      const toRead = Math.min(buffer.length, limit - position);
      const { bytesRead } = await fh.read(buffer, 0, toRead, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const chunk = decoder.write(buffer.subarray(0, bytesRead));
      const combined = residual + chunk;
      const lines = combined.split("\n");
      residual = lines.pop() ?? "";
      for (const line of lines) consume(line);
    }
    const tail = decoder.end();
    if (tail) residual += tail;
    if (residual) consume(residual);
  } finally {
    await fh.close();
  }
  return { lineCount, counts, truncated };
}

export interface WalkedFile {
  path: string;
  stat: Stats;
}

export async function walkFiles(
  root: string,
  match: (name: string) => boolean,
  opts?: { maxDepth?: number; skipDir?: (name: string) => boolean },
): Promise<WalkedFile[]> {
  const maxDepth = opts?.maxDepth ?? 4;
  const found: WalkedFile[] = [];
  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        if (opts?.skipDir?.(entry.name)) continue;
        await visit(full, depth + 1);
      } else if (entry.isFile() && match(entry.name)) {
        try {
          const st = await stat(full);
          if (st.isFile()) found.push({ path: full, stat: st });
        } catch {
          // ignore
        }
      }
    }
  }
  await visit(root, 0);
  return found;
}

export interface SessionInput {
  cli: LocalCliId;
  sessionId: string;
  title?: string;
  projectPath?: string;
  status: LocalSessionStatus;
  statusSource: string;
  evidence?: string[];
  approvalKnown?: boolean;
  needsApproval?: boolean;
  approvalHint?: string;
  stale?: boolean;
  updatedAt: number;
  createdAt?: number;
  sourcePath?: string;
  progress?: LocalSessionProgress;
  resumable?: boolean;
  importBlockedReason?: string;
  notes?: string;
  now?: number;
}

export function makeLocalSession(input: SessionInput): LocalSession {
  const displayName = LOCAL_CLI_DISPLAY_NAMES[input.cli];
  const sessionId = input.sessionId.trim();
  const projectPath =
    typeof input.projectPath === "string" && input.projectPath.trim()
      ? input.projectPath.trim()
      : undefined;
  const status = input.status;
  const needsApproval = status === "waiting_approval" && input.needsApproval === true;
  const resumable = input.resumable ?? Boolean(sessionId && projectPath);
  const active = status === "running" || status === "waiting_approval" || status === "waiting_input";
  const importBlockedReason =
    input.importBlockedReason ??
    (!resumable
      ? "缺少项目路径或会话 ID，无法续聊"
      : active
        ? "该会话仍在终端中运行，无法直接接管"
        : undefined);
  const title =
    sanitizeTitle(input.title) ||
    `${displayName} ${sessionId ? sessionId.slice(0, 8) : "session"}`;
  const evidence = [...new Set((input.evidence ?? []).filter(Boolean))];
  const updatedAt = Math.max(0, Math.round(input.updatedAt || input.now || Date.now()));
  return {
    id: `${input.cli}:${sessionId || title}`,
    cli: input.cli,
    cliDisplayName: displayName,
    sessionId: sessionId || title,
    title,
    ...(projectPath ? { projectPath, cwd: projectPath } : {}),
    status,
    statusSource: input.statusSource,
    evidence,
    approvalKnown: input.approvalKnown === true,
    needsApproval,
    ...(needsApproval && input.approvalHint ? { approvalHint: input.approvalHint } : {}),
    stale: input.stale === true,
    updatedAt,
    lastActivityAt: updatedAt,
    ...(input.createdAt ? { createdAt: Math.round(input.createdAt) } : {}),
    ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
    ...(input.progress && Object.keys(input.progress).length > 0 ? { progress: input.progress } : {}),
    resumable,
    ...(importBlockedReason ? { importBlockedReason } : {}),
    ...(input.notes ? { notes: input.notes } : {}),
  };
}

export function maxTimestamp(...values: Array<number | undefined>): number {
  let max = 0;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > max) max = value;
  }
  return max;
}

export function isFresh(ts: number | undefined, now: number, maxAgeMs: number): boolean {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return false;
  const age = now - ts;
  return age >= -60_000 && age <= maxAgeMs;
}

export async function readFirstLine(file: string, maxBytes = 64 * 1024): Promise<string> {
  const buf = await readSlice(file, 0, maxBytes);
  const text = buf.toString("utf8");
  const idx = text.indexOf("\n");
  return idx >= 0 ? text.slice(0, idx) : text;
}

export function createStream(file: string): NodeJS.ReadableStream {
  return createReadStream(file);
}
