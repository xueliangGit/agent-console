export interface NormalizedGatewayUrl {
  httpBase: string;
  wsUrl: string;
}

export function normalizeBaseUrl(input: string): NormalizedGatewayUrl {
  const raw = String(input ?? "").trim();
  if (!raw) throw new Error("网关地址不能为空");
  let withScheme = raw;
  if (withScheme.startsWith("//")) withScheme = `http:${withScheme}`;
  else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(withScheme)) withScheme = `http://${withScheme}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`网关地址格式无效: ${raw}`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (!["http:", "https:", "ws:", "wss:"].includes(proto)) {
    throw new Error(`网关地址仅支持 http(s)/ws(s): ${raw}`);
  }
  const secure = proto === "https:" || proto === "wss:";
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/ws")) pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  const host = parsed.host;
  const httpBase = `${secure ? "https:" : "http:"}//${host}${pathname}`;
  const wsUrl = `${secure ? "wss:" : "ws:"}//${host}${pathname}/ws`;
  return { httpBase, wsUrl };
}

export function newId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `id_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
