import { afterEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { createDefaultRegistry } from "../src/adapters/register-defaults.js";
import { analyzePtyLine, PtySignalAnalyzer, stripAnsi } from "../src/adapters/pty.js";
import type { RawSignal } from "../src/adapters/types.js";
import {
  cleanupDir,
  createCore,
  makeCommand,
  mockCliPath,
  tempDir,
  waitFor,
} from "./helpers.js";

const dirs: string[] = [];
const cores: Array<{ dispose(): Promise<void> }> = [];

afterEach(async () => {
  delete process.env.AGENT_CONSOLE_PTY_CMD;
  for (const c of cores.splice(0)) await c.dispose().catch(() => {});
  while (dirs.length) cleanupDir(dirs.pop()!);
});

describe("PTY analyzer", () => {
  it("strips ANSI and classifies output lines", () => {
    expect(stripAnsi("\u001b[32mready\u001b[0m \u001b]0;title\u0007")).toBe("ready ");
    expect(analyzePtyLine("myprompt> ").status).toBe("idle");
    expect(analyzePtyLine("$ ").status).toBe("idle");
    expect(analyzePtyLine("Allow tool Bash? (y/n) ").status).toBe("waiting_approval");
    expect(analyzePtyLine("Password:").status).toBe("waiting_input");
    expect(analyzePtyLine("compiling sources...").status).toBe("running");
  });

  it("deduplicates repeated status signals", () => {
    const signals: RawSignal[] = [];
    const analyzer = new PtySignalAnalyzer("s_ptyunit");
    analyzer.feed("hello world\r\nline2\r\n", (s) => signals.push(s));
    analyzer.feed("line3\r\n", (s) => signals.push(s));
    const statuses = signals.filter((s) => s.kind === "status");
    // "hello world" and "line2" are both running, deduped into one running status
    expect(statuses).toHaveLength(1);
    expect(statuses[0].kind === "status" && statuses[0].status).toBe("running");
  });
});

describe("PTY adapter fallback (mock plain CLI)", () => {
  it("runs mock CLI via PTY, detects approval, replies and exits", async () => {
    process.env.AGENT_CONSOLE_PTY_CMD = `${JSON.stringify(process.execPath)} ${JSON.stringify(mockCliPath())} --plain`;
    const registry: AdapterRegistry = createDefaultRegistry();
    const { core, dir } = createCore({ registry });
    dirs.push(dir);
    cores.push(core);
    const projectDir = tempDir("pty-proj-");
    dirs.push(projectDir);

    const probe = await registry.get("pty")!.probe();
    expect(probe.available).toBe(true);

    const ack = await core.handleCommand(
      makeCommand({ action: "new_session", args: { agent: "pty", projectPath: projectDir, title: "pty-test" } }),
    );
    expect(ack.status).toBe("accepted");
    const sessionId = (ack.result as { sessionId: string }).sessionId;

    await waitFor(() => core.store.getSession(sessionId)?.status === "idle", { label: "pty prompts idle" });

    const send = await core.handleCommand(
      makeCommand({ action: "send_message", args: { text: "run ls" } }, sessionId),
    );
    expect(send.status).toBe("accepted");
    await waitFor(() => core.store.getSession(sessionId)?.status === "waiting_approval", {
      label: "pty waiting approval",
    });
    const ptyMessages = () =>
      Object.values(core.store.getProjection(sessionId)?.messages ?? {}).filter((m) =>
        m.messageId.startsWith(`pty_${sessionId}_`),
      );
    expect(ptyMessages().some((m) => m.content.includes("Allow tool Bash?"))).toBe(true);

    await core.handleCommand(makeCommand({ action: "send_message", args: { text: "y" } }, sessionId));
    await waitFor(() => {
      const p = core.store.getProjection(sessionId);
      return ptyMessages().some((m) => m.content.includes("ran ls")) && p?.session.status === "idle";
    }, { label: "pty script result" });

    await core.handleCommand(makeCommand({ action: "send_message", args: { text: "exit" } }, sessionId));
    await waitFor(() => core.store.getSession(sessionId)?.status === "done", { label: "pty process exits" });
    const events = core.store.getEvents(sessionId, 0).events;
    expect(events.some((e) => e.type === "session.ended")).toBe(true);
    expect(events.every((e) => e.sessionId === sessionId)).toBe(true);
  }, 15_000);
});
