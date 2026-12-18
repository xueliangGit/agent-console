import {
  escapeHtml,
  buildHostList,
  pendingApprovalsForSession,
  connectionInfo,
  approvalCardHtml,
  parseAskUserQuestion,
  buildAskUserAnswers,
  highRiskModalHtml,
  createLongPressMachine,
  sessionCardHtml,
  sessionActions,
  resumeBlockedReason,
  capabilityEntries,
  capabilityEntriesFromCaps,
  adapterLabel,
  blockedReasonLabel,
  isApprovalExpired,
  formatCountdown,
  formatDeviceTime,
  formatTime,
  statusLabel,
  shortPath,
  approvalStatusLabel,
  messageHtml,
  messageClassName,
  messageStatusLabel,
  roleLabel,
  createFollowBottomController,
  allowRulesHtml,
  sendBlockedReason,
  OVERVIEW_PAGE_SIZE,
  buildMobileOverviewEntries,
  aggregateHostLocalReports,
  synchronizeOverviewApprovals,
  sortOverviewEntries,
  filterOverviewEntries,
  computeOverviewCounts,
  paginateOverviewEntries,
  overviewSummaryHtml,
  overviewCliOptionsHtml,
  overviewEntryCardHtml,
} from "./ui-logic.js";

import {
  saveCredentials,
  loadCredentials,
  clearCredentials,
  clearAllCredentials,
  createCacheAdapter,
  loadSettings,
  saveSettings,
  secureStorageAvailable,
  generateClientId,
} from "./credential-store.js";

const SDK = window.CoreSDK || null;
const createCore = SDK && typeof SDK.createCore === "function" ? SDK.createCore.bind(SDK) : null;
const pairDevice = SDK && typeof SDK.pairDevice === "function" ? SDK.pairDevice.bind(SDK) : null;
const normalizeBaseUrl =
  SDK && typeof SDK.normalizeBaseUrl === "function" ? SDK.normalizeBaseUrl.bind(SDK) : null;

function localTokenFor(baseUrl) {
  const meta = document.querySelector('meta[name="agent-console-local-token"]');
  const token = meta && meta.content ? meta.content : "";
  if (!token) return "";
  try {
    const target = normalizeBaseUrl ? normalizeBaseUrl(baseUrl).httpBase : baseUrl;
    return new URL(target).origin === window.location.origin ? token : "";
  } catch {
    return "";
  }
}

const $ = (id) => document.getElementById(id);

let settings = loadSettings();
let uiMode = "cloud";
let core = null;
let currentMode = null;
let currentBaseUrl = null;
let unsubscribe = null;
let selectedSessionId = null;
let activeHostId = null;
let activeModal = null;
let localProbes = null;
let connectBusy = false;
let sendInFlight = false;
let sessionActionBusy = false;
let renderScheduled = false;
let tickTimer = null;
let authHandling = false;
let connectionSeq = 0;
let lastRenderedSessionId = null;
let lastMessageCount = -1;
let pendingScrollToBottom = false;
const messageFollow = createFollowBottomController();
let toastTimer = null;
let holdCleanup = null;
let modalDraft = { hostId: "", agent: "", projectPath: "", title: "", initialPrompt: "" };
const approvalBusy = new Set();
const revokeBusy = new Set();
const expiredSeen = new Set();

const OVERVIEW_LOCAL_PAGE_SIZE = 100;
let mainListMode = "overview";
let overviewStatusFilter = "all";
let overviewCliFilter = "all";
let overviewSearch = "";
let overviewVisibleCount = OVERVIEW_PAGE_SIZE;
let overviewLocalSessions = [];
let overviewLocalErrors = [];
let overviewLocalStatusCounts = null;
let overviewLocalCounts = null;
let overviewLocalTotal = 0;
let overviewLocalHasMore = false;
let overviewLocalLoadedAt = null;
let overviewLocalRequestSeq = 0;
let overviewLocalLoading = false;
let overviewLocalLoadingMore = false;
let overviewLocalLoadedFor = "";
let overviewRefreshTimer = null;
let overviewLocalRefreshTimer = null;
let overviewDeferredRender = false;
let overviewEntriesByKey = new Map();

function resetOverviewState() {
  overviewStatusFilter = "all";
  overviewCliFilter = "all";
  overviewSearch = "";
  overviewVisibleCount = OVERVIEW_PAGE_SIZE;
  overviewLocalSessions = [];
  overviewLocalErrors = [];
  overviewLocalStatusCounts = null;
  overviewLocalCounts = null;
  overviewLocalTotal = 0;
  overviewLocalHasMore = false;
  overviewLocalLoadedAt = null;
  overviewLocalRequestSeq += 1;
  overviewLocalLoading = false;
  overviewLocalLoadingMore = false;
  overviewLocalLoadedFor = "";
  overviewDeferredRender = false;
  overviewEntriesByKey = new Map();
  const searchInput = $("overview-search");
  if (searchInput) searchInput.value = "";
  const statusSelect = $("overview-status-filter");
  if (statusSelect) statusSelect.value = "all";
  const cliSelect = $("overview-cli-filter");
  if (cliSelect) cliSelect.value = "all";
}

function stopOverviewPolling() {
  if (overviewRefreshTimer !== null) {
    clearInterval(overviewRefreshTimer);
    overviewRefreshTimer = null;
  }
  if (overviewLocalRefreshTimer !== null) {
    clearTimeout(overviewLocalRefreshTimer);
    overviewLocalRefreshTimer = null;
  }
}

function startOverviewPolling(baseUrl) {
  stopOverviewPolling();
  overviewRefreshTimer = setInterval(() => {
    if (!document.hidden && currentMode === "local" && currentBaseUrl === baseUrl && core) {
      void refreshOverviewLocal(false);
    }
  }, 15000);
}

function localOverviewHostId(state) {
  if (!state) return "";
  return (
    state.hostOrder?.[0] ||
    Object.keys(state.hosts ?? {})[0] ||
    Object.keys(state.localSessions ?? {})[0] ||
    ""
  );
}

function currentLocalOverviewData(state) {
  if (currentMode === "local" && overviewLocalLoadedAt !== null && overviewLocalLoadedFor === currentBaseUrl) {
    return {
      sessions: overviewLocalSessions,
      meta: {
        statusCounts: overviewLocalStatusCounts,
        counts: overviewLocalCounts,
      },
      errors: overviewLocalErrors,
      total: overviewLocalTotal,
      loaded: overviewLocalSessions.length,
      hasMore: overviewLocalHasMore,
      loadedAt: overviewLocalLoadedAt,
      source: "local",
    };
  }
  const aggregated = aggregateHostLocalReports(state?.localSessions ?? {});
  return {
    sessions: null,
    meta: {
      statusCounts: aggregated.statusCounts,
      counts: aggregated.counts,
    },
    errors: aggregated.errors,
    total: aggregated.total,
    loaded: aggregated.loaded,
    hasMore: aggregated.hasMore,
    truncated: aggregated.truncated,
    loadedAt: aggregated.generatedAt || null,
    source: "host",
  };
}

function localOverviewParams(limit, offset, forceRefresh) {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (forceRefresh) params.set("refresh", "1");
  return params;
}

async function fetchLocalOverview(params) {
  const token = localTokenFor(currentBaseUrl);
  const res = await fetch(`${currentBaseUrl}/api/local-sessions?${params.toString()}`, {
    headers: {
      accept: "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const err = data?.error;
    const message =
      typeof err === "string" ? err : err && typeof err.message === "string" ? err.message : "";
    throw new Error(message || `HTTP ${res.status}`);
  }
  return res.json();
}

function mergeOverviewLocalMeta(data) {
  if (data?.statusCounts && typeof data.statusCounts === "object") {
    overviewLocalStatusCounts = { ...data.statusCounts };
  }
  if (data?.counts && typeof data.counts === "object") {
    overviewLocalCounts = { ...data.counts };
  }
}

async function refreshOverviewLocal(forceRefresh = false) {
  if (!core || currentMode !== "local" || !currentBaseUrl) return;
  const targetBase = currentBaseUrl;
  const seq = ++overviewLocalRequestSeq;
  const limit = Math.max(
    OVERVIEW_LOCAL_PAGE_SIZE,
    overviewLocalSessions.length || OVERVIEW_LOCAL_PAGE_SIZE,
  );
  overviewLocalLoading = true;
  try {
    const data = await fetchLocalOverview(localOverviewParams(limit, 0, forceRefresh));
    if (seq !== overviewLocalRequestSeq || currentMode !== "local" || currentBaseUrl !== targetBase) {
      return;
    }
    overviewLocalLoading = false;
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    overviewLocalSessions = sessions;
    overviewLocalErrors = Array.isArray(data.errors) ? data.errors : [];
    overviewLocalLoadedAt = data.generatedAt ?? Date.now();
    overviewLocalLoadedFor = targetBase;
    overviewLocalTotal = Math.max(
      0,
      typeof data.total === "number"
        ? data.total
        : Number(data?.counts?.total) || sessions.length,
    );
    overviewLocalHasMore = Boolean(
      data.hasMore ?? data.truncated ?? sessions.length < overviewLocalTotal,
    );
    mergeOverviewLocalMeta(data);
    if (core) renderOverview(core.getState());
  } catch (err) {
    if (seq !== overviewLocalRequestSeq || currentMode !== "local" || currentBaseUrl !== targetBase) {
      return;
    }
    overviewLocalLoading = false;
    if (overviewLocalLoadedFor !== targetBase) {
      overviewLocalSessions = [];
      overviewLocalTotal = 0;
      overviewLocalHasMore = false;
      overviewLocalLoadedFor = targetBase;
      overviewLocalLoadedAt = Date.now();
    }
    overviewLocalErrors = [{ cli: "local-sessions", message: err?.message || String(err) }];
    if (core) renderOverview(core.getState());
    if (forceRefresh) showToast(`刷新总览本机会话失败: ${err?.message || err}`);
  } finally {
    if (seq === overviewLocalRequestSeq) overviewLocalLoading = false;
  }
}

async function loadMoreOverviewLocal() {
  if (
    !core ||
    currentMode !== "local" ||
    !currentBaseUrl ||
    overviewLocalLoading ||
    overviewLocalLoadingMore ||
    !overviewLocalHasMore
  ) {
    return;
  }
  const targetBase = currentBaseUrl;
  const seq = overviewLocalRequestSeq;
  overviewLocalLoadingMore = true;
  try {
    const offset = overviewLocalSessions.length;
    const data = await fetchLocalOverview(
      localOverviewParams(OVERVIEW_LOCAL_PAGE_SIZE, offset, true),
    );
    if (seq !== overviewLocalRequestSeq || currentMode !== "local" || currentBaseUrl !== targetBase) {
      return;
    }
    const incoming = Array.isArray(data.sessions) ? data.sessions : [];
    const seen = new Set(overviewLocalSessions.map((s) => s?.id));
    const appended = incoming.filter((s) => s?.id && !seen.has(s.id));
    overviewLocalSessions = [...overviewLocalSessions, ...appended];
    overviewLocalErrors = Array.isArray(data.errors) ? data.errors : [];
    overviewLocalLoadedAt = data.generatedAt ?? Date.now();
    overviewLocalTotal = Math.max(
      0,
      typeof data.total === "number"
        ? data.total
        : Number(data?.counts?.total) || overviewLocalSessions.length,
    );
    overviewLocalHasMore = Boolean(
      data.hasMore ?? data.truncated ?? overviewLocalSessions.length < overviewLocalTotal,
    );
    mergeOverviewLocalMeta(data);
    if (core) renderOverview(core.getState());
  } catch (err) {
    showToast(`加载更多总览会话失败: ${err?.message || err}`);
  } finally {
    overviewLocalLoadingMore = false;
  }
}

function scheduleOverviewLocalRefresh() {
  if (currentMode !== "local" || overviewLocalRefreshTimer !== null) return;
  overviewLocalRefreshTimer = setTimeout(() => {
    overviewLocalRefreshTimer = null;
    if (currentMode === "local" && core) void refreshOverviewLocal(false);
  }, 150);
}

async function refreshOverviewData(force = false) {
  if (!core) return;
  if (currentMode === "local") {
    await refreshOverviewLocal(force);
    return;
  }
  const state = core.getState();
  if (state.connection !== "online") {
    if (force) showToast(connectionInfo(state.connection).hint || "连接不可用");
    return;
  }
  try {
    await core.resync();
  } catch (err) {
    if (force) showToast(err?.message || "刷新失败");
  }
}

function isLocalOrigin(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function showToast(message, duration = 2600) {
  const el = $("toast");
  if (!el) return;
  el.textContent = message;
  el.classList.remove("hidden");
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("hidden");
    toastTimer = null;
  }, duration);
}

function autoGrow(el) {
  if (!el) return;
  el.style.height = "auto";
  const next = Math.min(120, Math.max(44, el.scrollHeight || 44));
  el.style.height = `${next}px`;
}

function setBusy(button, busy, busyLabel) {
  if (!button) return;
  if (busy) {
    if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent || "";
    button.disabled = true;
    button.textContent = busyLabel || button.dataset.idleLabel;
  } else {
    button.disabled = false;
    button.textContent = button.dataset.idleLabel || button.textContent;
  }
}

function clearConnectMessages() {
  const err = $("connect-error");
  if (err) {
    err.classList.add("hidden");
    err.textContent = "";
  }
  const notice = $("connect-notice");
  if (notice) {
    notice.classList.add("hidden");
    notice.textContent = "";
  }
}

function showConnectError(message) {
  const notice = $("connect-notice");
  if (notice) {
    notice.classList.add("hidden");
    notice.textContent = "";
  }
  const err = $("connect-error");
  if (err) {
    err.textContent = String(message || "操作失败");
    err.classList.remove("hidden");
  }
}

function showConnectNotice(message) {
  const err = $("connect-error");
  if (err) {
    err.classList.add("hidden");
    err.textContent = "";
  }
  const notice = $("connect-notice");
  if (notice) {
    notice.textContent = String(message || "");
    notice.classList.remove("hidden");
  }
}

function applyModeUi() {
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    const active = btn.getAttribute("data-mode") === uiMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  $("cloud-form").classList.toggle("hidden", uiMode !== "cloud");
  $("local-form").classList.toggle("hidden", uiMode !== "local");
}

function setMode(mode) {
  uiMode = mode === "local" ? "local" : "cloud";
  applyModeUi();
  clearConnectMessages();
}

function prefillConnectForm() {
  const cloudDefault =
    settings.cloudUrl ||
    (window.location.protocol === "https:" && !isLocalOrigin(window.location.hostname)
      ? window.location.origin
      : "");
  const localDefault =
    settings.localUrl ||
    (window.location.protocol === "http:" || window.location.protocol === "https:"
      ? window.location.origin
      : "");
  $("cloud-url").value = cloudDefault;
  $("local-url").value = localDefault;
  $("client-name").value = settings.clientName || "";
}

function showConnectView() {
  $("main-view").classList.add("hidden");
  $("connect-view").classList.remove("hidden");
  const pill = $("conn-pill");
  pill.disabled = true;
  $("conn-label").textContent = "未连接";
  $("conn-dot").className = "conn-dot tone-muted";
  $("mode-badge").classList.add("hidden");
  $("offline-banner").classList.add("hidden");
  $("error-banner").classList.add("hidden");
  selectedSessionId = null;
  mainListMode = "overview";
  resetOverviewState();
  showOverviewView();
  applyModeUi();
}

function renderHeader(state) {
  const info = connectionInfo(state ? state.connection : "idle");
  $("conn-label").textContent = info.label;
  $("conn-dot").className = `conn-dot tone-${info.tone}`;
  const pill = $("conn-pill");
  pill.disabled = !core;
  const badge = $("mode-badge");
  if (state && core) {
    badge.textContent = state.mode === "local" ? "本机" : "云端";
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function renderGlobalNotices(state) {
  const offlineBanner = $("offline-banner");
  const errorBanner = $("error-banner");
  if (!state) {
    offlineBanner.classList.add("hidden");
    offlineBanner.innerHTML = "";
    errorBanner.classList.add("hidden");
    $("error-text").textContent = "";
    return;
  }
  const pieces = [];
  if (state.cached) pieces.push("当前显示本地缓存数据，等待同步最新状态。");
  if (state.connection === "offline") pieces.push("连接不可用，当前无法发送消息或审批。");
  else if (state.connection === "reconnecting") pieces.push("连接中断，正在自动重连…");
  if (pieces.length > 0) {
    const showRetry = state.connection === "offline";
    offlineBanner.innerHTML = `<span>${escapeHtml(pieces.join(" "))}</span>${
      showRetry
        ? `<button type="button" class="btn subtle small" data-global-action="retry">重试</button>`
        : ""
    }`;
    offlineBanner.classList.remove("hidden");
  } else {
    offlineBanner.classList.add("hidden");
    offlineBanner.innerHTML = "";
  }
  if (state.lastError) {
    $("error-text").textContent = `${state.lastError.message}${
      state.lastError.code ? ` (${state.lastError.code})` : ""
    }`;
    errorBanner.classList.remove("hidden");
  } else {
    errorBanner.classList.add("hidden");
    $("error-text").textContent = "";
  }
}

function updateMainTabs(activeView) {
  const tabs = $("main-tabs");
  if (tabs) tabs.classList.toggle("hidden", activeView === "chat");
  document.querySelectorAll(".main-tab").forEach((tab) => {
    const active = tab.getAttribute("data-main-view") === activeView;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
}

function showOverviewView() {
  $("overview-view").classList.remove("hidden");
  $("list-view").classList.add("hidden");
  $("chat-view").classList.add("hidden");
  updateMainTabs("overview");
}

function showListView() {
  $("overview-view").classList.add("hidden");
  $("list-view").classList.remove("hidden");
  $("chat-view").classList.add("hidden");
  updateMainTabs("sessions");
}

function showChatView() {
  $("overview-view").classList.add("hidden");
  $("list-view").classList.add("hidden");
  $("chat-view").classList.remove("hidden");
  updateMainTabs("chat");
}

function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  const raf =
    typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame.bind(window)
      : (cb) => setTimeout(cb, 16);
  raf(() => {
    renderScheduled = false;
    render();
  });
}

function render() {
  if (!core) {
    renderHeader(null);
    return;
  }
  const mainView = $("main-view");
  if (mainView.classList.contains("hidden")) {
    mainView.classList.remove("hidden");
    $("connect-view").classList.add("hidden");
  }
  const state = core.getState();
  renderHeader(state);
  renderGlobalNotices(state);
  if (selectedSessionId) {
    showChatView();
    renderChat(state);
  } else if (mainListMode === "sessions") {
    showListView();
    renderList(state);
  } else {
    showOverviewView();
    renderOverview(state);
  }
  renderModal(state);
}

function renderList(state) {
  const entries = buildHostList(state);
  let activeEntry = entries.find((entry) => entry.host.hostId === activeHostId) || null;
  if (!activeEntry && entries.length > 0) {
    activeEntry = entries[0];
    activeHostId = activeEntry.host.hostId;
  } else if (entries.length === 0) {
    activeHostId = null;
  }

  const tabsEl = $("host-tabs");
  const prevScroll = tabsEl.scrollLeft;
  if (entries.length === 0) {
    tabsEl.innerHTML = `<span class="muted">暂无主机</span>`;
  } else {
    tabsEl.innerHTML = entries
      .map((entry) => {
        const host = entry.host;
        const active = host.hostId === activeHostId;
        return `<button type="button" class="host-tab${active ? " active" : ""}" data-host-id="${escapeHtml(
          host.hostId,
        )}" role="tab" aria-selected="${active}">
          <span class="host-dot ${entry.online ? "online" : "offline"}"></span>
          <span class="host-tab-name">${escapeHtml(host.name || host.hostId)}</span>
          ${entry.pendingCount > 0 ? `<span class="badge danger">${escapeHtml(entry.pendingCount)}</span>` : ""}
        </button>`;
      })
      .join("");
  }
  tabsEl.scrollLeft = prevScroll;

  const canCreate = sessionActions(null, state.connection).canCreate && entries.length > 0;
  $("new-session-btn").disabled = !canCreate;

  const syncNotice = $("sync-notice");
  if (activeEntry && !activeEntry.online) {
    syncNotice.textContent = "主机离线，以下为缓存会话，无法发送消息或审批。";
    syncNotice.classList.remove("hidden");
  } else if (entries.length > 0 && state.connection !== "online") {
    syncNotice.textContent = connectionInfo(state.connection).hint;
    syncNotice.classList.remove("hidden");
  } else {
    syncNotice.classList.add("hidden");
    syncNotice.textContent = "";
  }

  const listEl = $("session-list");
  if (!activeEntry) {
    listEl.innerHTML = `<div class="empty">尚未注册主机。请确认 Host Agent 已启动并完成配对/注册。</div>`;
    return;
  }
  if (activeEntry.sessions.length === 0) {
    listEl.innerHTML = `<div class="empty">该主机暂无会话，点击“新建会话”开始。</div>`;
    return;
  }
  listEl.innerHTML = activeEntry.sessions
    .map((session) => {
      const fromMap = pendingApprovalsForSession(state, session.sessionId).length;
      const fromSession = Array.isArray(session.pendingApprovals) ? session.pendingApprovals.length : 0;
      return sessionCardHtml(session, {
        pendingCount: Math.max(fromMap, fromSession),
        selected: false,
      });
    })
    .join("");
}

function overviewScanMetaText(data) {
  const errorText = (errors) =>
    Array.isArray(errors) && errors.length
      ? ` · 部分探测降级: ${errors
          .map((err) => `${err?.cli || "scan"}: ${err?.message || ""}`)
          .join("; ")}`
      : "";
  if (data.source === "local") {
    if (overviewLocalLoading && overviewLocalLoadedAt === null) return "正在扫描本机会话…";
    const loadedAtText = overviewLocalLoadedAt
      ? ` · 扫描于 ${new Date(overviewLocalLoadedAt).toLocaleTimeString()}`
      : "";
    return `本机会话共 ${overviewLocalTotal} 个，已加载 ${overviewLocalSessions.length} 个${loadedAtText}${errorText(
      overviewLocalErrors,
    )}`;
  }
  const loadedAtText = data.loadedAt
    ? ` · 扫描于 ${new Date(data.loadedAt).toLocaleTimeString()}`
    : "";
  const truncatedText = data.truncated ? "（主机上报已截断）" : "";
  return `主机上报本机会话共 ${data.total} 个，已接收 ${data.loaded} 个${truncatedText}${loadedAtText}${errorText(
    data.errors,
  )}`;
}

function renderOverview(state) {
  const summaryEl = $("overview-summary");
  const listEl = $("overview-list");
  if (!summaryEl || !listEl) return;
  const data = currentLocalOverviewData(state);
  const entries = buildMobileOverviewEntries(state, data.sessions).map((entry) =>
    synchronizeOverviewApprovals(entry, state?.approvals),
  );
  overviewEntriesByKey = new Map(entries.map((entry) => [entry.key, entry]));
  const counts = computeOverviewCounts(entries, data.meta);
  const summaryHtml = overviewSummaryHtml(counts);
  if (summaryEl.dataset.html !== summaryHtml) {
    summaryEl.innerHTML = summaryHtml;
    summaryEl.dataset.html = summaryHtml;
  }

  const cliSelect = $("overview-cli-filter");
  if (cliSelect) {
    const optionsHtml = overviewCliOptionsHtml(counts, overviewCliFilter);
    if (cliSelect.dataset.optionsHtml !== optionsHtml) {
      cliSelect.innerHTML = optionsHtml;
      cliSelect.dataset.optionsHtml = optionsHtml;
    }
    if (cliSelect.value !== overviewCliFilter) cliSelect.value = overviewCliFilter;
  }
  const statusSelect = $("overview-status-filter");
  if (statusSelect && statusSelect.value !== overviewStatusFilter) {
    statusSelect.value = overviewStatusFilter;
  }
  const searchInput = $("overview-search");
  if (searchInput && document.activeElement !== searchInput && searchInput.value !== overviewSearch) {
    searchInput.value = overviewSearch;
  }

  const metaEl = $("overview-scan-meta");
  if (metaEl) metaEl.textContent = overviewScanMetaText(data);

  const sorted = sortOverviewEntries(
    filterOverviewEntries(entries, {
      status: overviewStatusFilter,
      cli: overviewCliFilter,
      search: overviewSearch,
    }),
  );
  const page = paginateOverviewEntries(sorted, overviewVisibleCount);
  const moreEl = $("overview-load-more");
  if (moreEl) {
    const canLocalMore = data.source === "local" && overviewLocalHasMore;
    if (page.hasMore || canLocalMore) {
      const localMore = canLocalMore
        ? `，本机还有 ${Math.max(0, overviewLocalTotal - overviewLocalSessions.length)} 个待加载`
        : "";
      moreEl.innerHTML = `<button type="button" class="btn subtle block" data-action="load-more-overview"${
        overviewLocalLoadingMore ? " disabled" : ""
      }>${overviewLocalLoadingMore ? "加载中…" : `加载更多（已显示 ${page.items.length} / 匹配 ${page.total}${localMore}）`}</button>`;
    } else {
      moreEl.innerHTML = "";
    }
  }

  const active = document.activeElement;
  const editingList =
    active && listEl.contains(active) && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName);
  if (editingList) {
    overviewDeferredRender = true;
    return;
  }
  overviewDeferredRender = false;

  if (data.source === "local" && overviewLocalLoading && !overviewLocalLoadedAt && entries.length === 0) {
    listEl.innerHTML = `<div class="muted">正在加载总览会话…</div>`;
    return;
  }
  if (page.items.length === 0) {
    listEl.innerHTML = `<div class="empty">没有符合条件的会话</div>`;
    return;
  }
  const now = Date.now();
  listEl.innerHTML = page.items.map((entry) => overviewEntryCardHtml(entry, now)).join("");
}

async function loadMoreOverview() {
  if (!core) return;
  overviewVisibleCount += OVERVIEW_PAGE_SIZE;
  const state = core.getState();
  const data = currentLocalOverviewData(state);
  const entries = buildMobileOverviewEntries(state, data.sessions);
  const sorted = sortOverviewEntries(
    filterOverviewEntries(entries, {
      status: overviewStatusFilter,
      cli: overviewCliFilter,
      search: overviewSearch,
    }),
  );
  if (data.source === "local" && sorted.length < overviewVisibleCount && overviewLocalHasMore) {
    await loadMoreOverviewLocal();
  }
  if (core) renderOverview(core.getState());
}

async function importLocalSession(local, button) {
  if (!core || !local) return null;
  if (!local.resumable || local.importBlockedReason) {
    showToast(local.importBlockedReason || "该会话无法导入/续聊");
    return null;
  }
  const projectPath = local.projectPath || local.cwd;
  if (!projectPath) {
    showToast("缺少项目路径，无法导入/续聊");
    return null;
  }
  const state = core.getState();
  if (state.connection !== "online") {
    showToast(connectionInfo(state.connection).hint || "连接不可用");
    return null;
  }
  const hostId = local.hostId || localOverviewHostId(state);
  if (!hostId) {
    showToast("无法确定目标主机");
    return null;
  }
  if (button) setBusy(button, true, "导入中…");
  try {
    const ack = await core.newSession({
      hostId,
      agent: local.cli,
      projectPath,
      ...(local.title ? { title: local.title } : {}),
      resumeNativeKey: `${local.cli}:${local.sessionId}`,
    });
    const result = ack && typeof ack.result === "object" && ack.result ? ack.result : null;
    const newSessionId = result && typeof result.sessionId === "string" ? result.sessionId : null;
    if (!newSessionId) {
      showToast("导入未返回新会话");
      return null;
    }
    activeHostId = hostId;
    showToast("已导入并续聊");
    try {
      await core.resync();
    } catch {
      // ignore resync failures; the new session will also arrive via events
    }
    if (core && core.getState().sessions[newSessionId]) {
      openSession(newSessionId);
    } else {
      scheduleRender();
    }
    if (currentMode === "local") await refreshOverviewLocal(true);
    return newSessionId;
  } catch (err) {
    showToast(err?.message || "导入失败");
    return null;
  } finally {
    if (button && document.body.contains(button)) setBusy(button, false);
  }
}

async function openOverviewEntry(target) {
  if (!core || !target) return;
  const key = target.getAttribute("data-entry-id") || target.getAttribute("data-entry-key") || "";
  let entry = key ? overviewEntriesByKey.get(key) : null;
  if (!entry && key) {
    const state = core.getState();
    const data = currentLocalOverviewData(state);
    const refreshed = buildMobileOverviewEntries(state, data.sessions).map((item) =>
      synchronizeOverviewApprovals(item, state?.approvals),
    );
    entry = refreshed.find((item) => item.key === key) || null;
  }
  const kind = target.getAttribute("data-overview-kind") || entry?.kind || "";
  if (kind === "host") {
    const sessionId = entry?.sessionId || target.getAttribute("data-session-id") || "";
    if (!sessionId) return;
    if (!core.getState().sessions[sessionId]) {
      try {
        await core.resync();
      } catch {
        // ignore
      }
    }
    if (!core.getState().sessions[sessionId]) {
      showToast("会话不存在或已移除");
      return;
    }
    openSession(sessionId);
    return;
  }
  if (kind === "external") {
    const sessionId =
      entry?.hostSessionId ||
      entry?.sessionId ||
      target.getAttribute("data-host-session-id") ||
      target.getAttribute("data-session-id") ||
      "";
    if (sessionId && !core.getState().sessions[sessionId]) {
      try {
        await core.resync();
      } catch {
        // ignore
      }
    }
    if (sessionId && core.getState().sessions[sessionId]) {
      openSession(sessionId);
      return;
    }
    const local = entry?.local || null;
    showToast(
      local?.importBlockedReason ||
        "外部终端会话由终端进程托管：仅转发审批，不能在此发消息；请直接审批/回答或回原终端操作",
      3600,
    );
    return;
  }
  if (kind === "local") {
    const local = entry?.local || null;
    if (!local) {
      showToast("本机会话数据已更新，请刷新后重试");
      return;
    }
    if (!local.resumable || local.importBlockedReason) {
      showToast(local.importBlockedReason || "该会话当前不可导入/续聊");
      return;
    }
    await importLocalSession(local, target.closest("button") || null);
    return;
  }
  showToast("会话数据已更新，请刷新后重试");
}

function currentActions() {
  if (!core || !selectedSessionId) return null;
  const state = core.getState();
  const session = state.sessions[selectedSessionId];
  if (!session) return null;
  const host = state.hosts[session.hostId] ?? null;
  const hostOnline = !host || host.status === "online";
  const base = sessionActions(session, state.connection);
  return {
    state,
    session,
    host,
    hostOnline,
    canSend: base.canSend && hostOnline,
    canStop: base.canStop && hostOnline,
    canResume: base.canResume && hostOnline,
    canCreate: base.canCreate,
  };
}

function updateComposer() {
  const input = $("composer-input");
  const sendBtn = $("send-btn");
  const hint = $("composer-hint");
  const count = $("composer-count");
  if (!input || !sendBtn || !hint || !count) return;
  const actions = currentActions();
  const text = input.value;
  count.textContent = `${text.length}/20000`;
  if (!actions) {
    input.disabled = true;
    input.placeholder = "输入消息…";
    sendBtn.disabled = true;
    hint.textContent = "";
    return;
  }
  const blockedReason = sendBlockedReason(actions.session);
  const extraInfo =
    actions.session.extra && typeof actions.session.extra === "object" ? actions.session.extra : {};
  const readOnlySource =
    extraInfo.source === "external-terminal" ||
    extraInfo.readOnly === true ||
    extraInfo.source === "local-discovery" ||
    extraInfo.origin === "local-discovery";
  if (readOnlySource) {
    input.disabled = true;
    input.placeholder =
      extraInfo.source === "external-terminal"
        ? "外部终端会话不能在此发消息：仅转发审批，可在此审批/回答或回原终端操作"
        : "本机发现会话只读：导入/续聊后可发消息";
  } else {
    input.disabled = false;
    input.placeholder = "输入消息…";
  }
  const over = text.length > 20000;
  sendBtn.disabled =
    !actions.canSend || over || text.trim().length === 0 || sendInFlight || sessionActionBusy;
  let hintText = "";
  if (!actions.hostOnline) {
    hintText = "主机离线，无法发送";
  } else if (actions.state.connection !== "online") {
    hintText = connectionInfo(actions.state.connection).hint;
  } else if (blockedReason) {
    hintText = blockedReason;
  } else if (!actions.canSend) {
    if (actions.session.status === "done" || actions.session.status === "failed") {
      hintText = resumeBlockedReason(actions.session) || "会话已结束，可先恢复会话";
    } else if (actions.session.blockedReason) {
      hintText = blockedReasonLabel(actions.session.blockedReason);
    } else if (actions.session.archivedAt) {
      hintText = "会话已归档";
    } else {
      hintText = "当前不可发送";
    }
  } else if (over) {
    hintText = "输入超出 20000 字符上限";
  } else {
    const pendingCount = Object.values(actions.state.pending ?? {}).filter(
      (p) => p.sessionId === actions.session.sessionId,
    ).length;
    if (pendingCount > 0) hintText = `有 ${pendingCount} 条指令等待确认`;
  }
  hint.textContent = hintText;
}

function updateMessageElement(el, message) {
  const nextClass = messageClassName(message);
  if (el.className !== nextClass) el.className = nextClass;
  if (message?.status) el.dataset.status = String(message.status);
  else delete el.dataset.status;

  const role = ["user", "assistant", "system"].includes(message?.role) ? message.role : "assistant";
  const head = el.querySelector(".msg-head");
  if (head) {
    const roleEl = head.querySelector(".msg-role");
    if (roleEl) {
      const nextRole = roleLabel(role);
      if (roleEl.textContent !== nextRole) roleEl.textContent = nextRole;
    }
    const nextStatus = messageStatusLabel(message);
    let badge = head.querySelector(".msg-badge");
    if (nextStatus) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "msg-badge";
        head.appendChild(badge);
      }
      if (badge.textContent !== nextStatus) badge.textContent = nextStatus;
    } else if (badge) {
      badge.remove();
    }
  }

  const textEl = el.querySelector(".msg-text");
  if (textEl) {
    let contentEl = textEl.querySelector(".msg-content");
    if (!contentEl) {
      textEl.replaceChildren();
      contentEl = document.createElement("span");
      contentEl.className = "msg-content";
      textEl.appendChild(contentEl);
    }
    const nextContent = String(message?.content ?? "");
    if (contentEl.textContent !== nextContent) contentEl.textContent = nextContent;
    const showCursor = !message?.final && !message?.optimistic;
    let cursorEl = textEl.querySelector(".msg-cursor");
    if (showCursor && !cursorEl) {
      cursorEl = document.createElement("span");
      cursorEl.className = "msg-cursor";
      cursorEl.setAttribute("aria-hidden", "true");
      cursorEl.textContent = "▍";
      textEl.appendChild(cursorEl);
    } else if (!showCursor && cursorEl) {
      cursorEl.remove();
    }
  }
}

function createMessageElement(message) {
  const wrapper = document.createElement("div");
  wrapper.innerHTML = messageHtml(message);
  return wrapper.firstElementChild;
}

function syncMessages(messagesEl, messages) {
  if (messages.length === 0) {
    if (!messagesEl.dataset.emptyState) {
      messagesEl.innerHTML = `<div class="empty chat-empty">暂无消息，发送第一条消息开始会话。</div>`;
      messagesEl.dataset.emptyState = "1";
    }
    return;
  }
  if (messagesEl.dataset.emptyState) {
    messagesEl.innerHTML = "";
    delete messagesEl.dataset.emptyState;
  }
  const byKey = new Map();
  for (const child of [...messagesEl.children]) {
    const key = child.getAttribute("data-message-key");
    if (key) byKey.set(key, child);
    else child.remove();
  }
  const keep = new Set();
  messages.forEach((message, index) => {
    const key = String(message?.key ?? `idx:${index}`);
    let el = byKey.get(key);
    if (el) {
      updateMessageElement(el, message);
    } else {
      el = createMessageElement(message);
      if (!el) return;
      if (!el.getAttribute("data-message-key")) el.dataset.messageKey = key;
      byKey.set(key, el);
    }
    keep.add(key);
    const current = messagesEl.children[index];
    if (current !== el) messagesEl.insertBefore(el, current || null);
  });
  for (const [key, el] of byKey) {
    if (!keep.has(key)) el.remove();
  }
}

function renderChat(state) {
  const session = state.sessions[selectedSessionId];
  if (!session) {
    selectedSessionId = null;
    mainListMode = "sessions";
    showListView();
    renderList(state);
    return;
  }
  const data = state.sessionData[session.sessionId] ?? null;
  const actions = currentActions();
  const host = state.hosts[session.hostId] ?? null;
  const hostName = host?.name || session.hostId || "未知主机";
  const hostOnline = !host || host.status === "online";
  const status = session.status ?? "unknown";

  $("chat-title").textContent = session.title || "未命名会话";
  $("chat-meta").innerHTML = `
    <span class="tag status-${escapeHtml(status)}">${escapeHtml(statusLabel(status))}</span>
    <span class="tag">${escapeHtml(adapterLabel(session))}</span>
    <span class="tag">${escapeHtml(hostName)}${hostOnline ? "" : " · 离线"}</span>
    ${
      session.projectPath
        ? `<span title="${escapeHtml(session.projectPath)}">${escapeHtml(shortPath(session.projectPath, 30))}</span>`
        : ""
    }
    ${session.model ? `<span>${escapeHtml(session.model)}</span>` : ""}
  `;
  $("resume-btn").disabled = !(actions && actions.canResume);
  $("stop-btn").disabled = !(actions && actions.canStop);

  const alerts = [];
  if (session.dangerMode) {
    alerts.push({ tone: "danger", text: "危险模式：当前会话可执行高影响操作，请仔细核对每次审批。" });
  }
  if (session.blockedReason) {
    alerts.push({ tone: "danger", text: `适配器受限：${blockedReasonLabel(session.blockedReason)}` });
  }
  if (session.gapAfterSnapshot) {
    alerts.push({ tone: "warn", text: "历史事件不完整（快照后存在缺失事件），早期消息可能未显示。" });
  }
  if (!hostOnline) {
    alerts.push({ tone: "warn", text: "主机离线，当前显示缓存内容，无法发送消息或审批。" });
  }
  if (state.connection === "reconnecting") {
    alerts.push({ tone: "warn", text: "连接中断，正在自动重连；恢复后将按 lastSeq 补拉缺失事件。" });
  } else if (state.connection === "offline") {
    alerts.push({ tone: "danger", text: "连接不可用，请点击右上角连接状态手动重试。" });
  } else if (state.connection === "connecting") {
    alerts.push({ tone: "info", text: "正在连接网关…" });
  }
  const terminal = status === "done" || status === "failed";
  if (terminal) {
    const ended = data?.ended;
    const reasonText = ended?.reason
      ? `（${ended.reason}${typeof ended.exitCode === "number" ? `，exit ${ended.exitCode}` : ""}）`
      : "";
    const summaryText = ended?.summary ? `：${ended.summary}` : "";
    const resumeBlocked = resumeBlockedReason(session);
    alerts.push({
      tone: status === "failed" ? "danger" : "info",
      text: `会话已结束${reasonText}${summaryText}${
        resumeBlocked ? `。${resumeBlocked}` : actions?.canResume ? "，可点击“恢复”继续。" : ""
      }`,
    });
  }
  const extraInfo = session.extra && typeof session.extra === "object" ? session.extra : {};
  const readOnlySource =
    extraInfo.source === "external-terminal" ||
    extraInfo.readOnly === true ||
    extraInfo.source === "local-discovery" ||
    extraInfo.origin === "local-discovery";
  if (readOnlySource) {
    const reason = sendBlockedReason(session);
    alerts.push({
      tone: "warn",
      text:
        extraInfo.source === "external-terminal"
          ? `${reason}。替代办法：在本页直接审批/回答 AskUserQuestion，或回到原终端继续操作；其他可续聊的本机会话可在总览点击“导入并续聊”后发消息（未启用本地 socket 注入）。`
          : `${reason}。替代办法：回到连接的本机总览点击“导入并续聊”，或回原终端操作。`,
    });
  }
  const pendingCmds = Object.values(state.pending ?? {}).filter(
    (p) => p.sessionId === session.sessionId,
  ).length;
  if (pendingCmds > 0) {
    alerts.push({ tone: "info", text: `有 ${pendingCmds} 条指令等待主机确认。` });
  }
  if (Array.isArray(data?.rejectedMessages) && data.rejectedMessages.length > 0) {
    const last = data.rejectedMessages[data.rejectedMessages.length - 1];
    alerts.push({ tone: "warn", text: `最近有消息被拒绝：${last.reason ?? "未知原因"}` });
  }
  const activeStatus = ["starting", "running", "waiting_approval", "waiting_input"].includes(status);
  if (state.push === "none" && activeStatus) {
    alerts.push({ tone: "info", text: "未启用后台推送，请保持页面在前台以及时收到审批提醒。" });
  }
  $("chat-alerts").innerHTML = alerts
    .map((alert) => `<div class="alert ${escapeHtml(alert.tone)}">${escapeHtml(alert.text)}</div>`)
    .join("");

  const now = Date.now();
  const pendingApprovals = pendingApprovalsForSession(state, session.sessionId);
  const approvalsEl = $("approvals-section");
  if (pendingApprovals.length === 0) {
    approvalsEl.innerHTML = "";
  } else {
    approvalsEl.innerHTML =
      `<div class="section-head"><h3>待审批（${pendingApprovals.length}）</h3><span class="muted">按风险与时间排序</span></div>` +
      pendingApprovals.map((approval) => approvalCardHtml(approval, now)).join("");
  }

  const messages = data?.messages ?? [];
  const messagesEl = $("messages");
  const sameSession = lastRenderedSessionId === session.sessionId;
  if (pendingScrollToBottom || !sameSession) messageFollow.reset();
  const prevScrollTop = messagesEl.scrollTop;
  syncMessages(messagesEl, messages);
  if (pendingScrollToBottom || !sameSession || messageFollow.following) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  } else if (messagesEl.scrollTop !== prevScrollTop) {
    messagesEl.scrollTop = prevScrollTop;
  }
  lastRenderedSessionId = session.sessionId;
  lastMessageCount = messages.length;
  pendingScrollToBottom = false;

  const extras = [];
  const diffFiles = Array.isArray(data?.diff?.files) ? data.diff.files : [];
  if (diffFiles.length > 0) {
    const items = diffFiles
      .slice(0, 8)
      .map((file) => {
        const adds = typeof file.additions === "number" ? ` +${file.additions}` : "";
        const dels = typeof file.deletions === "number" ? ` -${file.deletions}` : "";
        return `<li>${escapeHtml(file.path ?? "")}${escapeHtml(adds + dels)}${
          file.summary ? ` · ${escapeHtml(file.summary)}` : ""
        }</li>`;
      })
      .join("");
    extras.push(
      `<details class="extras-card"><summary>变更文件（${diffFiles.length}）${
        data.diff.summary ? ` · ${escapeHtml(data.diff.summary)}` : ""
      }</summary><ul>${items}${
        diffFiles.length > 8 ? `<li>…其余 ${diffFiles.length - 8} 个</li>` : ""
      }</ul></details>`,
    );
  }
  const subagents = Array.isArray(data?.subagents) ? data.subagents : [];
  if (subagents.length > 0) {
    const names = subagents
      .slice(-5)
      .map((item) => `<li>${escapeHtml(item.title || item.childSessionId || "子代理")}</li>`)
      .join("");
    extras.push(
      `<details class="extras-card"><summary>子代理（${subagents.length}）</summary><ul>${names}</ul></details>`,
    );
  }
  const sessionRules = (Array.isArray(state.allowRules) ? state.allowRules : []).filter(
    (rule) => rule && (!rule.sessionId || rule.sessionId === session.sessionId),
  );
  const rulesHtml = allowRulesHtml(sessionRules, now);
  if (rulesHtml) extras.push(rulesHtml);
  $("session-extras").innerHTML = extras.join("");

  updateComposer();
}

function updateCountdowns() {
  if (!core) return;
  const now = Date.now();
  document.querySelectorAll("[data-expires-at]").forEach((el) => {
    const exp = Number(el.getAttribute("data-expires-at"));
    if (Number.isFinite(exp)) el.textContent = formatCountdown(exp, now);
  });
  const state = core.getState();
  let needRender = false;
  for (const approval of Object.values(state.approvals ?? {})) {
    if (
      approval &&
      approval.status === "pending" &&
      approval.expiresAt <= now &&
      !expiredSeen.has(approval.approvalId)
    ) {
      expiredSeen.add(approval.approvalId);
      needRender = true;
    }
  }
  if (needRender && !document.hidden) scheduleRender();
  if (activeModal && activeModal.type === "high-risk") {
    const approval = state.approvals?.[activeModal.approvalId];
    if (!approval || approval.status !== "pending" || isApprovalExpired(approval, now)) {
      renderModal(state);
    }
  }
}

function openSession(sessionId) {
  if (!sessionId || !core) return;
  const state = core.getState();
  if (!state.sessions[sessionId]) {
    showToast("会话不存在或尚未同步");
    return;
  }
  selectedSessionId = sessionId;
  lastRenderedSessionId = null;
  lastMessageCount = -1;
  pendingScrollToBottom = true;
  messageFollow.reset();
  closeModal();
  const input = $("composer-input");
  if (input) {
    input.value = "";
    autoGrow(input);
  }
  showChatView();
  updateComposer();
  scheduleRender();
}

function onBack() {
  selectedSessionId = null;
  closeModal();
  if (mainListMode === "overview") showOverviewView();
  else showListView();
  scheduleRender();
}

async function handleSessionAction(action) {
  if (!core || !selectedSessionId || sessionActionBusy) return;
  const state = core.getState();
  const session = state.sessions[selectedSessionId];
  if (!session) return;
  const host = state.hosts[session.hostId] ?? null;
  const hostOnline = !host || host.status === "online";
  const actions = sessionActions(session, state.connection);
  const allowed =
    action === "stop" ? actions.canStop && hostOnline : actions.canResume && hostOnline;
  if (!allowed) {
    showToast(
      action === "resume"
        ? resumeBlockedReason(session) || "当前状态不可操作"
        : "当前状态不可操作",
    );
    return;
  }
  sessionActionBusy = true;
  $("stop-btn").disabled = true;
  $("resume-btn").disabled = true;
  try {
    if (action === "stop") await core.stop(session.sessionId);
    else await core.resumeSession(session.sessionId);
    showToast(action === "stop" ? "已请求停止会话" : "已请求恢复会话");
  } catch (err) {
    showToast(err?.message || "操作失败");
  } finally {
    sessionActionBusy = false;
    updateComposer();
    scheduleRender();
  }
}

async function onComposerSubmit(event) {
  event.preventDefault();
  if (sendInFlight || !core) return;
  const input = $("composer-input");
  const actions = currentActions();
  if (!actions || !input) return;
  const text = input.value;
  if (!text.trim()) return;
  if (text.length > 20000) {
    showToast("输入超出 20000 字符上限");
    return;
  }
  if (!actions.canSend) {
    showToast("当前状态不可发送");
    return;
  }
  const sessionId = actions.session.sessionId;
  const saved = text;
  sendInFlight = true;
  input.value = "";
  autoGrow(input);
  updateComposer();
  try {
    await core.sendMessage({ sessionId, text: saved });
  } catch (err) {
    showToast(err?.message || "发送失败");
    if (core && selectedSessionId === sessionId && !input.value) {
      input.value = saved;
      autoGrow(input);
    }
  } finally {
    sendInFlight = false;
    updateComposer();
    scheduleRender();
  }
}

function stopHold() {
  if (holdCleanup) {
    const cleanup = holdCleanup;
    holdCleanup = null;
    try {
      cleanup();
    } catch {
      // ignore
    }
  }
}

function closeModal() {
  stopHold();
  activeModal = null;
  const root = $("modal-root");
  if (root) {
    root.innerHTML = "";
    root.dataset.modalKey = "";
  }
}

function setModal(modal) {
  stopHold();
  activeModal = modal;
  const root = $("modal-root");
  root.dataset.modalKey = "";
  root.innerHTML = "";
  renderModal(core ? core.getState() : null);
}

function renderModal(state) {
  const root = $("modal-root");
  if (!root) return;
  if (!activeModal) {
    if (root.innerHTML) root.innerHTML = "";
    root.dataset.modalKey = "";
    stopHold();
    return;
  }
  if (activeModal.type === "high-risk") {
    if (!state) {
      closeModal();
      return;
    }
    const approval = state.approvals?.[activeModal.approvalId];
    if (!approval) {
      closeModal();
      showToast("审批不存在或已处理");
      return;
    }
    if (approval.status !== "pending") {
      const label = approvalStatusLabel(approval.status);
      closeModal();
      showToast(`审批已处理：${label}`);
      return;
    }
    if (isApprovalExpired(approval, Date.now())) {
      closeModal();
      showToast("审批已过期");
      return;
    }
    if (approval.revision !== activeModal.revision) {
      activeModal.revision = approval.revision;
      stopHold();
      root.dataset.modalKey = `high-risk:${approval.approvalId}:${approval.revision}`;
      root.innerHTML = highRiskModalHtml(approval, Date.now());
      bindHoldButton(approval);
      showToast("审批内容已更新，请重新核对并长按确认", 3200);
      return;
    }
    const key = `high-risk:${approval.approvalId}:${approval.revision}`;
    if (root.dataset.modalKey !== key) {
      stopHold();
      root.dataset.modalKey = key;
      root.innerHTML = highRiskModalHtml(approval, Date.now());
      bindHoldButton(approval);
    }
    return;
  }
  if (activeModal.type === "new-session") {
    if (root.dataset.modalKey === "new-session") return;
    root.dataset.modalKey = "new-session";
    root.innerHTML = newSessionModalHtml(state);
    updateNewSessionAdapterUi();
    return;
  }
  if (activeModal.type === "connection") {
    if (!state) {
      closeModal();
      return;
    }
    const key = [
      "connection",
      state.connection,
      state.resyncInFlight ? 1 : 0,
      state.cached ? 1 : 0,
      Object.keys(state.pending ?? {}).length,
      state.lastError?.at ?? 0,
      state.push,
      Object.keys(state.hosts ?? {}).length,
      state.mode,
      state.me?.tokenExpiresAt ?? 0,
      state.me?.deviceId ?? "",
      state.me?.pairedAt ?? 0,
      state.me?.lastSeenAt ?? 0,
      state.me?.clientName ?? "",
      (Array.isArray(state.allowRules) ? state.allowRules : [])
        .map((rule) => `${rule?.ruleId ?? ""}:${rule?.revokedAt ?? ""}:${rule?.expiresAt ?? ""}`)
        .join(","),
    ].join("|");
    if (root.dataset.modalKey !== key) {
      root.dataset.modalKey = key;
      root.innerHTML = connectionModalHtml(state);
    }
    return;
  }
  closeModal();
}

function connectionModalHtml(state) {
  const info = connectionInfo(state.connection);
  const modeLabel = state.mode === "local" ? "本机 Host" : "云端网关";
  const pendingCount = Object.keys(state.pending ?? {}).length;
  const pushLabel =
    state.push === "webpush" ? "Web Push 已启用" : "不支持后台推送（需保持页面在前台）";
  const expiresHtml = state.me?.tokenExpiresAt
    ? `${escapeHtml(formatTime(state.me.tokenExpiresAt))}（<span data-expires-at="${escapeHtml(
        state.me.tokenExpiresAt,
      )}">${escapeHtml(formatCountdown(state.me.tokenExpiresAt, Date.now()))}</span>）`
    : "";
  const syncLabel = state.resyncInFlight
    ? "补拉中…"
    : state.cached
      ? "缓存显示中"
      : state.connection === "online"
        ? "实时"
        : "未同步";
  const allowRulesSection = allowRulesHtml(state.allowRules ?? [], Date.now(), {
    includeSession: true,
  });
  const device = state.me ?? {};
  const deviceName = String(device.clientName || device.clientId || "").trim();
  const deviceHtml =
    state.mode === "cloud" && (device.deviceId || deviceName)
      ? `<div><dt>当前设备</dt><dd>${escapeHtml(deviceName || "未命名设备")}${
          device.deviceId
            ? ` <span class="mono muted">(${escapeHtml(device.deviceId)})</span>`
            : ""
        }</dd></div>
        ${
          device.pairedAt
            ? `<div><dt>配对时间</dt><dd>${escapeHtml(formatDeviceTime(device.pairedAt))}</dd></div>`
            : ""
        }
        ${
          device.lastSeenAt
            ? `<div><dt>最近活跃</dt><dd>${escapeHtml(formatDeviceTime(device.lastSeenAt))}</dd></div>`
            : ""
        }`
      : "";
  return `<div class="modal-backdrop" data-modal="connection">
    <div class="modal-card" role="dialog" aria-label="连接状态">
      <div class="modal-head">
        <h3>连接状态</h3>
        <button type="button" class="btn subtle small" data-action="close-modal">关闭</button>
      </div>
      <dl class="info-list">
        <div><dt>状态</dt><dd><span class="tag">${escapeHtml(info.label)}</span> ${escapeHtml(
          info.hint,
        )}</dd></div>
        <div><dt>模式</dt><dd>${escapeHtml(modeLabel)}</dd></div>
        <div><dt>地址</dt><dd>${escapeHtml(state.baseUrl)}</dd></div>
        <div><dt>主机数</dt><dd>${escapeHtml(Object.keys(state.hosts ?? {}).length)}</dd></div>
        <div><dt>推送</dt><dd>${escapeHtml(pushLabel)}</dd></div>
        <div><dt>同步</dt><dd>${escapeHtml(syncLabel)}</dd></div>
        ${deviceHtml}
        ${pendingCount > 0 ? `<div><dt>待确认指令</dt><dd>${pendingCount}</dd></div>` : ""}
        ${expiresHtml ? `<div><dt>凭据有效期</dt><dd>${expiresHtml}</dd></div>` : ""}
        ${
          state.lastError
            ? `<div><dt>最近错误</dt><dd class="danger-text">${escapeHtml(
                state.lastError.message,
              )}</dd></div>`
            : ""
        }
      </dl>
      ${allowRulesSection ? `<div class="modal-rules">${allowRulesSection}</div>` : ""}
      <div class="modal-actions-grid">
        <button type="button" class="btn primary" data-action="conn-reconnect">立即重连</button>
        <button type="button" class="btn subtle" data-action="conn-resync"${
          state.connection !== "online" ? " disabled" : ""
        }>立即同步</button>
        <button type="button" class="btn danger-outline" data-action="conn-logout">${
          state.mode === "cloud" ? "解除配对并退出" : "断开连接"
        }</button>
      </div>
      <p class="hint muted">${
        state.mode === "cloud"
          ? "配对凭据仅在本设备加密保存（WebCrypto + IndexedDB），长期有效并自动续期；退到后台不会清除配对，点击“解除配对并退出”会撤销网关侧本设备凭据并清除本机凭据。"
          : "本机模式不保存令牌；请勿将本机 HTTP 端口暴露到不可信网络。"
      }</p>
    </div>
  </div>`;
}

function adapterChoices(state) {
  const choices = new Map();
  if (Array.isArray(localProbes)) {
    for (const adapter of localProbes) {
      if (adapter && typeof adapter.id === "string" && adapter.id) {
        choices.set(adapter.id, { id: adapter.id, label: adapter.displayName || adapter.id });
      }
    }
  }
  for (const session of Object.values(state?.sessions ?? {})) {
    if (session && typeof session.agent === "string" && session.agent && !choices.has(session.agent)) {
      choices.set(session.agent, { id: session.agent, label: session.agent });
    }
  }
  return [...choices.values()];
}

function newSessionModalHtml(state) {
  const hosts = buildHostList(state);
  const selectedHostId =
    modalDraft.hostId || activeHostId || (hosts[0]?.host.hostId ?? "");
  modalDraft.hostId = selectedHostId;
  const options = hosts
    .map((entry) => {
      const host = entry.host;
      const id = host.hostId;
      return `<option value="${escapeHtml(id)}"${id === selectedHostId ? " selected" : ""}>${escapeHtml(
        host.name || id,
      )}${entry.online ? "" : "（离线）"}</option>`;
    })
    .join("");
  return `<div class="modal-backdrop" data-modal="new-session">
    <div class="modal-card" role="dialog" aria-label="新建会话">
      <div class="modal-head">
        <h3>新建会话</h3>
        <button type="button" class="btn subtle small" data-action="close-modal">关闭</button>
      </div>
      <form id="new-session-form" class="form" novalidate>
        <label for="new-host">主机</label>
        <select id="new-host" name="hostId">${options || `<option value="">暂无主机</option>`}</select>
        <label for="new-agent">Agent 适配器</label>
        <input id="new-agent" name="agent" list="agent-options" autocomplete="off" placeholder="选择或输入适配器 ID" value="${escapeHtml(
          modalDraft.agent,
        )}" />
        <datalist id="agent-options"></datalist>
        <div id="new-adapter-caps" class="chips"></div>
        <p class="hint muted" id="new-adapter-hint"></p>
        <label for="new-project">项目路径</label>
        <input id="new-project" name="projectPath" placeholder="/path/to/project" value="${escapeHtml(
          modalDraft.projectPath,
        )}" />
        <label for="new-title">标题（可选）</label>
        <input id="new-title" name="title" maxlength="100" value="${escapeHtml(
          modalDraft.title,
        )}" />
        <label for="new-prompt">首条消息（可选）</label>
        <textarea id="new-prompt" name="initialPrompt" rows="2" maxlength="20000">${escapeHtml(
          modalDraft.initialPrompt,
        )}</textarea>
        <button type="submit" id="new-session-submit" class="btn primary block">创建</button>
      </form>
    </div>
  </div>`;
}

function updateNewSessionAdapterUi() {
  const state = core ? core.getState() : null;
  const dl = $("agent-options");
  if (!dl) return;
  const choices = adapterChoices(state);
  dl.innerHTML = choices
    .map((choice) => `<option value="${escapeHtml(choice.id)}">${escapeHtml(choice.label)}</option>`)
    .join("");
  const hostSel = $("new-host");
  if (hostSel && modalDraft.hostId && hostSel.value !== modalDraft.hostId) {
    hostSel.value = modalDraft.hostId;
  }
  const capsEl = $("new-adapter-caps");
  const hintEl = $("new-adapter-hint");
  if (!capsEl || !hintEl) return;
  const agentValue = ($("new-agent")?.value || "").trim();
  if (!agentValue) {
    capsEl.innerHTML = "";
    hintEl.textContent =
      Array.isArray(localProbes) && localProbes.length > 0
        ? "适配器列表来自主机探测；选择后会显示该适配器声明的能力。"
        : "可从已有会话使用的适配器中选择，或手动输入适配器 ID。";
    return;
  }
  const probe = Array.isArray(localProbes)
    ? localProbes.find((item) => item && item.id === agentValue)
    : null;
  if (probe && probe.capabilities) {
    capsEl.innerHTML =
      capabilityEntriesFromCaps(probe.capabilities)
        .map(
          (entry) =>
            `<span class="chip${entry.enabled ? "" : " off"}">${escapeHtml(entry.label)}</span>`,
        )
        .join("") +
      (probe.displayName
        ? `<span class="chip muted">${escapeHtml(probe.displayName)}</span>`
        : "");
    hintEl.textContent = "能力信息来自本机 Host 适配器探测。";
    return;
  }
  const sessionWithAgent = state
    ? Object.values(state.sessions ?? {}).find((session) => session && session.agent === agentValue)
    : null;
  if (sessionWithAgent) {
    capsEl.innerHTML = capabilityEntries(sessionWithAgent)
      .map(
        (entry) =>
          `<span class="chip${entry.enabled ? "" : " off"}">${escapeHtml(entry.label)}</span>`,
      )
      .join("");
    hintEl.textContent = "能力信息来自已有会话的适配器声明。";
    return;
  }
  capsEl.innerHTML = "";
  hintEl.textContent = "未找到该适配器的能力信息；请确认适配器 ID 正确。";
}

function openNewSessionModal() {
  if (!core) return;
  const state = core.getState();
  const actions = sessionActions(null, state.connection);
  if (!actions.canCreate) {
    showToast("连接不可用，暂不能新建会话");
    return;
  }
  const hosts = buildHostList(state);
  if (hosts.length === 0) {
    showToast("尚未注册主机");
    return;
  }
  modalDraft = {
    hostId: activeHostId || hosts[0].host.hostId,
    agent: "",
    projectPath: "",
    title: "",
    initialPrompt: "",
  };
  setModal({ type: "new-session" });
}

async function submitNewSession() {
  if (!core) return;
  const state = core.getState();
  if (state.connection !== "online") {
    showToast("连接不可用，暂不能新建会话");
    return;
  }
  const hostId = $("new-host")?.value || "";
  const agent = ($("new-agent")?.value || "").trim();
  const projectPath = ($("new-project")?.value || "").trim();
  const title = ($("new-title")?.value || "").trim();
  const initialPrompt = ($("new-prompt")?.value || "").trim();
  if (!hostId) {
    showToast("请选择目标主机");
    return;
  }
  if (!agent) {
    showToast("请填写或选择 Agent 适配器");
    $("new-agent")?.focus();
    return;
  }
  if (!projectPath) {
    showToast("请填写项目路径");
    $("new-project")?.focus();
    return;
  }
  const submitBtn = $("new-session-submit");
  if (submitBtn) {
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    submitBtn.textContent = "创建中…";
  }
  try {
    const ack = await core.newSession({
      hostId,
      agent,
      projectPath,
      ...(title ? { title } : {}),
      ...(initialPrompt ? { initialPrompt } : {}),
    });
    activeHostId = hostId;
    closeModal();
    showToast("已请求新建会话");
    const result = ack && typeof ack.result === "object" && ack.result ? ack.result : null;
    const newSessionId =
      result && typeof result.sessionId === "string" ? result.sessionId : null;
    if (newSessionId && core.getState().sessions[newSessionId]) {
      openSession(newSessionId);
    } else {
      selectedSessionId = null;
      mainListMode = "sessions";
      showListView();
      scheduleRender();
    }
  } catch (err) {
    showToast(err?.message || "新建会话失败");
    const btn = $("new-session-submit");
    if (btn && document.body.contains(btn)) {
      btn.disabled = false;
      btn.textContent = "创建";
    }
  }
}

function openHighRiskModal(approvalId) {
  if (!core) return;
  const state = core.getState();
  const approval = state.approvals?.[approvalId];
  if (!approval) {
    showToast("审批不存在或已处理");
    scheduleRender();
    return;
  }
  if (approval.status !== "pending") {
    showToast(`审批已处理：${approvalStatusLabel(approval.status)}`);
    scheduleRender();
    return;
  }
  if (isApprovalExpired(approval, Date.now())) {
    showToast("审批已过期");
    scheduleRender();
    return;
  }
  if (approval.risk !== "high") {
    void handleApprovalAction("approve", approvalId, approval.revision);
    return;
  }
  setModal({ type: "high-risk", approvalId, revision: approval.revision });
}

function collectMobileAskAnswers(card, approval) {
  const parsed = parseAskUserQuestion(approval);
  if (!parsed.isAsk || !parsed.valid) return { ok: false, answers: {}, missing: [] };
  const stateByIndex = parsed.questions.map((_, index) => {
    const selected = [...card.querySelectorAll(`.ask-option-input[data-question-index="${index}"]`)]
      .filter((input) => input.checked)
      .map((input) => input.value);
    const otherInput = card.querySelector(`.ask-other-input[data-question-index="${index}"]`);
    return { selected, other: otherInput?.value ?? "" };
  });
  return buildAskUserAnswers(parsed.questions, stateByIndex);
}

async function submitAskAnswers(approvalId, uiRevision, button) {
  if (!core || !approvalId) return;
  const state = core.getState();
  const approval = state.approvals?.[approvalId];
  if (!approval) {
    showToast("审批不存在或已处理");
    scheduleRender();
    return;
  }
  const card = button?.closest?.(".approval-card") || null;
  if (!card) return;
  const collected = collectMobileAskAnswers(card, approval);
  if (!collected.ok) {
    showToast(collected.missing.length ? "请回答全部问题后再提交" : "问题内容无法解析，仅可拒绝该请求");
    return;
  }
  await handleApprovalAction("approve", approvalId, uiRevision, {
    answers: collected.answers,
    successMessage: "已提交回答",
  });
}

async function handleApprovalAction(action, approvalId, uiRevision, extra = {}) {
  if (!core) return;
  const state = core.getState();
  if (state.connection !== "online") {
    showToast("连接不可用，暂时无法审批");
    return;
  }
  const approval = state.approvals?.[approvalId];
  if (!approval) {
    showToast("审批不存在或已处理");
    scheduleRender();
    return;
  }
  if (approval.status !== "pending") {
    showToast(`审批已处理：${approvalStatusLabel(approval.status)}`);
    scheduleRender();
    return;
  }
  if (isApprovalExpired(approval, Date.now())) {
    showToast("审批已过期");
    scheduleRender();
    return;
  }
  if (uiRevision && Number(uiRevision) !== approval.revision) {
    showToast("审批内容已更新，请核对最新内容");
    scheduleRender();
    return;
  }
  const session = state.sessions?.[approval.sessionId];
  const host = session ? state.hosts?.[session.hostId] : null;
  if (host && host.status !== "online") {
    showToast("主机离线，暂时无法审批");
    return;
  }
  if (action === "always_allow") {
    if (!core.canAlwaysAllow(approvalId)) {
      showToast(approval.risk === "high" ? "高危命令不可总是允许" : "当前不可总是允许");
      return;
    }
  } else if (!core.canApprove(approvalId)) {
    showToast("当前不可审批");
    return;
  }
  const key = `${approvalId}:${action}`;
  if (approvalBusy.has(key)) return;
  approvalBusy.add(key);
  try {
    if (action === "approve") {
      await core.approve(approvalId, extra?.answers ? { answers: extra.answers } : undefined);
    } else if (action === "reject") await core.reject(approvalId);
    else if (action === "always_allow") await core.alwaysAllow(approvalId);
    showToast(
      extra?.successMessage ||
        (action === "approve" ? "已批准" : action === "reject" ? "已拒绝" : "已允许并记住"),
    );
  } catch (err) {
    showToast(err?.message || "审批操作失败");
  } finally {
    approvalBusy.delete(key);
    scheduleOverviewLocalRefresh();
    scheduleRender();
  }
}

function bindHoldButton(approval) {
  stopHold();
  const btn = $("hold-approve-btn");
  if (!btn) return;
  const machine = createLongPressMachine({ durationMs: 1500 });
  let raf = null;
  let completed = false;
  const labelEl = btn.querySelector(".hold-label");
  const setProgress = (progress) => {
    btn.style.setProperty("--hold-progress", String(progress));
  };
  const stopRaf = () => {
    if (raf !== null) {
      cancelAnimationFrame(raf);
      raf = null;
    }
  };
  const resetUi = () => {
    stopRaf();
    setProgress(0);
    btn.classList.remove("holding");
    if (labelEl) labelEl.textContent = "按住 1.5 秒批准";
  };
  const cancel = () => {
    machine.cancel();
    resetUi();
  };
  const tick = (timestamp) => {
    if (completed || !machine.active) {
      resetUi();
      return;
    }
    const result = machine.update(timestamp);
    setProgress(result.progress);
    if (result.completed) {
      completed = true;
      stopRaf();
      const state = core ? core.getState() : null;
      const current = state?.approvals?.[approval.approvalId];
      if (!current || current.status !== "pending") {
        resetUi();
        renderModal(state);
        return;
      }
      if (current.revision !== approval.revision) {
        resetUi();
        activeModal = { type: "high-risk", approvalId: approval.approvalId, revision: current.revision };
        renderModal(state);
        showToast("审批内容已更新，请重新确认", 3200);
        return;
      }
      void completeHighRisk(approval.approvalId, approval.revision);
      return;
    }
    raf = requestAnimationFrame(tick);
  };
  const start = (event) => {
    if (event && typeof event.button === "number" && event.button !== 0) return;
    if (activeModal?.type !== "high-risk" || completed) return;
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    const state = core ? core.getState() : null;
    const current = state?.approvals?.[approval.approvalId];
    if (!current || current.status !== "pending") {
      closeModal();
      showToast("审批已处理或不存在");
      scheduleRender();
      return;
    }
    if (isApprovalExpired(current, Date.now())) {
      closeModal();
      showToast("审批已过期");
      scheduleRender();
      return;
    }
    if (current.revision !== approval.revision) {
      activeModal = { type: "high-risk", approvalId: approval.approvalId, revision: current.revision };
      renderModal(state);
      showToast("审批内容已更新，请重新确认", 3200);
      return;
    }
    if (state?.connection !== "online") {
      showToast("连接不可用，暂时无法审批");
      return;
    }
    const session = state.sessions?.[current.sessionId];
    const host = session ? state.hosts?.[session.hostId] : null;
    if (host && host.status !== "online") {
      showToast("主机离线，暂时无法审批");
      return;
    }
    completed = false;
    btn.classList.add("holding");
    if (labelEl) labelEl.textContent = "继续按住以批准…";
    machine.start(performance.now());
    setProgress(0);
    try {
      if (typeof btn.setPointerCapture === "function" && event?.pointerId !== undefined) {
        btn.setPointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
    stopRaf();
    raf = requestAnimationFrame(tick);
  };
  const end = () => {
    if (!completed) cancel();
  };
  btn.addEventListener("pointerdown", start);
  btn.addEventListener("pointerup", end);
  btn.addEventListener("pointercancel", end);
  btn.addEventListener("pointerleave", end);
  btn.addEventListener("lostpointercapture", end);
  btn.addEventListener("contextmenu", (event) => event.preventDefault());
  btn.addEventListener("keydown", (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (event.repeat) return;
    start(event);
  });
  btn.addEventListener("keyup", (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    end();
  });
  btn.addEventListener("blur", () => {
    if (!completed) cancel();
  });
  holdCleanup = cancel;
}

async function completeHighRisk(approvalId, modalRevision) {
  stopHold();
  if (!core) return;
  const state = core.getState();
  const approval = state.approvals?.[approvalId];
  if (!approval || approval.status !== "pending") {
    closeModal();
    showToast("审批已处理或不存在");
    scheduleRender();
    return;
  }
  if (approval.revision !== modalRevision) {
    activeModal = { type: "high-risk", approvalId, revision: approval.revision };
    const root = $("modal-root");
    if (root) root.dataset.modalKey = "";
    renderModal(state);
    showToast("审批内容已更新，请重新确认", 3200);
    return;
  }
  if (isApprovalExpired(approval, Date.now())) {
    closeModal();
    showToast("审批已过期");
    scheduleRender();
    return;
  }
  if (state.connection !== "online") {
    showToast("连接不可用，暂时无法审批");
    return;
  }
  const session = state.sessions?.[approval.sessionId];
  const host = session ? state.hosts?.[session.hostId] : null;
  if (host && host.status !== "online") {
    showToast("主机离线，暂时无法审批");
    return;
  }
  closeModal();
  try {
    await core.approve(approvalId);
    showToast("已批准高危操作");
  } catch (err) {
    showToast(err?.message || "审批操作失败");
  }
  scheduleOverviewLocalRefresh();
  scheduleRender();
}

async function doManualResync() {
  if (!core) return;
  const target = core;
  closeModal();
  try {
    await target.resync();
    showToast("已同步最新事件");
  } catch (err) {
    showToast(err?.message || "同步失败");
  }
  scheduleRender();
}

async function revokeAllowRule(ruleId, sessionId, button) {
  if (!core || !ruleId) return;
  const state = core.getState();
  if (state.connection !== "online") {
    showToast("连接不可用，暂时无法撤销规则");
    return;
  }
  const rule = (Array.isArray(state.allowRules) ? state.allowRules : []).find(
    (item) => item && item.ruleId === ruleId,
  );
  const sid = sessionId || rule?.sessionId || undefined;
  if (revokeBusy.has(ruleId)) return;
  revokeBusy.add(ruleId);
  if (button) {
    button.disabled = true;
    button.textContent = "撤销中…";
  }
  try {
    await core.revokeAllow(ruleId, sid);
    showToast("已撤销放行规则");
  } catch (err) {
    showToast(err?.message || "撤销放行规则失败");
  } finally {
    revokeBusy.delete(ruleId);
    scheduleRender();
  }
}

function onDocumentClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const actionEl = target.closest("[data-action]");
  if (actionEl) {
    const action = actionEl.getAttribute("data-action") || "";
    const approvalId = actionEl.getAttribute("data-approval-id");
    const revision = Number(actionEl.getAttribute("data-revision") || 0);
    if (action === "switch-main-view") {
      event.preventDefault();
      mainListMode = actionEl.getAttribute("data-main-view") === "sessions" ? "sessions" : "overview";
      selectedSessionId = null;
      if (mainListMode === "sessions") showListView();
      else showOverviewView();
      if (mainListMode === "overview" && currentMode === "local" && !overviewLocalLoadedAt) {
        void refreshOverviewLocal(false);
      }
      scheduleRender();
      return;
    }
    if (action === "refresh-overview") {
      event.preventDefault();
      void refreshOverviewData(true);
      return;
    }
    if (action === "load-more-overview") {
      event.preventDefault();
      void loadMoreOverview();
      return;
    }
    if (action === "open-overview") {
      event.preventDefault();
      void openOverviewEntry(actionEl);
      return;
    }
    if (action === "approve" || action === "reject" || action === "always_allow") {
      event.preventDefault();
      if (approvalId) void handleApprovalAction(action, approvalId, revision);
      return;
    }
    if (action === "submit-answers") {
      event.preventDefault();
      if (approvalId) void submitAskAnswers(approvalId, revision, actionEl);
      return;
    }
    if (action === "open-high-risk") {
      event.preventDefault();
      if (approvalId) openHighRiskModal(approvalId);
      return;
    }
    if (action === "close-modal") {
      event.preventDefault();
      closeModal();
      return;
    }
    if (action === "conn-reconnect") {
      event.preventDefault();
      closeModal();
      if (core) {
        core.reconnect();
        showToast("正在重连…");
      }
      return;
    }
    if (action === "conn-resync") {
      event.preventDefault();
      void doManualResync();
      return;
    }
    if (action === "conn-logout") {
      event.preventDefault();
      void logout(
        currentMode === "cloud"
          ? "已解除配对并退出，本设备配对凭据已撤销。"
          : "已断开连接。",
      );
      return;
    }
    if (action === "revoke-allow") {
      event.preventDefault();
      const ruleId = actionEl.getAttribute("data-rule-id") || "";
      const sessionId = actionEl.getAttribute("data-session-id") || undefined;
      if (ruleId) void revokeAllowRule(ruleId, sessionId, actionEl);
      return;
    }
  }
  const globalEl = target.closest("[data-global-action]");
  if (globalEl) {
    const action = globalEl.getAttribute("data-global-action");
    if (action === "retry") {
      event.preventDefault();
      if (core) {
        core.reconnect();
        showToast("正在重试连接…");
      }
      return;
    }
  }
  if (target.classList.contains("modal-backdrop")) {
    if (activeModal?.type !== "high-risk") closeModal();
  }
}

async function onDocumentSubmit(event) {
  const form = event.target;
  if (!form || form.id !== "new-session-form") return;
  event.preventDefault();
  await submitNewSession();
}

function onDocumentInput(event) {
  const target = event.target;
  const id = target && target.id;
  if (!id) return;
  const value = target.value ?? "";
  if (
    id === "cloud-url" ||
    id === "pair-code" ||
    id === "client-name" ||
    id === "local-url"
  ) {
    clearConnectMessages();
    return;
  }
  if (id === "new-host") {
    modalDraft.hostId = value;
    return;
  }
  if (id === "new-agent") {
    modalDraft.agent = value;
    updateNewSessionAdapterUi();
    return;
  }
  if (id === "new-project") {
    modalDraft.projectPath = value;
    return;
  }
  if (id === "new-title") {
    modalDraft.title = value;
    return;
  }
  if (id === "new-prompt") {
    modalDraft.initialPrompt = value;
    return;
  }
  if (id === "overview-search") {
    overviewSearch = value;
    overviewVisibleCount = OVERVIEW_PAGE_SIZE;
    if (core) renderOverview(core.getState());
    return;
  }
  if (id === "composer-input") {
    autoGrow(target);
    updateComposer();
  }
}

function onDocumentChange(event) {
  const target = event.target;
  const id = target && target.id;
  if (!id) return;
  if (id === "overview-status-filter") {
    overviewStatusFilter = target.value || "all";
    overviewVisibleCount = OVERVIEW_PAGE_SIZE;
    if (core) renderOverview(core.getState());
  } else if (id === "overview-cli-filter") {
    overviewCliFilter = target.value || "all";
    overviewVisibleCount = OVERVIEW_PAGE_SIZE;
    if (core) renderOverview(core.getState());
  }
}

function onDocumentFocusOut(event) {
  if (!overviewDeferredRender) return;
  const listEl = $("overview-list");
  if (!listEl) return;
  const next = event.relatedTarget;
  if (next && listEl.contains(next)) return;
  if (event.target && listEl.contains(event.target)) {
    setTimeout(() => {
      if (overviewDeferredRender && core) renderOverview(core.getState());
    }, 0);
  }
}

function onDocumentKeyDown(event) {
  if (event.key !== "Enter" && event.key !== " ") return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (target.closest("button, input, textarea, select, a")) return;
  const card = target.closest('.overview-card-main[data-action="open-overview"]');
  if (!card) return;
  event.preventDefault();
  void openOverviewEntry(card);
}

function onVisibilityChange() {
  if (document.hidden) return;
  if (!core) return;
  const state = core.getState();
  if (["online", "reconnecting", "connecting"].includes(state.connection)) {
    core.resume();
  }
  if (
    state.mode === "cloud" &&
    state.connection === "online" &&
    typeof core.refreshSession === "function"
  ) {
    void core.refreshSession().catch(() => {});
  }
  if (currentMode === "local" && overviewLocalLoadedAt !== null) {
    void refreshOverviewLocal(false);
  }
  scheduleRender();
}

async function disposeCore() {
  if (unsubscribe) {
    try {
      unsubscribe();
    } catch {
      // ignore
    }
    unsubscribe = null;
  }
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  stopOverviewPolling();
  closeModal();
  const old = core;
  core = null;
  if (old) {
    try {
      await Promise.resolve(old.flushCache());
    } catch {
      // ignore
    }
    try {
      old.dispose();
    } catch {
      // ignore
    }
  }
}

function scheduleAuthRequired(error) {
  if (authHandling) return;
  authHandling = true;
  setTimeout(() => {
    void handleAuthRequiredNow(error);
  }, 0);
}

async function handleAuthRequiredNow(error) {
  const mode = currentMode;
  const baseUrl = currentBaseUrl;
  if (!core && !mode) {
    authHandling = false;
    return;
  }
  await disposeCore();
  if (mode === "cloud" && baseUrl) {
    try {
      await clearCredentials(baseUrl);
    } catch {
      // ignore
    }
  }
  currentMode = null;
  currentBaseUrl = null;
  selectedSessionId = null;
  activeHostId = null;
  settings.mode = "";
  saveSettings(settings);
  uiMode = mode === "local" ? "local" : "cloud";
  authHandling = false;
  showConnectView();
  showConnectNotice(
    `配对或连接已失效：${error?.message || "请重新验证"}。${
      mode === "cloud" ? "请重新生成配对码并配对。" : ""
    }`,
  );
}

async function logout(message) {
  const mode = currentMode;
  const baseUrl = currentBaseUrl;
  const activeCore = core;
  if (mode === "cloud" && activeCore && typeof activeCore.revokeSession === "function") {
    try {
      await activeCore.revokeSession();
    } catch {
      // 即使服务端撤销失败也继续清理本地凭据
    }
  }
  await disposeCore();
  if (mode === "cloud" && baseUrl) {
    try {
      await clearCredentials(baseUrl);
    } catch {
      // ignore
    }
  }
  currentMode = null;
  currentBaseUrl = null;
  selectedSessionId = null;
  activeHostId = null;
  settings.mode = "";
  saveSettings(settings);
  uiMode = mode === "local" ? "local" : "cloud";
  showConnectView();
  showConnectNotice(message || "已断开连接。");
}

async function startCoreConnection({ mode, baseUrl, creds }) {
  const seq = ++connectionSeq;
  await disposeCore();
  if (seq !== connectionSeq) return;
  if (typeof normalizeBaseUrl !== "function" || typeof createCore !== "function") {
    throw new Error("core-sdk 未加载");
  }
  const normalized = normalizeBaseUrl(baseUrl).httpBase;
  const clientId = (creds && creds.clientId) || settings.clientId;
  const clientName = (creds && creds.clientName) || settings.clientName || undefined;
  const cache = createCacheAdapter(normalized);
  const options = {
    mode,
    baseUrl: normalized,
    clientId,
    clientName,
    cache,
    onAuthRequired: (error) => scheduleAuthRequired(error),
  };
  const localToken = mode === "local" ? localTokenFor(normalized) : "";
  const token = mode === "cloud" ? creds?.token : localToken || creds?.token;
  if (token) options.token = token;
  const nextCore = createCore(options);
  if (seq !== connectionSeq) {
    try {
      nextCore.dispose();
    } catch {
      // ignore
    }
    return;
  }
  core = nextCore;
  currentMode = mode;
  currentBaseUrl = normalized;
  selectedSessionId = null;
  activeHostId = null;
  mainListMode = "overview";
  resetOverviewState();
  lastRenderedSessionId = null;
  lastMessageCount = -1;
  pendingScrollToBottom = false;
  messageFollow.reset();
  unsubscribe = core.subscribe(() => scheduleRender());
  $("connect-view").classList.add("hidden");
  $("main-view").classList.remove("hidden");
  $("connect-error").classList.add("hidden");
  $("connect-notice").classList.add("hidden");
  renderHeader(core.getState());
  if (tickTimer === null) tickTimer = setInterval(updateCountdowns, 1000);
  try {
    await core.restoreCache();
  } catch {
    // ignore
  }
  if (seq !== connectionSeq || core !== nextCore) return;
  if (token && creds && (creds.tokenExpiresAt !== undefined || creds.deviceId)) {
    nextCore.setCredentials({
      token,
      clientId,
      clientName,
      ...(Array.isArray(creds.hostIds) ? { hostIds: creds.hostIds } : {}),
      tokenExpiresAt: creds.tokenExpiresAt,
      ...(creds.deviceId ? { deviceId: creds.deviceId } : {}),
      ...(creds.pairedAt !== undefined ? { pairedAt: creds.pairedAt } : {}),
      ...(creds.lastSeenAt !== undefined ? { lastSeenAt: creds.lastSeenAt } : {}),
    });
  }
  scheduleRender();
  core.connect();
  if (mode === "local") {
    startOverviewPolling(normalized);
    void refreshOverviewLocal(true);
  }
}

function loadLocalProbes(baseUrl) {
  localProbes = null;
  try {
    const token = localTokenFor(baseUrl);
    fetch(`${baseUrl}/api/probes`, {
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (currentMode !== "local" || currentBaseUrl !== baseUrl) return;
        if (data && Array.isArray(data.adapters)) {
          localProbes = data.adapters;
          if ($("new-agent")) updateNewSessionAdapterUi();
        }
      })
      .catch(() => {});
  } catch {
    // ignore
  }
}

async function onCloudSubmit(event) {
  event.preventDefault();
  if (!pairDevice || typeof normalizeBaseUrl !== "function") {
    showConnectError("未加载 core-sdk（/sdk/core-sdk.js），请先在仓库根目录执行 pnpm build 后刷新。");
    return;
  }
  if (connectBusy) return;
  const rawUrl = $("cloud-url").value.trim();
  const code = $("pair-code").value.trim();
  const clientName = $("client-name").value.trim();
  clearConnectMessages();
  if (!rawUrl) {
    showConnectError("请输入网关地址");
    return;
  }
  if (!/^\d{6}$/.test(code)) {
    showConnectError("配对码需为 6 位数字");
    return;
  }
  let normalized;
  try {
    normalized = normalizeBaseUrl(rawUrl).httpBase;
  } catch (err) {
    showConnectError(err?.message || "网关地址无效");
    return;
  }
  connectBusy = true;
  const btn = $("pair-btn");
  setBusy(btn, true, "配对中…");
  try {
    const pair = await pairDevice({
      baseUrl: normalized,
      code,
      clientName: clientName || undefined,
      clientId: settings.clientId,
    });
    if (!pair || typeof pair.token !== "string" || !pair.token) {
      throw new Error("配对响应无效");
    }
    settings.clientId = pair.clientId || settings.clientId;
    settings.clientName = clientName || settings.clientName || "";
    settings.cloudUrl = normalized;
    settings.mode = "cloud";
    saveSettings(settings);
    const deviceId = pair.deviceId || pair.device?.deviceId || "";
    const creds = {
      token: pair.token,
      clientId: settings.clientId,
      ...(settings.clientName ? { clientName: settings.clientName } : {}),
      hostIds: Array.isArray(pair.hostIds) ? pair.hostIds : [],
      tokenExpiresAt: pair.expiresAt,
      ...(deviceId ? { deviceId } : {}),
      ...(pair.device?.pairedAt !== undefined ? { pairedAt: pair.device.pairedAt } : {}),
      ...(pair.device?.lastSeenAt !== undefined ? { lastSeenAt: pair.device.lastSeenAt } : {}),
    };
    let persisted = false;
    let storageNote = "";
    if (secureStorageAvailable()) {
      try {
        await clearAllCredentials();
        await saveCredentials(normalized, creds);
        persisted = true;
      } catch (err) {
        storageNote = err instanceof Error ? err.message : String(err);
      }
    } else {
      storageNote = "当前浏览器不是安全上下文或不支持 WebCrypto";
    }
    await startCoreConnection({ mode: "cloud", baseUrl: normalized, creds });
    $("pair-code").value = "";
    if (!persisted) {
      showToast(`${storageNote}，配对凭据仅保存在内存中，刷新后需重新配对。`, 4200);
    }
  } catch (err) {
    showConnectError(err?.message || "配对失败");
  } finally {
    connectBusy = false;
    setBusy(btn, false);
  }
}

async function onLocalSubmit(event) {
  event.preventDefault();
  if (typeof normalizeBaseUrl !== "function" || typeof createCore !== "function") {
    showConnectError("未加载 core-sdk（/sdk/core-sdk.js），请先在仓库根目录执行 pnpm build 后刷新。");
    return;
  }
  if (connectBusy) return;
  const rawUrl = $("local-url").value.trim() || window.location.origin;
  clearConnectMessages();
  let normalized;
  try {
    normalized = normalizeBaseUrl(rawUrl).httpBase;
  } catch (err) {
    showConnectError(err?.message || "本机地址无效");
    return;
  }
  connectBusy = true;
  const btn = $("local-btn");
  setBusy(btn, true, "连接中…");
  try {
    settings.mode = "local";
    settings.localUrl = normalized;
    saveSettings(settings);
    loadLocalProbes(normalized);
    await startCoreConnection({ mode: "local", baseUrl: normalized, creds: null });
  } catch (err) {
    showConnectError(err?.message || "连接失败");
  } finally {
    connectBusy = false;
    setBusy(btn, false);
  }
}

function bindEvents() {
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => setMode(btn.getAttribute("data-mode") || "cloud"));
  });
  $("cloud-form").addEventListener("submit", onCloudSubmit);
  $("local-form").addEventListener("submit", onLocalSubmit);
  $("conn-pill").addEventListener("click", () => {
    if (!core) return;
    setModal({ type: "connection" });
  });
  $("back-btn").addEventListener("click", onBack);
  $("resume-btn").addEventListener("click", () => void handleSessionAction("resume"));
  $("stop-btn").addEventListener("click", () => void handleSessionAction("stop"));
  $("new-session-btn").addEventListener("click", openNewSessionModal);
  $("composer").addEventListener("submit", onComposerSubmit);
  const messagesEl = $("messages");
  const touchY = (event) => event.touches?.[0]?.clientY ?? null;
  messagesEl.addEventListener(
    "touchstart",
    (event) => messageFollow.touchStart(touchY(event)),
    { passive: true },
  );
  messagesEl.addEventListener(
    "touchmove",
    (event) => {
      messageFollow.touchMove(touchY(event));
    },
    { passive: true },
  );
  messagesEl.addEventListener("touchend", () => messageFollow.touchEnd(), { passive: true });
  messagesEl.addEventListener("touchcancel", () => messageFollow.touchEnd(), { passive: true });
  messagesEl.addEventListener(
    "wheel",
    (event) => {
      messageFollow.wheel(event.deltaY);
    },
    { passive: true },
  );
  messagesEl.addEventListener(
    "scroll",
    () => {
      messageFollow.onScroll({
        scrollHeight: messagesEl.scrollHeight,
        scrollTop: messagesEl.scrollTop,
        clientHeight: messagesEl.clientHeight,
      });
    },
    { passive: true },
  );
  $("composer-input").addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      $("composer").requestSubmit();
    }
  });
  $("error-dismiss").addEventListener("click", () => {
    if (core) {
      core.clearError();
      scheduleRender();
    }
  });
  $("host-tabs").addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest("[data-host-id]") : null;
    if (!btn) return;
    const hostId = btn.getAttribute("data-host-id");
    if (hostId) {
      activeHostId = hostId;
      scheduleRender();
    }
  });
  $("session-list").addEventListener("click", (event) => {
    const card = event.target instanceof Element ? event.target.closest(".session-card") : null;
    if (!card) return;
    openSession(card.getAttribute("data-session-id") || "");
  });
  $("session-list").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const card = event.target instanceof Element ? event.target.closest(".session-card") : null;
    if (!card) return;
    event.preventDefault();
    openSession(card.getAttribute("data-session-id") || "");
  });
  document.addEventListener("click", onDocumentClick);
  document.addEventListener("submit", onDocumentSubmit);
  document.addEventListener("input", onDocumentInput);
  document.addEventListener("change", onDocumentChange);
  document.addEventListener("focusout", onDocumentFocusOut);
  document.addEventListener("keydown", onDocumentKeyDown);
  document.addEventListener("visibilitychange", onVisibilityChange);
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (!window.isSecureContext) return;
  let registration = null;
  let refreshing = false;
  let updateInFlight = false;
  let hadController = Boolean(navigator.serviceWorker.controller);

  const activateWaiting = (reg) => {
    if (reg && reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" });
  };
  const checkForUpdate = async () => {
    if (!registration || updateInFlight) return;
    updateInFlight = true;
    try {
      await registration.update();
      activateWaiting(registration);
    } catch {
      // 离线或暂时不可达时，下次恢复前台再检查
    } finally {
      updateInFlight = false;
    }
  };
  const register = async () => {
    try {
      registration = await navigator.serviceWorker.register("/sw.js", {
        updateViaCache: "none",
      });
    } catch {
      return;
    }
    activateWaiting(registration);
    registration.addEventListener("updatefound", () => {
      const installing = registration?.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && navigator.serviceWorker.controller) {
          installing.postMessage({ type: "SKIP_WAITING" });
        }
      });
    });
    void checkForUpdate();
  };

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void checkForUpdate();
  });
  window.addEventListener("online", () => void checkForUpdate());
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void checkForUpdate();
  });
  window.setInterval(() => {
    if (!document.hidden) void checkForUpdate();
  }, 5 * 60 * 1000);

  if (document.readyState === "complete") void register();
  else window.addEventListener("load", () => void register(), { once: true });
}

async function tryAutoConnect() {
  if (settings.mode === "cloud" && settings.cloudUrl) {
    let normalized = "";
    try {
      normalized = normalizeBaseUrl(settings.cloudUrl).httpBase;
    } catch {
      normalized = "";
    }
    if (normalized) {
      const saved = await loadCredentials(normalized);
      if (saved && typeof saved.token === "string" && saved.token) {
        try {
          showConnectNotice("正在恢复已配对连接…");
          await startCoreConnection({ mode: "cloud", baseUrl: normalized, creds: saved });
          return;
        } catch (err) {
          showConnectError(`自动恢复配对失败：${err?.message || err}`);
        }
      }
    }
  } else if (settings.mode === "local" && settings.localUrl) {
    try {
      const normalized = normalizeBaseUrl(settings.localUrl).httpBase;
      loadLocalProbes(normalized);
      await startCoreConnection({ mode: "local", baseUrl: normalized, creds: null });
      return;
    } catch (err) {
      showConnectError(`连接本机 Host 失败：${err?.message || err}`);
    }
  }
  showConnectView();
}

async function boot() {
  settings = loadSettings();
  if (!settings.clientId) {
    settings.clientId = generateClientId();
    saveSettings(settings);
  }
  prefillConnectForm();
  uiMode =
    settings.mode === "local" || settings.mode === "cloud"
      ? settings.mode
      : isLocalOrigin(window.location.hostname)
        ? "local"
        : "cloud";
  applyModeUi();
  bindEvents();
  registerServiceWorker();
  if (!createCore || !normalizeBaseUrl) {
    showConnectError(
      "未能加载 core-sdk（/sdk/core-sdk.js）。请在仓库根目录执行 pnpm build 后刷新页面。",
    );
    return;
  }
  await tryAutoConnect();
}

boot().catch((err) => {
  showConnectView();
  showConnectError(err instanceof Error ? err.message : String(err));
});
