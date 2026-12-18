import type { DeviceInfo, FetchLike, PairResponse } from "./types.js";
import { CoreActionError } from "./types.js";
import { normalizeBaseUrl } from "./url.js";

export const defaultFetch: FetchLike = (url, init) => {
  if (typeof globalThis.fetch !== "function") {
    return Promise.reject(new Error("fetch 不可用"));
  }
  return globalThis.fetch(url, init as RequestInit) as unknown as Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }>;
};

const ERROR_CODES = new Set([
  "auth_expired",
  "host_offline",
  "session_not_found",
  "approval_expired",
  "duplicate_command",
  "rate_limited",
  "protocol_mismatch",
  "approval_conflict",
  "upstream_throttled",
  "agent_auth_unavailable",
  "host_revoked",
  "input_too_large",
  "invalid_command",
  "unsupported_capability",
  "internal_error",
]);

export function extractErrorInfo(
  data: unknown,
  status: number,
): { code: string; message: string; details?: unknown } {
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    const err = obj.error;
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      const code = typeof e.code === "string" ? e.code : "internal_error";
      const message = typeof e.message === "string" ? e.message : `请求失败 (${status})`;
      return { code, message, details: e.details };
    }
    if (typeof obj.code === "string") {
      const message = typeof obj.message === "string" ? obj.message : `请求失败 (${status})`;
      return { code: obj.code, message, details: obj.details };
    }
    if (typeof obj.error === "string") {
      return { code: "internal_error", message: obj.error };
    }
  }
  return { code: status === 401 ? "auth_expired" : "internal_error", message: `请求失败 (${status})` };
}

export function toCoreErrorCode(code: string): CoreActionError["code"] {
  return ERROR_CODES.has(code) ? (code as CoreActionError["code"]) : "internal_error";
}

export interface PairDeviceOptions {
  baseUrl: string;
  code: string;
  clientName?: string;
  clientId?: string;
  token?: string;
  fetchImpl?: FetchLike;
}

export async function pairDevice(options: PairDeviceOptions): Promise<PairResponse> {
  const { httpBase } = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let res;
  try {
    res = await fetchImpl(`${httpBase}/api/pair`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        code: options.code,
        ...(options.clientName ? { clientName: options.clientName } : {}),
        ...(options.clientId ? { clientId: options.clientId } : {}),
      }),
    });
  } catch (err) {
    throw new CoreActionError(
      "network_error",
      `无法连接网关: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const info = extractErrorInfo(data, res.status);
    throw new CoreActionError(toCoreErrorCode(info.code), info.message, info.details);
  }
  if (!data || typeof data !== "object" || typeof (data as { token?: unknown }).token !== "string") {
    throw new CoreActionError("internal_error", "配对响应格式无效");
  }
  const obj = data as Record<string, unknown>;
  const hostIds = Array.isArray(obj.hostIds)
    ? obj.hostIds.filter((id): id is string => typeof id === "string")
    : [];
  const device = parseDeviceInfo(obj.device);
  const deviceId =
    typeof obj.deviceId === "string"
      ? obj.deviceId
      : device && typeof device.deviceId === "string"
        ? device.deviceId
        : undefined;
  return {
    token: obj.token as string,
    tokenType: "Bearer",
    clientId: typeof obj.clientId === "string" ? obj.clientId : "",
    hostIds,
    expiresAt: typeof obj.expiresAt === "number" ? obj.expiresAt : Date.now(),
    ...(obj.host && typeof obj.host === "object" ? { host: obj.host as PairResponse["host"] } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(device ? { device } : {}),
  };
}

export function parseDeviceInfo(raw: unknown): DeviceInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.deviceId !== "string" || !obj.deviceId) return undefined;
  return {
    deviceId: obj.deviceId,
    ...(typeof obj.clientId === "string" ? { clientId: obj.clientId } : {}),
    ...(typeof obj.clientName === "string" || obj.clientName === null
      ? { clientName: obj.clientName as string | null }
      : {}),
    ...(typeof obj.pairedAt === "number" ? { pairedAt: obj.pairedAt } : {}),
    ...(typeof obj.lastSeenAt === "number" ? { lastSeenAt: obj.lastSeenAt } : {}),
    ...(typeof obj.expiresAt === "number" ? { expiresAt: obj.expiresAt } : {}),
    ...(typeof obj.online === "boolean" ? { online: obj.online } : {}),
    ...(Array.isArray(obj.hostIds)
      ? { hostIds: obj.hostIds.filter((id): id is string => typeof id === "string") }
      : {}),
  };
}
