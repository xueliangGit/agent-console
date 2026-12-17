import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function zstdModule(): Record<string, any> | null {
  try {
    const zlib = require("node:zlib") as Record<string, any>;
    if (zlib && zlib.zstdDecompressSync) return zlib;
  } catch {
    // ignore
  }
  return null;
}

function parseFrameEnd(raw: Buffer, start: number): number | undefined {
  let pos = start + 4;
  if (pos >= raw.length) return undefined;
  const descriptor = raw[pos];
  pos += 1;
  const fcsFlag = (descriptor >> 6) & 0x03;
  const singleSegment = (descriptor & 0x20) !== 0;
  const checksum = (descriptor & 0x04) !== 0;
  const dictIdFlag = descriptor & 0x03;
  if (!singleSegment) pos += 1;
  pos += [0, 1, 2, 4][dictIdFlag];
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
  if (pos > raw.length) return undefined;
  while (pos + 3 <= raw.length) {
    const header = raw[pos] | (raw[pos + 1] << 8) | (raw[pos + 2] << 16);
    pos += 3;
    const lastBlock = (header & 1) !== 0;
    const blockType = (header >>> 1) & 0x03;
    const blockSize = header >>> 3;
    if (blockType === 3) return undefined;
    pos += blockType === 1 ? 1 : blockSize;
    if (pos > raw.length) return undefined;
    if (lastBlock) {
      if (checksum) pos += 4;
      return pos <= raw.length ? pos : undefined;
    }
  }
  return undefined;
}

function zstdFrameRanges(raw: Buffer): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let start = raw.indexOf(ZSTD_FRAME_MAGIC, 0);
  while (start >= 0 && start + 4 <= raw.length) {
    const end = parseFrameEnd(raw, start);
    if (end === undefined) break;
    ranges.push({ start, end });
    start = raw.indexOf(ZSTD_FRAME_MAGIC, end);
  }
  return ranges;
}

export function decodeZstdFramesSync(
  zlib: { zstdDecompressSync: (input: Buffer) => Buffer },
  raw: Buffer,
  maxOutputBytes = 512 * 1024,
): { text: string; truncated: boolean } {
  const ranges = zstdFrameRanges(raw);
  if (ranges.length === 0) throw new Error("zstd 数据缺少可解码 frame");
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  for (const range of ranges) {
    const decoded = zlib.zstdDecompressSync(raw.subarray(range.start, range.end));
    chunks.push(decoded);
    total += decoded.length;
    if (total >= maxOutputBytes) {
      truncated = true;
      break;
    }
  }
  let output = Buffer.concat(chunks);
  if (output.length > maxOutputBytes) {
    output = output.subarray(0, maxOutputBytes);
    truncated = true;
  }
  return { text: output.toString("utf8"), truncated };
}

function readZstdHeadTextViaCli(
  file: string,
  maxOutputBytes: number,
): Promise<{ text: string; truncated: boolean }> {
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

export async function readZstdHeadText(
  file: string,
  maxOutputBytes = 512 * 1024,
): Promise<{ text: string; truncated: boolean }> {
  const zlib = zstdModule();
  if (zlib?.zstdDecompressSync) {
    try {
      const raw = await readFile(file);
      return decodeZstdFramesSync(
        { zstdDecompressSync: (input: Buffer) => zlib.zstdDecompressSync(input) as Buffer },
        raw,
        maxOutputBytes,
      );
    } catch {
      // fall through to the system CLI fallback
    }
  }
  return readZstdHeadTextViaCli(file, maxOutputBytes);
}
