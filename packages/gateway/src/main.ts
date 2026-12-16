import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "@agent-console/protocol";
import { loadGatewayConfig } from "./config.js";
import { CloudGateway } from "./gateway.js";

export async function startGatewayServer(env: NodeJS.ProcessEnv = process.env) {
  const config = loadGatewayConfig(env);
  const gateway = new CloudGateway({ config });
  const addr = await gateway.start();
  console.log(`[gateway] id=${gateway.gatewayId} listening=${addr.url} ws=${addr.wsUrl}`);
  console.log(
    `[gateway] state=${config.stateBackend}${config.redisUrl ? "(REDIS_URL)" : ""} db=${config.persistentBackend}${
      config.databaseUrl ? "(DATABASE_URL)" : config.sqlitePath ? `(${config.sqlitePath})` : ""
    }`,
  );
  console.log(
    `[gateway] staticDir=${config.staticDir} enrollSecret=${config.enrollSecret ? "enabled" : "disabled"} adminApi=${config.adminToken ? "enabled" : "disabled"}`,
  );
  console.log(
    `[gateway] pairingTtlMs=${config.pairingTtlMs} clientTokenTtlMs=${config.clientTokenTtlMs} hostOnlineTtlMs=${config.hostOnlineTtlMs} eventRing=${config.eventRingMax}/${config.eventRingTtlMs}ms`,
  );
  return { gateway, config, addr, protocolVersion: PROTOCOL_VERSION };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  startGatewayServer()
    .then(({ gateway }) => {
      const shutdown = () => {
        void gateway.stop().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error(`[gateway] 启动失败: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
