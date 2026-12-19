import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cachedFileValue,
  cachedKeyValue,
  clearLocalFileCache,
} from "../src/local-sessions/file-cache.js";
import { clearLocalSessionCache, scanLocalSessions } from "../src/local-sessions/scanner.js";
import { cleanupDir, tempDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(() => {
  clearLocalSessionCache();
  while (dirs.length) cleanupDir(dirs.pop()!);
});

function makeDir(): string {
  const dir = tempDir("agent-console-file-cache-");
  dirs.push(dir);
  return dir;
}

describe("local session file cache", () => {
  it("reuses parsed values while mtime and size are unchanged and invalidates on change", async () => {
    const dir = makeDir();
    const file = path.join(dir, "session.jsonl");
    writeFileSync(file, "one");
    let loads = 0;
    const load = async () => {
      loads += 1;
      return readFileSync(file, "utf8");
    };

    expect(await cachedFileValue("test-cache", file, load)).toBe("one");
    expect(await cachedFileValue("test-cache", file, load)).toBe("one");
    expect(loads).toBe(1);

    writeFileSync(file, "two-longer");
    expect(await cachedFileValue("test-cache", file, load)).toBe("two-longer");
    expect(loads).toBe(2);

    const future = new Date(Date.now() + 5000);
    utimesSync(file, future, future);
    expect(await cachedFileValue("test-cache", file, load)).toBe("two-longer");
    expect(loads).toBe(3);

    expect(await cachedFileValue("test-cache", file, load)).toBe("two-longer");
    expect(loads).toBe(3);
  });

  it("serves cached values on refresh-style rescans without re-reading unchanged files", async () => {
    const dir = makeDir();
    const file = path.join(dir, "state.json");
    writeFileSync(file, JSON.stringify({ updatedAt: 123 }));
    let loads = 0;
    const load = async () => {
      loads += 1;
      return JSON.parse(readFileSync(file, "utf8"));
    };

    const first = await cachedFileValue("refresh-cache", file, load, undefined);
    const second = await cachedFileValue("refresh-cache", file, load, undefined);
    expect(first).toEqual({ updatedAt: 123 });
    expect(second).toEqual(first);
    expect(loads).toBe(1);
    clearLocalFileCache();
    await cachedFileValue("refresh-cache", file, load, undefined);
    expect(loads).toBe(2);
  });

  it("dedupes concurrent loads for the same file signature", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let loads = 0;
    const first = cachedKeyValue("inflight-test", "same-key", "1:10", async () => {
      loads += 1;
      await gate;
      return "first";
    });
    const second = cachedKeyValue("inflight-test", "same-key", "1:10", async () => {
      loads += 1;
      return "second";
    });
    expect(loads).toBe(0);
    release();
    expect(await Promise.all([first, second])).toEqual(["first", "first"]);
    expect(loads).toBe(1);
  });
});

describe("local session scan cache", () => {
  it("reuses results within TTL and rescans when refresh is requested", async () => {
    const homeDir = makeDir();
    const first = await scanLocalSessions({ homeDir, clis: ["claude"] });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const cached = await scanLocalSessions({ homeDir, clis: ["claude"] });
    expect(cached.generatedAt).toBe(first.generatedAt);

    const refreshed = await scanLocalSessions({ homeDir, clis: ["claude"], refresh: true });
    expect(refreshed.generatedAt).toBeGreaterThan(first.generatedAt);
  });
});
