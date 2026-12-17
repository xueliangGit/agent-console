import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyResources } from "./verify-resources.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(appDir, "../..");
const hostDist = path.join(repoRoot, "host-agent", "dist", "main.js");
const resourcesDir = path.join(appDir, "src-tauri", "resources");
const cacheDir = path.join(appDir, ".cache");

const NODE_VERSION = process.env.AGENT_CONSOLE_NODE_VERSION || "22.22.0";
const targetPlatform = process.env.AGENT_CONSOLE_TARGET_PLATFORM || process.platform;
const targetArch = process.env.AGENT_CONSOLE_TARGET_ARCH || process.arch;

const KNOWN_NODE_SHA256 = {
  "v22.22.0-darwin-arm64.tar.gz": "5ed4db0fcf1eaf84d91ad12462631d73bf4576c1377e192d222e48026a902640",
  "v22.22.0-darwin-x64.tar.gz": "5ea50c9d6dea3dfa3abb66b2656f7a4e1c8cef23432b558d45fb538c7b5dedce",
  "v22.22.0-linux-arm64.tar.gz": "25ba95dfb96871fa2ef977f11f95ea90818c8fa15c0f2110771db08d4ba423be",
  "v22.22.0-linux-x64.tar.gz": "c33c39ed9c80deddde77c960d00119918b9e352426fd604ba41638d6526a4744",
  "v22.22.0-win-x64.zip": "c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a",
};

if (!existsSync(hostDist)) {
  console.error("未找到 host-agent/dist/main.js，请先在仓库根目录执行 pnpm build");
  process.exit(1);
}

function copyStatic(relativeFrom, relativeTo) {
  const from = path.join(repoRoot, relativeFrom);
  const to = path.join(resourcesDir, relativeTo);
  if (!existsSync(from)) throw new Error(`缺少资源目录: ${from}`);
  cpSync(from, to, { recursive: true });
}

console.log("[prepare-host] 清理运行资源目录");
rmSync(resourcesDir, { recursive: true, force: true });
mkdirSync(path.join(resourcesDir, "host-agent", "dist"), { recursive: true });

console.log("[prepare-host] 打包 Host Agent 运行时");
await build({
  entryPoints: [hostDist],
  outfile: path.join(resourcesDir, "host-agent", "dist", "main.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["node-pty"],
  banner: {
    js: 'import { createRequire as __acCreateRequire } from "node:module"; const require = __acCreateRequire(import.meta.url);',
  },
  sourcemap: false,
  logLevel: "warning",
});

writeFileSync(
  path.join(resourcesDir, "host-agent", "package.json"),
  `${JSON.stringify({ name: "agent-console-host-runtime", private: true, type: "module" }, null, 2)}\n`,
);

console.log("[prepare-host] 复制 Claude hooks 转发脚本");
const hookForwarderSource = path.join(repoRoot, "host-agent", "scripts", "claude-hook-forwarder.mjs");
if (!existsSync(hookForwarderSource)) throw new Error(`缺少 Claude hooks 转发脚本: ${hookForwarderSource}`);
const scriptsDir = path.join(resourcesDir, "scripts");
mkdirSync(scriptsDir, { recursive: true });
cpSync(hookForwarderSource, path.join(scriptsDir, "claude-hook-forwarder.mjs"));

copyStatic("skins/debug-web/public", "skins/debug-web/public");
copyStatic("skins/mobile-web/public", "skins/mobile-web/public");

const sdkBundle = path.join(repoRoot, "packages", "core-sdk", "dist", "browser", "core-sdk.js");
if (!existsSync(sdkBundle)) throw new Error(`缺少 core-sdk 浏览器包: ${sdkBundle}`);
const sdkOut = path.join(resourcesDir, "packages", "core-sdk", "dist", "browser", "core-sdk.js");
mkdirSync(path.dirname(sdkOut), { recursive: true });
cpSync(sdkBundle, sdkOut);

console.log("[prepare-host] 复制 node-pty 原生模块");
const nodePtySource = path.join(repoRoot, "host-agent", "node_modules", "node-pty");
if (!existsSync(nodePtySource)) throw new Error(`缺少 node-pty: ${nodePtySource}`);
const realNodePty = realpathSync(nodePtySource);
const hostRuntimeDir = path.join(resourcesDir, "host-agent");
const nodePtyDest = path.join(hostRuntimeDir, "node_modules", "node-pty");
mkdirSync(path.join(hostRuntimeDir, "node_modules"), { recursive: true });
cpSync(realNodePty, nodePtyDest, { recursive: true, dereference: true });
const addonApiSource = path.join(path.dirname(realNodePty), "node-addon-api");
if (existsSync(addonApiSource)) {
  const addonApiDest = path.join(nodePtyDest, "node_modules", "node-addon-api");
  mkdirSync(path.dirname(addonApiDest), { recursive: true });
  cpSync(realpathSync(addonApiSource), addonApiDest, { recursive: true, dereference: true });
}
const nativeDirs = [
  path.join(nodePtyDest, "build", "Release"),
  path.join(nodePtyDest, "prebuilds", `${targetPlatform}-${targetArch}`),
];
const nativeDir = nativeDirs.find(
  (dir) => existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(".node")),
);
if (!nativeDir) {
  console.error(
    `[prepare-host] 未找到 node-pty 原生构建产物 (${nativeDirs.join(" 或 ")})，请先在当前平台执行 pnpm install 或手动重建 node-pty`,
  );
  process.exit(1);
}
for (const helper of nativeDirs.map((dir) => path.join(dir, "spawn-helper"))) {
  if (existsSync(helper)) chmodSync(helper, 0o755);
}
console.log(`[prepare-host] node-pty 原生模块: ${path.relative(nodePtyDest, nativeDir)}`);

function nodeArchiveInfo(platform, arch) {
  const archivePlatform = platform === "win32" ? "win" : platform;
  const base = `node-v${NODE_VERSION}-${archivePlatform}-${arch}`;
  if (platform === "win32") {
    return {
      file: `${base}.zip`,
      binaryInArchive: `${base}/node.exe`,
    };
  }
  return {
    file: `${base}.tar.gz`,
    binaryInArchive: `${base}/bin/node`,
  };
}

async function downloadFile(url, dest) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.part`;
      await new Promise((resolve, reject) => {
        const stream = createWriteStream(tmp);
        const reader = res.body.getReader();
        const pump = async () => {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!stream.write(value)) {
                await new Promise((r) => stream.once("drain", r));
              }
            }
            stream.end();
          } catch (err) {
            reject(err);
          }
        };
        stream.on("finish", resolve);
        stream.on("error", reject);
        pump();
      });
      const size = statSync(tmp).size;
      if (size < 10 * 1024 * 1024) throw new Error(`下载文件过小: ${size} bytes`);
      rmSync(dest, { force: true });
      cpSync(tmp, dest);
      rmSync(tmp, { force: true });
      return;
    } catch (err) {
      lastError = err;
      console.warn(`[prepare-host] 下载 Node 失败 (${attempt}/3): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`下载 Node 运行时失败 ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

function sha256File(file) {
  const hash = createHash("sha256");
  hash.update(readFileSync(file));
  return hash.digest("hex");
}

async function resolveExpectedNodeSha256(archiveFile) {
  const override = process.env.AGENT_CONSOLE_NODE_SHA256;
  if (override) {
    const normalized = override.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalized)) {
      throw new Error(`AGENT_CONSOLE_NODE_SHA256 不是有效的 SHA256: ${override}`);
    }
    return normalized;
  }
  const known = KNOWN_NODE_SHA256[archiveFile];
  if (known) return known;
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`;
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`获取 Node 校验文件失败 HTTP ${res.status}: ${url}`);
  const text = await res.text();
  for (const line of text.split("\n")) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name === archiveFile && /^[0-9a-f]{64}$/i.test(hash || "")) return hash.toLowerCase();
  }
  throw new Error(`未在 ${url} 中找到 ${archiveFile} 的 SHA256`);
}

async function ensureVerifiedArchive(archive, url, archiveFile, expectedSha256) {
  if (existsSync(archive)) {
    const actual = sha256File(archive);
    if (actual !== expectedSha256) {
      console.warn(`[prepare-host] 缓存 Node 归档 SHA256 不匹配，将重新下载: ${archiveFile}`);
      rmSync(archive, { force: true });
    }
  }
  if (!existsSync(archive)) {
    console.log(`[prepare-host] 下载 Node ${NODE_VERSION} (${targetPlatform}-${targetArch})`);
    await downloadFile(url, archive);
  }
  const actual = sha256File(archive);
  if (actual !== expectedSha256) {
    rmSync(archive, { force: true });
    throw new Error(
      `[prepare-host] Node 运行时 SHA256 校验失败: 预期 ${expectedSha256}，实际 ${actual} (${archiveFile})`,
    );
  }
  console.log(`[prepare-host] Node 运行时 SHA256 校验通过: ${archiveFile}`);
}

async function provisionNodeRuntime() {
  const destDir = path.join(resourcesDir, "node");
  const destBinary = targetPlatform === "win32"
    ? path.join(destDir, "node.exe")
    : path.join(destDir, "bin", "node");
  mkdirSync(path.dirname(destBinary), { recursive: true });

  const overrideBin = process.env.AGENT_CONSOLE_NODE_BIN;
  if (overrideBin) {
    if (!existsSync(overrideBin)) throw new Error(`AGENT_CONSOLE_NODE_BIN 不存在: ${overrideBin}`);
    cpSync(overrideBin, destBinary);
    if (targetPlatform !== "win32") chmodSync(destBinary, 0o755);
    console.log(`[prepare-host] 使用指定 Node 运行时: ${overrideBin}`);
    return;
  }

  const info = nodeArchiveInfo(targetPlatform, targetArch);
  const extractDir = path.join(cacheDir, `node-v${NODE_VERSION}-${targetPlatform}-${targetArch}`);
  const cachedBinary = path.join(extractDir, info.binaryInArchive);
  const archive = path.join(cacheDir, info.file);
  const expectedSha256 = await resolveExpectedNodeSha256(info.file);
  if (!existsSync(cachedBinary)) {
    const url = `https://nodejs.org/dist/v${NODE_VERSION}/${info.file}`;
    await ensureVerifiedArchive(archive, url, info.file, expectedSha256);
    mkdirSync(extractDir, { recursive: true });
    if (targetPlatform === "win32" && process.platform === "win32") {
      execFileSync(
        "powershell",
        ["-NoProfile", "-Command", `Expand-Archive -Force -Path '${archive}' -DestinationPath '${extractDir}'`],
        { stdio: "inherit" },
      );
    } else {
      execFileSync("tar", ["-xf", archive, "-C", extractDir], { stdio: "inherit" });
    }
  } else if (existsSync(archive)) {
    const actual = sha256File(archive);
    if (actual !== expectedSha256) {
      throw new Error(
        `[prepare-host] 缓存 Node 归档 SHA256 校验失败: 预期 ${expectedSha256}，实际 ${actual} (${info.file})`,
      );
    }
  }
  if (!existsSync(cachedBinary)) {
    throw new Error(`解压 Node 运行时后未找到 ${cachedBinary}`);
  }
  cpSync(cachedBinary, destBinary);
  if (targetPlatform !== "win32") chmodSync(destBinary, 0o755);
  const size = statSync(destBinary).size;
  console.log(`[prepare-host] 内置 Node ${NODE_VERSION} (${targetPlatform}-${targetArch}) ${(size / 1024 / 1024).toFixed(1)}MB`);
}

await provisionNodeRuntime();
verifyResources(resourcesDir, targetPlatform, targetArch);
console.log(`[prepare-host] 完成: ${resourcesDir}`);
console.log("[prepare-host] 资源清单:");
for (const entry of readdirSync(resourcesDir)) {
  console.log(`  - ${entry}`);
}
