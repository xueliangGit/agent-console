#!/usr/bin/env node
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const body = Buffer.concat(chunks).toString("utf8") || "{}";

let payload = {};
try {
  payload = JSON.parse(body);
} catch {
  payload = { raw: body };
}

const url = process.env.HOST_AGENT_HOOK_URL;
const token = process.env.HOST_AGENT_HOOK_TOKEN || "";

function deny(eventName, reason) {
  const prefix = {
    hookEventName: eventName,
  };
  if (eventName === "PermissionRequest") {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          ...prefix,
          decision: { behavior: "deny", message: reason },
        },
      }),
    );
    return;
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        ...prefix,
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
}

if (!url) {
  process.stdout.write("{}");
  process.exit(0);
}

try {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hook-token": token,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(9 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`hook bridge status ${res.status}`);
  const data = await res.text();
  process.stdout.write(data || "{}");
} catch (err) {
  const eventName = payload.hook_event_name;
  if (eventName === "PreToolUse" || eventName === "PermissionRequest") {
    deny(eventName, `hook bridge unreachable: ${err instanceof Error ? err.message : String(err)}`);
  } else {
    process.stdout.write("{}");
  }
}
