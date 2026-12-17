#!/usr/bin/env node
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("1.16.2 (OpenCode mock)\n");
  process.exit(0);
}

let sessionId = null;
let message = "";
let dangerous = false;
const positionals = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-s" || a === "--session") sessionId = argv[++i];
  else if (a === "--model" || a === "-m") i++;
  else if (a === "--format") i++;
  else if (a === "--dangerously-skip-permissions") dangerous = true;
  else if (a === "run") continue;
  else if (!a.startsWith("-")) positionals.push(a);
}
message = positionals[positionals.length - 1] ?? "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const sid = sessionId || `mock-oc-${Date.now().toString(36)}`;
  send({ type: "session", sessionID: sid });

  if (message === "!exit 1") {
    process.stderr.write("mock opencode failure\n");
    send({ type: "error", message: "mock forced failure" });
    process.exit(1);
  }
  if (message === "!soft-error") {
    send({ type: "error", message: "mock soft error" });
    return;
  }

  const noTool = /\bno[- ]?tool\b/i.test(message);
  let finalText = `已完成：${message}`;
  if (!noTool) {
    const toolId = `tool_${Date.now().toString(36)}`;
    send({ type: "tool", id: toolId, name: "Bash", input: { command: dangerous ? "rm -rf /tmp/x" : "ls -la" } });
    await sleep(5);
    send({ type: "tool_result", id: toolId, ok: true, output: "Bash ok" });
    finalText = `已完成：${message}（工具 Bash 已执行）`;
  }

  const intro = `收到: ${message}`;
  for (let i = 0; i < intro.length; i += 8) {
    send({ type: "text.delta", delta: intro.slice(i, i + 8) });
    await sleep(2);
  }
  send({ type: "text", text: finalText });
  send({ type: "step_finish", tokens: { input_tokens: 40, output_tokens: 12 } });
}

void main();
