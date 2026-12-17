import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeReleaseVersion, readManifestVersions, updateManifests } from "../scripts/set-version.mjs";
import { verifyResources } from "../scripts/verify-resources.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appDir, "../..");

function tempDir(tag) {
  return mkdtempSync(path.join(tmpdir(), `ac-desktop-${tag}-`));
}

test("normalizeReleaseVersion 解析 tag 并拒绝非法版本", () => {
  assert.equal(normalizeReleaseVersion("v0.2.0"), "0.2.0");
  assert.equal(normalizeReleaseVersion("0.2.0"), "0.2.0");
  assert.equal(normalizeReleaseVersion("v1.2.3-beta.1"), "1.2.3-beta.1");
  assert.equal(normalizeReleaseVersion(" v2.0.0 "), "2.0.0");
  assert.throws(() => normalizeReleaseVersion(""), /无效/);
  assert.throws(() => normalizeReleaseVersion("main"), /无效/);
  assert.throws(() => normalizeReleaseVersion("v1.2"), /无效/);
});

test("updateManifests 将 tag 版本同步到 tauri.conf/Cargo.toml/package.json", () => {
  const root = tempDir("version");
  mkdirSync(path.join(root, "src-tauri"), { recursive: true });
  writeFileSync(
    path.join(root, "src-tauri", "tauri.conf.json"),
    `${JSON.stringify({ productName: "Agent Console", version: "0.1.0", bundle: { active: true } }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(root, "src-tauri", "Cargo.toml"),
    [
      "[package]",
      'name = "demo"',
      'version = "0.1.0"',
      "",
      "[dependencies]",
      'serde = { version = "1" }',
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(root, "package.json"),
    `${JSON.stringify({ name: "demo", version: "0.1.0" }, null, 2)}\n`,
  );

  const result = updateManifests(root, "v0.2.0");
  assert.equal(result.version, "0.2.0");
  assert.deepEqual(readManifestVersions(root), {
    tauriConfig: "0.2.0",
    cargo: "0.2.0",
    packageJson: "0.2.0",
  });
  const cargo = readFileSync(path.join(root, "src-tauri", "Cargo.toml"), "utf8");
  assert.match(cargo, /\[package\][\s\S]*version = "0\.2\.0"/);
  assert.match(cargo, /serde = \{ version = "1" \}/);
  const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  assert.equal(conf.bundle.active, true);
  rmSync(root, { recursive: true, force: true });
});

test("verifyResources 校验必需资源并拒绝缺失 hooks 转发脚本", () => {
  const root = tempDir("resources");
  const resources = path.join(root, "resources");
  const files = [
    "host-agent/dist/main.js",
    "host-agent/package.json",
    "scripts/claude-hook-forwarder.mjs",
    "scripts/claude-external-hook-forwarder.mjs",
    "packages/core-sdk/dist/browser/core-sdk.js",
    "skins/debug-web/public/index.html",
    "skins/mobile-web/public/index.html",
    "host-agent/node_modules/node-pty/build/Release/pty.node",
  ];
  for (const rel of files) {
    const full = path.join(resources, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "// fixture\n");
  }
  const nodeBin = path.join(resources, "node", "bin", "node");
  mkdirSync(path.dirname(nodeBin), { recursive: true });
  writeFileSync(nodeBin, "#!/bin/sh\n");
  if (process.platform !== "win32") chmodSync(nodeBin, 0o755);

  assert.doesNotThrow(() => verifyResources(resources, "linux"));

  rmSync(path.join(resources, "scripts", "claude-hook-forwarder.mjs"));
  assert.throws(() => verifyResources(resources, "linux"), /claude-hook-forwarder\.mjs/);
  rmSync(root, { recursive: true, force: true });
});

test("verifyResources 支持 node-pty prebuilds 并校验 macOS spawn-helper", () => {
  const root = tempDir("prebuilds");
  const resources = path.join(root, "resources");
  const files = [
    "host-agent/dist/main.js",
    "host-agent/package.json",
    "scripts/claude-hook-forwarder.mjs",
    "scripts/claude-external-hook-forwarder.mjs",
    "packages/core-sdk/dist/browser/core-sdk.js",
    "skins/debug-web/public/index.html",
    "skins/mobile-web/public/index.html",
    "host-agent/node_modules/node-pty/prebuilds/darwin-arm64/pty.node",
    "host-agent/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
  ];
  for (const rel of files) {
    const full = path.join(resources, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "// fixture\n");
  }
  const nodeBin = path.join(resources, "node", "bin", "node");
  mkdirSync(path.dirname(nodeBin), { recursive: true });
  writeFileSync(nodeBin, "#!/bin/sh\n");
  if (process.platform !== "win32") chmodSync(nodeBin, 0o755);

  const helper = path.join(resources, "host-agent", "node_modules", "node-pty", "prebuilds", "darwin-arm64", "spawn-helper");
  if (process.platform !== "win32") chmodSync(helper, 0o755);

  assert.doesNotThrow(() => verifyResources(resources, "darwin", "arm64"));

  if (process.platform !== "win32") {
    chmodSync(helper, 0o644);
    assert.throws(() => verifyResources(resources, "darwin", "arm64"), /spawn-helper/);
  }
  rmSync(helper);
  assert.throws(() => verifyResources(resources, "darwin", "arm64"), /spawn-helper/);
  rmSync(root, { recursive: true, force: true });
});

test("桌面清单版本一致且 hooks 源脚本存在", () => {
  const versions = readManifestVersions(appDir);
  assert.equal(new Set(Object.values(versions)).size, 1);
  assert.ok(readFileSync(path.join(repoRoot, "host-agent", "scripts", "claude-hook-forwarder.mjs"), "utf8").includes("HOST_AGENT_HOOK_URL"));
  assert.ok(readFileSync(path.join(repoRoot, "host-agent", "scripts", "claude-external-hook-forwarder.mjs"), "utf8").includes("AGENT_CONSOLE_HOOK_DISCOVERY"));
});

test("release workflow 使用 tag 同步版本与内联未签名配置", () => {
  const workflow = readFileSync(path.join(repoRoot, ".github", "workflows", "release-desktop.yml"), "utf8");
  assert.match(workflow, /set-version\.mjs/);
  assert.match(workflow, /verify-resources|check:resources/);
  assert.match(workflow, /createUpdaterArtifacts/);
  assert.match(workflow, /--config/);
  assert.ok(!workflow.includes("tauri.ci.conf.json"), "不应再生成路径易错的临时 config 文件");
  const ci = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /prepare:host|prepare-host/);
  assert.match(ci, /check:resources|verify-resources/);
});
