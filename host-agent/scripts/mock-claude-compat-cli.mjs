#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import readline from "node:readline";

const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  const version = process.env.MOCK_VERSION || "2.191.3";
  const name = process.env.MOCK_CLI_NAME || "Claude Compat mock";
  process.stdout.write(`${version} (${name})\n`);
  process.exit(0);
}

let settingsPath = null;
let resumeId = null;
let model = process.env.MOCK_MODEL || "mock-model";
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--settings") settingsPath = argv[++i];
  else if (a === "--resume") resumeId = argv[++i];
  else if (a === "--model") model = argv[++i];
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

function askHook(hookCommand, sessionId, toolName, toolInput) {
  if (!hookCommand) return "allow";
  if (!process.env.HOST_AGENT_HOOK_URL) return "allow";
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
  if (res.error || res.status !== 0) return "deny";
  try {
    const parsed = JSON.parse(res.stdout || "{}");
    const decision = parsed?.hookSpecificOutput?.permissionDecision;
    return decision === "allow" || decision === "deny" ? decision : "deny";
  } catch {
    return "deny";
  }
}

const hookCommand = readHookCommand();
const sessionId = resumeId || `mock-${process.env.MOCK_CLI_PREFIX || "compat"}-${Date.now().toString(36)}`;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let aborted = false;
let turn = 0;

send({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  model,
  tools: ["Bash", "Write", "Read"],
  cwd: process.cwd(),
});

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

async function handleTurn(text) {
  turn += 1;
  aborted = false;
  const turnId = turn;
  const messageId = `msg_${sessionId}_${turnId}`;

  if (text === "!exit 1") {
    process.stderr.write("mock forced failure\n");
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

  const intro = `收到: ${text}`;
  const chunks = [];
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
  const toolId = `toolu_${sessionId}_${turnId}`;
  let finalText = `已完成：${text}`;

  if (!noTool) {
    const toolName = wantWrite ? "Write" : "Bash";
    const toolInput = wantWrite
      ? { file_path: "demo.txt", content: `updated by ${sessionId}` }
      : { command: wantDanger ? "rm -rf /tmp/demo" : "ls -la" };

    const decision = askHook(hookCommand, sessionId, toolName, toolInput);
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
            { type: "tool_use", id: toolId, name: toolName, input: toolInput },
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
            { type: "tool_result", tool_use_id: toolId, is_error: false, content: `${toolName} ok` },
          ],
        },
      });
      finalText = wantWrite ? `已完成：${text}（已写入 demo.txt）` : `已完成：${text}（工具 ${toolName} 已执行）`;
    }
  }

  send({
    type: "assistant",
    session_id: sessionId,
    message: { id: messageId, role: "assistant", content: [{ type: "text", text: finalText }] },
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
