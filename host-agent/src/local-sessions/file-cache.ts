import type { Stats } from "node:fs";
import { safeStat } from "./util.js";

export type FileStatLike = Pick<Stats, "mtimeMs" | "size">;

interface FileCacheEntry {
  signature: string;
  value: unknown;
}

const MAX_FILE_CACHE_ENTRIES = 8192;
const fileCache = new Map<string, FileCacheEntry>();
const inflight = new Map<string, Promise<unknown>>();

export function clearLocalFileCache(): void {
  fileCache.clear();
  inflight.clear();
}

function remember(cacheKey: string, signature: string, value: unknown): void {
  fileCache.delete(cacheKey);
  fileCache.set(cacheKey, { signature, value });
  while (fileCache.size > MAX_FILE_CACHE_ENTRIES) {
    const oldest = fileCache.keys().next().value;
    if (oldest === undefined) break;
    fileCache.delete(oldest);
  }
}

export async function cachedKeyValue<T>(
  namespace: string,
  key: string,
  signature: string,
  loader: () => Promise<T>,
): Promise<T> {
  const cacheKey = `${namespace}\u0000${key}`;
  const hit = fileCache.get(cacheKey);
  if (hit && hit.signature === signature) {
    fileCache.delete(cacheKey);
    fileCache.set(cacheKey, hit);
    return hit.value as T;
  }
  const inflightKey = `${cacheKey}\u0000${signature}`;
  const pending = inflight.get(inflightKey) as Promise<T> | undefined;
  if (pending) return pending;

  let promise: Promise<T>;
  promise = Promise.resolve()
    .then(loader)
    .then((value) => {
      remember(cacheKey, signature, value);
      return value;
    })
    .finally(() => {
      if (inflight.get(inflightKey) === promise) inflight.delete(inflightKey);
    });
  inflight.set(inflightKey, promise);
  return promise;
}

export async function cachedFileValue<T>(
  namespace: string,
  file: string,
  loader: () => Promise<T>,
  stat?: FileStatLike | null,
): Promise<T> {
  const resolvedStat = stat === undefined ? await safeStat(file) : stat;
  if (!resolvedStat) {
    fileCache.delete(`${namespace}\u0000${file}`);
    return loader();
  }
  return cachedKeyValue(namespace, file, `${resolvedStat.mtimeMs}:${resolvedStat.size}`, loader);
}

export async function sqliteFileSignature(dbPath: string): Promise<string | null> {
  const main = await safeStat(dbPath);
  if (!main) return null;
  const [wal, shm] = await Promise.all([
    safeStat(`${dbPath}-wal`),
    safeStat(`${dbPath}-shm`),
  ]);
  return [main, wal, shm]
    .map((st) => (st ? `${st.mtimeMs}:${st.size}` : "missing"))
    .join("|");
}
