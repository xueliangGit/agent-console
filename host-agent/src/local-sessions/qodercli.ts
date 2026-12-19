import path from "node:path";
import type { ScanContext } from "./context.js";
import { cachedFileValue } from "./file-cache.js";
import { RECENT_ACTIVITY_MS } from "./claude.js";
import type { LocalSession, LocalSessionProgress, ProcessEntry } from "./types.js";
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
  stripInjectedBlocks,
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

function cleanQoderUserText(raw: string): string {
  let text = stripInjectedBlocks(raw, ["local-command-caveat", "system-reminder", "command-caveat"]);
  text = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  text = text.replace(/^Caveat:\s*/i, "").trim();
  return text;
}

function firstUserText(records: Record<string, unknown>[]): string {
  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "";
    const message = (record.message ?? {}) as Record<string, unknown>;
    const role = typeof message.role === "string" ? message.role : typeof record.role === "string" ? record.role : "";
    if (type === "last-prompt") {
      const prompt = cleanQoderUserText(extractText(record.prompt ?? record.content ?? record.display ?? record.text));
      if (prompt) return prompt;
    }
    if (type !== "user" && role !== "user") continue;
    const text = cleanQoderUserText(extractText(message.content ?? record.content));
    if (text) return text;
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

function firstPositiveInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  const flush = () => {
    if (current) {
      tokens.push(current);
      current = "";
    }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[++i];
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i];
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

function executableBase(token: string): string {
  const normalized = token.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  return (slash >= 0 ? normalized.slice(slash + 1) : normalized).toLowerCase();
}

function isQoderExecutable(token: string): boolean {
  const base = executableBase(token);
  if (base !== "qodercli" && base !== "qoder") return false;
  const normalized = token.replace(/\\/g, "/");
  if (/\.app\/Contents\/MacOS\//i.test(normalized) && base !== "qodercli") return false;
  return true;
}

const SCRIPT_INTERPRETERS = new Set(["node", "nodejs", "bun", "deno"]);
const INTERPRETER_OPTIONS_WITH_VALUE = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "--input-type",
]);

function isQoderCliProcess(proc: ProcessEntry): boolean {
  const argv = tokenizeCommand(proc.command);
  if (argv.length === 0) return false;
  if (isQoderExecutable(argv[0])) return true;
  if (!SCRIPT_INTERPRETERS.has(executableBase(argv[0]))) return false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      const script = argv[i + 1];
      return Boolean(script && isQoderExecutable(script));
    }
    if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") return false;
    if (arg.startsWith("-")) {
      if (INTERPRETER_OPTIONS_WITH_VALUE.has(arg)) i += 1;
      continue;
    }
    return isQoderExecutable(arg);
  }
  return false;
}

function processMatchesSession(proc: ProcessEntry, sessionIds: string[], cwd: string | undefined): boolean {
  if (!isQoderCliProcess(proc)) return false;
  const argv = tokenizeCommand(proc.command);
  const values = new Set<string>();
  for (const token of argv.slice(1)) {
    values.add(token);
    const eq = token.indexOf("=");
    if (eq > 0) values.add(token.slice(eq + 1));
  }
  for (const id of sessionIds) {
    if (id && values.has(id)) return true;
  }
  if (cwd) {
    const normalizedCwd = cwd.replace(/\/+$/, "") || cwd;
    for (const value of values) {
      const normalized = value.replace(/\/+$/, "") || value;
      if (normalized === normalizedCwd) return true;
    }
  }
  return false;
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
  let processPromise: Promise<ProcessEntry[]> | undefined;
  const getProcesses = () => {
    if (!processPromise) {
      processPromise = ctx.listProcesses().catch(() => [] as ProcessEntry[]);
    }
    return processPromise;
  };
  for (const item of transcripts) {
    const sessionId = path.basename(item.path).replace(/\.jsonl$/, "");
    if (!sessionId) continue;
    try {
      const dir = path.dirname(item.path);
      const summary = await cachedFileValue(
        "qodercli-transcript",
        item.path,
        async () => {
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
          return {
            cwd,
            recordSessionId,
            firstUser: firstUserText(head),
            counts: await countJsonl(item.path, classifyQoderRecord, 4 * 1024 * 1024),
            lastTs: lastTimestamp(tail),
            headTimestamp: normalizeTimestamp(head[0]?.timestamp),
          };
        },
        item.stat,
      );
      const { cwd, recordSessionId, counts, lastTs } = summary;
      const statePath = await findStateFile(dir, sessionId) ?? (await findStateFile(dir, recordSessionId));
      const stateRaw = statePath
        ? await cachedFileValue("qodercli-state", statePath, () => safeReadJson(statePath))
        : null;
      const state =
        stateRaw && typeof stateRaw === "object" ? (stateRaw as Record<string, unknown>) : undefined;
      const stateUpdatedAt =
        normalizeTimestamp(state?.updatedAt) ?? normalizeTimestamp(state?.updated_at);
      const stateCreatedAt =
        normalizeTimestamp(state?.createdAt) ?? normalizeTimestamp(state?.created_at);
      const stateItems = Array.isArray(state?.items) ? state.items : undefined;
      const title = sanitizeTitle(summary.firstUser) || undefined;
      const effectiveTs = maxTimestamp(item.stat.mtimeMs, lastTs, stateUpdatedAt);
      const statePid = firstPositiveInt(
        state?.pid,
        state?.processId,
        state?.process_id,
        state?.ownerPid,
        state?.owner_pid,
      );
      const sessionIds = [...new Set([sessionId, recordSessionId].filter(Boolean))];
      const evidence: string[] = [];
      let status: LocalSession["status"] = "idle";
      let statusSource = state ? "state-updatedAt" : "file-mtime";
      let running = false;

      if (statePid && ctx.pidAlive(statePid)) {
        const processes = await getProcesses();
        const self = processes.find((proc) => proc.pid === statePid);
        if (!self || isQoderCliProcess(self)) {
          running = true;
          status = "running";
          statusSource = "state-pid";
          evidence.push("state-pid", "pid-alive");
        }
      }
      if (!running) {
        const processes = await getProcesses();
        const matched = processes.find((proc) => processMatchesSession(proc, sessionIds, cwd));
        if (matched) {
          running = true;
          status = "running";
          statusSource = "process-match";
          evidence.push("process-matched", "pid-alive");
        }
      }
      if (!running) {
        const recentActivity = isFresh(effectiveTs, ctx.now, RECENT_ACTIVITY_MS);
        if (recentActivity) {
          status = "unknown";
          statusSource = state ? "state-shared-updatedAt" : "file-mtime";
          evidence.push(state ? "state-updatedAt-recent" : "file-mtime-recent", "no-process-evidence");
        } else {
          status = "idle";
          statusSource = state ? "state-updatedAt" : "file-mtime";
          evidence.push(state ? "state-updatedAt" : "file-mtime", "no-process-evidence");
        }
      }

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
          status,
          statusSource,
          evidence,
          approvalKnown: false,
          needsApproval: false,
          updatedAt: effectiveTs,
          createdAt: stateCreatedAt ?? summary.headTimestamp,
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
