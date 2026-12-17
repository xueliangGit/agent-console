#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("0.2.1-rc.2 (DeepSeek Harness mock)\n");
  process.exit(0);
}

let sessionId = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--session-id") sessionId = argv[++i];
}
const stateFile = path.join(process.cwd(), ".mock-dsh-session");
if (sessionId) {
  let existing = null;
  try {
    existing = existsSync(stateFile) ? readFileSync(stateFile, "utf8").trim() : null;
  } catch {
    existing = null;
  }
  if (!existing || existing !== sessionId) {
    process.stderr.write(`dsh: session "${sessionId}" does not exist; omit --session-id to start a new Session\n`);
    process.exit(1);
  }
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  let sid = sessionId;
  if (!sid) {
    sid = `dsh-${Date.now().toString(36)}`;
    writeFileSync(stateFile, sid);
  }

  send({ type: "session", session_id: sid });

  if (text === "!exit 1") {
    process.stderr.write("mock dsh failure\n");
    send({ type: "error", message: "mock forced failure" });
    process.exit(1);
  }
  if (text === "!soft-error") {
    send({ type: "result", error: "mock soft error" });
    return;
  }

  const noTool = /\bno[- ]?tool\b/i.test(text);
  let finalText = `已完成：${text}`;

  if (!noTool) {
    const toolId = `call_${Date.now().toString(36)}`;
    send({ type: "tool_use", id: toolId, name: "Bash", input: { command: "ls -la" } });
    await sleep(5);
    send({ type: "tool_result", tool_call_id: toolId, ok: true, content: "Bash ok" });
    finalText = `已完成：${text}（工具 Bash 已执行）`;
  }

  const intro = `收到: ${text}`;
  for (let i = 0; i < intro.length; i += 8) {
    send({ type: "message.delta", delta: intro.slice(i, i + 8) });
    await sleep(3);
  }
  send({ type: "result", result: finalText, usage: { input_tokens: 30, output_tokens: 8 } });
}

void main();
