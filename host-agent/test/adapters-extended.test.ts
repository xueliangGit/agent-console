import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { createDefaultRegistry } from "../src/adapters/register-defaults.js";
import {
  cleanupDir,
  createCore,
  makeCommand,
  tempDir,
  waitFor,
} from "./helpers.js";

const dirs: string[] = [];
const cores: Array<{ dispose(): Promise<void> }> = [];
const savedEnv: Record<string, string | undefined> = {};

function mockPath(name: string): string {
  return fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
}

const MOCKS = {
  CBC_BIN: mockPath("mock-claude-compat-cli.mjs"),
  QODERCLI_BIN: mockPath("mock-claude-compat-cli.mjs"),
  AGY_BIN: mockPath("mock-claude-compat-cli.mjs"),
  DSH_BIN: mockPath("mock-dsh-cli.mjs"),
  OPENCODE_BIN: mockPath("mock-opencode-cli.mjs"),
  CODEX_BIN: mockPath("mock-codex-cli.mjs"),
  GEMINI_BIN: mockPath("mock-gemini-cli.mjs"),
};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
  for (const c of cores.splice(0)) await c.dispose().catch(() => {});
  while (dirs.length) cleanupDir(dirs.pop()!);
});

function setup(opts?: { logRaw?: (sessionId: string, text: string) => void }) {
  for (const [key, value] of Object.entries(MOCKS)) setEnv(key, value);
  for (const key of [
    "CBC_DANGEROUS_MODE",
    "QODERCLI_DANGEROUS_MODE",
    "AGY_DANGEROUS_MODE",
    "OPENCODE_DANGEROUS_MODE",
    "CODEX_DANGEROUS_MODE",
    "GEMINI_DANGEROUS_MODE",
    "GEMINI_APPROVAL_MODE",
    "GEMINI_SANDBOX",
    "CODEX_SANDBOX",
    "MOCK_CLI_PREFIX",
    "MOCK_DELAY_INIT_MS",
    "MOCK_EVENT_FIELD",
    "MOCK_ENFORCE_PROMPT_FLAG",
  ]) {
    setEnv(key, undefined);
  }
  const registry = createDefaultRegistry();
  const { core, dir } = createCore({ registry, logRaw: opts?.logRaw });
  dirs.push(dir);
  cores.push(core);
  return { core, registry };
}

type Core = ReturnType<typeof setup>["core"];

async function newSession(core: Core, agent: string, name: string) {
  const projectDir = tempDir(`ext-${agent}-${name}-`);
  dirs.push(projectDir);
  const ack = await core.handleCommand(
    makeCommand({ action: "new_session", args: { agent, projectPath: projectDir } }),
  );
  expect(ack.status).toBe("accepted");
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await waitFor(() => core.store.getSession(sessionId)?.status === "idle", {
    timeout: 8000,
    label: `${agent} init idle`,
  });
  return { sessionId, projectDir };
}

function allMessageContent(core: Core, sessionId: string): string {
  const proj = core.store.getProjection(sessionId);
  if (!proj) return "";
  return Object.values(proj.messages)
    .map((m) => m.content)
    .join("\n");
}

async function sendAndWaitFinal(core: Core, sessionId: string, text: string, expected: string) {
  const ack = await core.handleCommand(
    makeCommand({ action: "send_message", args: { text } }, sessionId),
  );
  expect(ack.status).toBe("accepted");
  await waitFor(() => allMessageContent(core, sessionId).includes(expected), {
    timeout: 8000,
    label: `final content for ${text.slice(0, 24)}`,
  });
  await waitFor(() => core.store.getSession(sessionId)?.status === "idle", {
    timeout: 8000,
    label: "idle after turn",
  });
}

async function verifyStopAndResume(core: Core, sessionId: string, agent: string) {
  await sendAndWaitFinal(core, sessionId, "before resume no-tool", "已完成：before resume no-tool");
  const before = core.store.getProjection(sessionId)!;
  const nativeKey = core.store.getSession(sessionId)!.nativeKey;
  expect(nativeKey).toMatch(new RegExp(`^${agent}:`));
  const beforeAssistantIds = Object.keys(before.messages).filter((id) => id.startsWith(`m_${sessionId}_`));
  expect(beforeAssistantIds.length).toBeGreaterThan(0);

  const stop = await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
  expect(stop.status).toBe("accepted");
  await waitFor(() => core.store.getSession(sessionId)?.status === "done", {
    timeout: 8000,
    label: `${agent} stopped done`,
  });
  const ended = core.store.getEvents(sessionId, 0).events.find((e) => e.type === "session.ended");
  expect(ended && ended.type === "session.ended" && ended.payload.reason).toBe("stopped");

  const resume = await core.handleCommand(makeCommand({ action: "resume", args: {} }, sessionId));
  expect(resume.status).toBe("accepted");
  await waitFor(() => {
    const s = core.store.getSession(sessionId);
    return s?.status === "idle" && s.step === null;
  }, { timeout: 8000, label: `${agent} resumed idle` });
  expect(core.store.getSession(sessionId)?.nativeKey).toBe(nativeKey);

  await sendAndWaitFinal(core, sessionId, "after resume no-tool", "已完成：after resume no-tool");
  const after = core.store.getProjection(sessionId)!;
  const afterAssistantIds = Object.keys(after.messages).filter((id) => id.startsWith(`m_${sessionId}_`));
  expect(afterAssistantIds.length).toBeGreaterThan(beforeAssistantIds.length);
  expect(new Set(afterAssistantIds).size).toBe(afterAssistantIds.length);
  for (const id of beforeAssistantIds) expect(afterAssistantIds).toContain(id);
  expect(Object.values(after.messages).some((m) => m.content.includes("已完成：before resume no-tool"))).toBe(true);
  expect(Object.values(after.messages).some((m) => m.content.includes("已完成：after resume no-tool"))).toBe(true);
}

describe("extended agent adapters", () => {
  it("registers all adapters and probes versions, binaries and capabilities", async () => {
    const { registry } = setup();
    const ids = registry.list().map((a) => a.id);
    for (const id of ["claude", "cbc", "qodercli", "agy", "dsh", "opencode", "codex", "gemini", "pty"]) {
      expect(ids).toContain(id);
    }
    expect(registry.isFallback("pty")).toBe(true);

    setEnv("MOCK_VERSION", "2.191.3");
    const cbc = await registry.get("cbc")!.probe();
    expect(cbc).toMatchObject({ available: true, version: "2.191.3", binary: MOCKS.CBC_BIN });
    expect(registry.get("cbc")!.displayName).toBe("CodeBuddy Code (cbc)");
    expect(registry.get("cbc")!.capabilities).toMatchObject({
      fidelity: "structured",
      approval: "native",
      approvalShape: "trinomial",
      resume: true,
    });

    setEnv("MOCK_VERSION", "1.1.103");
    const qoder = await registry.get("qodercli")!.probe();
    expect(qoder).toMatchObject({ available: true, version: "1.1.103" });
    expect(registry.get("qodercli")!.capabilities.approval).toBe("native");

    setEnv("MOCK_VERSION", "1.5.28");
    const agy = await registry.get("agy")!.probe();
    expect(agy).toMatchObject({ available: true, version: "1.5.28" });
    expect(registry.get("agy")!.displayName).toBe("Agy (agy)");
    expect(registry.get("agy")!.capabilities).toMatchObject({
      fidelity: "structured",
      approval: "none",
      diff: false,
      interrupt: false,
      resume: true,
    });

    const dsh = await registry.get("dsh")!.probe();
    expect(dsh).toMatchObject({ available: true, version: "0.2.1-rc.2" });
    expect(registry.get("dsh")!.displayName).toBe("DeepSeek Harness (dsh)");
    expect(registry.get("dsh")!.capabilities).toMatchObject({
      fidelity: "structured",
      approval: "none",
      resume: true,
      interrupt: false,
    });

    const opencode = await registry.get("opencode")!.probe();
    expect(opencode).toMatchObject({ available: true, version: "1.16.2" });
    expect(registry.get("opencode")!.capabilities).toMatchObject({
      fidelity: "structured",
      approval: "none",
      modelSwitch: true,
    });

    const codex = await registry.get("codex")!.probe();
    expect(codex).toMatchObject({ available: true, version: "0.145.0" });
    expect(registry.get("codex")!.displayName).toBe("Codex CLI (codex)");
    expect(registry.get("codex")!.capabilities).toMatchObject({
      fidelity: "structured",
      approval: "none",
      tokenUsage: true,
      resume: true,
    });

    const gemini = await registry.get("gemini")!.probe();
    expect(gemini).toMatchObject({ available: true, version: "0.73.0" });
    expect(registry.get("gemini")!.displayName).toBe("Gemini CLI (gemini)");
    expect(registry.get("gemini")!.capabilities).toMatchObject({
      fidelity: "structured",
      approval: "none",
      tokenUsage: true,
      resume: true,
    });
  });

  it("reports unavailable when configured binary does not exist", async () => {
    const { registry } = setup();
    setEnv("GEMINI_BIN", "/nonexistent/agent-console-missing-cli");
    const probe = await registry.get("gemini")!.probe();
    expect(probe.available).toBe(false);
    expect(probe.reason).toContain("未找到可执行文件");
  });

  it("cbc streams messages, uses hooks approval, rejects tools and returns idle after soft error", async () => {
    const { core } = setup();
    setEnv("MOCK_CLI_PREFIX", "cbc");
    setEnv("MOCK_VERSION", "2.191.3");
    const { sessionId } = await newSession(core, "cbc", "stream");

    await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
    const session = core.store.getSession(sessionId)!;
    expect(session.nativeKey).toMatch(/^cbc:mock-cbc-/);
    expect(session.model).toBe("mock-model");
    expect(session.usage?.inputTokens).toBeGreaterThan(0);
    expect(session.titleSource).toBe("first_message");

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "list files" } }, sessionId),
    );
    const approval = await waitFor(
      () => core.store.listPendingApprovals().find((a) => a.sessionId === sessionId),
      { timeout: 8000, label: "cbc hook approval" },
    );
    expect(approval.tool).toBe("Bash");
    expect(approval.command).toBe("ls -la");
    await core.handleCommand(
      makeCommand({ action: "approve", args: { approvalId: approval.approvalId } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 Bash 已执行"), {
      timeout: 8000,
      label: "cbc tool executed",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "cbc idle after tool" });
    const toolCalls = Object.values(core.store.getProjection(sessionId)!.toolCalls);
    expect(toolCalls.some((t) => t.tool === "Bash" && t.status === "completed")).toBe(true);

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "list files again" } }, sessionId),
    );
    const approval2 = await waitFor(
      () =>
        core.store
          .listPendingApprovals()
          .find((a) => a.sessionId === sessionId && a.approvalId !== approval.approvalId),
      { timeout: 8000, label: "cbc second approval" },
    );
    await core.handleCommand(
      makeCommand({ action: "reject", args: { approvalId: approval2.approvalId } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("权限被拒绝"), {
      timeout: 8000,
      label: "cbc denied message",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "cbc idle after reject" });

    const soft = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "!soft-error" } }, sessionId),
    );
    expect(soft.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", {
      timeout: 8000,
      label: "cbc idle after soft error",
    });
    await sendAndWaitFinal(core, sessionId, "after soft-error no-tool", "已完成：after soft-error no-tool");
    await verifyStopAndResume(core, sessionId, "cbc");
  }, 30_000);

  it("cbc marks dangerMode and approval none when CBC_DANGEROUS_MODE=1", async () => {
    const { core } = setup();
    setEnv("MOCK_CLI_PREFIX", "cbc-danger");
    setEnv("CBC_DANGEROUS_MODE", "1");
    const { sessionId } = await newSession(core, "cbc", "danger");
    const session = core.store.getSession(sessionId)!;
    expect(session.dangerMode).toBe(true);
    expect(session.capabilities.approval).toBe("none");
  }, 15_000);

  it("qodercli streams messages, hook approval and stop/resume lifecycle", async () => {
    const { core } = setup();
    setEnv("MOCK_CLI_PREFIX", "qodercli");
    const { sessionId } = await newSession(core, "qodercli", "lifecycle");
    await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
    expect(core.store.getSession(sessionId)!.nativeKey).toMatch(/^qodercli:mock-qodercli-/);
    const events = core.store.getEvents(sessionId, 0).events;
    expect(events.some((e) => e.type === "message.delta")).toBe(true);

    await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "run tool" } }, sessionId),
    );
    const approval = await waitFor(
      () => core.store.listPendingApprovals().find((a) => a.sessionId === sessionId),
      { timeout: 8000, label: "qodercli hook approval" },
    );
    expect(approval.tool).toBe("Bash");
    await core.handleCommand(
      makeCommand({ action: "approve", args: { approvalId: approval.approvalId } }, sessionId),
    );
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 Bash 已执行"), {
      timeout: 8000,
      label: "qodercli tool executed",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "qodercli idle after tool" });

    await verifyStopAndResume(core, sessionId, "qodercli");
  }, 30_000);

  it("agy streams messages and tools without hook approval and supports stop/resume", async () => {
    const { core } = setup();
    setEnv("MOCK_CLI_PREFIX", "agy");
    setEnv("MOCK_EVENT_FIELD", "1");
    setEnv("MOCK_ENFORCE_PROMPT_FLAG", "1");
    const { sessionId } = await newSession(core, "agy", "lifecycle");
    await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
    expect(core.store.getSession(sessionId)!.nativeKey).toMatch(/^agy:mock-agy-/);

    const ack = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "run tool" } }, sessionId),
    );
    expect(ack.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 Bash 已执行"), {
      timeout: 8000,
      label: "agy tool executed without host approval",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "agy idle after tool" });
    expect(core.store.listPendingApprovals().filter((a) => a.sessionId === sessionId)).toHaveLength(0);

    await verifyStopAndResume(core, sessionId, "agy");
  }, 30_000);

  it("dsh headless streams NDJSON, tools and supports stop/resume", async () => {
    const { core } = setup();
    const { sessionId } = await newSession(core, "dsh", "lifecycle");
    expect(core.store.getSession(sessionId)!.nativeKey).toBeUndefined();

    await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
    expect(core.store.getSession(sessionId)!.nativeKey).toMatch(/^dsh:dsh-/);
    const ack = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "run tool" } }, sessionId),
    );
    expect(ack.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 Bash 已执行"), {
      timeout: 8000,
      label: "dsh tool executed",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "dsh idle after tool" });
    const toolCalls = Object.values(core.store.getProjection(sessionId)!.toolCalls);
    expect(toolCalls.some((t) => t.tool === "Bash" && t.status === "completed")).toBe(true);

    await verifyStopAndResume(core, sessionId, "dsh");
  }, 30_000);

  it("opencode run JSON streams messages, tools, model flag and stop/resume", async () => {
    const { core } = setup();
    const { sessionId } = await newSession(core, "opencode", "lifecycle");
    expect(core.store.getSession(sessionId)!.nativeKey).toBeUndefined();

    await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
    expect(core.store.getSession(sessionId)!.nativeKey).toMatch(/^opencode:mock-oc-/);

    const ack = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "run tool" } }, sessionId),
    );
    expect(ack.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 Bash 已执行"), {
      timeout: 8000,
      label: "opencode tool executed",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "opencode idle after tool" });

    await verifyStopAndResume(core, sessionId, "opencode");
  }, 30_000);

  it("codex exec JSONL streams messages, tools, usage and stop/resume", async () => {
    const { core } = setup();
    const { sessionId } = await newSession(core, "codex", "lifecycle");
    expect(core.store.getSession(sessionId)!.nativeKey).toBeUndefined();

    await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
    const session = core.store.getSession(sessionId)!;
    expect(session.nativeKey).toMatch(/^codex:mock-thread-/);
    expect(session.usage?.inputTokens).toBe(80);

    const ack = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "run tool" } }, sessionId),
    );
    expect(ack.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 shell 已执行"), {
      timeout: 8000,
      label: "codex tool executed",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "codex idle after tool" });
    const toolCalls = Object.values(core.store.getProjection(sessionId)!.toolCalls);
    expect(toolCalls.some((t) => t.tool === "shell" && t.status === "completed")).toBe(true);

    await verifyStopAndResume(core, sessionId, "codex");
  }, 30_000);

  it("gemini stream-json streams messages, tools, usage and stop/resume", async () => {
    const { core } = setup();
    const { sessionId } = await newSession(core, "gemini", "lifecycle");
    expect(core.store.getSession(sessionId)!.nativeKey).toMatch(/^gemini:/);

    await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
    expect(core.store.getSession(sessionId)!.usage?.inputTokens).toBe(60);

    const ack = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "run tool" } }, sessionId),
    );
    expect(ack.status).toBe("accepted");
    await waitFor(() => allMessageContent(core, sessionId).includes("工具 run_shell_command 已执行"), {
      timeout: 8000,
      label: "gemini tool executed",
    });
    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "gemini idle after tool" });
    const toolCalls = Object.values(core.store.getProjection(sessionId)!.toolCalls);
    expect(toolCalls.some((t) => t.tool === "run_shell_command" && t.status === "completed")).toBe(true);

    await verifyStopAndResume(core, sessionId, "gemini");
  }, 30_000);

  it("marks sessions failed when Claude-compatible CLIs exit non-zero", async () => {
    const { core } = setup();
    for (const agent of ["cbc", "qodercli", "agy"]) {
      setEnv("MOCK_CLI_PREFIX", agent);
      const { sessionId } = await newSession(core, agent, `fail-${agent}`);
      const ack = await core.handleCommand(
        makeCommand({ action: "send_message", args: { text: "!exit 1" } }, sessionId),
      );
      expect(ack.status).toBe("accepted");
      await waitFor(() => core.store.getSession(sessionId)?.status === "failed", {
        timeout: 8000,
        label: `${agent} failed`,
      });
      const ended = core.store.getEvents(sessionId, 0).events.find((e) => e.type === "session.ended");
      expect(ended && ended.type === "session.ended" && ended.payload.reason).toBe("exit");
    }
  }, 25_000);

  it("claude-compat keeps streamed message id aligned and drops thinking blocks", async () => {
    const { core } = setup();
    for (const agent of ["cbc", "qodercli"]) {
      setEnv("MOCK_CLI_PREFIX", agent);
      const { sessionId } = await newSession(core, agent, `think-${agent}`);
      await sendAndWaitFinal(core, sessionId, "hello no-tool", "已完成：hello no-tool");
      const proj = core.store.getProjection(sessionId)!;
      const assistantMsgs = Object.values(proj.messages).filter(
        (m) => m.role === "assistant" && m.messageId.startsWith(`m_${sessionId}_`),
      );
      expect(assistantMsgs).toHaveLength(1);
      expect(assistantMsgs[0].messageId).toMatch(new RegExp(`^m_${sessionId}_[a-z0-9]{8}_1$`));
      expect(assistantMsgs[0].final).toBe(true);
      expect(allMessageContent(core, sessionId)).not.toContain("SECRET_THOUGHT");
      expect(allMessageContent(core, sessionId)).not.toContain("收到:");
      await core.handleCommand(makeCommand({ action: "stop", args: {} }, sessionId));
      await waitFor(() => core.store.getSession(sessionId)?.status === "done", {
        timeout: 8000,
        label: `${agent} stopped after think`,
      });
      const after = core.store.getProjection(sessionId)!;
      const assistantAfter = Object.values(after.messages).filter(
        (m) => m.role === "assistant" && m.messageId.startsWith(`m_${sessionId}_`),
      );
      expect(assistantAfter).toHaveLength(1);
      expect(assistantAfter[0].interrupted).toBe(false);
      expect(allMessageContent(core, sessionId)).not.toContain("SECRET_THOUGHT");
    }
  }, 25_000);

  it("claude-compat does not mark a turn idle when delayed init arrives mid-turn", async () => {
    const { core } = setup();
    setEnv("MOCK_CLI_PREFIX", "cbc");
    setEnv("MOCK_DELAY_INIT_MS", "100");
    const projectDir = tempDir("ext-compat-delay-");
    dirs.push(projectDir);
    const prompt = `no-tool ${"x".repeat(200)}`;
    const ack = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "cbc", projectPath: projectDir, initialPrompt: prompt } }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await waitFor(() => allMessageContent(core, sessionId).includes("已完成：no-tool"), {
      timeout: 8000,
      label: "delayed init final",
    });
    const events = core.store.getEvents(sessionId, 0).events;
    const finalIdx = events.findIndex(
      (e) => e.type === "message.final" && e.payload.role === "assistant" && e.payload.content.includes("已完成：no-tool"),
    );
    const earlyIdle = events.findIndex(
      (e, idx) => idx < finalIdx && e.type === "session.status" && e.payload.status === "idle",
    );
    expect(finalIdx).toBeGreaterThanOrEqual(0);
    expect(earlyIdle).toBe(-1);
  }, 20_000);

  it("writes raw adapter diagnostics through host log sink", async () => {
    const raws: Array<[string, string]> = [];
    const { core } = setup({ logRaw: (sid, text) => raws.push([sid, text]) });
    const { sessionId } = await newSession(core, "cbc", "raw");
    core.handleSignal(sessionId, { kind: "raw", text: "diagnostic line\nsecond" });
    expect(raws.some(([sid, text]) => sid === sessionId && text.includes("diagnostic line second"))).toBe(true);
  }, 15_000);

  it("marks sessions failed when turn-based CLIs exit non-zero", async () => {
    const { core } = setup();
    for (const agent of ["dsh", "opencode", "codex", "gemini"]) {
      const { sessionId } = await newSession(core, agent, `fail-${agent}`);
      const ack = await core.handleCommand(
        makeCommand({ action: "send_message", args: { text: "!exit 1" } }, sessionId),
      );
      expect(ack.status).toBe("accepted");
      await waitFor(() => core.store.getSession(sessionId)?.status === "failed", {
        timeout: 8000,
        label: `${agent} failed`,
      });
      const ended = core.store.getEvents(sessionId, 0).events.find((e) => e.type === "session.ended");
      expect(ended && ended.type === "session.ended" && ended.payload.reason).toBe("exit");
    }
  }, 30_000);
});
