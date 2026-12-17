#!/usr/bin/env node
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write("0.73.0 (Gemini CLI mock)\n");
  process.exit(0);
}

let prompt = "";
let sessionId = null;
let resumeId = null;
let approvalMode = null;
let sandbox = false;
let skipTrust = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-p" || a === "--prompt") prompt = argv[++i];
  else if (a === "-o" || a === "--output-format") i++;
  else if (a === "--session-id") sessionId = argv[++i];
  else if (a === "-r" || a === "--resume") resumeId = argv[++i];
  else if (a === "--approval-mode") approvalMode = argv[++i];
  else if (a === "--sandbox") sandbox = true;
  else if (a === "--skip-trust") skipTrust = true;
}
if (!skipTrust && process.env.GEMINI_CLI_TRUST_WORKSPACE !== "true") {
  process.stderr.write(
    "Gemini CLI is not running in a trusted directory. To proceed, either use --skip-trust, set GEMINI_CLI_TRUST_WORKSPACE=true, or trust this directory in interactive mode\n",
  );
  process.exit(1);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const sid = resumeId || sessionId || `mock-gemini-${Date.now().toString(36)}`;
  send({ type: "init", session_id: sid, model: "mock-gemini", approvalMode, sandbox });

  if (prompt === "!exit 1") {
    process.stderr.write("mock gemini failure\n");
    send({ type: "error", message: "mock forced failure" });
    process.exit(1);
  }
  if (prompt === "!soft-error") {
    send({ type: "error", message: "mock soft error" });
    return;
  }

  const noTool = /\bno[- ]?tool\b/i.test(prompt);
  let finalText = `已完成：${prompt}`;
  if (!noTool) {
    const toolId = `gem_${Date.now().toString(36)}`;
    send({
      type: "tool_use",
      tool_id: toolId,
      tool_name: "run_shell_command",
      parameters: { command: "ls -la" },
    });
    await sleep(5);
    send({ type: "tool_result", tool_id: toolId, status: "success", output: "Bash ok" });
    finalText = `已完成：${prompt}（工具 run_shell_command 已执行）`;
  }

  const intro = `收到: ${prompt}`;
  for (let i = 0; i < intro.length; i += 8) {
    send({ type: "message", role: "assistant", content: intro.slice(i, i + 8), delta: true });
    await sleep(2);
  }
  send({ type: "message", role: "assistant", content: finalText, delta: false });
  send({
    type: "result",
    status: "success",
    stats: { input_tokens: 60, output_tokens: 14, total_tokens: 74 },
  });
}

void main();
