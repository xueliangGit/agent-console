import {
  OVERVIEW_PAGE_SIZE,
  applyMessageEvent,
  approvalAnswersText,
  approvalCardHtml,
  approvalSummaryText,
  buildAskUserAnswers,
  buildDashboardActivity,
  buildEndedInfo,
  buildOverviewEntries,
  createThrottler,
  endedInfoText,
  escapeHtml as esc,
  filterLocalSessions,
  filterOverviewEntries,
  finalizeOpenMessages,
  localCliFilterOptionsHtml,
  localCliMeta,
  localLoadMoreHtml,
  localSessionCardHtml,
  localSessionCounts,
  messageStateLabel,
  overviewActivityHtml,
  overviewApprovalQueueHtml,
  overviewCliChartHtml,
  overviewCliOptionsHtml,
  overviewCommunicationHint,
  overviewCounts,
  overviewEntryCardHtml,
  overviewHostsHtml,
  overviewInfraStats,
  overviewStatusChartHtml,
  overviewSummaryHtml,
  paginateOverviewEntries,
  parseAskUserQuestion,
  resumeBlockedReason,
  sendBlockedReason,
  sortOverviewEntries,
} from "./ui-logic.js";

const state = {
  ws: null,
  connected: false,
  hostId: null,
  host: null,
  hosts: [],
  devices: [],
  devicesError: "",
  sessions: new Map(),
  approvals: new Map(),
  adapters: [],
  selected: null,
  messages: new Map(),
  tools: new Map(),
  diffs: new Map(),
  events: new Map(),
  seenEvents: new Set(),
  allowRules: [],
  pending: new Map(),
  drafts: new Map(),
  ended: new Map(),
  reconnectDelay: 500,
  heartbeatTimer: null,
  localSessions: [],
  localSessionErrors: [],
  localCliFilter: "all",
  localSessionsFilter: "all",
  localSessionsRequestSeq: 0,
  localSessionsLoadedAt: null,
  localSessionsLoading: false,
  localSessionsLoadingMore: false,
  localSessionsTotal: 0,
  localSessionsHasMore: false,
  localSessionsCounts: null,
  localRefreshTimer: null,
  clockTimer: null,
  pendingRender: false,
  pendingLocalRefresh: false,
  view: "overview",
  overviewStatusFilter: "all",
  overviewCliFilter: "all",
  overviewSearch: "",
  overviewVisibleCount: OVERVIEW_PAGE_SIZE,
  overviewDeferredRender: false,
  overviewLocalSessions: [],
  overviewLocalErrors: [],
  overviewLocalStatusCounts: null,
  overviewLocalCounts: null,
  overviewLocalTotal: 0,
  overviewLocalHasMore: false,
  overviewLocalLoadedAt: null,
  overviewLocalRequestSeq: 0,
  overviewLocalLoading: false,
  overviewLocalLoadingMore: false,
};

const LOCAL_SESSIONS_PAGE_SIZE = 100;
const LOCAL_REFRESH_INTERVAL_MS = 60_000;

const $ = (id) => document.getElementById(id);

function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `id_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

function showNotice(text, isError = false) {
  const el = $("notice");
  if (!text) {
    el.classList.add("hidden");
    return;
  }
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.classList.remove("hidden");
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => el.classList.add("hidden"), 6000);
}

function localToken() {
  return document.querySelector('meta[name="agent-console-local-token"]')?.content || "";
}

function authHeaders(extra = {}) {
  const token = localToken();
  return token ? { ...extra, authorization: `Bearer ${token}` } : extra;
}

function wsUrl() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const token = localToken();
  const base = `${proto}//${location.host}/ws`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

function isPageVisible() {
  return document.visibilityState !== "hidden";
}

function stopHeartbeat() {
  if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = null;
}

function startHeartbeat() {
  stopHeartbeat();
  if (!state.connected || !isPageVisible()) return;
  state.heartbeatTimer = setInterval(() => {
    if (!state.connected || !isPageVisible()) return;
    if (state.ws?.readyState === WebSocket.OPEN) {
      sendEnvelope("ping", { ts: Date.now() });
    }
  }, 15000);
}

function stopLocalRefreshTimer() {
  if (state.localRefreshTimer) clearInterval(state.localRefreshTimer);
  state.localRefreshTimer = null;
}

function startLocalRefreshTimer() {
  if (state.localRefreshTimer || !isPageVisible()) return;
  state.localRefreshTimer = setInterval(() => {
    if (!state.connected || !isPageVisible()) return;
    if (state.view === "overview") {
      void refreshOverviewLocal(false);
      void refreshDevices();
    } else {
      void refreshLocalSessions(false);
    }
  }, LOCAL_REFRESH_INTERVAL_MS);
}

function stopClockTimer() {
  if (state.clockTimer) clearInterval(state.clockTimer);
  state.clockTimer = null;
}

function startClockTimer() {
  if (state.clockTimer || !isPageVisible()) return;
  updateDashboardClock();
  state.clockTimer = window.setInterval(updateDashboardClock, 1000);
}

let reconnectTimer = null;
let pendingReconnect = false;

function scheduleReconnect() {
  if (reconnectTimer) return;
  if (!isPageVisible()) {
    pendingReconnect = true;
    return;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!isPageVisible()) {
      pendingReconnect = true;
      return;
    }
    connect();
  }, state.reconnectDelay);
  state.reconnectDelay = Math.min(5000, state.reconnectDelay * 1.5);
}

function connect() {
  const ws = new WebSocket(wsUrl());
  state.ws = ws;
  ws.onopen = () => {
    state.connected = true;
    state.reconnectDelay = 500;
    pendingReconnect = false;
    updateConnDot();
    ws.send(
      JSON.stringify({
        v: 1,
        type: "hello",
        id: uuid(),
        ts: Date.now(),
        payload: { role: "client", lastSeq: lastSeqMap() },
      }),
    );
  };
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleMessage(msg);
  };
  ws.onclose = () => {
    state.connected = false;
    updateConnDot();
    stopHeartbeat();
    for (const { reject } of state.pending.values()) reject(new Error("连接已断开"));
    state.pending.clear();
    scheduleReconnect();
  };
  ws.onerror = () => {};
}

function lastSeqMap() {
  const out = {};
  for (const [id, s] of state.sessions) out[id] = s.lastSeq ?? 0;
  return out;
}

function updateConnDot() {
  $("conn-dot").classList.toggle("online", state.connected);
}

function sendEnvelope(type, payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    throw new Error("WebSocket 未连接");
  }
  const id = uuid();
  state.ws.send(JSON.stringify({ v: 1, type, id, ts: Date.now(), payload }));
  return id;
}

async function handleMessage(msg) {
  switch (msg.type) {
    case "hello.ok": {
      const snap = msg.payload.snapshot;
      if (snap) applySnapshot(snap);
      startHeartbeat();
      await hydrateHistory();
      await refreshProbes();
      await Promise.all([refreshLocalSessions(false), refreshOverviewLocal(false)]);
      await refreshDevices();
      startLocalRefreshTimer();
      render();
      break;
    }
    case "event": {
      let immediate = false;
      for (const e of msg.payload.events ?? []) {
        applyEvent(e);
        if (e.type !== "message.delta") immediate = true;
      }
      scheduleRefresh(immediate);
      break;
    }
    case "ack": {
      const cmd = msg.payload.command;
      if (cmd) {
        const p = state.pending.get(cmd.cmdId);
        if (p) {
          state.pending.delete(cmd.cmdId);
          clearTimeout(p.timer);
          if (cmd.status === "rejected") {
            const err = cmd.error || msg.payload.error;
            p.reject(new Error(`${err?.code ?? "error"}: ${err?.message ?? "命令被拒绝"}`));
          } else {
            p.resolve(cmd);
          }
        }
      }
      const res = msg.payload.result;
      if (res && res.kind === "session.update" && res.session) {
        state.sessions.set(res.session.sessionId, res.session);
        render();
      }
      if (!msg.payload.ok && msg.payload.error && !cmd) {
        showNotice(`${msg.payload.error.code}: ${msg.payload.error.message}`, true);
      }
      break;
    }
    case "error": {
      showNotice(`${msg.payload.code}: ${msg.payload.message}`, true);
      break;
    }
    case "ping": {
      sendEnvelope("pong", { ts: Date.now(), echoTs: msg.payload.ts });
      break;
    }
    case "pong":
      break;
  }
}

function applySnapshot(snap) {
  state.hostId = snap.host.hostId;
  state.host = snap.host;
  state.hosts = Array.isArray(snap.hosts) && snap.hosts.length ? snap.hosts : [snap.host];
  state.sessions = new Map();
  for (const s of snap.hosts.flatMap((h) => h.sessions ?? [])) {
    state.sessions.set(s.sessionId, s);
  }
  state.approvals = new Map();
  for (const a of snap.approvals ?? []) state.approvals.set(a.approvalId, a);
  if (!state.selected || !state.sessions.has(state.selected)) {
    state.selected = snap.focusSessionId || [...state.sessions.keys()][0] || null;
  }
  $("host-meta").innerHTML = `<span>${esc(snap.host.name)}</span> · <code>${esc(snap.host.hostId)}</code> · ${esc(snap.host.os)}/${esc(snap.host.arch)} · 在线`;
}

async function hydrateHistory() {
  if (!state.hostId || state.sessions.size === 0) return;
  const afterSeq = {};
  for (const id of state.sessions.keys()) afterSeq[id] = 0;
  try {
    const res = await fetch("/api/resync", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ hostId: state.hostId, afterSeq }),
    });
    const data = await res.json();
    if (data.mode === "delta") {
      for (const e of data.events ?? []) applyEvent(e);
    } else if (Array.isArray(data.sessions)) {
      for (const s of data.sessions) state.sessions.set(s.sessionId, s);
      for (const a of data.approvals ?? []) state.approvals.set(a.approvalId, a);
    }
  } catch {
    // history hydration is best effort
  }
}

function ensureSessionMaps(sessionId) {
  if (!state.messages.has(sessionId)) state.messages.set(sessionId, new Map());
  if (!state.tools.has(sessionId)) state.tools.set(sessionId, new Map());
  if (!state.diffs.has(sessionId)) state.diffs.set(sessionId, null);
  if (!state.events.has(sessionId)) state.events.set(sessionId, []);
}

function applyEvent(e) {
  const key = `${e.sessionId}:${e.seq}`;
  if (state.seenEvents.has(key)) return;
  state.seenEvents.add(key);
  ensureSessionMaps(e.sessionId);
  const events = state.events.get(e.sessionId);
  events.push(e);
  if (events.length > 200) events.shift();
  const session = state.sessions.get(e.sessionId);
  const messages = state.messages.get(e.sessionId);
  const tools = state.tools.get(e.sessionId);

  switch (e.type) {
    case "message.delta": {
      if (session && (session.status === "done" || session.status === "failed")) break;
      applyMessageEvent(messages, e);
      break;
    }
    case "message.final": {
      applyMessageEvent(messages, e);
      break;
    }
    case "tool.requested": {
      tools.set(e.payload.toolCallId, {
        toolCallId: e.payload.toolCallId,
        tool: e.payload.tool,
        command: e.payload.command,
        input: e.payload.input,
        status: "requested",
        ts: e.ts,
      });
      break;
    }
    case "tool.result": {
      const t = tools.get(e.payload.toolCallId) || {
        toolCallId: e.payload.toolCallId,
        tool: "unknown",
        status: "requested",
      };
      t.status = "completed";
      t.ok = e.payload.ok;
      t.output = e.payload.output;
      tools.set(e.payload.toolCallId, t);
      break;
    }
    case "diff.updated": {
      state.diffs.set(e.sessionId, { files: e.payload.files, summary: e.payload.summary, ts: e.ts });
      break;
    }
    case "approval.requested": {
      const a = e.payload.approval;
      state.approvals.set(a.approvalId, a);
      if (session) {
        session.status = "waiting_approval";
        session.step = { kind: "approval", label: approvalSummaryText(a), tool: a.tool };
        if (!session.pendingApprovals?.includes(a.approvalId)) {
          session.pendingApprovals = [...(session.pendingApprovals || []), a.approvalId];
        }
      }
      scheduleLocalSessionsRefresh();
      break;
    }
    case "approval.resolved": {
      const a = state.approvals.get(e.payload.approvalId);
      if (a) {
        a.status = e.payload.status;
        a.revision = e.payload.revision;
        if (e.payload.decidedOn !== undefined) a.decidedOn = e.payload.decidedOn;
        if (e.payload.reason !== undefined) a.reason = e.payload.reason;
        state.approvals.set(a.approvalId, a);
      }
      if (session) {
        session.pendingApprovals = (session.pendingApprovals || []).filter(
          (id) => id !== e.payload.approvalId,
        );
        if (session.status === "waiting_approval" && session.pendingApprovals.length === 0) {
          session.status = "running";
          session.step = { kind: "thinking" };
        }
      }
      scheduleLocalSessionsRefresh();
      break;
    }
    case "session.status": {
      if (session) {
        session.status = e.payload.status;
        if (e.payload.step !== undefined) session.step = e.payload.step;
      }
      if (e.payload.status === "done" || e.payload.status === "failed") {
        finalizeOpenMessages(messages, e);
      } else {
        state.ended.delete(e.sessionId);
      }
      break;
    }
    case "session.ended": {
      finalizeOpenMessages(messages, e);
      const ended = buildEndedInfo(e);
      state.ended.set(e.sessionId, ended);
      if (session) {
        session.status = ended.failed ? "failed" : "done";
        session.step = null;
        session.pendingApprovals = [];
      }
      break;
    }
    case "allow.list": {
      state.allowRules = e.payload.rules || [];
      break;
    }
    default:
      break;
  }
  if (session) session.lastSeq = Math.max(session.lastSeq ?? 0, e.seq);
}

const renderThrottler = createThrottler(() => {
  if (!isPageVisible()) {
    state.pendingRender = true;
    return;
  }
  render();
}, 50);

function scheduleRefresh(immediate = false) {
  if (!isPageVisible()) {
    state.pendingRender = true;
    return;
  }
  renderThrottler.schedule(immediate);
}

async function refreshBootstrap() {
  try {
    const res = await fetch("/api/bootstrap", { headers: authHeaders() });
    const snap = await res.json();
    applySnapshot(snap);
    render();
  } catch {
    // ignore
  }
}

async function refreshDevices() {
  try {
    const res = await fetch("/api/devices", { headers: authHeaders() });
    if (!res.ok) {
      state.devices = [];
      state.devicesError = res.status === 503 ? "未连接云网关，暂无远程设备" : `设备列表不可用（HTTP ${res.status}）`;
    } else {
      const data = await res.json();
      state.devices = Array.isArray(data.devices) ? data.devices : [];
      state.devicesError = "";
    }
  } catch {
    state.devices = [];
    state.devicesError = "设备列表获取失败";
  }
  if (state.view === "overview") renderOverview();
}

async function refreshProbes() {
  try {
    const res = await fetch("/api/probes", { headers: authHeaders() });
    const data = await res.json();
    state.adapters = data.adapters || [];
    const select = $("new-agent");
    const current = select.value;
    select.innerHTML = state.adapters
      .map((a) => `<option value="${esc(a.id)}">${esc(a.displayName)} (${esc(a.id)})</option>`)
      .join("");
    if (current && state.adapters.some((a) => a.id === current)) select.value = current;
    updateAdapterHint();
  } catch (err) {
    showNotice(`探测适配器失败: ${err.message}`, true);
  }
}

function updateAdapterHint() {
  const id = $("new-agent").value;
  const a = state.adapters.find((x) => x.id === id);
  if (!a) return;
  const p = a.probe || {};
  $("adapter-hint").textContent = p.available
    ? `可用 v${p.version ?? "?"} · 保真度 ${a.capabilities.fidelity} · 审批 ${a.capabilities.approval}`
    : `不可用: ${p.reason ?? "未知原因"}（PTY 兜底请选 pty）`;
}

function mergeLocalSessionsCounts(data, filter) {
  const incoming = data?.counts && typeof data.counts === "object" ? data.counts : null;
  if (!incoming) return;
  if (!filter || filter === "all") {
    state.localSessionsCounts = { ...incoming };
    return;
  }
  const base = state.localSessionsCounts && typeof state.localSessionsCounts === "object"
    ? { ...state.localSessionsCounts }
    : {};
  for (const [key, value] of Object.entries(incoming)) {
    if (key === "total" || typeof value !== "number" || !Number.isFinite(value)) continue;
    base[key] = value;
  }
  let total = 0;
  for (const [key, value] of Object.entries(base)) {
    if (key === "total" || typeof value !== "number" || !Number.isFinite(value)) continue;
    total += value;
  }
  base.total = total;
  state.localSessionsCounts = base;
}

function localSessionsParams(filter, limit, offset, forceRefresh) {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (filter && filter !== "all") params.set("cli", filter);
  if (forceRefresh) params.set("refresh", "1");
  return params;
}

let localSessionsRefreshTimer = null;

function scheduleLocalSessionsRefresh() {
  if (!isPageVisible()) {
    state.pendingLocalRefresh = true;
    return;
  }
  if (localSessionsRefreshTimer) return;
  localSessionsRefreshTimer = setTimeout(() => {
    localSessionsRefreshTimer = null;
    if (!isPageVisible()) {
      state.pendingLocalRefresh = true;
      return;
    }
    void refreshLocalSessions(false);
    void refreshOverviewLocal(false);
  }, 150);
}

function currentFilterTotal(data, filter, sessions) {
  const incoming = data?.counts && typeof data.counts === "object" ? data.counts : null;
  if (typeof data?.total === "number") return data.total;
  if (filter && filter !== "all") {
    if (incoming && typeof incoming[filter] === "number") return incoming[filter];
    return sessions.length;
  }
  return incoming && typeof incoming.total === "number" ? incoming.total : sessions.length;
}

const localSessionsInflight = new Map();

function fetchLocalSessions(params) {
  const key = params.toString();
  const existing = localSessionsInflight.get(key);
  if (existing) return existing;
  const promise = (async () => {
    const res = await fetch(`/api/local-sessions?${key}`, { headers: authHeaders() });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }
    return res.json();
  })().finally(() => {
    if (localSessionsInflight.get(key) === promise) localSessionsInflight.delete(key);
  });
  localSessionsInflight.set(key, promise);
  return promise;
}

async function refreshLocalSessions(forceRefresh = false) {
  const filter = state.localCliFilter || "all";
  const seq = ++state.localSessionsRequestSeq;
  const sameFilter = state.localSessionsFilter === filter;
  const limit = Math.max(
    LOCAL_SESSIONS_PAGE_SIZE,
    sameFilter ? state.localSessions.length || LOCAL_SESSIONS_PAGE_SIZE : LOCAL_SESSIONS_PAGE_SIZE,
  );
  state.localSessionsLoading = true;
  try {
    const data = await fetchLocalSessions(localSessionsParams(filter, limit, 0, forceRefresh));
    if (seq !== state.localSessionsRequestSeq) return;
    state.localSessionsLoading = false;
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    state.localSessions = sessions;
    state.localSessionsFilter = filter;
    state.localSessionErrors = Array.isArray(data.errors) ? data.errors : [];
    state.localSessionsLoadedAt = data.generatedAt ?? Date.now();
    state.localSessionsTotal = Math.max(0, currentFilterTotal(data, filter, sessions));
    state.localSessionsHasMore = Boolean(
      data.hasMore ?? data.truncated ?? state.localSessions.length < state.localSessionsTotal,
    );
    mergeLocalSessionsCounts(data, filter);
    renderLocalSessions();
    renderAdapters();
  } catch (err) {
    if (seq !== state.localSessionsRequestSeq) return;
    state.localSessionsLoading = false;
    state.localSessionErrors = [{ cli: "local-sessions", message: err.message || String(err) }];
    if (!sameFilter) {
      state.localSessions = [];
      state.localSessionsFilter = filter;
      state.localSessionsTotal = 0;
      state.localSessionsHasMore = false;
    }
    renderLocalSessions();
    if (forceRefresh) showNotice(`刷新本机会话失败: ${err.message}`, true);
  } finally {
    if (seq === state.localSessionsRequestSeq) state.localSessionsLoading = false;
  }
}

async function loadMoreLocalSessions() {
  const filter = state.localCliFilter || "all";
  if (
    state.localSessionsLoading ||
    state.localSessionsLoadingMore ||
    !state.localSessionsHasMore ||
    state.localSessionsFilter !== filter
  ) {
    return;
  }
  const seq = state.localSessionsRequestSeq;
  state.localSessionsLoadingMore = true;
  try {
    const offset = state.localSessions.length;
    const data = await fetchLocalSessions(
      localSessionsParams(filter, LOCAL_SESSIONS_PAGE_SIZE, offset, true),
    );
    if (seq !== state.localSessionsRequestSeq) return;
    const incoming = Array.isArray(data.sessions) ? data.sessions : [];
    const seen = new Set(state.localSessions.map((s) => s.id));
    const appended = incoming.filter((s) => s?.id && !seen.has(s.id));
    state.localSessions = [...state.localSessions, ...appended];
    state.localSessionErrors = Array.isArray(data.errors) ? data.errors : [];
    state.localSessionsLoadedAt = data.generatedAt ?? Date.now();
    state.localSessionsTotal = Math.max(0, currentFilterTotal(data, filter, state.localSessions));
    state.localSessionsHasMore = Boolean(
      data.hasMore ?? data.truncated ?? state.localSessions.length < state.localSessionsTotal,
    );
    mergeLocalSessionsCounts(data, filter);
    renderLocalSessions();
    renderAdapters();
  } catch (err) {
    showNotice(`加载更多本机会话失败: ${err.message || String(err)}`, true);
  } finally {
    state.localSessionsLoadingMore = false;
  }
}

function mergeOverviewLocalMeta(data) {
  if (data?.statusCounts && typeof data.statusCounts === "object") {
    state.overviewLocalStatusCounts = { ...data.statusCounts };
  }
  if (data?.counts && typeof data.counts === "object") {
    state.overviewLocalCounts = { ...data.counts };
  }
}

async function refreshOverviewLocal(forceRefresh = false) {
  const seq = ++state.overviewLocalRequestSeq;
  const limit = Math.max(
    LOCAL_SESSIONS_PAGE_SIZE,
    state.overviewLocalSessions.length || LOCAL_SESSIONS_PAGE_SIZE,
  );
  state.overviewLocalLoading = true;
  try {
    const data = await fetchLocalSessions(localSessionsParams("all", limit, 0, forceRefresh));
    if (seq !== state.overviewLocalRequestSeq) return;
    state.overviewLocalLoading = false;
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    state.overviewLocalSessions = sessions;
    state.overviewLocalErrors = Array.isArray(data.errors) ? data.errors : [];
    state.overviewLocalLoadedAt = data.generatedAt ?? Date.now();
    state.overviewLocalTotal = Math.max(
      0,
      typeof data.total === "number"
        ? data.total
        : Number(data?.counts?.total) || sessions.length,
    );
    state.overviewLocalHasMore = Boolean(
      data.hasMore ?? data.truncated ?? sessions.length < state.overviewLocalTotal,
    );
    mergeOverviewLocalMeta(data);
    renderOverview();
  } catch (err) {
    if (seq !== state.overviewLocalRequestSeq) return;
    state.overviewLocalLoading = false;
    state.overviewLocalErrors = [{ cli: "local-sessions", message: err.message || String(err) }];
    renderOverview();
    if (forceRefresh) showNotice(`刷新总览本机会话失败: ${err.message}`, true);
  } finally {
    if (seq === state.overviewLocalRequestSeq) state.overviewLocalLoading = false;
  }
}

async function loadMoreOverviewLocal() {
  if (state.overviewLocalLoading || state.overviewLocalLoadingMore || !state.overviewLocalHasMore) {
    return;
  }
  const seq = state.overviewLocalRequestSeq;
  state.overviewLocalLoadingMore = true;
  try {
    const offset = state.overviewLocalSessions.length;
    const data = await fetchLocalSessions(
      localSessionsParams("all", LOCAL_SESSIONS_PAGE_SIZE, offset, true),
    );
    if (seq !== state.overviewLocalRequestSeq) return;
    const incoming = Array.isArray(data.sessions) ? data.sessions : [];
    const seen = new Set(state.overviewLocalSessions.map((s) => s.id));
    const appended = incoming.filter((s) => s?.id && !seen.has(s.id));
    state.overviewLocalSessions = [...state.overviewLocalSessions, ...appended];
    state.overviewLocalErrors = Array.isArray(data.errors) ? data.errors : [];
    state.overviewLocalLoadedAt = data.generatedAt ?? Date.now();
    state.overviewLocalTotal = Math.max(
      0,
      typeof data.total === "number"
        ? data.total
        : Number(data?.counts?.total) || state.overviewLocalSessions.length,
    );
    state.overviewLocalHasMore = Boolean(
      data.hasMore ?? data.truncated ?? state.overviewLocalSessions.length < state.overviewLocalTotal,
    );
    mergeOverviewLocalMeta(data);
  } catch (err) {
    showNotice(`加载更多总览会话失败: ${err.message || String(err)}`, true);
  } finally {
    state.overviewLocalLoadingMore = false;
  }
}

function localCountsForDisplay() {
  const base = localSessionCounts(state.localSessions);
  if (!state.localSessionsCounts || typeof state.localSessionsCounts !== "object") return base;
  return { ...base, ...state.localSessionsCounts };
}

function localFilterLabel(filter) {
  return !filter || filter === "all" ? "全部 CLI" : localCliMeta(filter).name;
}

function selectLocalCliFilter(nextFilter) {
  const filter = nextFilter || "all";
  if (filter === state.localCliFilter && filter === state.localSessionsFilter && !state.localSessionsLoading) {
    renderLocalSessions();
    return;
  }
  state.localCliFilter = filter;
  state.localSessions = [];
  state.localSessionsTotal = 0;
  state.localSessionsHasMore = false;
  state.localSessionsLoading = true;
  renderLocalSessions();
  void refreshLocalSessions(false);
}

function renderLocalSessions() {
  if (!isPageVisible()) {
    state.pendingRender = true;
    return;
  }
  const listEl = $("local-session-list");
  const filterEl = $("local-cli-filter");
  const summaryEl = $("local-sessions-summary");
  if (!listEl) return;
  const counts = localCountsForDisplay();
  const filter = state.localCliFilter || "all";
  const label = localFilterLabel(filter);
  if (filterEl) {
    filterEl.innerHTML = localCliFilterOptionsHtml(filter, counts);
    if (filterEl.value !== filter) filterEl.value = filter;
  }
  const moreEl = $("local-load-more");
  if (state.localSessionsLoading && !state.localSessions.length) {
    if (summaryEl) summaryEl.textContent = `正在加载 ${label} 本机会话…`;
    if (moreEl) moreEl.innerHTML = "";
    listEl.innerHTML = `<div class="muted">正在加载 ${esc(label)} 本机会话…</div>`;
    return;
  }
  const filtered = filterLocalSessions(state.localSessions, filter);
  const errorsText = state.localSessionErrors.length
    ? ` · 部分探测降级: ${state.localSessionErrors.map((e) => `${e.cli}: ${e.message}`).join("; ")}`
    : "";
  const loadedText = state.localSessionsLoadedAt
    ? ` · 扫描于 ${new Date(state.localSessionsLoadedAt).toLocaleTimeString()}`
    : "";
  const total = Number.isFinite(state.localSessionsTotal) ? state.localSessionsTotal : filtered.length;
  const loaded = state.localSessions.length;
  const remaining = Math.max(0, total - loaded);
  const moreText = state.localSessionsHasMore ? "（可继续加载）" : "";
  const scopeText = filter === "all" ? "" : `当前筛选 ${label}：`;
  if (summaryEl) {
    summaryEl.textContent = `${scopeText}共 ${total} 个，已加载 ${loaded} 个，显示 ${filtered.length} 个${moreText}${loadedText}${errorsText}`;
  }
  if (moreEl) {
    moreEl.innerHTML = localLoadMoreHtml(loaded, total, state.localSessionsHasMore);
  }
  if (!filtered.length) {
    const scope = filter === "all" ? "本机" : `${label} `;
    const moreHint = remaining > 0 ? `，还有 ${remaining} 个可继续加载` : "";
    listEl.innerHTML = `<div class="muted">未发现${scope}会话${moreHint}</div>`;
    return;
  }
  const now = Date.now();
  listEl.innerHTML = filtered
    .map((s) => {
      const related = s.hostSessionId
        ? [...state.approvals.values()].filter((a) => a.sessionId === s.hostSessionId)
        : [];
      return localSessionCardHtml(s, now, related);
    })
    .join("");
}

function sendCommand(action, sessionId, args) {
  const cmdId = uuid();
  const cmd = {
    cmdId,
    idempotencyKey: uuid(),
    hostId: state.hostId,
    sessionId: sessionId ?? null,
    action,
    args,
    issuedBy: "debug-web",
    issuedAt: Date.now(),
  };
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(cmdId);
      reject(new Error("命令确认超时"));
    }, 15000);
    state.pending.set(cmdId, { resolve, reject, timer });
  });
  try {
    sendEnvelope("command", cmd);
  } catch (err) {
    state.pending.delete(cmdId);
    throw err;
  }
  return promise;
}

function applyViewVisibility() {
  const overviewEl = $("overview-view");
  const sessionEl = $("session-view");
  if (overviewEl) overviewEl.classList.toggle("hidden", state.view !== "overview");
  if (sessionEl) sessionEl.classList.toggle("hidden", state.view !== "session");
  document.querySelectorAll('[data-action="switch-view"]').forEach((btn) => {
    const active = btn.dataset.view === state.view;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
}

function overviewHostEntries() {
  return buildOverviewEntries({
    hostSessions: [...state.sessions.values()],
    approvals: state.approvals,
    localSessions: state.overviewLocalSessions,
  });
}

function computeOverviewCounts(entries) {
  const hostEntries = entries.filter((e) => e.kind === "host");
  const hostCounts = overviewCounts(hostEntries);
  const localStatus = state.overviewLocalStatusCounts;
  if (!localStatus || typeof localStatus !== "object") return overviewCounts(entries);
  const localCounts =
    state.overviewLocalCounts && typeof state.overviewLocalCounts === "object"
      ? state.overviewLocalCounts
      : {};
  const byCli = { ...hostCounts.byCli };
  for (const [cli, value] of Object.entries(localCounts)) {
    if (cli === "total" || typeof value !== "number" || !Number.isFinite(value)) continue;
    byCli[cli] = (byCli[cli] || 0) + value;
  }
  const localNum = (key) => {
    const n = Number(localStatus[key]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  return {
    total: hostCounts.total + localNum("total"),
    running: hostCounts.running + localNum("running") + localNum("waiting_input"),
    waiting_approval: hostCounts.waiting_approval + localNum("waiting_approval"),
    idle: hostCounts.idle + localNum("idle"),
    failed: hostCounts.failed,
    unknown: hostCounts.unknown + localNum("unknown"),
    stale: hostCounts.stale + localNum("stale"),
    external: hostCounts.external + localNum("external"),
    byCli,
  };
}

function renderOverview() {
  if (!isPageVisible()) {
    state.pendingRender = true;
    return;
  }
  const summaryEl = $("overview-summary");
  const listEl = $("overview-list");
  if (!summaryEl || !listEl) return;
  const now = Date.now();
  const entries = overviewHostEntries();
  const counts = computeOverviewCounts(entries);
  const hosts = state.hosts.length ? state.hosts : state.host ? [state.host] : [];
  const infra = overviewInfraStats({ hosts, devices: state.devices, connected: state.connected });

  const onlineHostsEl = $("dashboard-online-hosts");
  if (onlineHostsEl) onlineHostsEl.textContent = `${infra.onlineHosts} / ${infra.totalHosts}`;
  const onlineDevicesEl = $("dashboard-device-online");
  if (onlineDevicesEl) onlineDevicesEl.textContent = `${infra.onlineDevices} / ${infra.totalDevices}`;

  summaryEl.innerHTML = overviewSummaryHtml(counts);
  const statusChartEl = $("overview-status-chart");
  if (statusChartEl) statusChartEl.innerHTML = overviewStatusChartHtml(counts);
  const cliChartEl = $("overview-cli-chart");
  if (cliChartEl) cliChartEl.innerHTML = overviewCliChartHtml(counts);
  const queueEl = $("overview-approval-queue");
  if (queueEl) queueEl.innerHTML = overviewApprovalQueueHtml(entries, now);
  const hostsEl = $("overview-hosts");
  if (hostsEl) {
    hostsEl.innerHTML = overviewHostsHtml({
      hosts,
      devices: state.devices,
      devicesError: state.devicesError,
      now,
    });
  }
  const activityEl = $("overview-activity");
  if (activityEl) {
    const activities = buildDashboardActivity({ entries, events: state.events, limit: 14 });
    activityEl.innerHTML = overviewActivityHtml(activities, now);
  }

  const cliSelect = $("overview-cli-filter");
  if (cliSelect) {
    const optionsHtml = overviewCliOptionsHtml(counts, state.overviewCliFilter);
    if (cliSelect.dataset.optionsHtml !== optionsHtml) {
      cliSelect.innerHTML = optionsHtml;
      cliSelect.dataset.optionsHtml = optionsHtml;
    }
    if (cliSelect.value !== state.overviewCliFilter) cliSelect.value = state.overviewCliFilter;
  }
  const statusSelect = $("overview-status-filter");
  if (statusSelect && statusSelect.value !== state.overviewStatusFilter) {
    statusSelect.value = state.overviewStatusFilter;
  }

  const metaEl = $("overview-scan-meta");
  if (metaEl) {
    const errorsText = state.overviewLocalErrors.length
      ? ` · 部分探测降级: ${state.overviewLocalErrors.map((e) => `${e.cli}: ${e.message}`).join("; ")}`
      : "";
    const loadedAtText = state.overviewLocalLoadedAt
      ? ` · 扫描于 ${new Date(state.overviewLocalLoadedAt).toLocaleTimeString()}`
      : "";
    metaEl.textContent = `本机会话共 ${state.overviewLocalTotal} 个，已加载 ${state.overviewLocalSessions.length} 个${loadedAtText}${errorsText}`;
  }

  const sorted = sortOverviewEntries(
    filterOverviewEntries(entries, {
      status: state.overviewStatusFilter,
      cli: state.overviewCliFilter,
      search: state.overviewSearch,
    }),
  );
  const page = paginateOverviewEntries(sorted, state.overviewVisibleCount);
  const moreEl = $("overview-load-more");
  if (moreEl) {
    if (page.hasMore || state.overviewLocalHasMore) {
      moreEl.innerHTML = `<button type="button" class="ghost local-load-more" data-action="load-more-overview">加载更多（已显示 ${esc(page.items.length)} / 已加载 ${esc(sorted.length)}）</button>`;
    } else {
      moreEl.innerHTML = "";
    }
  }

  const active = document.activeElement;
  const editingList =
    active &&
    listEl.contains(active) &&
    ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName);
  if (editingList) {
    state.overviewDeferredRender = true;
    return;
  }
  state.overviewDeferredRender = false;

  if (state.overviewLocalLoading && !state.overviewLocalSessions.length && state.sessions.size === 0) {
    listEl.innerHTML = `<div class="muted">正在加载总览会话…</div>`;
    return;
  }
  if (!page.items.length) {
    listEl.innerHTML = `<div class="empty">没有符合条件的会话</div>`;
    return;
  }
  listEl.innerHTML = page.items
    .map((entry) => overviewEntryCardHtml(entry, now, { showApprovals: false }))
    .join("");
}

async function loadMoreOverview() {
  state.overviewVisibleCount += OVERVIEW_PAGE_SIZE;
  const entries = overviewHostEntries();
  const sorted = sortOverviewEntries(
    filterOverviewEntries(entries, {
      status: state.overviewStatusFilter,
      cli: state.overviewCliFilter,
      search: state.overviewSearch,
    }),
  );
  if (sorted.length < state.overviewVisibleCount && state.overviewLocalHasMore) {
    await loadMoreOverviewLocal();
  }
  renderOverview();
}

function findApprovalById(approvalId) {
  if (!approvalId) return null;
  if (state.approvals.has(approvalId)) return state.approvals.get(approvalId);
  for (const list of [state.localSessions, state.overviewLocalSessions]) {
    for (const session of list) {
      for (const approval of session.pendingApprovals || []) {
        if (approval?.approvalId === approvalId) return approval;
      }
      if (session.lastApproval?.approvalId === approvalId) return session.lastApproval;
    }
  }
  return null;
}

function collectAskAnswersFromCard(card, approval) {
  const parsed = parseAskUserQuestion(approval);
  if (!parsed.isAsk || !parsed.valid) return { ok: false, answers: {}, missing: [] };
  const stateByIndex = parsed.questions.map((_, index) => {
    const selected = [
      ...card.querySelectorAll(`.ask-option-input[data-question-index="${index}"]`),
    ]
      .filter((input) => input.checked)
      .map((input) => input.value);
    const otherInput = card.querySelector(
      `.ask-other-input[data-question-index="${index}"]`,
    );
    return { selected, other: otherInput?.value ?? "" };
  });
  return buildAskUserAnswers(parsed.questions, stateByIndex);
}

async function importLocalSession(local, button, switchView = false) {
  if (!local) return null;
  if (!local.resumable || local.importBlockedReason) {
    showNotice(local.importBlockedReason || "该会话无法导入/续聊", true);
    return null;
  }
  const projectPath = local.projectPath || local.cwd;
  if (!projectPath) {
    showNotice("缺少项目路径，无法导入/续聊", true);
    return null;
  }
  if (button) button.disabled = true;
  try {
    const ack = await sendCommand("new_session", null, {
      agent: local.cli,
      projectPath,
      title: local.title,
      resumeNativeKey: `${local.cli}:${local.sessionId}`,
    });
    const sid = ack.result?.sessionId;
    if (sid) {
      state.selected = sid;
      showNotice(`已在控制台导入会话: ${sid}`);
      if (switchView) state.view = "session";
    }
    await refreshBootstrap();
    await refreshLocalSessions(true);
    await refreshOverviewLocal(true);
    if (switchView) render();
    return sid || null;
  } finally {
    if (button && document.body.contains(button)) button.disabled = false;
  }
}

async function openOverviewEntry(target) {
  const kind = target.dataset.overviewKind;
  if (kind === "host") {
    const sessionId = target.dataset.sessionId;
    if (!sessionId) return;
    if (!state.sessions.has(sessionId)) await refreshBootstrap();
    if (!state.sessions.has(sessionId)) {
      showNotice("会话不存在或已移除", true);
      return;
    }
    state.selected = sessionId;
    state.view = "session";
    render();
    return;
  }
  if (kind === "external") {
    const sessionId = target.dataset.hostSessionId || target.dataset.sessionId;
    if (!sessionId) {
      showNotice("外部终端会话详情暂不可用", true);
      return;
    }
    if (!state.sessions.has(sessionId)) await refreshBootstrap();
    if (!state.sessions.has(sessionId)) {
      showNotice("外部终端会话详情暂不可用，请刷新后重试", true);
      return;
    }
    state.selected = sessionId;
    state.view = "session";
    render();
    return;
  }
  if (kind === "local") {
    const local = state.overviewLocalSessions.find((s) => s.id === target.dataset.localId);
    if (!local) {
      showNotice("本机会话数据已更新，请刷新后重试", true);
      return;
    }
    await importLocalSession(local, target.closest("button") || null, true);
    return;
  }
}

function render() {
  if (!isPageVisible()) {
    state.pendingRender = true;
    return;
  }
  state.pendingRender = false;
  applyViewVisibility();
  renderSessionList();
  renderAdapters();
  renderLocalSessions();
  renderOverview();
  renderDetail();
}

function renderAdapters() {
  if (!isPageVisible()) {
    state.pendingRender = true;
    return;
  }
  const el = $("adapters");
  if (!state.adapters.length) {
    el.innerHTML = `<span class="muted">尚未探测</span>`;
    return;
  }
  const counts = localCountsForDisplay();
  el.innerHTML = state.adapters
    .map((a) => {
      const p = a.probe || {};
      const caps = a.capabilities;
      const localCount = counts[a.id] ?? 0;
      return `<div class="adapter-item">
        <div><strong>${esc(a.id)}</strong> ${a.fallback ? '<span class="badge">兜底</span>' : ""}</div>
        <div class="muted">${p.available ? `✅ ${esc(p.binary ?? "")} ${esc(p.version ?? "")}` : `❌ ${esc(p.reason ?? "不可用")}`}</div>
        <div class="muted">fidelity=${esc(caps.fidelity)} · approval=${esc(caps.approval)}/${esc(caps.approvalShape)} · diff=${caps.diff} · resume=${caps.resume}</div>
        <div class="muted"><button type="button" class="ghost link-btn" data-action="filter-local" data-cli="${esc(a.id)}">浏览本机会话 (${localCount})</button></div>
      </div>`;
    })
    .join("");
}

function renderSessionList() {
  const el = $("session-list");
  const list = [...state.sessions.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  if (!list.length) {
    el.innerHTML = `<div class="muted">暂无会话</div>`;
    return;
  }
  el.innerHTML = list
    .map(
      (s) => `<div class="session-card ${s.sessionId === state.selected ? "selected" : ""}" data-action="select-session" data-session-id="${esc(s.sessionId)}">
      <div class="row">
        <span class="title">${esc(s.title)}</span>
        <span class="badge status-${esc(s.status)}">${esc(s.status)}</span>
      </div>
      <div class="sub">${esc(s.agent)} · ${esc(s.sessionId)} · seq=${s.lastSeq}${s.unread ? ` · 未读 ${s.unread}` : ""}</div>
      <div class="sub">${esc(s.projectPath)}</div>
    </div>`,
    )
    .join("");
}

function renderDetail() {
  const el = $("detail");
  const s = state.selected ? state.sessions.get(state.selected) : null;
  if (!s) {
    el.innerHTML = `<div class="empty">选择左侧会话查看状态与消息流</div>`;
    return;
  }
  ensureSessionMaps(s.sessionId);
  const activeEl = document.activeElement;
  const inputWasFocused = Boolean(activeEl && activeEl.id === "msg-input");
  const selStart = inputWasFocused ? activeEl.selectionStart : null;
  const selEnd = inputWasFocused ? activeEl.selectionEnd : null;
  const draft = state.drafts.get(s.sessionId) ?? "";
  const messages = [...state.messages.get(s.sessionId).values()].sort(
    (a, b) => (a.firstSeq ?? 0) - (b.firstSeq ?? 0) || (a.updatedAt ?? 0) - (b.updatedAt ?? 0),
  );
  const tools = [...state.tools.get(s.sessionId).values()].sort((a, b) => a.ts - b.ts);
  const diff = state.diffs.get(s.sessionId);
  const approvals = [...state.approvals.values()].filter((a) => a.sessionId === s.sessionId);
  const pendingApprovals = approvals.filter((a) => a.status === "pending");
  const rules = state.allowRules.filter((r) => !r.revokedAt && r.expiresAt > Date.now());
  const caps = s.capabilities || {};
  const ended = s.status === "done" || s.status === "failed";
  const endedInfo = state.ended.get(s.sessionId);
  const endedText = endedInfoText(endedInfo);
  const missingNativeKey = s.status === "failed" && !String(s.nativeKey ?? "").trim();
  const resumeReason = resumeBlockedReason(s);
  const sendReason = sendBlockedReason(s);
  const endedSummary = endedInfo?.summary || "";

  const approvalsHtml = pendingApprovals.map((a) => approvalCardHtml(a)).join("");

  const historyApprovals = approvals
    .filter((a) => a.status !== "pending")
    .slice(-5)
    .map((a) => {
      const summary = approvalSummaryText(a);
      const answersText = approvalAnswersText(a);
      return `<div class="approval-history-item muted">
        <div>${esc(a.approvalId)} · ${esc(a.tool)} · ${esc(a.status)}${a.decidedOn ? ` (${esc(a.decidedOn)})` : ""}${a.reason ? ` · 原因: ${esc(a.reason)}` : ""} · rev ${esc(a.revision)}</div>
        <div class="approval-history-summary">${esc(summary)}</div>
        ${answersText ? `<div class="approval-history-answers">回答：${esc(answersText)}</div>` : ""}
      </div>`;
    })
    .join("");

  const messagesHtml = messages.length
    ? messages
        .map(
          (m) => `<div class="msg ${esc(m.role)}">
        <div class="meta"><span>${esc(m.messageId)}</span><span>${esc(m.role)}</span><span class="${m.interrupted ? "interrupted" : ""}">${esc(messageStateLabel(m))}</span></div>
        <pre>${esc(m.content)}</pre>
      </div>`,
        )
        .join("")
    : `<div class="muted">暂无消息</div>`;

  const endedNoticeHtml =
    ended && (endedSummary || endedText)
      ? `<div class="ended-notice ${s.status === "failed" ? "failed" : ""}">
        <strong>${s.status === "failed" ? "会话失败" : "会话已结束"}${endedText ? ` · ${esc(endedText)}` : ""}</strong>
        ${endedSummary ? `<pre>${esc(endedSummary)}</pre>` : ""}
        ${missingNativeKey ? `<div>${esc("该会话没有 nativeKey（启动即失败），请修正后新建会话")}</div>` : ""}
      </div>`
      : "";

  const toolsHtml = tools.length
    ? tools
        .map(
          (t) => `<div class="tool-row">
        <div><strong>${esc(t.tool)}</strong> <span class="muted">${esc(t.toolCallId)}</span> · ${esc(t.status)}${t.ok === false ? " · ❌" : ""}${t.ok === true ? " · ✅" : ""}</div>
        ${t.command ? `<div class="cmd">${esc(t.command)}</div>` : ""}
        ${t.output ? `<div class="muted">${esc(t.output)}</div>` : ""}
      </div>`,
        )
        .join("")
    : `<div class="muted">暂无工具调用</div>`;

  const diffHtml = diff
    ? `<div class="section"><h3>Diff</h3>${diff.files
        .map(
          (f) => `<div class="diff-row">${esc(f.path)} <span class="muted">+${f.additions ?? "?"} -${f.deletions ?? "?"}</span></div>`,
        )
        .join("")}</div>`
    : "";

  const rulesHtml = rules.length
    ? `<div class="section"><h3>自动放行规则 (always_allow)</h3>${rules
        .map(
          (r) => `<div class="tool-row">
        <div><strong>${esc(r.tool)}</strong> · <span class="cmd">${esc(r.commandPattern)}</span></div>
        <div class="muted">${esc(r.ruleId)} · 到期 ${esc(new Date(r.expiresAt).toLocaleString())}</div>
        <button class="danger" data-action="revoke_allow" data-rule-id="${esc(r.ruleId)}">撤销</button>
      </div>`,
        )
        .join("")}</div>`
    : "";

  el.innerHTML = `
    <div class="detail-head">
      <div>
        <h1 class="detail-title">${esc(s.title)}</h1>
        <div><span class="badge status-${esc(s.status)}">${esc(s.status)}</span>
          <span class="muted"> ${esc(s.agent)} · ${esc(s.sessionId)} · seq ${s.lastSeq}</span></div>
      </div>
      <div class="toolbar">
        <button data-action="resume" ${resumeReason ? "disabled" : ""} title="${esc(resumeReason)}">resume</button>
        <button class="danger" data-action="stop" ${ended ? "disabled" : ""}>stop</button>
      </div>
    </div>
    ${s.dangerMode ? `<div class="banner">⚠ 危险模式：本会话已跳过权限拦截（capabilities.approval=${esc(caps.approval)}）</div>` : ""}
    ${
      s.extra?.source === "external-terminal"
        ? `<div class="banner ended">外部终端会话：由终端中运行的会话通过本机 hooks 登记，仅转发权限审批，不在控制台托管终端进程。</div>`
        : ""
    }
    ${
      (() => {
        const extra = s.extra && typeof s.extra === "object" ? s.extra : {};
        const kind =
          extra.source === "external-terminal"
            ? "external"
            : extra.readOnly === true ||
                extra.source === "local-discovery" ||
                extra.origin === "local-discovery"
              ? "local"
              : "host";
        const comm = overviewCommunicationHint({
          kind,
          source: kind === "external" ? "external-terminal" : kind,
          local: s,
          raw: s,
          cli: s.agent,
        });
        if (comm.channel === "host") return "";
        return `<div class="overview-comm comm-${esc(comm.channel)}">
          <div class="overview-comm-label">${esc(comm.label)}</div>
          <div class="overview-comm-detail muted">${esc(comm.detail)}</div>
        </div>`;
      })()
    }
    ${s.blockedReason ? `<div class="banner">阻塞原因: ${esc(s.blockedReason)}</div>` : ""}
    ${
      ended && (endedInfo || missingNativeKey)
        ? `<div class="banner ${s.status === "failed" ? "" : "ended"}">
          ${s.status === "failed" ? "会话失败" : "会话已结束"}${endedText ? `（${esc(endedText)}）` : ""}
          ${endedSummary ? `<div class="banner-detail">${esc(endedSummary)}</div>` : ""}
          ${missingNativeKey ? `<div class="banner-detail">${esc("该会话没有 nativeKey（启动即失败），请修正后新建会话")}</div>` : ""}
        </div>`
        : ""
    }
    <div class="section">
      <h3>会话信息</h3>
      <dl class="kv">
        <dt>hostId</dt><dd>${esc(s.hostId)}</dd>
        <dt>projectPath</dt><dd>${esc(s.projectPath)}</dd>
        <dt>projectId</dt><dd>${esc(s.projectId)}${s.remoteOrigin ? ` · remote ${esc(s.remoteOrigin)}` : ""}</dd>
        <dt>status / step</dt><dd>${esc(s.status)} / ${esc(JSON.stringify(s.step ?? null))}</dd>
        <dt>model</dt><dd>${esc(s.model ?? "-")} · context ${(Number(s.contextUsage || 0) * 100).toFixed(1)}%</dd>
        <dt>nativeKey</dt><dd>${esc(s.nativeKey ?? "-")}</dd>
        <dt>capabilities</dt><dd>${esc(JSON.stringify(caps))}</dd>
        <dt>usage</dt><dd>${esc(s.usage ? JSON.stringify(s.usage) : "-")}</dd>
        <dt>pendingApprovals</dt><dd>${esc(JSON.stringify(s.pendingApprovals || []))}</dd>
        <dt>dangerMode</dt><dd>${s.dangerMode ? "true" : "false"}</dd>
      </dl>
    </div>
    ${approvalsHtml ? `<div class="section"><h3>待审批</h3>${approvalsHtml}</div>` : ""}
    ${historyApprovals ? `<div class="section"><h3>最近审批记录</h3>${historyApprovals}</div>` : ""}
    ${rulesHtml}
    <div class="section">
      <h3>消息流</h3>
      ${messagesHtml}
      ${endedNoticeHtml}
    </div>
    <div class="section">
      <h3>工具调用</h3>
      ${toolsHtml}
    </div>
    ${diffHtml}
    <div class="section">
      <h3>发送消息</h3>
      <div class="send-box">
        <textarea id="msg-input" placeholder="${
          sendReason
            ? esc(sendReason)
            : "输入消息，Ctrl/Cmd+Enter 发送"
        }" ${sendReason ? "disabled" : ""}>${esc(draft)}</textarea>
        <div class="row">
          <button class="primary" data-action="send-message" ${sendReason ? "disabled" : ""}>发送 send_message</button>
        </div>
        ${sendReason ? `<div class="send-disabled-note">${esc(sendReason)}</div>` : ""}
      </div>
    </div>
  `;
  if (inputWasFocused && !sendReason) {
    const input = $("msg-input");
    if (input) {
      input.focus();
      if (selStart != null) {
        try {
          input.setSelectionRange(selStart, selEnd ?? selStart);
        } catch {
          // ignore selection restore failures
        }
      }
    }
  }
}

function updateDashboardClock() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const clockEl = $("dashboard-clock");
  if (clockEl) {
    clockEl.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  }
  const dateEl = $("dashboard-date");
  if (dateEl) {
    dateEl.textContent = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} 周${"日一二三四五六"[now.getDay()]}`;
  }
}

function currentFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function updateFullscreenUi() {
  const active = Boolean(currentFullscreenElement());
  document.documentElement.classList.toggle("dashboard-fullscreen", active);
  const btn = $("dashboard-fullscreen-toggle");
  if (btn) {
    btn.textContent = active ? "退出全屏" : "全屏";
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

async function toggleFullscreen() {
  if (currentFullscreenElement()) {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) await exit.call(document);
  } else {
    const root = document.documentElement;
    const request = root.requestFullscreen || root.webkitRequestFullscreen;
    if (!request) {
      showNotice("当前环境不支持浏览器全屏 API", true);
      return;
    }
    await request.call(root);
  }
  updateFullscreenUi();
}

document.addEventListener("fullscreenchange", updateFullscreenUi);
document.addEventListener("webkitfullscreenchange", updateFullscreenUi);

document.addEventListener("visibilitychange", () => {
  if (isPageVisible()) {
    startClockTimer();
    if (state.pendingRender) render();
    if (state.connected) {
      startHeartbeat();
      startLocalRefreshTimer();
      if (state.pendingLocalRefresh) {
        state.pendingLocalRefresh = false;
        void refreshLocalSessions(false);
        void refreshOverviewLocal(false);
      } else {
        const loadedAt =
          state.view === "overview" ? state.overviewLocalLoadedAt : state.localSessionsLoadedAt;
        if (!loadedAt || Date.now() - loadedAt >= LOCAL_REFRESH_INTERVAL_MS) {
          if (state.view === "overview") {
            void refreshOverviewLocal(false);
            void refreshDevices();
          } else {
            void refreshLocalSessions(false);
          }
        }
      }
    }
    if (pendingReconnect && !state.connected) {
      pendingReconnect = false;
      scheduleReconnect();
    }
  } else {
    stopClockTimer();
    stopHeartbeat();
    stopLocalRefreshTimer();
    renderThrottler.cancel();
    if (localSessionsRefreshTimer) {
      clearTimeout(localSessionsRefreshTimer);
      localSessionsRefreshTimer = null;
      state.pendingLocalRefresh = true;
    }
    state.pendingRender = true;
  }
});

document.addEventListener("click", async (ev) => {
  const target = ev.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;
  try {
    switch (action) {
      case "refresh":
        await refreshBootstrap();
        break;
      case "probe":
        await refreshProbes();
        renderAdapters();
        break;
      case "switch-view":
        state.view = target.dataset.view === "session" ? "session" : "overview";
        render();
        if (state.view === "overview" && !state.overviewLocalLoadedAt) {
          await refreshOverviewLocal(false);
        }
        break;
      case "refresh-overview":
        await Promise.all([refreshBootstrap(), refreshOverviewLocal(true), refreshDevices()]);
        showNotice("总览已刷新");
        break;
      case "toggle-fullscreen":
        await toggleFullscreen();
        break;
      case "load-more-overview":
        await loadMoreOverview();
        break;
      case "open-overview":
        await openOverviewEntry(target);
        break;
      case "refresh-local":
        await refreshLocalSessions(true);
        showNotice("本机会话已刷新");
        break;
      case "load-more-local":
        await loadMoreLocalSessions();
        break;
      case "filter-local":
        selectLocalCliFilter(target.dataset.cli || "all");
        $("local-sessions-panel")?.scrollIntoView({ block: "nearest" });
        break;
      case "import-local": {
        const local = state.localSessions.find((s) => s.id === target.dataset.localId);
        await importLocalSession(local, target, false);
        break;
      }
      case "select-session":
        state.selected = target.dataset.sessionId;
        render();
        break;
      case "send-message": {
        const selectedSession = state.selected ? state.sessions.get(state.selected) : null;
        const blockedReason = sendBlockedReason(selectedSession);
        if (blockedReason) {
          showNotice(blockedReason, true);
          return;
        }
        const input = $("msg-input");
        const text = input?.value.trim();
        if (!text || !state.selected) return;
        const sessionId = state.selected;
        const previousDraft = state.drafts.get(sessionId) ?? "";
        target.disabled = true;
        state.drafts.set(sessionId, "");
        input.value = "";
        try {
          await sendCommand("send_message", sessionId, { text });
          showNotice("消息已确认发送");
        } catch (err) {
          state.drafts.set(sessionId, previousDraft);
          render();
          throw err;
        }
        break;
      }
      case "stop": {
        if (!state.selected) return;
        const s = state.sessions.get(state.selected);
        const args = s && ["running", "waiting_approval", "waiting_input", "idle"].includes(s.status)
          ? { expectedStatus: s.status }
          : {};
        await sendCommand("stop", state.selected, args);
        showNotice("已发送 stop");
        break;
      }
      case "resume": {
        if (!state.selected) return;
        const s = state.sessions.get(state.selected);
        const reason = resumeBlockedReason(s);
        if (reason) {
          showNotice(reason, true);
          return;
        }
        await sendCommand("resume", state.selected, {});
        showNotice("已发送 resume");
        break;
      }
      case "approve":
      case "reject":
      case "always_allow": {
        const sessionId = target.dataset.sessionId || state.selected;
        if (!sessionId) return;
        const approvalId = target.dataset.approvalId;
        const expectedRevision = Number(target.dataset.revision);
        const args = { approvalId, expectedRevision };
        if (action === "reject") {
          const card = target.closest(".approval-card");
          const reasonInput = card?.querySelector(".reject-reason-input");
          const reason = reasonInput?.value?.trim();
          args.reason = reason || "rejected from debug-web";
        }
        await sendCommand(action, sessionId, args);
        showNotice(`已发送 ${action}`);
        setTimeout(() => {
          void refreshLocalSessions(false);
          void refreshOverviewLocal(false);
        }, 100);
        break;
      }
      case "submit-answers": {
        const sessionId = target.dataset.sessionId || state.selected;
        if (!sessionId) return;
        const card = target.closest(".approval-card");
        if (!card) return;
        const approvalId = target.dataset.approvalId;
        const approval = findApprovalById(approvalId);
        if (!approval) {
          showNotice("审批数据已更新，请刷新后重试", true);
          return;
        }
        const collected = collectAskAnswersFromCard(card, approval);
        if (!collected.ok) {
          showNotice(
            collected.missing.length
              ? "请回答全部问题后再提交"
              : "问题内容无法解析，仅可拒绝该请求",
            true,
          );
          return;
        }
        const expectedRevision = Number(target.dataset.revision);
        await sendCommand("approve", sessionId, {
          approvalId,
          expectedRevision,
          answers: collected.answers,
        });
        showNotice("已提交回答");
        setTimeout(() => {
          void refreshLocalSessions(false);
          void refreshOverviewLocal(false);
        }, 100);
        break;
      }
      case "revoke_allow": {
        if (!state.selected) return;
        await sendCommand("revoke_allow", state.selected, { ruleId: target.dataset.ruleId });
        showNotice("已撤销放行规则");
        break;
      }
    }
  } catch (err) {
    showNotice(err.message, true);
  }
  scheduleRefresh();
});

document.addEventListener("input", (ev) => {
  if (ev.target?.id === "msg-input" && state.selected) {
    state.drafts.set(state.selected, ev.target.value);
  }
  if (ev.target?.id === "overview-search") {
    state.overviewSearch = ev.target.value || "";
    state.overviewVisibleCount = OVERVIEW_PAGE_SIZE;
    renderOverview();
  }
});

document.addEventListener("change", (ev) => {
  if (ev.target?.id === "local-cli-filter") {
    selectLocalCliFilter(ev.target.value || "all");
  }
  if (ev.target?.id === "overview-status-filter") {
    state.overviewStatusFilter = ev.target.value || "all";
    state.overviewVisibleCount = OVERVIEW_PAGE_SIZE;
    renderOverview();
  }
  if (ev.target?.id === "overview-cli-filter") {
    state.overviewCliFilter = ev.target.value || "all";
    state.overviewVisibleCount = OVERVIEW_PAGE_SIZE;
    renderOverview();
  }
});

document.addEventListener("focusout", (ev) => {
  if (!state.overviewDeferredRender) return;
  const listEl = $("overview-list");
  if (!listEl) return;
  const next = ev.relatedTarget;
  if (next && listEl.contains(next)) return;
  if (ev.target && listEl.contains(ev.target)) {
    setTimeout(() => {
      if (state.overviewDeferredRender) renderOverview();
    }, 0);
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey) && ev.target?.id === "msg-input") {
    document.querySelector('[data-action="send-message"]')?.click();
    return;
  }
  if (ev.key !== "Enter" && ev.key !== " ") return;
  const target = ev.target instanceof Element ? ev.target : null;
  if (!target) return;
  if (target.closest("button, input, textarea, select, a")) return;
  const opener = target.closest('[data-action="open-overview"]');
  if (!opener) return;
  ev.preventDefault();
  void openOverviewEntry(opener);
});

const LAST_PROJECT_KEY = "agent-console.debug-web.lastProjectPath";

function loadLastProjectPath() {
  try {
    return localStorage.getItem(LAST_PROJECT_KEY) || "";
  } catch {
    return "";
  }
}

function saveLastProjectPath(value) {
  try {
    localStorage.setItem(LAST_PROJECT_KEY, value);
  } catch {
    // localStorage 不可用时忽略
  }
}

function initNewProjectInput() {
  const input = $("new-project");
  if (!input) return;
  const last = loadLastProjectPath();
  if (last && !input.value) input.value = last;
}

$("new-session-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const agent = $("new-agent").value;
  const projectInput = $("new-project");
  const projectPath = projectInput.value.trim();
  const title = $("new-title").value.trim();
  const initialPrompt = $("new-prompt").value.trim();
  if (!agent) {
    showNotice("请选择 Agent 适配器", true);
    $("new-agent").focus();
    return;
  }
  if (!projectPath) {
    showNotice("请填写项目路径（本机项目绝对目录）", true);
    projectInput.focus();
    return;
  }
  const args = { agent, projectPath };
  if (title) args.title = title;
  if (initialPrompt) args.initialPrompt = initialPrompt;
  try {
    const ack = await sendCommand("new_session", null, args);
    saveLastProjectPath(projectPath);
    const sid = ack.result?.sessionId;
    if (sid) {
      state.selected = sid;
      showNotice(`会话已创建: ${sid}`);
    }
    await refreshBootstrap();
  } catch (err) {
    showNotice(err.message, true);
  }
});

$("new-agent").addEventListener("change", updateAdapterHint);

initNewProjectInput();
updateDashboardClock();
updateFullscreenUi();
startClockTimer();
connect();
