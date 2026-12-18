import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export interface GatewayConfig {
  repoRoot: string;
  host: string;
  port: number;
  enrollSecret?: string;
  adminToken?: string;
  stateBackend: "memory" | "redis";
  redisUrl?: string;
  redisKeyPrefix: string;
  persistentBackend: "memory" | "sqlite" | "postgres";
  sqlitePath?: string;
  databaseUrl?: string;
  staticDir: string;
  sdkBundlePath: string;
  pairingTtlMs: number;
  clientTokenTtlMs: number;
  deviceTtlMs: number;
  hostOnlineTtlMs: number;
  sessionSnapshotTtlMs: number;
  eventRingTtlMs: number;
  eventRingMax: number;
  pairingRateWindowMs: number;
  pairingRateMax: number;
  commandRateWindowMs: number;
  commandRateMax: number;
  heartbeatIntervalMs: number;
  helloTimeoutMs: number;
  offlineSweepMs: number;
  periodicPersistMs: number;
  relayEnabled: boolean;
  relayChannel: string;
  trustProxy: boolean;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`环境变量 ${key} 需为正数: ${raw}`);
  return n;
}

export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const defaultDeviceTtlMs = 90 * 24 * 60 * 60 * 1000;
  const deviceTtlMs = env.GATEWAY_DEVICE_TTL_MS
    ? num(env, "GATEWAY_DEVICE_TTL_MS", defaultDeviceTtlMs)
    : env.GATEWAY_CLIENT_TOKEN_TTL_MS
      ? num(env, "GATEWAY_CLIENT_TOKEN_TTL_MS", defaultDeviceTtlMs)
      : defaultDeviceTtlMs;
  const stateBackend = env.GATEWAY_STATE === "redis" ? "redis" : "memory";
  const dbRaw = env.GATEWAY_DB;
  const persistentBackend =
    dbRaw === "memory" || dbRaw === "sqlite" || dbRaw === "postgres"
      ? dbRaw
      : env.DATABASE_URL
        ? "postgres"
        : "sqlite";
  const port = num(env, "GATEWAY_PORT", 8788);
  return {
    repoRoot,
    host: env.GATEWAY_HOST || "0.0.0.0",
    port,
    enrollSecret: env.GATEWAY_ENROLL_SECRET || undefined,
    adminToken: env.GATEWAY_ADMIN_TOKEN || undefined,
    stateBackend,
    redisUrl: env.REDIS_URL || undefined,
    redisKeyPrefix: env.REDIS_KEY_PREFIX || "ac:",
    persistentBackend,
    sqlitePath: env.GATEWAY_SQLITE_PATH
      ? path.resolve(env.GATEWAY_SQLITE_PATH)
      : persistentBackend === "sqlite"
        ? path.join(repoRoot, ".gateway-data", "gateway.sqlite")
        : undefined,
    databaseUrl: env.DATABASE_URL || env.GATEWAY_DATABASE_URL || undefined,
    staticDir: env.GATEWAY_STATIC_DIR
      ? path.resolve(env.GATEWAY_STATIC_DIR)
      : path.join(repoRoot, "skins", "mobile-web", "public"),
    sdkBundlePath: env.GATEWAY_SDK_BUNDLE
      ? path.resolve(env.GATEWAY_SDK_BUNDLE)
      : path.join(repoRoot, "packages", "core-sdk", "dist", "browser", "core-sdk.js"),
    pairingTtlMs: num(env, "GATEWAY_PAIRING_TTL_MS", 5 * 60 * 1000),
    clientTokenTtlMs: deviceTtlMs,
    deviceTtlMs,
    hostOnlineTtlMs: num(env, "GATEWAY_HOST_ONLINE_TTL_MS", 60_000),
    sessionSnapshotTtlMs: num(env, "GATEWAY_SESSION_TTL_MS", 5 * 60 * 1000),
    eventRingTtlMs: num(env, "GATEWAY_EVENT_RING_TTL_MS", 10 * 60 * 1000),
    eventRingMax: num(env, "GATEWAY_EVENT_RING_MAX", 200),
    pairingRateWindowMs: num(env, "GATEWAY_PAIR_RATE_WINDOW_MS", 60_000),
    pairingRateMax: num(env, "GATEWAY_PAIR_RATE_MAX", 10),
    commandRateWindowMs: num(env, "GATEWAY_COMMAND_RATE_WINDOW_MS", 60_000),
    commandRateMax: num(env, "GATEWAY_COMMAND_RATE_MAX", 120),
    heartbeatIntervalMs: num(env, "GATEWAY_HEARTBEAT_MS", 20_000),
    helloTimeoutMs: num(env, "GATEWAY_HELLO_TIMEOUT_MS", 5_000),
    offlineSweepMs: num(env, "GATEWAY_OFFLINE_SWEEP_MS", 10_000),
    periodicPersistMs: num(env, "GATEWAY_PERIODIC_PERSIST_MS", 30_000),
    relayEnabled: env.GATEWAY_RELAY !== "0",
    relayChannel: env.GATEWAY_RELAY_CHANNEL || "ac:relay",
    trustProxy: env.GATEWAY_TRUST_PROXY === "1",
  };
}
