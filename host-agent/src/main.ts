import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes, randomInt } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { generateHostId, type Host } from "@agent-console/protocol";
import { createDefaultRegistry } from "./adapters/register-defaults.js";
import { loadConfig, type HostConfig } from "./config.js";
import { HostCore } from "./core.js";
import { ExternalHookServer } from "./external-hooks/server.js";
import { collectLocalSessions } from "./local-sessions/collect.js";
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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function lockSummary(lockPath: string, existing: LockFile): Error {
  return new Error(
    `宿主已有实例在运行 (pid=${existing.pid}, hostId=${existing.hostId})；如确认已退出请删除 ${lockPath}`,
  );
}

export function acquireSingleInstanceLock(dataDir: string, hostId: string): () => void {
  const lockPath = path.join(dataDir, "host.lock.json");
  const lock: LockFile = { pid: process.pid, startedAt: Date.now(), hostId };
  const serialized = JSON.stringify(lock, null, 2);
  for (let attempt = 0; attempt < 5; attempt++) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, serialized);
      } finally {
        closeSync(fd);
        fd = undefined;
      }
      return () => {
        try {
          if (!existsSync(lockPath)) return;
          const current = JSON.parse(readFileSync(lockPath, "utf8")) as LockFile;
          if (
            current.pid === lock.pid &&
            current.startedAt === lock.startedAt &&
            current.hostId === lock.hostId
          ) {
            rmSync(lockPath, { force: true });
          }
        } catch {
          // ignore cleanup error
        }
      };
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw err;
    }

    let existingRaw: string | null = null;
    let existing: LockFile | null = null;
    try {
      existingRaw = readFileSync(lockPath, "utf8");
      existing = JSON.parse(existingRaw) as LockFile;
    } catch {
      existing = null;
    }
    if (existing && typeof existing.pid === "number" && existing.pid !== process.pid) {
      if (isProcessAlive(existing.pid)) throw lockSummary(lockPath, existing);
    }

    const claimPath = `${lockPath}.stale.${process.pid}.${randomBytes(6).toString("hex")}`;
    try {
      renameSync(lockPath, claimPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
      throw err;
    }

    let claimedRaw: string | null = null;
    try {
      claimedRaw = readFileSync(claimPath, "utf8");
    } catch {
      claimedRaw = null;
    }
    let claimedLock: LockFile | null = null;
    try {
      claimedLock = JSON.parse(claimedRaw ?? "") as LockFile;
    } catch {
      claimedLock = null;
    }
    const replacedMeanwhile = existingRaw === null || claimedRaw !== existingRaw;
    const claimedAlive =
      claimedLock &&
      typeof claimedLock.pid === "number" &&
      claimedLock.pid !== process.pid &&
      isProcessAlive(claimedLock.pid);
    if (replacedMeanwhile && (claimedAlive || existingRaw !== null)) {
      let restored = false;
      let linkFailure: NodeJS.ErrnoException | null = null;
      try {
        linkSync(claimPath, lockPath);
        restored = true;
      } catch (err) {
        linkFailure = err as NodeJS.ErrnoException;
      }
      if (restored) {
        try {
          unlinkSync(claimPath);
        } catch {
          // ignore
        }
      } else if (linkFailure?.code === "EEXIST" && !claimedAlive) {
        try {
          unlinkSync(claimPath);
        } catch {
          // ignore
        }
      } else {
        throw new Error(
          `无法恢复并发创建的宿主单实例锁，已保留副本 ${claimPath}: ${linkFailure?.message ?? String(linkFailure)}`,
        );
      }
      if (claimedAlive && claimedLock) throw lockSummary(lockPath, claimedLock);
      continue;
    }
    try {
      unlinkSync(claimPath);
    } catch {
      // ignore
    }
  }
  throw new Error(`无法获取宿主单实例锁: ${lockPath}`);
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
  externalHooks: ExternalHookServer;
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

  const externalHooks = new ExternalHookServer({
    core,
    dataDir: config.dataDir,
    port: config.externalHookPort ?? 0,
  });

  let cloudLink: HostCloudLink | undefined;
  const gateway = new LocalGateway({
    core,
    host: config.host,
    port: config.port,
    staticDir: config.staticDir,
    sdkBundlePath: config.sdkBundlePath,
    localToken: config.localToken,
    allowedOrigins: config.allowedOrigins,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    externalSessionOverlay: () => externalHooks.getOverlays(),
    ...(config.gatewayUrl
      ? {
          remoteDevices: {
            listDevices: async () => {
              if (!cloudLink) {
                throw Object.assign(new Error("云网关连接尚未就绪"), { status: 503 });
              }
              return cloudLink.listDevices();
            },
            revokeDevice: async (deviceId: string) => {
              if (!cloudLink) {
                throw Object.assign(new Error("云网关连接尚未就绪"), { status: 503 });
              }
              return cloudLink.revokeDevice(deviceId);
            },
          },
        }
      : {}),
  });

  let addr;
  try {
    addr = await gateway.start();
  } catch (err) {
    releaseLock();
    db.close();
    throw err;
  }
  const tokenPath = path.join(config.dataDir, "local-token");
  writeFileSync(tokenPath, addr.token, { mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    // best effort permission tightening
  }

  let hookAddr;
  try {
    hookAddr = await externalHooks.start();
  } catch (err) {
    await gateway.stop().catch(() => {});
    releaseLock();
    db.close();
    throw err;
  }

  if (config.gatewayUrl) {
    cloudLink = new HostCloudLink({
      core,
      gatewayUrl: config.gatewayUrl,
      dataDir: config.dataDir,
      agentVersion: AGENT_VERSION,
      channel: config.channel,
      enrollSecret: config.enrollSecret,
      pairingProvider: () => ensurePairingFile(config.dataDir, hostId),
      localSessionsProvider: () =>
        collectLocalSessions({
          overlays: externalHooks.getOverlays(),
          limit: 300,
        }),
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
  console.log(`[host-agent] debug-web: ${addr.url}/  ws: ${addr.wsUrl}（本机鉴权已启用，令牌见 local-token）`);
  console.log(`[host-agent] dataDir=${config.dataDir}`);
  console.log(`[host-agent] external-hooks: ${hookAddr.url}（发现文件 ${hookAddr.discoveryPath}）`);
  console.log(`[host-agent] pairing code=${pairing.code} expiresAt=${new Date(pairing.expiresAt).toISOString()} (已写入 pairing.json)`);
  console.log(`[host-agent] adapters=${JSON.stringify(probes)}`);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await cloudLink?.stop();
    await externalHooks.stop();
    await gateway.stop();
    await core.dispose();
    db.close();
    releaseLock();
  };
  return { core, gateway, cloudLink, externalHooks, stop };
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
