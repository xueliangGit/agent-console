import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { generateHostId, type Host } from "@agent-console/protocol";
import { createDefaultRegistry } from "./adapters/register-defaults.js";
import { loadConfig, type HostConfig } from "./config.js";
import { HostCore } from "./core.js";
import { HostDatabase } from "./storage/db.js";
import { HostCloudLink } from "./uplink/cloud-link.js";
import { LocalGateway } from "./uplink/local-gateway.js";

const AGENT_VERSION = "0.1.0";
const PAIRING_TTL_MS = 5 * 60 * 1000;

interface LockFile {
  pid: number;
  startedAt: number;
  hostId: string;
}

function acquireSingleInstanceLock(dataDir: string, hostId: string): () => void {
  const lockPath = path.join(dataDir, "host.lock.json");
  if (existsSync(lockPath)) {
    try {
      const existing = JSON.parse(readFileSync(lockPath, "utf8")) as LockFile;
      if (typeof existing.pid === "number" && existing.pid !== process.pid) {
        let alive = false;
        try {
          process.kill(existing.pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
        if (alive) {
          throw new Error(
            `宿主已有实例在运行 (pid=${existing.pid}, hostId=${existing.hostId})；如确认已退出请删除 ${lockPath}`,
          );
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("宿主已有实例")) throw err;
      // stale or corrupted lock file: takeover
    }
  }
  const lock: LockFile = { pid: process.pid, startedAt: Date.now(), hostId };
  writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  return () => {
    try {
      if (!existsSync(lockPath)) return;
      const current = JSON.parse(readFileSync(lockPath, "utf8")) as LockFile;
      if (current.pid === process.pid) rmSync(lockPath, { force: true });
    } catch {
      // ignore cleanup error
    }
  };
}

function ensurePairingFile(dataDir: string, hostId: string): { code: string; expiresAt: number } {
  const pairingPath = path.join(dataDir, "pairing.json");
  if (existsSync(pairingPath)) {
    try {
      const existing = JSON.parse(readFileSync(pairingPath, "utf8")) as {
        hostId?: string;
        code?: string;
        expiresAt?: number;
      };
      if (existing.hostId === hostId && existing.code && (existing.expiresAt ?? 0) > Date.now()) {
        return { code: existing.code, expiresAt: existing.expiresAt! };
      }
    } catch {
      // regenerate below
    }
  }
  const now = Date.now();
  const pairing = {
    hostId,
    code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
    createdAt: now,
    expiresAt: now + PAIRING_TTL_MS,
  };
  writeFileSync(pairingPath, JSON.stringify(pairing, null, 2), { mode: 0o600 });
  return { code: pairing.code, expiresAt: pairing.expiresAt };
}

export async function startHost(config: HostConfig = loadConfig()): Promise<{
  core: HostCore;
  gateway: LocalGateway;
  cloudLink?: HostCloudLink;
  stop: () => Promise<void>;
}> {
  mkdirSync(config.dataDir, { recursive: true });
  const db = new HostDatabase(config.dbPath);

  let hostId = config.hostId ?? db.getMeta("host_id");
  if (!hostId) {
    hostId = generateHostId();
    db.setMeta("host_id", hostId);
  } else if (config.hostId && config.hostId !== db.getMeta("host_id")) {
    db.setMeta("host_id", hostId);
  }

  const releaseLock = acquireSingleInstanceLock(config.dataDir, hostId);
  const pairing = ensurePairingFile(config.dataDir, hostId);

  const identity = {
    hostId,
    name: config.name || os.hostname(),
    os: process.platform,
    arch: process.arch,
    agentVersion: AGENT_VERSION,
    channel: config.channel,
    tags: [] as string[],
  };

  const registry = createDefaultRegistry();
  const core = new HostCore({
    db,
    identity,
    registry,
    maxConcurrentSessions: config.maxConcurrentSessions,
    approvalTtlMs: config.approvalTtlMs,
  });

  const hostRecord: Host = core.store.hostInfo();
  db.saveHost(hostRecord);

  const gateway = new LocalGateway({
    core,
    host: config.host,
    port: config.port,
    staticDir: config.staticDir,
    sdkBundlePath: config.sdkBundlePath,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
  });

  let addr;
  try {
    addr = await gateway.start();
  } catch (err) {
    releaseLock();
    db.close();
    throw err;
  }

  let cloudLink: HostCloudLink | undefined;
  if (config.gatewayUrl) {
    cloudLink = new HostCloudLink({
      core,
      gatewayUrl: config.gatewayUrl,
      dataDir: config.dataDir,
      agentVersion: AGENT_VERSION,
      channel: config.channel,
      enrollSecret: config.enrollSecret,
      pairingProvider: () => ensurePairingFile(config.dataDir, hostId),
    });
    cloudLink.start();
    console.log(`[host-agent] cloud gateway=${config.gatewayUrl}`);
  }

  const probes = await Promise.all(
    registry.list().map(async (a) => ({
      id: a.id,
      fallback: registry.isFallback(a.id),
      ...(await a.probe()),
    })),
  );

  console.log(`[host-agent] hostId=${hostId} name=${identity.name}`);
  console.log(`[host-agent] debug-web: ${addr.url}/  ws: ${addr.wsUrl}`);
  console.log(`[host-agent] dataDir=${config.dataDir}`);
  console.log(`[host-agent] pairing code=${pairing.code} expiresAt=${new Date(pairing.expiresAt).toISOString()} (已写入 pairing.json)`);
  console.log(`[host-agent] adapters=${JSON.stringify(probes)}`);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await cloudLink?.stop();
    await gateway.stop();
    await core.dispose();
    db.close();
    releaseLock();
  };
  return { core, gateway, cloudLink, stop };
}

const isEntrypoint =
  process.argv[1] &&
  (path.resolve(process.argv[1]).endsWith(path.join("host-agent", "src", "main.ts")) ||
    path.resolve(process.argv[1]).endsWith(path.join("host-agent", "dist", "main.js")));

if (isEntrypoint || process.env.AGENT_CONSOLE_AUTOSTART === "1") {
  const config = loadConfig();
  startHost(config)
    .then(({ stop }) => {
      const shutdown = () => {
        void stop().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error(`[host-agent] 启动失败: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
