import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cleanupDir, tempDir } from "./helpers.js";
import { acquireSingleInstanceLock } from "../src/main.js";

const dirs: string[] = [];

function makeDir(): string {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
}

afterEach(() => {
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
});
