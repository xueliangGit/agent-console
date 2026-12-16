import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(root, "dist", "browser", "core-sdk.js");
await mkdir(path.dirname(outfile), { recursive: true });
await build({
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile,
  bundle: true,
  format: "iife",
  globalName: "CoreSDK",
  platform: "browser",
  target: ["es2020", "safari15"],
  sourcemap: true,
  legalComments: "none",
  logLevel: "warning",
});
console.log(`core-sdk browser bundle: ${path.relative(root, outfile)}`);
