#!/usr/bin/env node
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("0.145.0 (Codex mock)\n");
  process.exit(0);
}

let resumeId = null;
let resumeMode = false;
let prompt = "";
let bypass = false;
const flagsWithValue = new Set(["-a", "-s", "-C", "--cd", "-m", "--model", "--output-schema", "--output-last-message", "--color"]);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "exec") continue;
  if (a === "resume") {
    resumeMode = true;
    continue;
  }
  if (flagsWithValue.has(a)) {
    const value = argv[++i];
    if (a === "-s" && value === "danger-full-access") bypass = true;
    continue;
  }
  if (a === "--dangerously-bypass-approvals-and-sandbox") {
    bypass = true;
    continue;
  }
  if (a.startsWith("-")) continue;
  if (resumeMode && !resumeId) {
    resumeId = a;
    continue;
  }
  prompt = a;
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const sid = resumeId || `mock-thread-${Date.now().toString(36)}`;
  send({ type: "thread.started", thread_id: sid });
  if (!process.stdin.isTTY) {
    process.stderr.write("Reading additional input from stdin...\n");
    for await (const _ of process.stdin) {
      // drain stdin until EOF like codex exec does
    }
  }

  if (prompt === "!exit 1") {
    process.stderr.write("mock codex failure\n");
    send({ type: "turn.failed", error: { message: "mock forced failure" } });
    process.exit(1);
  }
  if (prompt === "!soft-error") {
    send({ type: "error", message: "mock soft error" });
    return;
  }

  const noTool = /\bno[- ]?tool\b/i.test(prompt);
  let finalText = `已完成：${prompt}`;
  if (!noTool) {
    const toolId = `cmd_${Date.now().toString(36)}`;
    send({
      type: "item.started",
      item: { id: toolId, type: "command_execution", command: bypass ? "rm -rf /tmp/x" : "ls -la" },
    });
    await sleep(5);
    send({
      type: "item.completed",
      item: { id: toolId, type: "command_execution", aggregated_output: "Bash ok", exit_code: 0 },
    });
    finalText = `已完成：${prompt}（工具 shell 已执行）`;
  }

  const intro = `收到: ${prompt}`;
  for (let i = 0; i < intro.length; i += 8) {
    send({
      type: "item.updated",
      item: { id: "msg_1", type: "agent_message", text: intro.slice(i, i + 8), delta: intro.slice(i, i + 8) },
    });
    await sleep(2);
  }
  send({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: finalText } });
  send({ type: "turn.completed", usage: { input_tokens: 80, output_tokens: 18 } });
}

void main();
