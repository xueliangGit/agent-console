export function formatDuration(ms) {
  const total = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value) => String(value).padStart(2, "0");
  if (hours > 0) return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(minutes)}:${pad(seconds)}`;
}

export function formatUptime(ms) {
  if (ms === null || ms === undefined) return "-";
  const seconds = Math.max(0, Math.floor(Number(ms) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分钟`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export function describePairing(pairing, nowMs = Date.now()) {
  if (!pairing || !pairing.code) {
    return { code: "------", remainingMs: 0, expired: true, label: "等待生成" };
  }
  const remainingMs = Math.max(0, Number(pairing.expiresAt || 0) - nowMs);
  const expired = remainingMs <= 0;
  return {
    code: String(pairing.code),
    remainingMs,
    expired,
    label: expired ? "已过期，重启 Host 重新生成" : `有效期剩余 ${formatDuration(remainingMs)}`,
  };
}

export function describeHostStatus(host) {
  if (!host) return { label: "未知", tone: "stopped" };
  switch (host.status) {
    case "running":
      return { label: "在线", tone: "running" };
    case "starting":
      return { label: "启动中", tone: "starting" };
    case "unhealthy":
      return { label: "健康检查异常", tone: "error" };
    case "stopped":
      return { label: "已停止", tone: "error" };
    default:
      return { label: host.status || "未知", tone: "stopped" };
  }
}

const UPDATER_DISABLED_TEXT = "自动更新未启用（开发构建或未配置签名公钥）";

export function describeUpdateStatus(update) {
  if (!update) return "未知";
  if (!update.configured) return UPDATER_DISABLED_TEXT;
  switch (update.status) {
    case "disabled":
      return UPDATER_DISABLED_TEXT;
    case "idle":
      return update.enabled ? "等待自动检查" : "自动检查已关闭，可手动检查";
    case "checking":
      return "正在检查更新…";
    case "available":
      return `发现新版本 v${update.version ?? "?"}，正在后台下载`;
    case "downloading":
      return update.progress !== null && update.progress !== undefined
        ? `正在下载 v${update.version ?? ""} ${Number(update.progress).toFixed(1)}%`
        : `正在下载 v${update.version ?? ""}…`;
    case "downloaded":
      return `已下载 v${update.version ?? "?"}，可重启安装`;
    case "up-to-date":
      return `当前已是最新版本 v${update.currentVersion ?? ""}`;
    case "error":
      return update.error ? `更新失败：${update.error}` : "更新失败";
    default:
      return update.status;
  }
}

export function updateProgress(update) {
  if (!update) return null;
  if (update.status === "downloaded") return 100;
  if (update.status !== "downloading" && update.status !== "available") return null;
  if (update.progress === null || update.progress === undefined) return 0;
  return Math.max(0, Math.min(100, Number(update.progress)));
}

export function validateConfigInput(input) {
  if (!input || typeof input !== "object") return "配置无效";
  const mode = String(input.mode || "").trim().toLowerCase();
  if (mode !== "local" && mode !== "gateway") return "模式必须是 local 或 gateway";
  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "端口必须在 1-65535 之间";
  const hostName = String(input.hostName || "").trim();
  if ([...hostName].length > 128) return "主机名不能超过 128 个字符";
  if (/[\r\n]/.test(hostName)) return "主机名不能包含换行符";
  if (mode === "gateway") {
    const url = String(input.gatewayUrl || "").trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      return "网关模式需要填写 http:// 或 https:// 开头的网关地址";
    }
    if (/\s/.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
      return "网关地址不能包含空格或控制字符";
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return "网关地址格式不正确，请填写完整地址（如 https://console.example.com）";
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "网关模式需要填写 http:// 或 https:// 开头的网关地址";
    }
    if (!parsed.hostname) return "网关地址缺少有效主机名";
    if (!String(input.enrollSecret || "").trim()) return "网关模式需要填写 ENROLL_SECRET";
  }
  return null;
}

export function describeGatewaySummary(config) {
  if (!config) return "";
  if (config.mode === "gateway") {
    return config.gatewayUrl ? `网关模式 · ${config.gatewayUrl}` : "网关模式";
  }
  return "本地模式（仅本机 127.0.0.1 访问）";
}

export function formatDeviceTime(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function describeDevice(device) {
  if (!device || !device.deviceId) {
    return { name: "未知设备", statusLabel: "离线", tone: "offline", pairedAt: "-", lastSeenAt: "-" };
  }
  const name =
    String(device.clientName || "").trim() || String(device.clientId || "").trim() || device.deviceId;
  return {
    name,
    id: device.deviceId,
    statusLabel: device.online ? "在线" : "离线",
    tone: device.online ? "online" : "offline",
    pairedAt: formatDeviceTime(device.pairedAt),
    lastSeenAt: formatDeviceTime(device.lastSeenAt),
  };
}
