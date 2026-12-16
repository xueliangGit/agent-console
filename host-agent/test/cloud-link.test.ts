import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "@agent-console/protocol";
import type { HostCore } from "../src/core.js";
import { HostCloudLink } from "../src/uplink/cloud-link.js";
import { cleanupDir, tempDir } from "./helpers.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) cleanupDir(dirs.pop()!);
});

function setup() {
  const dir = tempDir();
  dirs.push(dir);
  const logs: string[] = [];
  const link = new HostCloudLink({
    core: {} as HostCore,
    gatewayUrl: "http://127.0.0.1:1",
    dataDir: dir,
    agentVersion: "0.1.0",
    channel: "stable",
    log: (message) => logs.push(message),
  });
  const internals = link as unknown as {
    outbox: Map<string, Event[]>;
    handleAck(payload: Record<string, unknown>): void;
  };
  return { internals, logs };
}

const batch = [
  { seq: 1, sessionId: "s1", ts: 1, type: "message.delta", payload: { messageId: "m1", delta: "a" } },
  { seq: 2, sessionId: "s1", ts: 2, type: "message.delta", payload: { messageId: "m1", delta: "b" } },
] as Event[];

describe("HostCloudLink event outbox ack handling", () => {
  it("logs unsettled success ack, drops batches with invalid events, and clears settled batches", () => {
    const { internals, logs } = setup();
    internals.outbox.set("b1", batch);
    internals.handleAck({ refId: "b1", ok: true, result: { accepted: 1, deduped: 0 } });
    expect(internals.outbox.has("b1")).toBe(true);
    expect(logs.some((line) => line.includes("未完全确认事件批"))).toBe(true);

    internals.handleAck({ refId: "b1", ok: true, result: { accepted: 1, deduped: 0, invalid: 1 } });
    expect(internals.outbox.has("b1")).toBe(false);
    expect(logs.some((line) => line.includes("无效事件"))).toBe(true);

    internals.outbox.set("b2", batch);
    internals.handleAck({ refId: "b2", ok: true, result: { accepted: 1, deduped: 1 } });
    expect(internals.outbox.has("b2")).toBe(false);
  });
});
