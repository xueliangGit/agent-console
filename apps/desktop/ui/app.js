import {
  describeDevice,
  describeGatewaySummary,
  describeHostStatus,
  describePairing,
  describeUpdateStatus,
  formatUptime,
  updateProgress,
  validateConfigInput,
} from "./format.js";

const invoke = window.__TAURI__.core.invoke;
const listen = window.__TAURI__.event.listen;

const el = (id) => document.getElementById(id);

const POLL_INTERVAL_MS = 5000;
const PAIRING_TICK_MS = 1000;
const LOG_REFRESH_INTERVAL_MS = 5000;

let state = null;
let formDirty = false;
let pollTimer = null;
let toastTimer = null;
let pairingTimer = null;
let logTimer = null;
let logName = "host";
let windowVisible = true;
let activeCycle = false;
let pollInFlight = false;
let logInFlight = false;

function isActive() {
  return windowVisible && document.visibilityState !== "hidden";
}

function showToast(message, tone = "") {
  const toast = el("toast");
  toast.textContent = message;
  toast.className = `toast ${tone}`.trim();
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 3200);
}

function showError(message) {
  const banner = el("error-banner");
  if (!message) {
    banner.classList.add("hidden");
    banner.textContent = "";
    return;
  }
  banner.textContent = message;
  banner.classList.remove("hidden");
}

function setText(id, value) {
  const node = el(id);
  if (!node) return;
  node.textContent = value === null || value === undefined || value === "" ? "-" : String(value);
}

function applyConfigForm(config, force = true) {
  if (!config) return;
  if (!force && formDirty) return;
  el("field-mode").value = config.mode === "gateway" ? "gateway" : "local";
  el("field-gateway-url").value = config.gatewayUrl || "";
  el("field-enroll-secret").value = config.enrollSecret || "";
  el("field-host-name").value = config.hostName || "";
  el("field-port").value = String(config.port ?? 8787);
  el("field-auto-start").checked = Boolean(config.autoStart);
  el("field-auto-update").checked = Boolean(config.autoUpdate);
  updateGatewayFieldState();
}

function updateGatewayFieldState() {
  const isGateway = el("field-mode").value === "gateway";
  el("field-gateway-url").disabled = !isGateway;
  el("field-enroll-secret").disabled = !isGateway;
}

function collectConfigForm() {
  return {
    mode: el("field-mode").value,
    gatewayUrl: el("field-gateway-url").value.trim(),
    enrollSecret: el("field-enroll-secret").value.trim(),
    hostName: el("field-host-name").value.trim(),
    port: Number(el("field-port").value),
    autoStart: el("field-auto-start").checked,
    autoUpdate: el("field-auto-update").checked,
  };
}

function renderPairing() {
  const pairing = state?.host?.pairing;
  const info = describePairing(pairing, Date.now());
  setText("pairing-code", info.code);
  setText("pairing-remaining", info.label);
}

function renderHost() {
  const host = state?.host;
  if (!host) return;
  const status = describeHostStatus(host);
  const pill = el("host-status-pill");
  pill.className = `pill ${status.tone}`;
  setText("host-status-text", status.label);
  setText("host-local-url", host.localUrl);
  setText("host-id", host.hostId);
  setText("host-name", host.hostName || state.config?.hostName || "");
  setText("host-agent-version", host.agentVersion);
  setText("host-protocol-version", host.protocolVersion);
  setText(
    "host-pid",
    host.processRunning
      ? `${host.pid ?? "-"} · ${formatUptime(host.uptimeMs)}`
      : "未运行"
  );
  const errNode = el("host-error");
  if (host.lastError) {
    errNode.textContent = host.lastError;
    errNode.classList.remove("hidden");
  } else {
    errNode.textContent = "";
    errNode.classList.add("hidden");
  }
}

async function removeDevice(deviceId) {
  const target = state?.host?.devices?.find((d) => d.deviceId === deviceId);
  const label = target
    ? describeDevice(target).name
    : deviceId;
  if (!window.confirm(`移除设备“${label}”后将立即撤销其配对凭据并断开连接，是否继续？`)) return;
  try {
    await invoke("revoke_device", { deviceId });
    showToast("设备已移除", "ok");
    state = await invoke("get_desktop_state");
    renderState();
  } catch (err) {
    showToast(`移除设备失败：${err}`, "error");
  }
}

function renderDevices() {
  const host = state?.host;
  const listNode = el("devices-list");
  const errorNode = el("devices-error");
  const hintNode = el("devices-hint");
  if (!listNode) return;
  const isGateway = state?.config?.mode === "gateway";
  if (hintNode) {
    hintNode.textContent = isGateway ? "移动端配对后长期保持连接" : "仅网关模式可查看";
  }
  if (!host) {
    listNode.textContent = "";
    return;
  }
  if (host.devicesError) {
    errorNode.textContent = host.devicesError;
    errorNode.classList.remove("hidden");
  } else {
    errorNode.textContent = "";
    errorNode.classList.add("hidden");
  }
  const devices = Array.isArray(host.devices) ? host.devices : [];
  listNode.textContent = "";
  if (devices.length === 0) {
    const empty = document.createElement("div");
    empty.className = "devices-empty";
    empty.textContent = isGateway ? "暂无已连接的移动设备" : "切换到网关模式后可管理已配对设备";
    listNode.appendChild(empty);
    return;
  }
  for (const device of devices) {
    const info = describeDevice(device);
    const row = document.createElement("div");
    row.className = "device-row";
    const main = document.createElement("div");
    main.className = "device-main";
    const title = document.createElement("div");
    title.className = "device-title";
    const name = document.createElement("span");
    name.className = "device-name";
    name.textContent = info.name;
    const pill = document.createElement("span");
    pill.className = `pill device-pill ${info.tone}`;
    pill.textContent = info.statusLabel;
    title.appendChild(name);
    title.appendChild(pill);
    const meta = document.createElement("div");
    meta.className = "device-meta";
    meta.textContent = `配对时间：${info.pairedAt} · 最近活跃：${info.lastSeenAt}`;
    const idLine = document.createElement("div");
    idLine.className = "device-id mono";
    idLine.textContent = info.id || "";
    main.appendChild(title);
    main.appendChild(meta);
    main.appendChild(idLine);
    const remove = document.createElement("button");
    remove.className = "btn small danger";
    remove.type = "button";
    remove.textContent = "移除";
    remove.addEventListener("click", () => removeDevice(device.deviceId));
    row.appendChild(main);
    row.appendChild(remove);
    listNode.appendChild(row);
  }
}

function renderUpdate() {
  const update = state?.update;
  if (!update) return;
  setText("update-status-text", describeUpdateStatus(update));
  const percent = updateProgress(update);
  const wrap = el("update-progress-wrap");
  if (percent === null) {
    wrap.classList.add("hidden");
  } else {
    wrap.classList.remove("hidden");
    el("update-progress-bar").style.width = `${percent}%`;
  }
  const notes = el("update-notes");
  if (update.notes) {
    notes.textContent = update.notes;
    notes.classList.remove("hidden");
  } else {
    notes.textContent = "";
    notes.classList.add("hidden");
  }
  setText("update-current-version", update.currentVersion || state.appVersion);
  el("update-auto-hint").textContent = update.configured
    ? update.enabled
      ? "自动检查：开"
      : "自动检查：关"
    : "开发构建或未配置签名公钥时不启用";
  el("btn-install-update").classList.toggle("hidden", update.status !== "downloaded");
  el("btn-check-update").disabled = update.status === "checking" || update.status === "downloading";
}

function renderState() {
  if (!state) return;
  el("tray-hint").classList.toggle("hidden", Boolean(state.trayReady));
  const warning = el("config-warning");
  if (state.autostartWarning) {
    warning.textContent = state.autostartWarning;
    warning.classList.remove("hidden");
  } else {
    warning.textContent = "";
    warning.classList.add("hidden");
  }
  setText("app-version", `v${state.appVersion}`);
  setText("gateway-summary", describeGatewaySummary(state.config));
  setText("data-dir", state.dataDir || state.paths?.root);
  setText("config-file", state.paths?.configFile);
  setText("host-data-dir", state.paths?.hostDataDir);
  renderHost();
  renderPairing();
  renderDevices();
  renderUpdate();
  applyConfigForm(state.config, false);
}

async function refreshLog(force = false) {
  if (!force && !isActive()) return;
  if (logInFlight) return;
  logInFlight = true;
  try {
    const text = await invoke("read_log", { log: logName, lines: 200 });
    if (!isActive() && !force) return;
    el("log-view").textContent = text || "（暂无日志）";
    el("log-view").scrollTop = el("log-view").scrollHeight;
  } catch (err) {
    if (!isActive() && !force) return;
    el("log-view").textContent = `读取日志失败：${err}`;
  } finally {
    logInFlight = false;
  }
}

async function pollState() {
  if (pollInFlight || !isActive()) return;
  pollInFlight = true;
  try {
    state = await invoke("get_desktop_state");
    if (!isActive()) return;
    showError("");
    renderState();
  } catch (err) {
    if (!isActive()) return;
    showError(`读取桌面状态失败：${err}`);
  } finally {
    pollInFlight = false;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (isActive()) {
      pollTimer = setTimeout(pollState, POLL_INTERVAL_MS);
    }
  }
}

function stopActivityTimers() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (pairingTimer) {
    clearInterval(pairingTimer);
    pairingTimer = null;
  }
  if (logTimer) {
    clearInterval(logTimer);
    logTimer = null;
  }
}

function startActivityTimers() {
  if (!pairingTimer) {
    pairingTimer = setInterval(() => {
      if (isActive()) renderPairing();
    }, PAIRING_TICK_MS);
  }
  if (!logTimer) {
    logTimer = setInterval(() => {
      if (isActive()) refreshLog();
    }, LOG_REFRESH_INTERVAL_MS);
  }
  if (!pollTimer && !pollInFlight) {
    pollState();
  }
}

function syncActivity() {
  if (!isActive()) {
    activeCycle = false;
    stopActivityTimers();
    return;
  }
  if (!activeCycle) {
    activeCycle = true;
    renderPairing();
    refreshLog();
  }
  startActivityTimers();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand("copy");
      return true;
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
}

async function withAction(fn, successMessage) {
  try {
    await fn();
    if (successMessage) showToast(successMessage, "ok");
    showError("");
  } catch (err) {
    showToast(String(err), "error");
  }
}

function bindEvents() {
  el("field-mode").addEventListener("change", () => {
    formDirty = true;
    updateGatewayFieldState();
  });
  for (const id of [
    "field-gateway-url",
    "field-enroll-secret",
    "field-host-name",
    "field-port",
    "field-auto-start",
    "field-auto-update",
  ]) {
    el(id).addEventListener("input", () => {
      formDirty = true;
      el("config-save-hint").textContent = "有未保存的修改";
    });
  }
  el("config-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const payload = collectConfigForm();
    const validation = validateConfigInput(payload);
    if (validation) {
      showToast(validation, "error");
      return;
    }
    await withAction(async () => {
      const next = await invoke("save_config", { config: payload });
      state = next;
      formDirty = false;
      el("config-save-hint").textContent = "已保存";
      renderState();
    }, "设置已保存");
  });
  el("btn-reload-config").addEventListener("click", () => {
    formDirty = false;
    el("config-save-hint").textContent = "";
    applyConfigForm(state?.config, true);
  });
  el("btn-open-console").addEventListener("click", () =>
    withAction(() => invoke("open_console"))
  );
  el("btn-open-console-browser").addEventListener("click", () =>
    withAction(() => invoke("open_console_external"), "已在浏览器打开控制台")
  );
  el("btn-restart-host").addEventListener("click", () =>
    withAction(async () => {
      state = await invoke("restart_host");
      renderState();
    }, "已重启 Host")
  );
  el("btn-copy-pairing").addEventListener("click", async () => {
    const code = state?.host?.pairing?.code;
    if (!code) {
      showToast("暂无可复制的配对码", "error");
      return;
    }
    const copied = await copyText(code);
    showToast(copied ? "配对码已复制" : "复制失败，请手动选择", copied ? "ok" : "error");
  });
  el("btn-copy-url").addEventListener("click", async () => {
    const url = state?.host?.localUrl;
    if (!url) {
      showToast("暂无可复制的地址", "error");
      return;
    }
    const copied = await copyText(url);
    showToast(copied ? "地址已复制" : "复制失败，请手动选择", copied ? "ok" : "error");
  });
  el("btn-open-data-dir").addEventListener("click", () =>
    withAction(() => invoke("open_data_dir"))
  );
  el("btn-open-logs-dir").addEventListener("click", () =>
    withAction(() => invoke("open_logs_dir"))
  );
  el("btn-check-update").addEventListener("click", () =>
    withAction(() => invoke("check_update"), "已开始检查更新")
  );
  el("btn-install-update").addEventListener("click", () => {
    if (!window.confirm("将停止 Host 并重启安装更新，是否继续？")) return;
    withAction(() => invoke("install_update"));
  });
  el("btn-quit").addEventListener("click", () => {
    withAction(() => invoke("quit_app"));
  });
  el("log-select").addEventListener("change", () => {
    logName = el("log-select").value;
    refreshLog(true);
  });
  el("btn-refresh-log").addEventListener("click", () => refreshLog(true));
  listen("tray-unavailable", () => {
    showToast("未检测到系统托盘，窗口已最小化到任务栏");
  }).catch(() => {});
  listen("show-pairing", () => {
    const card = el("pairing-card");
    card.classList.remove("flash");
    void card.offsetWidth;
    card.classList.add("flash");
    card.scrollIntoView({ behavior: "smooth", block: "center" });
  }).catch(() => {});
  listen("window-hidden", () => {
    windowVisible = false;
    syncActivity();
  }).catch(() => {});
  listen("window-shown", () => {
    windowVisible = true;
    syncActivity();
  }).catch(() => {});
  document.addEventListener("visibilitychange", syncActivity);
}

async function boot() {
  bindEvents();
  try {
    windowVisible = Boolean(await invoke("get_window_visible"));
  } catch {
    windowVisible = document.visibilityState !== "hidden";
  }
  syncActivity();
}

boot();
