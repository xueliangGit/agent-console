import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32FromNumber(n: number, len: number): string {
  let value = Math.floor(n);
  let out = "";
  for (let i = 0; i < len; i++) {
    out = BASE32[value % 32] + out;
    value = Math.floor(value / 32);
  }
  return out;
}

function randomBase32(len: number): string {
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += BASE32[bytes[i] % 32];
  return out;
}

export function generateSessionId(now = Date.now()): string {
  const tsPart = base32FromNumber(now, 5).slice(-4);
  const rand = randomBase32(4);
  return `s_${tsPart}${rand}`;
}

export function generateHostId(now = Date.now()): string {
  return `h_${base32FromNumber(now, 6).slice(-4)}${randomBase32(6)}`;
}

export function generateApprovalId(now = Date.now()): string {
  return `a_${base32FromNumber(now, 5).slice(-4)}${randomBase32(4)}`;
}

export function generateRuleId(now = Date.now()): string {
  return `r_${base32FromNumber(now, 5).slice(-4)}${randomBase32(4)}`;
}

export function generateUserMessageId(now = Date.now()): string {
  return `u_${base32FromNumber(now, 5).slice(-4)}${randomBase32(6)}`;
}

export function normalizePath(input: string): string {
  if (!input) return input;
  let p = input.trim();
  if (p === "~") p = homedir();
  else if (p.startsWith("~/")) p = path.join(homedir(), p.slice(2));
  p = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  p = path.posix.normalize(p);
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  if (!p.startsWith("/")) p = path.posix.resolve(p);
  return p;
}

export function normalizeRemoteUrl(remote: string): string {
  let s = remote.trim();
  s = s.replace(/\.git$/i, "");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    try {
      const u = new URL(s);
      const host = u.hostname.toLowerCase();
      const port = u.port ? `:${u.port}` : "";
      const pathname = u.pathname.replace(/\/+$/, "").replace(/^\/+/, "");
      return `${host}${port}/${pathname}`;
    } catch {
      return s;
    }
  }
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(s);
  if (scp) {
    return `${scp[1].toLowerCase()}/${scp[2].replace(/^\/+|\/+$/g, "")}`;
  }
  return s;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function projectIdFromRemote(remote: string): string {
  return `p_${sha256Hex(`remote:${normalizeRemoteUrl(remote)}`).slice(0, 16)}`;
}

export function projectIdFromPath(projectPath: string): string {
  return `p_${sha256Hex(`path:${normalizePath(projectPath)}`).slice(0, 16)}`;
}

export function readGitRemoteOrigin(projectPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", projectPath, "remote", "get-url", "origin"],
      { timeout: 2000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const out = stdout.trim();
        resolve(out.length > 0 ? out : null);
      },
    );
  });
}

export async function resolveProjectIdentity(
  projectPath: string,
  opts?: { readRemote?: (p: string) => Promise<string | null> },
): Promise<{ projectId: string; normalizedPath: string; remoteOrigin?: string }> {
  const normalizedPath = normalizePath(projectPath);
  const remote = await (opts?.readRemote ?? readGitRemoteOrigin)(normalizedPath);
  if (remote) {
    const normalizedRemote = normalizeRemoteUrl(remote);
    return {
      projectId: projectIdFromRemote(remote),
      normalizedPath,
      remoteOrigin: normalizedRemote,
    };
  }
  return { projectId: projectIdFromPath(normalizedPath), normalizedPath };
}

export function titleFromFirstMessage(text: string, limit = 30): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

export function autoTitle(projectPath: string, now = new Date()): string {
  const base = path.posix.basename(normalizePath(projectPath)) || "session";
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  return `${base} · ${mm}-${dd} ${hh}:${mi}`;
}
