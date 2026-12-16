import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { loadGatewayConfig, type GatewayConfig } from "../src/config.js";
import { CloudGateway } from "../src/gateway.js";
import { MemoryPersistentStore } from "../src/storage/memory.js";
import { MemoryStateStore } from "../src/storage/memory-state.js";
import type { PersistentStore } from "../src/storage/types.js";
import { parseMessage, type ProtocolMessage } from "@agent-console/protocol";

export const mobileWebDir = fileURLToPath(new URL("../../../skins/mobile-web/public", import.meta.url));

export function testConfig(over: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    ...loadGatewayConfig({
      GATEWAY_PORT: "8788",
      GATEWAY_DB: "memory",
      GATEWAY_STATE: "memory",
    }),
    host: "127.0.0.1",
    port: 0,
    staticDir: mobileWebDir,
    heartbeatIntervalMs: 1000,
    helloTimeoutMs: 1000,
    offlineSweepMs: 200,
    periodicPersistMs: 60_000,
    ...over,
  };
}

export interface CapturedMessage {
  ws: WebSocket;
  msg: ProtocolMessage;
}

export function waitFor<T>(
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  opts?: { timeout?: number; interval?: number; label?: string },
): Promise<T> {
  const timeout = opts?.timeout ?? 5000;
  const interval = opts?.interval ?? 20;
  const start = Date.now();
  return new Promise<T>((resolve, reject) => {
    const tick = async () => {
      try {
        const value = await fn();
        if (value) return resolve(value);
      } catch {
        // keep polling
      }
      if (Date.now() - start > timeout) {
        return reject(new Error(`waitFor timeout${opts?.label ? `: ${opts.label}` : ""}`));
      }
      setTimeout(tick, interval);
    };
    void tick();
  });
}

const closePromises = new WeakMap<WebSocket, Promise<{ code: number; reason: string }>>();

export function connectWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    closePromises.set(
      ws,
      new Promise((res) => {
        ws.once("close", (code, reason) => res({ code, reason: reason.toString() }));
      }),
    );
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

export function waitClose(ws: WebSocket, timeoutMs = 3000): Promise<{ code: number; reason: string }> {
  const existing = closePromises.get(ws);
  if (existing) return existing;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for close")), timeoutMs);
    ws.once("close", (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

export function nextMessage(
  ws: WebSocket,
  predicate?: (m: ProtocolMessage) => boolean,
  timeoutMs = 4000,
): Promise<ProtocolMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", handler);
      reject(new Error("timed out waiting for ws message"));
    }, timeoutMs);
    const handler = (data: Buffer) => {
      let msg: ProtocolMessage;
      try {
        msg = parseMessage(data.toString());
      } catch {
        return;
      }
      if (!predicate || predicate(msg)) {
        clearTimeout(timer);
        ws.off("message", handler);
        resolve(msg);
      }
    };
    ws.on("message", handler);
  });
}

export async function startTestGateway(opts?: {
  config?: Partial<GatewayConfig>;
  state?: MemoryStateStore;
  persistent?: PersistentStore;
}) {
  const state = opts?.state ?? new MemoryStateStore();
  const persistent = opts?.persistent ?? new MemoryPersistentStore();
  const config = testConfig(opts?.config);
  const gateway = new CloudGateway({ config, stateStore: state, persistentStore: persistent });
  const addr = await gateway.start();
  return { gateway, addr, state, persistent, config };
}

export async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}
