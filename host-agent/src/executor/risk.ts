import type { Risk } from "@agent-console/protocol";

const HIGH_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)/,
  /\brm\s+(?:--?[a-zA-Z-]+\s+)*--?[a-zA-Z-]*r[a-zA-Z-]*\s+(?:--?[a-zA-Z-]+\s+)*--?[a-zA-Z-]*f[a-zA-Z-]*\b/,
  /\brm\s+(?:--?[a-zA-Z-]+\s+)*--?[a-zA-Z-]*f[a-zA-Z-]*\s+(?:--?[a-zA-Z-]+\s+)*--?[a-zA-Z-]*r[a-zA-Z-]*\b/,
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+(\/|~|\$HOME)/,
  /\bsudo\b/,
  /\b(chmod|chown)\b/,
  /\bdd\s+if=/,
  /\bmkfs(\.|\s)/,
  /(?:^|[\s"'/])(\.ssh|\.aws|\.env\b|credentials|secrets?)(?:\b|\/)/i,
  /\b(curl|wget)\b.*(token|apikey|api_key|password|secret|authorization)/i,
  />\s*\/etc\//,
  /\bgit\s+push\b.*(--force|-f)\b/,
  /\b(npm|pnpm|yarn)\s+publish\b/,
  /\bshutdown\b|\breboot\b|\bkill\s+-9\b/,
];

const MEDIUM_PATTERNS: RegExp[] = [
  /\b(rm|mv|cp|mkdir|rmdir|touch|tee|truncate)\b/,
  /\b(git\s+(commit|push|checkout|reset|merge|rebase|tag))\b/,
  /\b(npm|pnpm|yarn|pip|pip3|apt|apt-get|brew|go|cargo|gem)\s+(install|add|uninstall|remove|upgrade|update)\b/,
  /\b(>|>>)\s*\S/,
  /\b(nc|netcat|ssh|scp|rsync)\b/,
];

const LOW_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "TodoWrite", "WebSearch", "WebFetch"]);

export function assessRisk(tool: string, command: string): Risk {
  const haystack = command.trim();
  for (const re of HIGH_PATTERNS) if (re.test(haystack)) return "high";
  for (const re of MEDIUM_PATTERNS) if (re.test(haystack)) return "medium";
  if (LOW_TOOLS.has(tool)) return "low";
  if (tool === "Bash" && /^\s*(ls|pwd|cat|echo|head|tail|grep|rg|find|git\s+(status|log|diff|branch)|node\s+-v|npm\s+test|pnpm\s+test)\b/.test(haystack)) {
    return "low";
  }
  if (tool === "Write" || tool === "Edit" || tool === "NotebookEdit") return "medium";
  if (haystack.length === 0) return "medium";
  return "medium";
}
