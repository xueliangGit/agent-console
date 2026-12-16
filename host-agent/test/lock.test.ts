import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupDir, tempDir } from "./helpers.js";

const fsHooks = vi.hoisted(() => ({
  onLink: null as ((existingPath: string, newPath: string) => void) | null,
  onRename: null as ((oldPath: string, newPath: string) => void) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync: (existingPath: string, newPath: string) => {
      fsHooks.onLink?.(existingPath, newPath);
      return actual.linkSync(existingPath, newPath);
    },
    renameSync: (oldPath: string, newPath: string) => {
      fsHooks.onRename?.(oldPath, newPath);
      return actual.renameSync(oldPath, newPath);
    },
  };
});

import { acquireSingleInstanceLock } from "../src/main.js";

const dirs: string[] = [];

function makeDir(): string {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  fsHooks.onLink = null;
  fsHooks.onRename = null;
  while (dirs.length) cleanupDir(dirs.pop()!);
});

describe("single instance lock", () => {
  it("takes over a stale lock from a dead process and releases cleanly", () => {
    const dir = makeDir();
    const lockPath = path.join(dir, "host.lock.json");
    // 2^22 - 1 is above Linux's default pid_max and therefore not alive.
    const dead = 2 ** 22 - 1;
    writeFileSync(lockPath, JSON.stringify({ pid: dead, startedAt: 1, hostId: "h_stale" }, null, 2));
    const release = acquireSingleInstanceLock(dir, "h_test");
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    expect(lock.pid).toBe(process.pid);
    expect(lock.hostId).toBe("h_test");
    release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("refuses to take over a live process lock", () => {
    const dir = makeDir();
    const lockPath = path.join(dir, "host.lock.json");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.ppid, startedAt: 1, hostId: "h_live" }, null, 2),
    );
    expect(() => acquireSingleInstanceLock(dir, "h_test")).toThrow(/宿主已有实例在运行/);
  });

  it("replaces a corrupt lock file", () => {
    const dir = makeDir();
    const lockPath = path.join(dir, "host.lock.json");
    writeFileSync(lockPath, "not-json");
    const release = acquireSingleInstanceLock(dir, "h_test");
    expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
    release();
  });

  it("does not delete a lock that was replaced before release", () => {
    const dir = makeDir();
    const lockPath = path.join(dir, "host.lock.json");
    const release = acquireSingleInstanceLock(dir, "h_test");
    const original = JSON.parse(readFileSync(lockPath, "utf8"));
    writeFileSync(
      lockPath,
      JSON.stringify({ ...original, startedAt: original.startedAt + 1 }, null, 2),
    );
    release();
    expect(existsSync(lockPath)).toBe(true);
  });

  it("restores a concurrent live lock when claim rename raced", () => {
    const dir = makeDir();
    const lockPath = path.join(dir, "host.lock.json");
    const dead = 2 ** 22 - 1;
    const live = JSON.stringify({ pid: process.ppid, startedAt: 2, hostId: "h_concurrent" }, null, 2);
    writeFileSync(lockPath, JSON.stringify({ pid: dead, startedAt: 1, hostId: "h_stale" }, null, 2));
    fsHooks.onRename = (oldPath) => {
      if (oldPath === lockPath) writeFileSync(lockPath, live);
    };
    expect(() => acquireSingleInstanceLock(dir, "h_test")).toThrow(/宿主已有实例在运行/);
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).hostId).toBe("h_concurrent");
    expect(readdirSync(dir).filter((name) => name.includes(".stale."))).toEqual([]);
  });

  it("keeps the claimed lock copy when link recovery fails", () => {
    const dir = makeDir();
    const lockPath = path.join(dir, "host.lock.json");
    const dead = 2 ** 22 - 1;
    const live = JSON.stringify({ pid: process.ppid, startedAt: 2, hostId: "h_concurrent" }, null, 2);
    writeFileSync(lockPath, JSON.stringify({ pid: dead, startedAt: 1, hostId: "h_stale" }, null, 2));
    fsHooks.onRename = (oldPath) => {
      if (oldPath === lockPath) writeFileSync(lockPath, live);
    };
    fsHooks.onLink = () => {
      throw Object.assign(new Error("link denied"), { code: "EACCES" });
    };
    expect(() => acquireSingleInstanceLock(dir, "h_test")).toThrow(/已保留副本/);
    const claims = readdirSync(dir).filter((name) => name.startsWith("host.lock.json.stale."));
    expect(claims).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir, claims[0]), "utf8")).hostId).toBe("h_concurrent");
  });
});
