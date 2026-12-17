import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { Transform } from "node:stream";

const require = createRequire(import.meta.url);

function zstdModule(): Record<string, any> | null {
  try {
    const zlib = require("node:zlib") as Record<string, any>;
    if (zlib && (zlib.createZstdDecompress || zlib.zstdDecompressSync)) return zlib;
  } catch {
    // ignore
  }
  return null;
}

export async function readZstdHeadText(
  file: string,
  maxOutputBytes = 512 * 1024,
): Promise<{ text: string; truncated: boolean }> {
  const zlib = zstdModule();
  if (zlib?.createZstdDecompress) {
    try {
      return await new Promise((resolve, reject) => {
        const rs = createReadStream(file);
        const dec = zlib.createZstdDecompress() as Transform;
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        let truncated = false;
        const settle = (err?: Error) => {
          if (settled) return;
          settled = true;
          try {
            rs.destroy();
          } catch {
            // ignore
          }
          try {
            dec.destroy();
          } catch {
            // ignore
          }
          if (err) reject(err);
          else resolve({ text: Buffer.concat(chunks).toString("utf8"), truncated });
        };
        rs.on("error", (err) => settle(err));
        dec.on("error", (err) => settle(err));
        dec.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(buf);
          total += buf.length;
          if (total >= maxOutputBytes) {
            truncated = true;
            settle();
          }
        });
        dec.on("end", () => settle());
        rs.pipe(dec);
      });
    } catch {
      // fall through
    }
  }
  if (zlib?.zstdDecompressSync) {
    const raw = await readFile(file);
    const out = zlib.zstdDecompressSync(raw) as Buffer;
    const truncated = out.length > maxOutputBytes;
    return { text: out.subarray(0, maxOutputBytes).toString("utf8"), truncated };
  }
  return new Promise((resolve, reject) => {
    const child = spawn("zstd", ["-dc", "--no-progress", file], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    let settled = false;
    let stderr = "";
    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve({ text: Buffer.concat(chunks).toString("utf8"), truncated });
    };
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= maxOutputBytes) {
        truncated = true;
        child.kill("SIGTERM");
        settle();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => settle(err));
    child.on("close", (code) => {
      if (!settled) {
        if (code === 0) settle();
        else settle(new Error(`zstd 解压失败 (code=${code}): ${stderr.trim()}`));
      }
    });
  });
}
