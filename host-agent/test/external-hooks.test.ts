import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildHookOutput } from "../src/adapters/hook-format.js";
import { ExternalHookServer, redactSensitiveText } from "../src/external-hooks/server.js";
import { collectLocalSessions } from "../src/local-sessions/collect.js";
import {
  cleanupDir,
  createCore,
  makeCommand,
  tempDir,
  waitFor,
} from "./helpers.js";

const FORWARDER_PATH = fileURLToPath(new URL("../scripts/claude-external-hook-forwarder.mjs", import.meta.url));
const SCRIPT_NAME = "claude-external-hook-forwarder.mjs";

const dirs: string[] = [];
const servers: ExternalHookServer[] = [];
const cores: Array<{ dispose(): Promise<void> }> = [];

function trackDir(prefix = "external-hooks-test-"): string {
  const dir = tempDir(prefix);
  dirs.push(dir);
  return dir;
}

function setupCore(opts?: { approvalTtlMs?: number }) {
  const { core, dir } = createCore(opts);
  dirs.push(dir);
  cores.push(core);
  return { core, dir };
}

async function startServer(core: ReturnType<typeof setupCore>["core"], dataDir?: string) {
  const server = new ExternalHookServer({ core, dataDir: dataDir ?? trackDir("external-data-"), port: 0 });
  servers.push(server);
  const addr = await server.start();
  const token = readFileSync(addr.tokenPath, "utf8").trim();
  return { server, addr, token };
}

function postHook(
  url: string,
  token: string | null,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json", ...extraHeaders };
  if (token) headers["x-agent-console-hook-token"] = token;
  return fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
}

function permissionPayload(overrides: Record<string, unknown> = {}) {
  return {
    session_id: "ext-session-1",
    cwd: "/tmp/demo-project",
    pid: 4321,
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "ls -la" },
    ...overrides,
  };
}

function spawnForwarder(
  args: string[],
  env: Record<string, string | undefined>,
  input?: string,
  cwd?: string,
) {
  const child = spawn(process.execPath, [FORWARDER_PATH, ...args], {
    env: env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
    cwd,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const exit = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  if (input !== undefined) child.stdin.end(input);
  return { child, exit };
}

function isolatedEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const home = trackDir("forwarder-home-");
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, "xdg"),
    APPDATA: path.join(home, "appdata"),
    CLAUDE_CONFIG_DIR: undefined,
    CLAUDE_SETTINGS_PATH: undefined,
    AGENT_CONSOLE_HOOK_DISCOVERY: undefined,
    AGENT_CONSOLE_EXTERNAL_HOOK_DISCOVERY: undefined,
    AGENT_CONSOLE_DATA_DIR: undefined,
    AGENT_CONSOLE_HOOK_INSTALL_DIR: undefined,
    ...overrides,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop().catch(() => {});
  for (const core of cores.splice(0)) await core.dispose().catch(() => {});
  while (dirs.length) cleanupDir(dirs.pop()!);
});

describe("hook output formats", () => {
  it("keeps PreToolUse permissionDecision and uses decision.behavior for PermissionRequest", () => {
    expect(buildHookOutput("PreToolUse", "approve")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: "approved on host",
      },
    });
    expect(buildHookOutput("PreToolUse", "reject", "blocked by policy")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "blocked by policy",
      },
    });
    expect(buildHookOutput("PermissionRequest", "approve", "approved on host")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    });
    expect(buildHookOutput("PermissionRequest", "always_allow", "always_allow on host")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    });
    expect(buildHookOutput("PermissionRequest", "reject", "不要执行")).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "不要执行" },
      },
    });
    const updatedInput = { questions: [{ question: "Q?" }], answers: { "Q?": "A" } };
    expect(buildHookOutput("PermissionRequest", "approve", undefined, updatedInput)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedInput },
      },
    });
    expect(buildHookOutput("PreToolUse", "approve", undefined, updatedInput)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        permissionDecisionReason: "approved on host",
        updatedInput,
      },
    });
    expect(buildHookOutput("PreToolUse", "reject", "no", updatedInput)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "no",
      },
    });
  });
});

describe("redaction and tool summaries", () => {
  it("redacts bearer tokens, provider keys, assignment secrets and url tokens", () => {
    const raw =
      "curl -H 'Authorization: Bearer super-secret-value' https://x.test/?token=abc123&api_key=zzz sk-1234567890abcdefgh password=hunter2 --token cli-secret";
    const redacted = redactSensitiveText(raw);
    for (const secret of ["super-secret-value", "abc123", "zzz", "sk-1234567890abcdefgh", "hunter2", "cli-secret"]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("***");
  });
});

describe("ExternalHookServer", () => {
  it("writes loopback discovery and token files with 0600 permissions and no inline token", async () => {
    const { core } = setupCore();
    const { addr, token } = await startServer(core);
    expect(addr.host).toBe("127.0.0.1");
    expect(addr.url).toBe(`http://127.0.0.1:${addr.port}/hook`);
    const discoveryRaw = readFileSync(addr.discoveryPath, "utf8");
    expect(discoveryRaw).not.toContain(token);
    const discovery = JSON.parse(discoveryRaw) as Record<string, unknown>;
    expect(discovery).toMatchObject({
      version: 1,
      protocol: "agent-console-external-hooks-v1",
      url: addr.url,
      tokenFile: "external-hooks-token",
      tokenPath: addr.tokenPath,
      supportedEvents: ["PermissionRequest", "PreToolUse"],
    });
    expect(discovery.token).toBeUndefined();
    expect(statSync(addr.discoveryPath).mode & 0o777).toBe(0o600);
    expect(statSync(addr.tokenPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(addr.tokenPath, "utf8")).toBe(token);

    const unauth = await postHook(addr.url, null, permissionPayload());
    expect(unauth.status).toBe(401);
    const wrong = await postHook(addr.url, "wrong-token", permissionPayload());
    expect(wrong.status).toBe(401);
    const badOrigin = await postHook(addr.url, token, permissionPayload(), { origin: "http://evil.example" });
    expect(badOrigin.status).toBe(403);
    const badMethod = await fetch(`${addr.url}`, { method: "GET" });
    expect(badMethod.status).toBe(404);
  });

  it("registers external sessions from PreToolUse without approvals and aggregates session_id+cwd", async () => {
    const { core } = setupCore();
    const { addr, token } = await startServer(core);
    const pre = await postHook(addr.url, token, {
      session_id: "ext-agg",
      cwd: "/tmp/agg-project",
      pid: 100,
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/tmp/agg-project/README.md" },
    });
    expect(pre.status).toBe(200);
    expect(await pre.json()).toEqual({});
    const first = core.store.listSessions().find((s) => (s.extra as Record<string, unknown>)?.externalSessionId === "ext-agg");
    expect(first).toBeTruthy();
    expect(first?.extra).toMatchObject({ source: "external-terminal", externalSessionId: "ext-agg", cwd: "/tmp/agg-project", pid: 100 });
    expect(first?.agent).toBe("claude");
    expect(core.store.listPendingApprovals()).toHaveLength(0);

    const pendingReq = postHook(addr.url, token, permissionPayload({
      session_id: "ext-agg",
      cwd: "/tmp/agg-project",
      pid: 222,
    }));
    await waitFor(() => core.store.listPendingApprovals().find((a) => a.tool === "Bash"));
    const sessions = core.store.listSessions().filter((s) => (s.extra as Record<string, unknown>)?.source === "external-terminal");
    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe(first?.sessionId);
    const approval = core.store.listPendingApprovals()[0];
    expect(sessions[0].status).toBe("waiting_approval");
    expect(sessions[0].pendingApprovals).toContain(approval.approvalId);
    await core.handleCommand(
      makeCommand({ action: "approve", args: { approvalId: approval.approvalId, expectedRevision: approval.revision } }, approval.sessionId),
    );
    const res = await pendingReq;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
    const after = core.store.getSession(sessions[0].sessionId)!;
    expect(after.pendingApprovals).toEqual([]);
    expect(after.status).toBe("running");
  });

  it("rejects send_message to external terminal and read-only sessions with clear errors", async () => {
    const { core } = setupCore();
    const { addr, token } = await startServer(core);
    const pre = await postHook(addr.url, token, {
      session_id: "ext-send-reject",
      cwd: "/tmp/ext-send",
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/tmp/ext-send/a.txt" },
    });
    expect(pre.status).toBe(200);
    const extSession = core.store
      .listSessions()
      .find((s) => (s.extra as Record<string, unknown>)?.externalSessionId === "ext-send-reject")!;
    const extAck = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "hi" } }, extSession.sessionId),
    );
    expect(extAck.status).toBe("rejected");
    expect(extAck.error?.code).toBe("invalid_command");
    expect(extAck.error?.message).toContain("外部终端会话不在控制台托管");

    const readOnly = core.store.createSession({
      sessionId: "s_readonly",
      agent: "claude",
      title: "readonly",
      projectPath: "/tmp/ro",
      projectId: "p_ro",
      capabilities: {},
      extra: { source: "local-discovery", readOnly: true },
    });
    const roAck = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "hi" } }, readOnly.sessionId),
    );
    expect(roAck.status).toBe("rejected");
    expect(roAck.error?.code).toBe("invalid_command");
    expect(roAck.error?.message).toContain("只读");
  });

  it("returns updatedInput with answers for AskUserQuestion approvals", async () => {
    const { core } = setupCore();
    const { addr, token } = await startServer(core);
    const askInput = {
      questions: [
        {
          question: "选择部署环境？",
          header: "部署",
          options: [
            { label: "测试环境", description: "staging" },
            { label: "生产环境", description: "production" },
          ],
          multiSelect: false,
        },
      ],
    };
    const pendingReq = postHook(
      addr.url,
      token,
      permissionPayload({
        session_id: "ext-ask",
        tool_name: "AskUserQuestion",
        tool_input: askInput,
      }),
    );
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(approval.tool).toBe("AskUserQuestion");
    expect(approval.risk).toBe("low");
    expect(approval.questions).toHaveLength(1);
    expect(approval.command).toContain("选择部署环境？");
    expect(approval.command).not.toContain('"questions"');

    await core.handleCommand(
      makeCommand(
        {
          action: "approve",
          args: {
            approvalId: approval.approvalId,
            expectedRevision: approval.revision,
            answers: { "选择部署环境？": "生产环境" },
          },
        },
        approval.sessionId,
      ),
    );
    const res = await pendingReq;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedInput: { ...askInput, answers: { "选择部署环境？": "生产环境" } },
        },
      },
    });
    const decided = core.store.getApproval(approval.approvalId)!;
    expect(decided.answers).toEqual({ "选择部署环境？": "生产环境" });
    expect(core.store.getSession(approval.sessionId)?.status).toBe("running");
  });

  it("redacts sensitive tool input in approval command and external session title", async () => {
    const { core } = setupCore();
    const { addr, token } = await startServer(core);
    const pendingReq = postHook(addr.url, token, permissionPayload({
      session_id: "ext-secret",
      cwd: "/tmp/project-sk-1234567890abcdefgh",
      tool_input: {
        command: "curl -H 'Authorization: Bearer top-secret-token' https://example.test/?access_token=querysecret password=pwsecret",
      },
    }));
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(approval.command).not.toContain("top-secret-token");
    expect(approval.command).not.toContain("querysecret");
    expect(approval.command).not.toContain("pwsecret");
    expect(approval.command).toContain("***");
    const session = core.store.getSession(approval.sessionId)!;
    expect(session.title).not.toContain("sk-1234567890abcdefgh");
    await core.handleCommand(
      makeCommand({ action: "reject", args: { approvalId: approval.approvalId, reason: "敏感信息" } }, approval.sessionId),
    );
    const res = await pendingReq;
    expect(await res.json()).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "敏感信息" },
      },
    });
  });

  it("supports always_allow and emits approval.requested/resolved with reason", async () => {
    const { core } = setupCore();
    const { addr, token } = await startServer(core);
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = core.store.subscribe((_session, event) => {
      if (event && (event.type === "approval.requested" || event.type === "approval.resolved")) {
        events.push({ type: event.type, payload: event.payload as Record<string, unknown> });
      }
    });
    const firstReq = postHook(addr.url, token, permissionPayload({ session_id: "ext-always" }));
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    const firstRes = await (async () => {
      await core.handleCommand(
        makeCommand({ action: "always_allow", args: { approvalId: approval.approvalId } }, approval.sessionId),
      );
      return firstReq;
    })();
    expect(await firstRes.json()).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
    expect(events.find((e) => e.type === "approval.requested")).toBeTruthy();
    expect(events.find((e) => e.type === "approval.resolved")?.payload).toMatchObject({
      approvalId: approval.approvalId,
      status: "approved",
      decidedOn: "always_allow",
    });

    const secondReq = postHook(addr.url, token, permissionPayload({ session_id: "ext-always" }));
    const secondRes = await secondReq;
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
    });
    const resolved = events.filter((e) => e.type === "approval.resolved");
    expect(resolved.some((e) => typeof e.payload.reason === "string" && e.payload.reason.includes("auto allowed"))).toBe(true);
    const afterAuto = core.store.listApprovals().find((a) => a.approvalId !== approval.approvalId);
    expect(afterAuto?.decidedOn).toBe("allow_rule");
    unsubscribe();
  });

  it("returns 204 with no decision when approval expires and keeps session running", async () => {
    const { core } = setupCore({ approvalTtlMs: 120 });
    const { addr, token } = await startServer(core);
    const res = await postHook(addr.url, token, permissionPayload({ session_id: "ext-timeout" }));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    const approval = core.store.listApprovals()[0];
    expect(approval.status).toBe("expired");
    expect(approval.decidedOn).toBe("expired");
    const session = core.store.getSession(approval.sessionId)!;
    expect(session.status).toBe("running");
    expect(["done", "failed"]).not.toContain(session.status);
  });

  it("exposes overlays with pending and recent resolved approvals", async () => {
    const { core } = setupCore();
    const { server, addr, token } = await startServer(core);
    const req = postHook(addr.url, token, permissionPayload({ session_id: "ext-overlay" }));
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    const overlaysPending = server.getOverlays();
    expect(overlaysPending).toHaveLength(1);
    expect(overlaysPending[0]).toMatchObject({
      externalSessionId: "ext-overlay",
      hostSessionId: approval.sessionId,
      cli: "claude",
      pendingApprovals: [{ approvalId: approval.approvalId, status: "pending", tool: "Bash" }],
    });
    await core.handleCommand(
      makeCommand({ action: "reject", args: { approvalId: approval.approvalId, reason: "no" } }, approval.sessionId),
    );
    await req;
    const overlaysResolved = server.getOverlays();
    expect(overlaysResolved[0].pendingApprovals).toEqual([]);
    expect(overlaysResolved[0].lastApproval).toMatchObject({
      approvalId: approval.approvalId,
      status: "rejected",
      reason: "no",
      decidedOn: "reject",
    });
    expect(server.getOverlays(Date.now() + 20 * 60 * 1000)).toEqual([]);
  });

  it("stops exposing overlays and synthetic sessions after external host sessions finish", async () => {
    const { core } = setupCore();
    const { server, addr, token } = await startServer(core);
    const emptyScanner = async () => ({
      generatedAt: 1,
      sessions: [],
      errors: [],
      counts: {},
      partial: false,
      total: 0,
      returned: 0,
      offset: 0,
      limit: 100,
      truncated: false,
      hasMore: false,
    });

    const doneReq = postHook(addr.url, token, permissionPayload({ session_id: "ext-ended-done" }));
    const doneApproval = await waitFor(() => core.store.listPendingApprovals()[0]);
    await core.handleCommand(
      makeCommand(
        { action: "reject", args: { approvalId: doneApproval.approvalId, reason: "no" } },
        doneApproval.sessionId,
      ),
    );
    await doneReq;
    expect(server.getOverlays()).toHaveLength(1);
    const beforeDone = await collectLocalSessions({
      clis: ["claude"],
      overlays: server.getOverlays(),
      scanner: emptyScanner,
    });
    expect(beforeDone.sessions).toMatchObject([
      { id: "claude:ext-ended-done", origin: "external-terminal", status: "running" },
    ]);
    await core.handleCommand(makeCommand({ action: "stop" }, doneApproval.sessionId));
    expect(core.store.getSession(doneApproval.sessionId)?.status).toBe("done");
    expect(server.getOverlays()).toEqual([]);
    const afterDone = await collectLocalSessions({
      clis: ["claude"],
      overlays: server.getOverlays(),
      scanner: emptyScanner,
    });
    expect(afterDone.sessions).toEqual([]);

    const failedReq = postHook(addr.url, token, permissionPayload({ session_id: "ext-ended-failed" }));
    const failedApproval = await waitFor(() => core.store.listPendingApprovals()[0]);
    await core.handleCommand(
      makeCommand(
        { action: "reject", args: { approvalId: failedApproval.approvalId, reason: "no" } },
        failedApproval.sessionId,
      ),
    );
    await failedReq;
    expect(server.getOverlays()).toMatchObject([{ externalSessionId: "ext-ended-failed" }]);
    core.store.emit(failedApproval.sessionId, "session.ended", { reason: "error", summary: "boom" });
    expect(core.store.getSession(failedApproval.sessionId)?.status).toBe("failed");
    expect(server.getOverlays()).toEqual([]);
    const afterFailed = await collectLocalSessions({
      clis: ["claude"],
      overlays: server.getOverlays(),
      scanner: emptyScanner,
    });
    expect(afterFailed.sessions).toEqual([]);
  });

  it("expires pending approvals on stop and cleans discovery/token files", async () => {
    const { core } = setupCore();
    const { server, addr, token } = await startServer(core);
    const req = postHook(addr.url, token, permissionPayload({ session_id: "ext-stop" }));
    await waitFor(() => core.store.listPendingApprovals()[0]);
    await server.stop();
    expect(core.store.listPendingApprovals()).toHaveLength(0);
    const resolved = core.store.listApprovals()[0];
    expect(resolved.status).toBe("expired");
    expect(existsSync(addr.discoveryPath)).toBe(false);
    expect(existsSync(addr.tokenPath)).toBe(false);
    const res = await req.catch(() => null);
    if (res) expect(res.status).toBe(204);
  });
});

describe("external hook forwarder", () => {
  it("fails to terminal (exit 0, empty stdout) when Host is unreachable or discovery missing", async () => {
    const dir = trackDir();
    const tokenPath = path.join(dir, "token");
    writeFileSync(tokenPath, "test-token", { mode: 0o600 });
    const port = await new Promise<number>((resolve) => {
      const srv = createServer();
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const p = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => resolve(p));
      });
    });
    const discoveryPath = path.join(dir, "external-hooks.json");
    writeFileSync(
      discoveryPath,
      JSON.stringify({ url: `http://127.0.0.1:${port}/hook`, tokenPath }),
      { mode: 0o600 },
    );
    const payload = JSON.stringify(permissionPayload({ session_id: "ext-unreachable" }));
    const unreachable = await spawnForwarder(
      [],
      isolatedEnv({ AGENT_CONSOLE_HOOK_DISCOVERY: discoveryPath }),
      payload,
      dir,
    ).exit;
    expect(unreachable.code).toBe(0);
    expect(unreachable.stdout).toBe("");

    const missing = await spawnForwarder(
      [],
      isolatedEnv({ AGENT_CONSOLE_HOOK_DISCOVERY: path.join(dir, "missing.json") }),
      payload,
      dir,
    ).exit;
    expect(missing.code).toBe(0);
    expect(missing.stdout).toBe("");

    const fast = await spawnForwarder(
      [],
      isolatedEnv({
        AGENT_CONSOLE_HOOK_DISCOVERY: discoveryPath,
        AGENT_CONSOLE_HOOK_WAIT_TIMEOUT_MS: "250",
      }),
      payload,
      dir,
    ).exit;
    expect(fast.code).toBe(0);
    expect(fast.stdout).toBe("");
  });

  it("forwards PermissionRequest allow/deny to Host and outputs canonical hook JSON", async () => {
    const { core } = setupCore();
    const { addr, token } = await startServer(core);
    const env = isolatedEnv({ AGENT_CONSOLE_HOOK_DISCOVERY: addr.discoveryPath });
    const dir = trackDir();

    const allowRun = spawnForwarder(
      [],
      env,
      JSON.stringify(permissionPayload({ session_id: "ext-fwd-allow", cwd: dir })),
      dir,
    );
    const approval = await waitFor(() => core.store.listPendingApprovals()[0]);
    expect(token).toBeTruthy();
    await core.handleCommand(
      makeCommand({ action: "approve", args: { approvalId: approval.approvalId, expectedRevision: approval.revision } }, approval.sessionId),
    );
    const allowRes = await allowRun.exit;
    expect(allowRes.code).toBe(0);
    expect(JSON.parse(allowRes.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    });

    const denyRun = spawnForwarder(
      [],
      env,
      JSON.stringify(permissionPayload({ session_id: "ext-fwd-deny", cwd: dir })),
      dir,
    );
    const approval2 = await waitFor(() =>
      core.store.listPendingApprovals().find((a) => a.approvalId !== approval.approvalId),
    );
    await core.handleCommand(
      makeCommand(
        { action: "reject", args: { approvalId: approval2.approvalId, reason: "允许但不要联网" } },
        approval2.sessionId,
      ),
    );
    const denyRes = await denyRun.exit;
    expect(denyRes.code).toBe(0);
    expect(JSON.parse(denyRes.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "允许但不要联网" },
      },
    });

    const askInput = { questions: [{ question: "继续吗？", options: [{ label: "是" }] }] };
    const askRun = spawnForwarder(
      [],
      env,
      JSON.stringify(
        permissionPayload({
          session_id: "ext-fwd-ask",
          cwd: dir,
          tool_name: "AskUserQuestion",
          tool_input: askInput,
        }),
      ),
      dir,
    );
    const askApproval = await waitFor(() =>
      core.store.listPendingApprovals().find((a) => a.tool === "AskUserQuestion"),
    );
    await core.handleCommand(
      makeCommand(
        {
          action: "approve",
          args: {
            approvalId: askApproval.approvalId,
            expectedRevision: askApproval.revision,
            answers: { "继续吗？": "是" },
          },
        },
        askApproval.sessionId,
      ),
    );
    const askRes = await askRun.exit;
    expect(askRes.code).toBe(0);
    expect(JSON.parse(askRes.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedInput: { ...askInput, answers: { "继续吗？": "是" } },
        },
      },
    });
  });

  it("fails to terminal when Host expires the approval (204 no decision)", async () => {
    const { core } = setupCore({ approvalTtlMs: 150 });
    const { addr } = await startServer(core);
    const dir = trackDir();
    const env = isolatedEnv({ AGENT_CONSOLE_HOOK_DISCOVERY: addr.discoveryPath });
    const run = spawnForwarder(
      [],
      env,
      JSON.stringify(permissionPayload({ session_id: "ext-fwd-expire", cwd: dir })),
      dir,
    );
    const result = await run.exit;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(core.store.listApprovals()[0].status).toBe("expired");
  });

  it("notifies PreToolUse without output and registers the external session", async () => {
    const { core } = setupCore();
    const { addr } = await startServer(core);
    const dir = trackDir();
    const env = isolatedEnv({ AGENT_CONSOLE_HOOK_DISCOVERY: addr.discoveryPath });
    const result = await spawnForwarder(
      [],
      env,
      JSON.stringify({
        session_id: "ext-fwd-pre",
        cwd: dir,
        pid: 555,
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: path.join(dir, "a.txt") },
      }),
      dir,
    ).exit;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    await waitFor(() =>
      core.store.listSessions().find((s) => (s.extra as Record<string, unknown>)?.externalSessionId === "ext-fwd-pre"),
    );
    expect(core.store.listPendingApprovals()).toHaveLength(0);
  });

  it("installs, merges, is idempotent, preserves relay-guard PreToolUse and uninstalls cleanly", async () => {
    const installDir = trackDir();
    const settingsDir = trackDir();
    const settingsPath = path.join(settingsDir, "settings.json");
    const discoveryPath = "/tmp/custom-external-hooks.json";
    const existing = {
      model: "sonnet",
      permissions: { allow: ["Bash(ls:*)"] },
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: `"node" "/opt/relay-guard/guard_bash.py"`, timeout: 30 }],
          },
          {
            matcher: "Write|Edit",
            hooks: [{ type: "command", command: `python3 /opt/relay-guard/guard_write.py` }],
          },
        ],
        PermissionRequest: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "echo existing" }],
          },
        ],
      },
    };
    writeFileSync(settingsPath, JSON.stringify(existing, null, 2), { mode: 0o644 });
    const env = isolatedEnv();
    const installArgs = [
      "--install",
      "--settings",
      settingsPath,
      "--install-dir",
      installDir,
      "--discovery",
      discoveryPath,
    ];
    const first = await spawnForwarder(installArgs, env).exit;
    expect(first.code).toBe(0);
    const installedPath = path.join(installDir, SCRIPT_NAME);
    expect(existsSync(installedPath)).toBe(true);
    const config = JSON.parse(readFileSync(path.join(installDir, "claude-external-hook-config.json"), "utf8"));
    expect(config.discoveryPath).toBe(discoveryPath);
    const afterInstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterInstall.model).toBe("sonnet");
    expect(afterInstall.permissions).toEqual(existing.permissions);
    expect(afterInstall.hooks.PreToolUse).toEqual(existing.hooks.PreToolUse);
    expect(afterInstall.hooks.PreToolUse.flatMap((g: { hooks: { command: string }[] }) => g.hooks).some((h) => h.command.includes(SCRIPT_NAME))).toBe(false);
    expect(afterInstall.hooks.PermissionRequest[0]).toEqual(existing.hooks.PermissionRequest[0]);
    expect(afterInstall.hooks.PermissionRequest).toHaveLength(2);
    const permissionGroup = afterInstall.hooks.PermissionRequest[1];
    expect(permissionGroup.matcher).toBe("*");
    expect(permissionGroup.hooks[0]).toMatchObject({
      type: "command",
      timeout: 300,
    });
    expect(permissionGroup.hooks[0].command).toContain(installedPath);
    expect(statSync(settingsPath).mode & 0o777).toBe(0o644);

    const second = await spawnForwarder(installArgs, env).exit;
    expect(second.code).toBe(0);
    const afterSecond = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterSecond.hooks.PermissionRequest).toHaveLength(2);

    const withPre = await spawnForwarder([...installArgs, "--with-pretooluse"], env).exit;
    expect(withPre.code).toBe(0);
    const afterPre = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterPre.hooks.PreToolUse).toHaveLength(3);
    expect(afterPre.hooks.PreToolUse[0]).toEqual(existing.hooks.PreToolUse[0]);
    expect(afterPre.hooks.PreToolUse[1]).toEqual(existing.hooks.PreToolUse[1]);
    expect(afterPre.hooks.PreToolUse[2].hooks[0].command).toContain(SCRIPT_NAME);
    expect(afterPre.hooks.PreToolUse[2].hooks[0].timeout).toBe(10);

    const uninstall = await spawnForwarder(["--uninstall", "--settings", settingsPath], env).exit;
    expect(uninstall.code).toBe(0);
    const afterUninstall = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(afterUninstall.model).toBe("sonnet");
    expect(afterUninstall.permissions).toEqual(existing.permissions);
    expect(afterUninstall.hooks.PreToolUse).toEqual(existing.hooks.PreToolUse);
    expect(afterUninstall.hooks.PermissionRequest).toEqual(existing.hooks.PermissionRequest);

    const printed = await spawnForwarder(["--print-settings", "--with-pretooluse", "--install-dir", installDir], env).exit;
    expect(printed.code).toBe(0);
    const fragment = JSON.parse(printed.stdout);
    expect(fragment.hooks.PermissionRequest[0].hooks[0]).toMatchObject({ type: "command", timeout: 300 });
    expect(fragment.hooks.PreToolUse[0].hooks[0]).toMatchObject({ type: "command", timeout: 10 });
    expect(fragment.hooks.PreToolUse[0].hooks[0].command).toContain(SCRIPT_NAME);
  });

  it("refuses to overwrite invalid settings JSON", async () => {
    const installDir = trackDir();
    const settingsDir = trackDir();
    const settingsPath = path.join(settingsDir, "settings.json");
    writeFileSync(settingsPath, "{ invalid json", { mode: 0o600 });
    const result = await spawnForwarder(
      ["--install", "--settings", settingsPath, "--install-dir", installDir],
      isolatedEnv(),
    ).exit;
    expect(result.code).not.toBe(0);
    expect(readFileSync(settingsPath, "utf8")).toBe("{ invalid json");
  });
});
