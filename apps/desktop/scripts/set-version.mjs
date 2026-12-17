import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function normalizeReleaseVersion(input) {
  const raw = String(input ?? "").trim();
  const version = raw.startsWith("v") ? raw.slice(1) : raw;
  if (!SEMVER.test(version)) {
    throw new Error(`无效的发布标签/版本号: ${raw}（需形如 v0.2.0 或 0.2.0）`);
  }
  return version;
}

function replaceCargoPackageVersion(content, version) {
  let inPackage = false;
  let replaced = false;
  const lines = content.split("\n").map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inPackage = trimmed === "[package]";
      return line;
    }
    if (inPackage && !replaced && /^version\s*=/.test(trimmed)) {
      replaced = true;
      return `version = "${version}"`;
    }
    return line;
  });
  if (!replaced) throw new Error("Cargo.toml 的 [package] 段缺少 version 字段");
  return lines.join("\n");
}

export function readManifestVersions(rootDir = appDir) {
  const tauriConfPath = path.join(rootDir, "src-tauri", "tauri.conf.json");
  const cargoPath = path.join(rootDir, "src-tauri", "Cargo.toml");
  const packagePath = path.join(rootDir, "package.json");
  const tauriConf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  const cargo = readFileSync(cargoPath, "utf8");
  let inPackage = false;
  let cargoVersion = null;
  for (const line of cargo.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inPackage = trimmed === "[package]";
      continue;
    }
    if (inPackage) {
      const match = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (match) {
        cargoVersion = match[1];
        break;
      }
    }
  }
  return {
    tauriConfig: tauriConf.version,
    cargo: cargoVersion,
    packageJson: pkg.version,
  };
}

export function updateManifests(rootDir, tagOrVersion) {
  const version = normalizeReleaseVersion(tagOrVersion);
  const tauriConfPath = path.join(rootDir, "src-tauri", "tauri.conf.json");
  const cargoPath = path.join(rootDir, "src-tauri", "Cargo.toml");
  const packagePath = path.join(rootDir, "package.json");

  const tauriConf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
  tauriConf.version = version;
  writeFileSync(tauriConfPath, `${JSON.stringify(tauriConf, null, 2)}\n`);

  writeFileSync(cargoPath, replaceCargoPackageVersion(readFileSync(cargoPath, "utf8"), version));

  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  pkg.version = version;
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);

  const versions = readManifestVersions(rootDir);
  for (const [name, value] of Object.entries(versions)) {
    if (value !== version) {
      throw new Error(`版本同步失败: ${name}=${value}，预期 ${version}`);
    }
  }
  return { version, files: [tauriConfPath, cargoPath, packagePath] };
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const input = process.argv[2];
  if (!input) {
    console.error("用法: node scripts/set-version.mjs <vX.Y.Z|X.Y.Z>");
    process.exit(1);
  }
  const result = updateManifests(appDir, input);
  console.log(
    `[set-version] 已同步桌面版本为 ${result.version}: ${result.files.map((f) => path.relative(appDir, f)).join(", ")}`,
  );
}
