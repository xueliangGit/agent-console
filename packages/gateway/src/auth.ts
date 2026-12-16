import { randomBytes } from "node:crypto";
import { sha256Hex } from "@agent-console/protocol";

export function generateToken(prefix: "ac_host" | "ac_cli" | "ac_pair"): string {
  return `${prefix}_${randomBytes(24).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return sha256Hex(`token:${token}`);
}

export function isValidPairingCode(code: unknown): code is string {
  return typeof code === "string" && /^\d{6}$/.test(code);
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
