import os from "node:os";
import { scanAgySessions } from "./agy.js";
import { scanCbcSessions } from "./cbc.js";
import { scanClaudeSessions } from "./claude.js";
import type { ScanContext } from "./context.js";
import { clearLocalFileCache } from "./file-cache.js";
import { scanCodexSessions } from "./codex.js";
import { scanDshSessions } from "./dsh.js";
import { scanGeminiSessions } from "./gemini.js";
import { scanOpencodeSessions } from "./opencode.js";
import { scanQodercliSessions } from "./qodercli.js";
import {
  LOCAL_CLI_IDS,
  isLocalCliId,
  type LocalCliId,
  type LocalSession,
  type LocalSessionScanError,
  type LocalSessionScanOptions,
  type LocalSessionScanResult,
  type LocalSessionStatus,
  type LocalSessionStatusCounts,
} from "./types.js";
import { isProcessAlive, listProcesses } from "./util.js";

const DEFAULT_MAX_PER_CLI = 1000;
const MAX_PER_CLI_LIMIT = 5000;
const CACHE_TTL_MS = 60_000;

const SCANNERS: Record<LocalCliId, (ctx: ScanContext) => Promise<LocalSession[]>> = {
  claude: scanClaudeSessions,
  cbc: scanCbcSessions,
  qodercli: scanQodercliSessions,
  agy: scanAgySessions,
  dsh: scanDshSessions,
  opencode: scanOpencodeSessions,
  codex: scanCodexSessions,
  gemini: scanGeminiSessions,
};

const STATUS_PRIORITY: Record<LocalSessionStatus, number> = {
  waiting_approval: 0,
  running: 1,
  waiting_input: 2,
  unknown: 3,
  idle: 4,
};

interface CacheEntry {
  expiresAt: number;
  result: LocalSessionScanResult;
}

const cache = new Map<string, CacheEntry>();
const inflightScans = new Map<string, Promise<LocalSessionScanResult>>();

export function clearLocalSessionCache(): void {
  cache.clear();
  inflightScans.clear();
  clearLocalFileCache();
}

function normalizeCliFilter(clis: string[] | undefined): LocalCliId[] {
  if (!clis || clis.length === 0) return [...LOCAL_CLI_IDS];
  const selected = new Set<LocalCliId>();
  for (const raw of clis) {
    const cli = String(raw).trim().toLowerCase();
    if (isLocalCliId(cli)) selected.add(cli);
  }
  return LOCAL_CLI_IDS.filter((cli) => selected.has(cli));
}

function sortSessions(a: LocalSession, b: LocalSession): number {
  const rankDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
  if (rankDiff !== 0) return rankDiff;
  if (a.stale !== b.stale) return a.stale ? 1 : -1;
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  if (a.cli !== b.cli) return LOCAL_CLI_IDS.indexOf(a.cli) - LOCAL_CLI_IDS.indexOf(b.cli);
  return a.sessionId.localeCompare(b.sessionId);
}

function buildFullResult(
  generatedAt: number,
  sessions: LocalSession[],
  clis: LocalCliId[],
  errors: LocalSessionScanError[],
): LocalSessionScanResult {
  const counts: Record<string, number> = {};
  for (const cli of clis) counts[cli] = 0;
  for (const session of sessions) {
    counts[session.cli] = (counts[session.cli] ?? 0) + 1;
  }
  counts.total = sessions.length;
  const statusCounts: LocalSessionStatusCounts = {
    total: sessions.length,
    running: 0,
    waiting_approval: 0,
    waiting_input: 0,
    idle: 0,
    unknown: 0,
    stale: 0,
    external: 0,
  };
  for (const session of sessions) {
    if (session.origin === "external-terminal") statusCounts.external += 1;
    if (session.stale) {
      statusCounts.stale += 1;
      continue;
    }
    if (session.status === "running") statusCounts.running += 1;
    else if (session.status === "waiting_approval") statusCounts.waiting_approval += 1;
    else if (session.status === "waiting_input") statusCounts.waiting_input += 1;
    else if (session.status === "idle") statusCounts.idle += 1;
    else statusCounts.unknown += 1;
  }
  return {
    generatedAt,
    sessions,
    errors,
    counts,
    statusCounts,
    partial: errors.length > 0,
    total: sessions.length,
    returned: sessions.length,
    offset: 0,
    limit: Math.max(sessions.length, 1),
    truncated: false,
    hasMore: false,
  };
}

function paginateResult(
  full: LocalSessionScanResult,
  offsetInput: number | undefined,
  limitInput: number | undefined,
): LocalSessionScanResult {
  const total = full.sessions.length;
  const offset = Math.max(0, Math.floor(offsetInput ?? 0));
  const hasLimit = typeof limitInput === "number" && Number.isFinite(limitInput);
  const limit = hasLimit
    ? Math.max(1, Math.min(MAX_PER_CLI_LIMIT, Math.floor(limitInput)))
    : Math.max(total, 1);
  const page = full.sessions.slice(offset, hasLimit ? offset + limit : undefined);
  const returned = page.length;
  const hasMore = offset + returned < total;
  return {
    generatedAt: full.generatedAt,
    sessions: page,
    errors: full.errors,
    counts: { ...full.counts },
    ...(full.statusCounts ? { statusCounts: { ...full.statusCounts } } : {}),
    partial: full.partial,
    total,
    returned,
    offset,
    limit: hasLimit ? limit : total,
    truncated: hasMore,
    hasMore,
  };
}

async function performFullScan(
  ctx: ScanContext,
  clis: LocalCliId[],
): Promise<LocalSessionScanResult> {
  const errors: LocalSessionScanError[] = [];
  const results = await Promise.all(
    clis.map(async (cli) => {
      try {
        const scanner = SCANNERS[cli];
        const found = await scanner(ctx);
        return { cli, found };
      } catch (err) {
        errors.push({
          cli,
          message: err instanceof Error ? err.message : String(err),
        });
        return { cli, found: [] as LocalSession[] };
      }
    }),
  );

  const deduped = new Map<string, LocalSession>();
  for (const { found } of results) {
    const sorted = [...found].sort(sortSessions).slice(0, ctx.maxPerCli);
    for (const session of sorted) {
      if (!isLocalCliId(session.cli)) continue;
      const existing = deduped.get(session.id);
      if (!existing || session.updatedAt > existing.updatedAt) {
        deduped.set(session.id, session);
      }
    }
  }

  return buildFullResult(ctx.now, [...deduped.values()].sort(sortSessions), clis, errors);
}

export async function scanLocalSessions(options: LocalSessionScanOptions = {}): Promise<LocalSessionScanResult> {
  const homeDir = options.homeDir ?? os.homedir();
  const now = options.now ?? Date.now();
  const maxPerCli = Math.max(
    1,
    Math.min(MAX_PER_CLI_LIMIT, Math.floor(options.maxPerCli ?? DEFAULT_MAX_PER_CLI)),
  );
  const clis = normalizeCliFilter(options.clis);
  const canShare =
    options.now === undefined &&
    options.pidAlive === undefined &&
    options.listProcesses === undefined;
  const useCache = !options.refresh && canShare;
  const cacheKey = `${homeDir}|${clis.join(",")}|${maxPerCli}`;

  if (useCache) {
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return paginateResult(cached.result, options.offset, options.limit);
    }
  }

  const ctx: ScanContext = {
    homeDir,
    now,
    pidAlive: options.pidAlive ?? isProcessAlive,
    listProcesses: options.listProcesses ?? listProcesses,
    maxPerCli,
  };

  if (!canShare) {
    const full = await performFullScan(ctx, clis);
    return paginateResult(full, options.offset, options.limit);
  }

  let pending = inflightScans.get(cacheKey);
  if (!pending) {
    pending = performFullScan(ctx, clis)
      .then((full) => {
        cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, result: full });
        if (cache.size > 8) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        return full;
      })
      .finally(() => {
        if (inflightScans.get(cacheKey) === pending) inflightScans.delete(cacheKey);
      });
    inflightScans.set(cacheKey, pending);
  }
  const full = await pending;
  return paginateResult(full, options.offset, options.limit);
}
