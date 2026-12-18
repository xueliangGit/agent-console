import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readManifestVersions } from "./set-version.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appDir, "../..");
const jsFiles = [
  "ui/format.js",
  "ui/app.js",
  "scripts/prepare-host.mjs",
  "scripts/verify-resources.mjs",
  "scripts/set-version.mjs",
  "scripts/check.mjs",
  "test/format.test.mjs",
  "test/scripts.test.mjs",
];

for (const file of jsFiles) {
  const full = path.join(appDir, file);
  execFileSync(process.execPath, ["--check", full], { stdio: "inherit" });
}

const confPath = path.join(appDir, "src-tauri", "tauri.conf.json");
const conf = JSON.parse(readFileSync(confPath, "utf8"));
if (conf.identifier !== "com.agentconsole.desktop") {
  throw new Error("tauri.conf.json identifier 不符合预期");
}
const updater = conf.plugins?.updater;
if (!updater?.endpoints?.some((url) => url.includes("github.com/xueliangGit/agent-console"))) {
  throw new Error("tauri.conf.json updater endpoint 缺失或错误");
}

const requiredIcons = [
  "32x32.png",
  "128x128.png",
  "128x128@2x.png",
  "icon.icns",
  "icon.ico",
  "tray-template.png",
];
for (const icon of requiredIcons) {
  if (!existsSync(path.join(appDir, "src-tauri", "icons", icon))) {
    throw new Error(`缺少图标: ${icon}`);
  }
}

if (!existsSync(path.join(appDir, "src-tauri", "Cargo.toml"))) {
  throw new Error("缺少 src-tauri/Cargo.toml");
}

for (const name of ["claude-hook-forwarder.mjs", "claude-external-hook-forwarder.mjs"]) {
  if (!existsSync(path.join(repoRoot, "host-agent", "scripts", name))) {
    throw new Error(`缺少 host-agent/scripts/${name}`);
  }
}

const versions = readManifestVersions(appDir);
const distinct = new Set(Object.values(versions));
if (versions.tauriConfig !== conf.version || distinct.size !== 1) {
  throw new Error(
    `桌面版本号不一致: tauri.conf.json=${versions.tauriConfig}, Cargo.toml=${versions.cargo}, package.json=${versions.packageJson}`,
  );
}

const indexHtml = readFileSync(path.join(appDir, "ui", "index.html"), "utf8");
const appJs = readFileSync(path.join(appDir, "ui", "app.js"), "utf8");
const referencedIds = [...appJs.matchAll(/(?:el|setText)\("([a-z0-9-]+)"/g)].map((m) => m[1]);
const missing = [...new Set(referencedIds)].filter((id) => !indexHtml.includes(`id="${id}"`));
if (missing.length > 0) {
  throw new Error(`UI 引用了不存在的元素 id: ${missing.join(", ")}`);
}

console.log(`[desktop] 检查通过：${jsFiles.length} 个 JS 文件、Tauri 配置、图标与界面元素引用`);
