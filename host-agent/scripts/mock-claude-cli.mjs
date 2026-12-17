#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("2.1.0 (Claude Code mock)\n");
  process.exit(0);
}

let settingsPath = null;
let resumeId = null;
let model = "mock-sonnet";
let plain = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--settings") settingsPath = argv[++i];
  else if (a === "--resume") resumeId = argv[++i];
  else if (a === "--model") model = argv[++i];
  else if (a === "--plain") plain = true;
}

if (plain) {
  runPlain();
} else {
  runStreamJson();
}

function runPlain() {
  const rl = readline.createInterface({ input: process.stdin, output: false });
  let prompt = "mock> ";
  process.stdout.write(prompt);
  let waiting = null;
  rl.on("line", (line) => {
    const text = line.trim();
    if (waiting) {
      if (/^y(es)?$/i.test(text)) {
        process.stdout.write(`ran ${waiting}\r\nmock> `);
      } else {
        process.stdout.write(`denied ${waiting}\r\nmock> `);
      }
      waiting = null;
      return;
    }
    if (text === "exit") {
      process.stdout.write("bye\r\n");
      process.exit(0);
    }
    if (text.startsWith("run ")) {
      waiting = text.slice(4);
      process.stdout.write(`Tool Bash: ${waiting}\r\nAllow tool Bash? (y/n) `);
      return;
    }
    process.stdout.write(`echo: ${text}\r\nmock> `);
  });
  rl.on("close", () => process.exit(0));
}

function readHookCommand() {
  if (!settingsPath) return null;
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const arr = settings?.hooks?.PreToolUse;
    if (Array.isArray(arr) && arr[0]?.hooks?.[0]?.command) return arr[0].hooks[0].command;
  } catch {
    return null;
  }
  return null;
}

function runStreamJson() {
  const hookCommand = readHookCommand();
  const sessionId = resumeId || `mock-${Date.now().toString(36)}`;
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let aborted = false;
  let turn = 0;

  const initMessage = {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model,
    tools: ["Bash", "Write", "Read"],
    cwd: process.cwd(),
  };
  const initDelay = Number(process.env.MOCK_DELAY_INIT_MS || 0);
  if (initDelay > 0) setTimeout(() => send(initMessage), initDelay);
  else send(initMessage);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("close", () => process.exit(0));
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.type === "control_request") {
      if (msg.request?.subtype === "interrupt") {
        aborted = true;
        send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id } });
      }
      return;
    }
    if (msg.type !== "user") return;
    const content = msg.message?.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter((c) => c.type === "text").map((c) => c.text).join(" ");
    }
    void handleTurn(text);
  });

  function askHook(toolName, toolInput) {
    if (!hookCommand) return { decision: "allow" };
    if (!process.env.HOST_AGENT_HOOK_URL) return { decision: "allow" };
    const payload = JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: sessionId,
      tool_name: toolName,
      tool_input: toolInput,
    });
    const res = spawnSync(hookCommand, {
      shell: true,
      input: payload,
      env: process.env,
      encoding: "utf8",
      timeout: 10 * 60 * 1000,
    });
    if (res.error || res.status !== 0) return { decision: "deny" };
    try {
      const parsed = JSON.parse(res.stdout || "{}");
      const decision = parsed?.hookSpecificOutput?.permissionDecision;
      return {
        decision: decision === "allow" || decision === "deny" ? decision : "deny",
        updatedInput:
          parsed?.hookSpecificOutput?.updatedInput &&
          typeof parsed.hookSpecificOutput.updatedInput === "object"
            ? parsed.hookSpecificOutput.updatedInput
            : undefined,
      };
    } catch {
      return { decision: "deny" };
    }
  }

  async function handleTurn(text) {
    turn += 1;
    aborted = false;
    const turnId = turn;
    const messageId = `msg_${sessionId}_${turnId}`;

    if (text === "!exit 1") {
      send({
        type: "result",
        subtype: "error",
        is_error: true,
        session_id: sessionId,
        result: "mock forced error exit",
        usage: { input_tokens: 10, output_tokens: 2 },
      });
      process.exit(1);
    }

    if (text === "!soft-error") {
      send({
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        session_id: sessionId,
        result: "mock soft error without exit",
        usage: { input_tokens: 8, output_tokens: 1 },
      });
      return;
    }

    const chunks = [];
    const intro = `收到: ${text}`;
    for (let i = 0; i < intro.length; i += 6) chunks.push(intro.slice(i, i + 6));
    for (const chunk of chunks) {
      if (aborted) break;
      send({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: chunk },
        },
        session_id: sessionId,
      });
      await sleep(5);
    }
    if (aborted) {
      aborted = false;
      send({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        session_id: sessionId,
        result: "interrupted",
        usage: { input_tokens: 20, output_tokens: 5 },
      });
      return;
    }

    const noTool = /\bno[- ]?tool\b/i.test(text);
    const wantDanger = /\bdanger\b/i.test(text);
    const wantWrite = /\bwrite\b/i.test(text);
    const wantAsk = /\bask\b/i.test(text);
    const toolId = `toolu_${sessionId}_${turnId}`;
    let finalText = `已完成：${text}`;

    if (!noTool) {
      const toolName = wantAsk ? "AskUserQuestion" : wantWrite ? "Write" : "Bash";
      const toolInput = wantAsk
        ? {
            questions: [
              {
                question: "选择部署环境？",
                header: "部署",
                multiSelect: false,
                options: [
                  { label: "测试环境", description: "staging" },
                  { label: "生产环境", description: "production" },
                ],
              },
            ],
          }
        : wantWrite
        ? { file_path: "demo.txt", content: `updated by ${sessionId}` }
        : { command: wantDanger ? "rm -rf /tmp/demo" : "ls -la" };

      const hookResult = askHook(toolName, toolInput);
      const decision = hookResult.decision;
      const effectiveInput = hookResult.updatedInput ?? toolInput;
      if (decision !== "allow") {
        finalText = `权限被拒绝，未执行 ${toolName}。`;
      } else {
        send({
          type: "assistant",
          session_id: sessionId,
          message: {
            id: messageId,
            role: "assistant",
            content: [
              { type: "text", text: `准备执行 ${toolName}` },
              { type: "tool_use", id: toolId, name: toolName, input: effectiveInput },
            ],
          },
        });
        await sleep(10);
        send({
          type: "user",
          session_id: sessionId,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: toolId,
                is_error: false,
                content: wantAsk
                  ? `AskUserQuestion ok ${JSON.stringify(effectiveInput.answers ?? {})}`
                  : `${toolName} ok`,
              },
            ],
          },
        });
        finalText = wantAsk
          ? `已完成：${text}（回答 ${JSON.stringify(effectiveInput.answers ?? {})}）`
          : wantWrite
            ? `已完成：${text}（已写入 demo.txt）`
            : `已完成：${text}（工具 ${toolName} 已执行）`;
      }
    }

    send({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: messageId,
        role: "assistant",
        content: [{ type: "thinking", thinking: "SECRET_THOUGHT" }],
      },
    });
    send({
      type: "assistant",
      session_id: sessionId,
      message: {
        id: messageId,
        role: "assistant",
        content: [{ type: "text", text: finalText }],
      },
    });
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: sessionId,
      result: finalText,
      usage: { input_tokens: 120 + turnId, output_tokens: 45 },
      total_cost_usd: 0.0012,
    });
  }
}
