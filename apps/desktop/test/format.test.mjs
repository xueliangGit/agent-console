import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  describeDevice,
  describeGatewaySummary,
  describeHostStatus,
  describePairing,
  describeUpdateStatus,
  formatDeviceTime,
  formatDuration,
  formatUptime,
  updateProgress,
  validateConfigInput,
} from "../ui/format.js";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("formatDuration 格式化倒计时", () => {
  assert.equal(formatDuration(0), "00:00");
  assert.equal(formatDuration(1000), "00:01");
  assert.equal(formatDuration(61_000), "01:01");
  assert.equal(formatDuration(3_661_000), "01:01:01");
  assert.equal(formatDuration(-500), "00:00");
});

test("formatUptime 格式化运行时长", () => {
  assert.equal(formatUptime(null), "-");
  assert.equal(formatUptime(5000), "5 秒");
  assert.equal(formatUptime(120_000), "2 分钟");
  assert.equal(formatUptime(3_900_000), "1 小时 5 分钟");
  assert.equal(formatUptime(90_000_000), "1 天 1 小时");
});

test("describePairing 显示配对码与剩余时间", () => {
  const now = 1_000_000;
  const active = describePairing({ code: "123456", expiresAt: now + 121_000 }, now);
  assert.equal(active.code, "123456");
  assert.equal(active.expired, false);
  assert.match(active.label, /02:01/);
  const expired = describePairing({ code: "654321", expiresAt: now - 1 }, now);
  assert.equal(expired.expired, true);
  assert.match(expired.label, /已过期/);
  const missing = describePairing(null, now);
  assert.equal(missing.code, "------");
  assert.equal(missing.expired, true);
});

test("describeHostStatus 映射状态与颜色", () => {
  assert.deepEqual(describeHostStatus({ status: "running" }), { label: "在线", tone: "running" });
  assert.deepEqual(describeHostStatus({ status: "starting" }), { label: "启动中", tone: "starting" });
  assert.deepEqual(describeHostStatus({ status: "unhealthy" }), { label: "健康检查异常", tone: "error" });
  assert.deepEqual(describeHostStatus({ status: "stopped" }), { label: "已停止", tone: "error" });
  assert.equal(describeHostStatus(null).tone, "stopped");
});

test("describeUpdateStatus 覆盖自动更新状态", () => {
  assert.equal(
    describeUpdateStatus({ configured: false, status: "disabled" }),
    "自动更新未启用（开发构建或未配置签名公钥）"
  );
  assert.equal(
    describeUpdateStatus({ configured: true, status: "disabled" }),
    "自动更新未启用（开发构建或未配置签名公钥）"
  );
  assert.match(describeUpdateStatus({ configured: true, status: "idle", enabled: true }), /等待自动检查/);
  assert.match(describeUpdateStatus({ configured: true, status: "idle", enabled: false }), /自动检查已关闭/);
  assert.match(describeUpdateStatus({ configured: true, status: "checking" }), /正在检查/);
  assert.match(describeUpdateStatus({ configured: true, status: "available", version: "0.2.0" }), /0\.2\.0/);
  assert.match(
    describeUpdateStatus({ configured: true, status: "downloading", version: "0.2.0", progress: 42.5 }),
    /42\.5%/
  );
  assert.match(describeUpdateStatus({ configured: true, status: "downloaded", version: "0.2.0" }), /重启安装/);
  assert.match(describeUpdateStatus({ configured: true, status: "up-to-date", currentVersion: "0.1.0" }), /最新/);
  assert.match(describeUpdateStatus({ configured: true, status: "error", error: "网络错误" }), /网络错误/);
});

test("updateProgress 返回进度百分比或空", () => {
  assert.equal(updateProgress(null), null);
  assert.equal(updateProgress({ status: "idle" }), null);
  assert.equal(updateProgress({ status: "downloaded" }), 100);
  assert.equal(updateProgress({ status: "downloading", progress: 33.3 }), 33.3);
  assert.equal(updateProgress({ status: "downloading", progress: 150 }), 100);
  assert.equal(updateProgress({ status: "available" }), 0);
});

test("validateConfigInput 校验本地与网关模式", () => {
  assert.equal(
    validateConfigInput({
      mode: "local",
      gatewayUrl: "",
      enrollSecret: "",
      hostName: "",
      port: 8787,
    }),
    null
  );
  assert.equal(
    validateConfigInput({ mode: "gateway", gatewayUrl: "", enrollSecret: "", hostName: "", port: 8787 }),
    "网关模式需要填写 http:// 或 https:// 开头的网关地址"
  );
  assert.equal(
    validateConfigInput({
      mode: "gateway",
      gatewayUrl: "https://console.example.com",
      enrollSecret: "",
      hostName: "",
      port: 8787,
    }),
    "网关模式需要填写 ENROLL_SECRET"
  );
  assert.equal(
    validateConfigInput({
      mode: "gateway",
      gatewayUrl: "https://console.example.com",
      enrollSecret: "secret",
      hostName: "my-mac",
      port: 8787,
    }),
    null
  );
  assert.match(
    validateConfigInput({
      mode: "gateway",
      gatewayUrl: "https://console.example.com/path with space",
      enrollSecret: "secret",
      hostName: "",
      port: 8787,
    }),
    /空格/
  );
  assert.match(
    validateConfigInput({
      mode: "gateway",
      gatewayUrl: "https://",
      enrollSecret: "secret",
      hostName: "",
      port: 8787,
    }),
    /格式不正确/
  );
  assert.match(validateConfigInput({ mode: "local", port: 0 }), /端口/);
  assert.match(validateConfigInput({ mode: "local", port: 8787, hostName: "a\nb" }), /换行/);
  assert.match(validateConfigInput({ mode: "cloud", port: 8787 }), /模式/);
});

test("describeGatewaySummary 描述当前模式", () => {
  assert.match(describeGatewaySummary({ mode: "local" }), /本地模式/);
  assert.match(
    describeGatewaySummary({ mode: "gateway", gatewayUrl: "https://console.example.com" }),
    /网关模式.*console\.example\.com/
  );
});

test("describeDevice 与 formatDeviceTime 展示已配对设备信息", () => {
  const ts = new Date(2026, 0, 2, 3, 4, 5).getTime();
  assert.equal(formatDeviceTime(ts), "2026-01-02 03:04");
  assert.equal(formatDeviceTime(null), "-");
  assert.equal(formatDeviceTime(0), "-");
  const online = describeDevice({
    deviceId: "dev_abc",
    clientId: "c1",
    clientName: "iPhone 16",
    pairedAt: ts,
    lastSeenAt: ts,
    online: true,
  });
  assert.equal(online.name, "iPhone 16");
  assert.equal(online.tone, "online");
  assert.equal(online.statusLabel, "在线");
  assert.equal(online.pairedAt, "2026-01-02 03:04");
  const fallback = describeDevice({ deviceId: "dev_xyz", clientId: "client-2", online: false });
  assert.equal(fallback.name, "client-2");
  assert.equal(fallback.tone, "offline");
  const missing = describeDevice(null);
  assert.equal(missing.name, "未知设备");
});

test("界面包含必需功能入口与命令绑定", () => {
  const html = readFileSync(path.join(appDir, "ui", "index.html"), "utf8");
  const js = readFileSync(path.join(appDir, "ui", "app.js"), "utf8");
  for (const id of [
    "pairing-code",
    "pairing-remaining",
    "devices-card",
    "devices-list",
    "devices-error",
    "btn-open-console",
    "btn-open-console-browser",
    "field-mode",
    "field-gateway-url",
    "field-enroll-secret",
    "field-auto-start",
    "field-auto-update",
    "btn-check-update",
    "btn-install-update",
    "btn-copy-url",
    "tray-hint",
    "config-warning",
    "log-view",
    "btn-quit",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  for (const command of [
    "get_desktop_state",
    "get_window_visible",
    "save_config",
    "restart_host",
    "revoke_device",
    "open_console",
    "open_console_external",
    "read_log",
    "check_update",
    "install_update",
    "quit_app",
  ]) {
    assert.ok(js.includes(`"${command}"`), `app.js 未调用命令 ${command}`);
  }
  assert.ok(!/electron/i.test(html + js), "界面代码不应再引用 Electron");
});

test("内嵌控制台为默认入口并提供浏览器降级入口", () => {
  const html = readFileSync(path.join(appDir, "ui", "index.html"), "utf8");
  const js = readFileSync(path.join(appDir, "ui", "app.js"), "utf8");
  assert.match(html, /id="btn-open-console"[^>]*>打开控制台/);
  assert.match(html, /id="btn-open-console-browser"[^>]*>在浏览器中打开/);
  assert.match(js, /el\("btn-open-console"\)[\s\S]*?invoke\("open_console"\)/);
  assert.match(js, /el\("btn-open-console-browser"\)[\s\S]*?invoke\("open_console_external"\)/);
});

test("设置页在窗口隐藏时暂停轮询并降低可见时刷新频率", () => {
  const js = readFileSync(path.join(appDir, "ui", "app.js"), "utf8");
  assert.match(js, /invoke\("get_window_visible"\)/);
  assert.match(js, /listen\("window-hidden"/);
  assert.match(js, /listen\("window-shown"/);
  assert.match(js, /document\.addEventListener\("visibilitychange", syncActivity\)/);
  assert.match(js, /function isActive\(\)/);
  assert.match(js, /POLL_INTERVAL_MS = 5000/);
  assert.match(js, /PAIRING_TICK_MS = 1000/);
  assert.match(js, /LOG_REFRESH_INTERVAL_MS = 5000/);
  assert.match(js, /function stopActivityTimers\(\)/);
});

test("Tauri 配置包含桌面应用必需项与更新配置", () => {
  const conf = JSON.parse(readFileSync(path.join(appDir, "src-tauri", "tauri.conf.json"), "utf8"));
  assert.equal(conf.productName, "Agent Console");
  assert.equal(conf.identifier, "com.agentconsole.desktop");
  assert.equal(conf.build.frontendDist, "../ui");
  assert.equal(conf.bundle.resources[0], "resources/");
  assert.equal(conf.bundle.createUpdaterArtifacts, true);
  assert.equal(conf.bundle.macOS.minimumSystemVersion, "11.0");
  assert.ok(conf.bundle.targets);
  assert.ok(conf.plugins.updater.endpoints[0].includes("xueliangGit/agent-console"));
  assert.ok(conf.plugins.updater.pubkey);
});
