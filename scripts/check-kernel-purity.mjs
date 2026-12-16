#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernelDirs = [
  "host-agent/src/state",
  "host-agent/src/executor",
  "host-agent/src/uplink",
  "host-agent/src/storage",
];
const kernelFiles = ["host-agent/src/core.ts", "host-agent/src/main.ts", "host-agent/src/config.ts"];
const forbidden = /codex|claude|gemini/i;
const hits = [];

function scan(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) scan(full);
    else if (/\.(ts|js|mjs)$/.test(name)) check(full);
  }
}
function check(full) {
  const lines = readFileSync(full, "utf8").split("\n");
  lines.forEach((line, idx) => {
    if (forbidden.test(line)) hits.push(`${path.relative(root, full)}:${idx + 1}: ${line.trim()}`);
  });
}
for (const rel of kernelDirs) scan(path.join(root, rel));
for (const rel of kernelFiles) check(path.join(root, rel));

if (hits.length) {
  console.error("Kernel purity check failed; forbidden agent names found in kernel dirs:");
  for (const h of hits) console.error("  " + h);
  process.exit(1);
}
console.log("Kernel purity check passed: state/executor/uplink/storage/core contain no agent-specific names.");
