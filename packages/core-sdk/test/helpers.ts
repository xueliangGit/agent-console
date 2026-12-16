import type {
  Approval,
  AllowRule,
  Host,
  Session,
} from "@agent-console/protocol";
import type {
  FetchLike,
  FetchResponseLike,
  WebSocketLike,
} from "../src/types.js";

export function makeCapabilities(overrides: Record<string, unknown> = {}) {
  return {
    attachExisting: false,
    spawn: true,
    fidelity: "structured" as const,
    approval: "native" as const,
    approvalShape: "binomial" as const,
    diff: true,
    tokenUsage: true,
    modelSwitch: false,
    interrupt: true,
    resume: true,
    subagents: false,
    ...overrides,
  };
}

export function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: "s1",
    hostId: "h1",
    agent: "adapter-a",
    title: "测试会话",
    projectPath: "/tmp/project",
    projectId: "p1",
    status: "idle",
    contextUsage: 0,
    startedAt: 1_000,
    updatedAt: 1_000,
    lastSeq: 0,
    unread: 0,
    pendingApprovals: [],
    titleSource: "user",
    dangerMode: false,
    capabilities: makeCapabilities(),
    ...overrides,
  };
}

export function makeHost(overrides: Partial<Host> = {}): Host {
  const sessions = overrides.sessions ?? [makeSession()];
  return {
    hostId: "h1",
    name: "主机一",
    os: "linux",
    arch: "x64",
    agentVersion: "0.1.0",
    status: "online",
    lastSeenAt: 1_000,
    tags: [],
    channel: "stable",
    sessions,
    ...overrides,
  };
}

export function makeApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    approvalId: "a1",
    sessionId: "s1",
    tool: "shell",
    command: "ls -la",
    risk: "low",
    status: "pending",
    expiresAt: 100_000,
    createdAt: 1_000,
    revision: 1,
    ...overrides,
  };
}

export function makeRule(overrides: Partial<AllowRule> = {}): AllowRule {
  return {
    ruleId: "r1",
    sessionId: "s1",
    tool: "shell",
    commandPattern: "ls *",
    createdAt: 1_000,
    expiresAt: 100_000,
    revokedAt: null,
    ...overrides,
  };
}

let eventTs = 1_000;

export function makeEvent(
  seq: number,
  type: string,
  payload: unknown,
  overrides: Record<string, unknown> = {},
): any {
  eventTs += 1;
  return {
    seq,
    sessionId: "s1",
    ts: eventTs,
    type,
    payload,
    ...overrides,
  };
}

export function deltaEvent(seq: number, messageId: string, delta: string, overrides: Record<string, unknown> = {}) {
  return makeEvent(seq, "message.delta", { messageId, delta }, overrides);
}

export function finalEvent(
  seq: number,
  messageId: string,
  content: string,
  options: { role?: "assistant" | "user" | "system"; interrupted?: boolean; overrides?: Record<string, unknown> } = {},
) {
  const payload: Record<string, unknown> = { messageId, content };
  if (options.role) payload.role = options.role;
  if (options.interrupted !== undefined) payload.interrupted = options.interrupted;
  return makeEvent(seq, "message.final", payload, options.overrides);
}

export function statusEvent(seq: number, status: string, extra: Record<string, unknown> = {}) {
  return makeEvent(seq, "session.status", { status, ...extra });
}

export function approvalRequestedEvent(seq: number, approval: Approval, overrides: Record<string, unknown> = {}) {
  return makeEvent(seq, "approval.requested", { approval }, overrides);
}

export function envelope(type: string, payload: unknown, id = `env-${Math.random().toString(36).slice(2, 8)}`) {
  return { v: 1, type, id, ts: Date.now(), payload };
}

export function helloOkEnvelope(payload: Record<string, unknown> = {}) {
  return envelope("hello.ok", {
    protocolVersion: 1,
    connectionId: "conn-1",
    heartbeatIntervalMs: 20_000,
    heartbeatJitterMs: 5_000,
    push: "none",
    ...payload,
  });
}

export function eventEnvelope(events: unknown[]) {
  return envelope("event", { events });
}

export function ackEnvelope(ack: Record<string, unknown>) {
  return envelope("ack", { ok: true, ...ack });
}

export function errorEnvelope(code: string, message: string, details?: unknown) {
  return envelope("error", { code, message, ...(details !== undefined ? { details } : {}) });
}

export function snapshotPayload(host: Host, approvals: Approval[] = [], extra: Record<string, unknown> = {}) {
  return {
    host,
    hosts: [host],
    approvals,
    lastSeq: {},
    serverTs: 5_000,
    push: "none",
    ...extra,
  };
}

export class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  sent: any[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("WebSocket 未打开");
    this.sent.push(JSON.parse(data));
  }

  close(code?: number, reason?: string): void {
    const wasOpen = this.readyState !== 3;
    this.readyState = 3;
    this.closed.push({ code, reason });
    if (wasOpen) {
      this.onclose?.({ code, reason });
    }
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(msg: unknown): void {
    const data = typeof msg === "string" ? msg : JSON.stringify(msg);
    this.onmessage?.({ data });
  }

  receiveRaw(data: unknown): void {
    this.onmessage?.({ data });
  }

  serverClose(code = 1006, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  envelopes(type?: string): any[] {
    return type ? this.sent.filter((m) => m.type === type) : this.sent;
  }

  lastHello(): any {
    const hellos = this.envelopes("hello");
    return hellos[hellos.length - 1];
  }

  lastCommand(): any {
    const cmds = this.envelopes("command");
    return cmds[cmds.length - 1]?.payload;
  }

  commands(): any[] {
    return this.envelopes("command").map((m) => m.payload);
  }
}

export interface SocketRecorder {
  sockets: FakeWebSocket[];
  wsFactory: (url: string) => FakeWebSocket;
  latest(): FakeWebSocket;
  lastUrl: string;
}

export function createSocketRecorder(): SocketRecorder {
  const sockets: FakeWebSocket[] = [];
  const recorder: SocketRecorder = {
    sockets,
    lastUrl: "",
    wsFactory(url: string) {
      recorder.lastUrl = url;
      const ws = new FakeWebSocket();
      sockets.push(ws);
      return ws;
    },
    latest() {
      const ws = sockets[sockets.length - 1];
      if (!ws) throw new Error("尚未创建 WebSocket");
      return ws;
    },
  };
  return recorder;
}

export interface FetchRequestRecord {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

export type FetchResponder = (req: FetchRequestRecord) => Partial<FetchResponseLike> & { data?: unknown };

export interface FakeFetch {
  fetchImpl: FetchLike;
  requests: FetchRequestRecord[];
}

export function jsonResponse(status: number, data: unknown): FetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

export function createFakeFetch(responder?: FetchResponder): FakeFetch {
  const requests: FetchRequestRecord[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    let parsed: unknown = undefined;
    if (init?.body) {
      try {
        parsed = JSON.parse(init.body);
      } catch {
        parsed = init.body;
      }
    }
    const req: FetchRequestRecord = {
      url,
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      body: parsed,
    };
    requests.push(req);
    if (responder) {
      const res = responder(req);
      if (res && typeof res.json === "function") {
        return res as FetchResponseLike;
      }
      return jsonResponse(res?.status ?? 200, "data" in res ? res.data : res);
    }
    if (url.endsWith("/api/resync")) {
      return jsonResponse(200, {
        mode: "delta",
        events: [],
        lastSeq: {},
        omittedCount: 0,
        serverTs: 5_000,
      });
    }
    if (url.endsWith("/api/pair")) {
      return jsonResponse(200, {
        token: "tok-1",
        tokenType: "Bearer",
        clientId: "cid-1",
        hostIds: ["h1"],
        expiresAt: 9_999_999,
      });
    }
    return jsonResponse(200, { ok: true });
  };
  return { fetchImpl, requests };
}

export async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

export interface Connected {
  ws: FakeWebSocket;
  hello: any;
}

export async function openAndHello(
  core: { connect(): void },
  recorder: SocketRecorder | FakeWebSocket,
  payload: Record<string, unknown> = {},
  options: { omitResync?: boolean } = {},
): Promise<Connected> {
  const ws = "sockets" in recorder ? recorder.latest() : recorder;
  ws.open();
  const hello = ws.lastHello();
  ws.receive(helloOkEnvelope(payload));
  await flushMicrotasks();
  if (options.omitResync) await flushMicrotasks();
  return { ws, hello };
}

export function advanceClock(clock: { now: number }, ms: number): void {
  clock.now += ms;
}
