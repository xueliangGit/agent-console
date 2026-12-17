#!/usr/bin/env node
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_NAME = "claude-external-hook-forwarder.mjs";
const CONFIG_FILE = "claude-external-hook-config.json";
const DISCOVERY_FILE = "external-hooks.json";
const HOOK_TIMEOUT_SECONDS = 300;
const PRETOOLUSE_TIMEOUT_SECONDS = 10;
const DEFAULT_WAIT_TIMEOUT_MS = 240_000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 1_500;

function parseArgs(argv) {
  const opts = {
    install: false,
    uninstall: false,
    printSettings: false,
    withPretooluse: false,
    help: false,
    settingsPath: undefined,
    discoveryPath: undefined,
    installDir: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--install") opts.install = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--print-settings") opts.printSettings = true;
    else if (arg === "--with-pretooluse") opts.withPretooluse = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--settings" || arg === "--settings-file") opts.settingsPath = argv[++i];
    else if (arg === "--discovery" || arg === "--discovery-file") opts.discoveryPath = argv[++i];
    else if (arg === "--install-dir") opts.installDir = argv[++i];
    else if (arg.startsWith("--")) throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

function resolveInstallDir(opts) {
  const raw = opts.installDir || process.env.AGENT_CONSOLE_HOOK_INSTALL_DIR;
  return raw ? path.resolve(raw) : path.join(os.homedir(), ".agent-console");
}

function resolveSettingsPath(opts) {
  if (opts.settingsPath) return path.resolve(opts.settingsPath);
  if (process.env.CLAUDE_SETTINGS_PATH) return path.resolve(process.env.CLAUDE_SETTINGS_PATH);
  if (process.env.CLAUDE_CONFIG_DIR) {
    return path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR), "settings.json");
  }
  return path.join(os.homedir(), ".claude", "settings.json");
}

function quoteArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

function hookCommand(scriptPath) {
  return `${quoteArg(process.execPath)} ${quoteArg(scriptPath)}`;
}

function isForwarderHook(hook) {
  if (!hook || typeof hook !== "object") return false;
  return typeof hook.command === "string" && hook.command.includes(SCRIPT_NAME);
}

function hasForwarderForEvent(settings, eventName) {
  const groups = settings?.hooks?.[eventName];
  if (!Array.isArray(groups)) return false;
  for (const group of groups) {
    const hooks = group?.hooks;
    if (!Array.isArray(hooks)) continue;
    if (hooks.some(isForwarderHook)) return true;
  }
  return false;
}

function readSettingsFile(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `无法解析 ${filePath}，未修改原文件: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`无法解析 ${filePath}：顶层必须是 JSON 对象，未修改原文件`);
  }
  return parsed;
}

function writeSettingsFile(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  let mode = 0o600;
  try {
    mode = statSync(filePath).mode & 0o777;
  } catch {
    // new file
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
  try {
    chmodSync(tmpPath, mode);
  } catch {
    // best effort
  }
  renameSync(tmpPath, filePath);
}

function ensureHooksObject(settings) {
  if (settings.hooks === undefined) settings.hooks = {};
  if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
    throw new Error("settings.json 的 hooks 字段不是对象，未修改原文件");
  }
  return settings.hooks;
}

function addEventHook(settings, eventName, command, timeoutSeconds) {
  const hooks = ensureHooksObject(settings);
  if (hasForwarderForEvent(settings, eventName)) return false;
  if (hooks[eventName] === undefined) hooks[eventName] = [];
  if (!Array.isArray(hooks[eventName])) {
    throw new Error(`settings.json 的 hooks.${eventName} 不是数组，未修改原文件`);
  }
  hooks[eventName].push({
    matcher: "*",
    hooks: [{ type: "command", command, timeout: timeoutSeconds }],
  });
  return true;
}

function removeEventHooks(settings) {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return 0;
  let removed = 0;
  for (const [eventName, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const nextGroups = [];
    for (const group of groups) {
      if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }
      const kept = group.hooks.filter((hook) => !isForwarderHook(hook));
      removed += group.hooks.length - kept.length;
      if (kept.length === 0) continue;
      nextGroups.push({ ...group, hooks: kept });
    }
    if (nextGroups.length === 0) delete hooks[eventName];
    else hooks[eventName] = nextGroups;
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  return removed;
}

function settingsFragment(command, withPretooluse) {
  const hooks = {
    PermissionRequest: [
      {
        matcher: "*",
        hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }],
      },
    ],
  };
  if (withPretooluse) {
    hooks.PreToolUse = [
      {
        matcher: "*",
        hooks: [{ type: "command", command, timeout: PRETOOLUSE_TIMEOUT_SECONDS }],
      },
    ];
  }
  return { hooks };
}

function installedScriptPath(opts) {
  return path.join(resolveInstallDir(opts), SCRIPT_NAME);
}

function printHelp() {
  process.stdout.write(
    [
      "Agent Console 外部终端会话 hook 转发脚本",
      "",
      "用法:",
      `  node ${SCRIPT_NAME} --install [--settings <path>] [--discovery <external-hooks.json>] [--with-pretooluse]`,
      `  node ${SCRIPT_NAME} --uninstall [--settings <path>]`,
      `  node ${SCRIPT_NAME} --print-settings [--with-pretooluse]`,
      "",
      "默认安装位置: ~/.agent-console/claude-external-hook-forwarder.mjs",
      `默认配置路径: ~/.claude/settings.json（可被 --settings / CLAUDE_SETTINGS_PATH / CLAUDE_CONFIG_DIR 覆盖）`,
      "默认仅安装 PermissionRequest；--with-pretooluse 额外注册只通知不决策的 PreToolUse。",
      "",
    ].join("\n"),
  );
}

function runInstall(opts) {
  const installDir = resolveInstallDir(opts);
  const targetScript = path.join(installDir, SCRIPT_NAME);
  const settingsPath = resolveSettingsPath(opts);

  mkdirSync(installDir, { recursive: true });
  if (path.resolve(SCRIPT_PATH) !== path.resolve(targetScript)) {
    copyFileSync(SCRIPT_PATH, targetScript);
    try {
      chmodSync(targetScript, 0o755);
    } catch {
      // best effort
    }
  }

  const explicitDiscovery = opts.discoveryPath
    ? path.resolve(opts.discoveryPath)
    : process.env.AGENT_CONSOLE_HOOK_DISCOVERY
      ? path.resolve(process.env.AGENT_CONSOLE_HOOK_DISCOVERY)
      : undefined;
  const configPath = path.join(installDir, CONFIG_FILE);
  let config = {};
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed;
    } catch {
      config = {};
    }
  }
  if (explicitDiscovery) config.discoveryPath = explicitDiscovery;
  config.script = targetScript;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  const settings = readSettingsFile(settingsPath);
  const command = hookCommand(targetScript);
  const addedPermission = addEventHook(settings, "PermissionRequest", command, HOOK_TIMEOUT_SECONDS);
  const addedPre =
    opts.withPretooluse &&
    addEventHook(settings, "PreToolUse", command, PRETOOLUSE_TIMEOUT_SECONDS);
  writeSettingsFile(settingsPath, settings);

  process.stdout.write(
    [
      `已安装脚本: ${targetScript}`,
      `已更新配置: ${settingsPath}`,
      `PermissionRequest: ${addedPermission ? "已追加" : "已存在，未重复添加"}`,
      ...(opts.withPretooluse
        ? [`PreToolUse: ${addedPre ? "已追加（仅通知）" : "已存在，未重复添加"}`]
        : []),
      "请重启正在运行的 Claude Code 终端会话使 hooks 生效。",
      "",
    ].join("\n"),
  );
}

function runUninstall(opts) {
  const settingsPath = resolveSettingsPath(opts);
  if (!existsSync(settingsPath)) {
    process.stdout.write(`未找到配置 ${settingsPath}，无需卸载 hooks。\n`);
    return;
  }
  const settings = readSettingsFile(settingsPath);
  const removed = removeEventHooks(settings);
  if (removed > 0) writeSettingsFile(settingsPath, settings);
  process.stdout.write(
    `已从 ${settingsPath} 移除 ${removed} 个外部 hook 转发项；其他 hooks 与其他配置保持不变。\n`,
  );
}

function runPrintSettings(opts) {
  const target = existsSync(installedScriptPath(opts)) ? installedScriptPath(opts) : SCRIPT_PATH;
  const fragment = settingsFragment(hookCommand(target), opts.withPretooluse);
  process.stdout.write(`${JSON.stringify(fragment, null, 2)}\n`);
}

function candidateDiscoveryPaths() {
  const out = [];
  const push = (value) => {
    if (!value) return;
    let resolved = value;
    try {
      if (existsSync(resolved) && statSync(resolved).isDirectory()) {
        resolved = path.join(resolved, DISCOVERY_FILE);
      }
    } catch {
      // keep as-is
    }
    out.push(path.resolve(resolved));
  };
  push(process.env.AGENT_CONSOLE_HOOK_DISCOVERY);
  push(process.env.AGENT_CONSOLE_EXTERNAL_HOOK_DISCOVERY);

  const scriptDir = path.dirname(SCRIPT_PATH);
  const installDirs = new Set([
    scriptDir,
    path.resolve(process.env.AGENT_CONSOLE_HOOK_INSTALL_DIR || path.join(os.homedir(), ".agent-console")),
    path.resolve(path.join(os.homedir(), ".agent-console")),
  ]);
  for (const dir of installDirs) {
    const configPath = path.join(dir, CONFIG_FILE);
    try {
      if (!existsSync(configPath)) continue;
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed.discoveryPath === "string" && parsed.discoveryPath.trim()) {
        push(parsed.discoveryPath.trim());
      }
    } catch {
      // ignore invalid local config
    }
    push(path.join(dir, DISCOVERY_FILE));
  }

  if (process.env.AGENT_CONSOLE_DATA_DIR) {
    push(path.join(path.resolve(process.env.AGENT_CONSOLE_DATA_DIR), DISCOVERY_FILE));
  }
  push(path.join(os.homedir(), ".agent-console", DISCOVERY_FILE));

  const home = os.homedir();
  if (process.platform === "darwin") {
    push(path.join(home, "Library", "Application Support", "agent-console", "host-data", DISCOVERY_FILE));
  } else if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    push(path.join(appData, "agent-console", "host-data", DISCOVERY_FILE));
  } else {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
    push(path.join(configHome, "agent-console", "host-data", DISCOVERY_FILE));
  }

  push(path.resolve(scriptDir, "..", "..", ".host-data", DISCOVERY_FILE));
  push(path.resolve(process.cwd(), ".host-data", DISCOVERY_FILE));
  return [...new Set(out)];
}

function isLoopbackUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:") return false;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function loadDiscoveryEndpoint() {
  for (const discoveryPath of candidateDiscoveryPaths()) {
    try {
      if (!existsSync(discoveryPath)) continue;
      const parsed = JSON.parse(readFileSync(discoveryPath, "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      if (typeof parsed.url !== "string" || !isLoopbackUrl(parsed.url)) continue;
      let tokenPath = null;
      if (typeof parsed.tokenPath === "string" && parsed.tokenPath.trim()) {
        tokenPath = path.isAbsolute(parsed.tokenPath)
          ? parsed.tokenPath
          : path.resolve(path.dirname(discoveryPath), parsed.tokenPath);
      } else if (typeof parsed.tokenFile === "string" && parsed.tokenFile.trim()) {
        tokenPath = path.resolve(path.dirname(discoveryPath), parsed.tokenFile);
      }
      if (!tokenPath || !existsSync(tokenPath)) continue;
      const token = readFileSync(tokenPath, "utf8").trim();
      if (!token) continue;
      return { url: parsed.url, token };
    } catch {
      // try next candidate
    }
  }
  return null;
}

function envTimeout(name, fallback) {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const value = Number(raw.trim());
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function asUpdatedInput(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function allowPermission(updatedInput) {
  const input = asUpdatedInput(updatedInput);
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow", ...(input ? { updatedInput: input } : {}) },
    },
  };
}

function normalizePermissionDecision(data) {
  const hso = data?.hookSpecificOutput;
  if (hso && typeof hso === "object" && !Array.isArray(hso)) {
    const decision = hso.decision;
    if (decision && typeof decision === "object" && !Array.isArray(decision)) {
      if (decision.behavior === "allow") {
        return allowPermission(decision.updatedInput ?? hso.updatedInput);
      }
      if (decision.behavior === "deny") {
        return {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: {
              behavior: "deny",
              message:
                typeof decision.message === "string" && decision.message.trim()
                  ? decision.message
                  : "rejected on host",
            },
          },
        };
      }
    }
  }
  const simple = data?.decision;
  if (simple === "allow" || simple?.behavior === "allow") {
    return allowPermission(simple?.updatedInput ?? data?.updatedInput);
  }
  if (simple === "deny" || simple?.behavior === "deny") {
    const message =
      (typeof simple?.message === "string" && simple.message.trim() && simple.message) ||
      (typeof data?.reason === "string" && data.reason.trim() && data.reason) ||
      "rejected on host";
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message },
      },
    };
  }
  if (data?.hookSpecificOutput?.permissionDecision === "allow") {
    return allowPermission(data?.hookSpecificOutput?.updatedInput);
  }
  if (data?.hookSpecificOutput?.permissionDecision === "deny") {
    const message =
      (typeof data?.hookSpecificOutput?.permissionDecisionReason === "string" &&
        data.hookSpecificOutput.permissionDecisionReason.trim() &&
        data.hookSpecificOutput.permissionDecisionReason) ||
      "rejected on host";
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message },
      },
    };
  }
  return null;
}

async function forwardHook(payload) {
  const eventName =
    typeof payload.hook_event_name === "string"
      ? payload.hook_event_name
      : typeof payload.hookEventName === "string"
        ? payload.hookEventName
        : "";
  if (eventName !== "PermissionRequest" && eventName !== "PreToolUse") return;
  const endpoint = loadDiscoveryEndpoint();
  if (!endpoint) return;
  const headers = {
    "content-type": "application/json",
    "x-agent-console-hook-token": endpoint.token,
  };
  const body = JSON.stringify(payload);

  if (eventName === "PreToolUse") {
    const timeoutMs = envTimeout("AGENT_CONSOLE_HOOK_NOTIFY_TIMEOUT_MS", DEFAULT_NOTIFY_TIMEOUT_MS);
    try {
      const res = await fetch(endpoint.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.arrayBuffer().catch(() => {});
    } catch {
      // PreToolUse 仅通知，失败时不输出决定
    }
    return;
  }

  const waitTimeoutMs = envTimeout("AGENT_CONSOLE_HOOK_WAIT_TIMEOUT_MS", DEFAULT_WAIT_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(endpoint.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(waitTimeoutMs),
    });
  } catch {
    return;
  }
  if (res.status !== 200) return;
  let text = "";
  try {
    text = await res.text();
  } catch {
    return;
  }
  if (!text.trim()) return;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return;
  }
  const output = normalizePermissionDecision(data);
  if (!output) return;
  process.stdout.write(JSON.stringify(output));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.install && opts.uninstall) {
    process.stderr.write("不能同时使用 --install 与 --uninstall\n");
    process.exitCode = 1;
    return;
  }
  try {
    if (opts.install) {
      runInstall(opts);
      return;
    }
    if (opts.uninstall) {
      runUninstall(opts);
      return;
    }
    if (opts.printSettings) {
      runPrintSettings(opts);
      return;
    }
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
    }
  } catch {
    process.exitCode = 0;
    return;
  }
  try {
    await forwardHook(payload);
  } catch {
    // fail-to-terminal: never output a decision on error
  }
  process.exitCode = 0;
}

await main();
