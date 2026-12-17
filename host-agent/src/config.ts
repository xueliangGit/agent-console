import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export interface HostConfig {
  repoRoot: string;
  dataDir: string;
  dbPath: string;
  staticDir: string;
  sdkBundlePath: string;
  host: string;
  port: number;
  hostId?: string;
  name: string;
  channel: "stable" | "beta";
  heartbeatIntervalMs?: number;
  maxConcurrentSessions: number;
  approvalTtlMs?: number;
  externalHookPort?: number;
  gatewayUrl?: string;
  enrollSecret?: string;
  localToken?: string;
  allowedOrigins: string[];
}

function parseExternalHookPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`无效外部 hook 端口: ${raw}`);
  }
  return port;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HostConfig {
  const dataDir = env.AGENT_CONSOLE_DATA_DIR
    ? path.resolve(env.AGENT_CONSOLE_DATA_DIR)
    : path.join(repoRoot, ".host-data");
  const port = env.AGENT_CONSOLE_PORT ? Number(env.AGENT_CONSOLE_PORT) : 8787;
  if (!Number.isFinite(port) || port < 0 || port > 65535) {
    throw new Error(`无效端口: ${env.AGENT_CONSOLE_PORT}`);
  }
  return {
    repoRoot,
    dataDir,
    dbPath: env.AGENT_CONSOLE_DB ? path.resolve(env.AGENT_CONSOLE_DB) : path.join(dataDir, "host.sqlite"),
    staticDir: env.AGENT_CONSOLE_STATIC_DIR
      ? path.resolve(env.AGENT_CONSOLE_STATIC_DIR)
      : path.join(repoRoot, "skins", "debug-web", "public"),
    sdkBundlePath: env.AGENT_CONSOLE_SDK_BUNDLE
      ? path.resolve(env.AGENT_CONSOLE_SDK_BUNDLE)
      : path.join(repoRoot, "packages", "core-sdk", "dist", "browser", "core-sdk.js"),
    host: env.AGENT_CONSOLE_HOST || "127.0.0.1",
    port,
    hostId: env.AGENT_CONSOLE_HOST_ID,
    name: env.AGENT_CONSOLE_NAME || (env.HOSTNAME ?? `host-${process.pid}`),
    channel: env.AGENT_CONSOLE_CHANNEL === "beta" ? "beta" : "stable",
    heartbeatIntervalMs: env.AGENT_CONSOLE_HEARTBEAT_MS ? Number(env.AGENT_CONSOLE_HEARTBEAT_MS) : undefined,
    maxConcurrentSessions: env.AGENT_CONSOLE_MAX_SESSIONS ? Number(env.AGENT_CONSOLE_MAX_SESSIONS) : 5,
    approvalTtlMs: env.AGENT_CONSOLE_APPROVAL_TTL_MS ? Number(env.AGENT_CONSOLE_APPROVAL_TTL_MS) : undefined,
    externalHookPort: parseExternalHookPort(env.AGENT_CONSOLE_EXTERNAL_HOOK_PORT),
    gatewayUrl: env.AGENT_CONSOLE_GATEWAY_URL || undefined,
    enrollSecret: env.AGENT_CONSOLE_ENROLL_SECRET || undefined,
    localToken: env.AGENT_CONSOLE_LOCAL_TOKEN || undefined,
    allowedOrigins: (env.AGENT_CONSOLE_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
