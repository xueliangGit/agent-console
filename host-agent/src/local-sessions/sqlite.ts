import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

export type SqliteRow = Record<string, unknown>;

function openDirect(dbPath: string): DatabaseSyncType {
  const Ctor = DatabaseSync as unknown as new (
    path: string,
    options?: { readOnly?: boolean },
  ) => DatabaseSyncType;
  const db = new Ctor(dbPath, { readOnly: true });
  try {
    db.prepare("SELECT 1").get();
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
    throw err;
  }
}

export function withReadOnlySqlite<T>(dbPath: string, fn: (db: DatabaseSyncType) => T): T {
  if (!existsSync(dbPath)) {
    throw new Error(`SQLite 文件不存在: ${dbPath}`);
  }
  let db: DatabaseSyncType | undefined;
  let copiedDir: string | undefined;
  try {
    try {
      db = openDirect(dbPath);
    } catch {
      copiedDir = mkdtempSync(path.join(os.tmpdir(), "agent-console-sqlite-ro-"));
      const copyPath = path.join(copiedDir, path.basename(dbPath));
      copyFileSync(dbPath, copyPath);
      for (const suffix of ["-wal", "-shm"]) {
        if (existsSync(`${dbPath}${suffix}`)) {
          copyFileSync(`${dbPath}${suffix}`, `${copyPath}${suffix}`);
        }
      }
      db = openDirect(copyPath);
    }
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
    if (copiedDir) {
      try {
        rmSync(copiedDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

export function sqliteTableExists(db: DatabaseSyncType, table: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?")
      .get(table) as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

export function sqliteTableColumns(db: DatabaseSyncType, table: string): string[] {
  try {
    const rows = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{
      name?: unknown;
    }>;
    return rows.map((row) => String(row.name ?? "")).filter(Boolean);
  } catch {
    return [];
  }
}

export function sqliteAll(db: DatabaseSyncType, sql: string, params: unknown[] = []): SqliteRow[] {
  try {
    const stmt = db.prepare(sql);
    const rows = stmt.all(...(params as never[])) as unknown[];
    return rows.map((row) => ({ ...(row as Record<string, unknown>) }));
  } catch {
    return [];
  }
}
