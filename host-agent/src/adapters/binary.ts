import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Capabilities } from "@agent-console/protocol";
import type { ProbeResult } from "./types.js";

export interface ResolvedBinary {
  command: string;
  prefixArgs: string[];
  display: string;
}

const COMMON_AGENT_DIRS = [
  "~/Library/pnpm",
  "~/.npm-global/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "~/.local/bin",
  "~/.local/share/pnpm",
];

export function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return path.join(homedir(), input.slice(2));
  return input;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function displayBinary(configured: string): ResolvedBinary {
  if (/\.(mjs|cjs|js)$/.test(configured)) {
    return { command: process.execPath, prefixArgs: [configured], display: configured };
  }
  return { command: configured, prefixArgs: [], display: configured };
}

export function resolveAgentBinary(opts: {
  envVar: string;
  names: string[];
  extraDirs?: string[];
}): ResolvedBinary {
  const configured = process.env[opts.envVar]?.trim();
  if (configured) {
    return displayBinary(expandHome(configured));
  }

  const dirs: string[] = [];
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) dirs.push(dir);
  }
  for (const dir of [...(opts.extraDirs ?? []), ...COMMON_AGENT_DIRS]) {
    const expanded = expandHome(dir);
    if (expanded && !dirs.includes(expanded)) dirs.push(expanded);
  }

  for (const name of opts.names) {
    const expandedName = expandHome(name);
    if (expandedName.includes("/")) {
      if (isExecutableFile(expandedName)) return displayBinary(expandedName);
      continue;
    }
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return displayBinary(candidate);
    }
  }
  return displayBinary(opts.names[0] ?? opts.envVar);
}

export function probeAgentBinary(
  binary: ResolvedBinary,
  capabilities: Pick<Capabilities, "fidelity" | "approval">,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    execFile(
      binary.command,
      [...binary.prefixArgs, "--version"],
      { timeout: 4000 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            available: false,
            binary: binary.display,
            fidelity: capabilities.fidelity,
            approval: capabilities.approval,
            reason:
              (err as NodeJS.ErrnoException).code === "ENOENT"
                ? `未找到可执行文件: ${binary.display}`
                : err.message,
          });
          return;
        }
        const out = `${stdout}`.trim() || `${stderr}`.trim();
        const versionMatch = /(\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?)/.exec(out);
        resolve({
          available: true,
          binary: binary.display,
          version: versionMatch ? versionMatch[1] : out.split(/\s+/)[0],
          fidelity: capabilities.fidelity,
          approval: capabilities.approval,
        });
      },
    );
  });
}
