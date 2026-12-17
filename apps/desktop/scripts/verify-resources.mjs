import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultResourcesDir = path.join(appDir, "src-tauri", "resources");

export function verifyResources(
  resourcesDir = defaultResourcesDir,
  targetPlatform = process.platform,
  targetArch = process.arch,
) {
  const errors = [];
  const requireFile = (rel, executable = false) => {
    const full = path.join(resourcesDir, rel);
    if (!existsSync(full) || !statSync(full).isFile()) {
      errors.push(`缺少资源文件: ${rel}`);
      return;
    }
    if (executable && process.platform !== "win32") {
      try {
        accessSync(full, constants.X_OK);
      } catch {
        errors.push(`资源文件不可执行: ${rel}`);
      }
    }
  };

  requireFile(targetPlatform === "win32" ? "node/node.exe" : "node/bin/node", true);
  requireFile("host-agent/dist/main.js");
  requireFile("host-agent/package.json");
  requireFile("scripts/claude-hook-forwarder.mjs");
  requireFile("scripts/claude-external-hook-forwarder.mjs");
  requireFile("packages/core-sdk/dist/browser/core-sdk.js");
  requireFile("skins/debug-web/public/index.html");
  requireFile("skins/mobile-web/public/index.html");

  const ptyRoot = path.join(resourcesDir, "host-agent", "node_modules", "node-pty");
  const ptyNativeDirs = [
    path.join(ptyRoot, "build", "Release"),
    path.join(ptyRoot, "prebuilds", `${targetPlatform}-${targetArch}`),
  ];
  const hasPtyNative = ptyNativeDirs.some(
    (dir) => existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(".node")),
  );
  if (!hasPtyNative) {
    errors.push(
      `缺少 node-pty 原生模块: host-agent/node_modules/node-pty/build/Release/*.node 或 prebuilds/${targetPlatform}-${targetArch}/*.node`,
    );
  }
  if (targetPlatform === "darwin") {
    const helperPaths = ptyNativeDirs.map((dir) => path.join(dir, "spawn-helper"));
    const helperPath = helperPaths.find((file) => existsSync(file));
    if (!helperPath) {
      errors.push(`缺少 node-pty spawn-helper: prebuilds/darwin-${targetArch}/spawn-helper`);
    } else if (process.platform !== "win32") {
      try {
        accessSync(helperPath, constants.X_OK);
      } catch {
        errors.push("资源文件不可执行: node-pty spawn-helper");
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`[verify-resources] 桌面资源校验失败:\n  - ${errors.join("\n  - ")}`);
  }

  return {
    resourcesDir,
    targetPlatform,
    checked: [
      "node runtime",
      "host-agent",
      "scripts/claude-hook-forwarder.mjs",
      "scripts/claude-external-hook-forwarder.mjs",
      "node-pty native addon",
      "core-sdk browser bundle",
      "debug-web & mobile-web skins",
    ],
  };
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const targetPlatform = process.env.AGENT_CONSOLE_TARGET_PLATFORM || process.platform;
  const targetArch = process.env.AGENT_CONSOLE_TARGET_ARCH || process.arch;
  const result = verifyResources(defaultResourcesDir, targetPlatform, targetArch);
  console.log(
    `[verify-resources] 资源校验通过 (${result.targetPlatform}): ${result.checked.join(", ")}`,
  );
}
