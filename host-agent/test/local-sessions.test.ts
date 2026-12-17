import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearLocalSessionCache, scanLocalSessions } from "../src/local-sessions/scanner.js";
import { withReadOnlySqlite } from "../src/local-sessions/sqlite.js";
import type { LocalSession } from "../src/local-sessions/types.js";
import { readZstdHeadText } from "../src/local-sessions/zstd.js";
import { cleanupDir, tempDir } from "./helpers.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
const zlib = require("node:zlib") as {
  zstdCompressSync?: (buf: Buffer) => Buffer;
};

const dirs: string[] = [];

afterEach(() => {
  clearLocalSessionCache();
  while (dirs.length) cleanupDir(dirs.pop()!);
});

function makeHome(): { home: string; now: number } {
  const home = tempDir("agent-console-home-");
  dirs.push(home);
  return { home, now: Date.UTC(2026, 11, 17, 12, 0, 0) };
}

function writeFile(file: string, content: string | Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function setMtime(file: string, ts: number): void {
  const date = new Date(ts);
  utimesSync(file, date, date);
}

function jsonl(records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function findSession(sessions: LocalSession[], sessionId: string): LocalSession {
  const found = sessions.find((session) => session.sessionId === sessionId);
  if (!found) throw new Error(`session not found: ${sessionId}`);
  return found;
}

function setupClaude(home: string, now: number): void {
  const root = path.join(home, ".claude");
  const socketPath = path.join(home, "cc-sock.sock");
  writeFile(socketPath, "");
  writeFile(
    path.join(root, "sessions", "11111.json"),
    JSON.stringify({
      pid: 11111,
      sessionId: "claude-wait-1",
      cwd: "/tmp/demo",
      startedAt: new Date(now - 60_000).toISOString(),
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: new Date(now - 1000).toISOString(),
      name: "Fix login",
      kind: "claude",
      messagingSocketPath: socketPath,
    }),
  );
  const waitTranscript = path.join(root, "projects", "-tmp-demo", "claude-wait-1.jsonl");
  writeFile(
    waitTranscript,
    jsonl([
      { type: "user", cwd: "/tmp/demo", timestamp: now - 50_000, message: { role: "user", content: "Fix the login flow" } },
      {
        type: "assistant",
        timestamp: now - 40_000,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Checking" },
            { type: "tool_use", name: "Bash", input: { command: "ls" } },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    ]),
  );
  setMtime(waitTranscript, now - 1000);

  writeFile(
    path.join(root, "sessions", "55555.json"),
    JSON.stringify({
      pid: 55555,
      sessionId: "claude-wait-old-1",
      cwd: "/tmp/demo-old",
      startedAt: new Date(now - 90 * 60_000).toISOString(),
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: new Date(now - 87 * 60_000).toISOString(),
      name: "Old waiting approval",
      messagingSocketPath: socketPath,
    }),
  );
  const oldWaitTranscript = path.join(root, "projects", "-tmp-demo-old", "claude-wait-old-1.jsonl");
  writeFile(
    oldWaitTranscript,
    jsonl([
      { type: "user", cwd: "/tmp/demo-old", timestamp: now - 88 * 60_000, message: { role: "user", content: "Old approval task" } },
    ]),
  );
  setMtime(oldWaitTranscript, now - 87 * 60_000);

  writeFile(
    path.join(root, "sessions", "66666.json"),
    JSON.stringify({
      pid: 66666,
      sessionId: "claude-socket-gone-1",
      cwd: "/tmp/demo-gone",
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: new Date(now - 60_000).toISOString(),
      messagingSocketPath: path.join(home, "gone.sock"),
    }),
  );
  const goneTranscript = path.join(root, "projects", "-tmp-demo-gone", "claude-socket-gone-1.jsonl");
  writeFile(
    goneTranscript,
    jsonl([{ type: "user", message: { role: "user", content: "Gone socket task" }, timestamp: now - 60_000 }]),
  );
  setMtime(goneTranscript, now - 60_000);

  const staleSocket = path.join(home, "missing.sock");
  writeFile(
    path.join(root, "sessions", "22222.json"),
    JSON.stringify({
      pid: 22222,
      sessionId: "claude-stale-1",
      cwd: "/tmp/old",
      status: "waiting",
      waitingFor: "permission prompt",
      updatedAt: new Date(now - 3_600_000).toISOString(),
      messagingSocketPath: staleSocket,
    }),
  );
  const staleTranscript = path.join(root, "projects", "-tmp-old", "claude-stale-1.jsonl");
  writeFile(
    staleTranscript,
    jsonl([{ type: "user", message: { role: "user", content: "Old task" }, timestamp: now - 3_600_000 }]),
  );
  setMtime(staleTranscript, now - 3_600_000);

  const redactTranscript = path.join(root, "projects", "-tmp-redact", "claude-redact-1.jsonl");
  writeFile(
    redactTranscript,
    jsonl([
      {
        type: "user",
        cwd: "/tmp/redact",
        timestamp: now - 7_200_000,
        message: {
          role: "user",
          content: "Please use api_key=supersecret1234 and Bearer abcdefghijklmnop to fix",
        },
      },
    ]),
  );
  setMtime(redactTranscript, now - 7_200_000);

  const brokenTranscript = path.join(root, "projects", "-tmp-broken", "claude-broken-1.jsonl");
  writeFile(
    brokenTranscript,
    `{not valid json\n\n${JSON.stringify({
      type: "user",
      cwd: "/tmp/recover",
      message: { role: "user", content: "Recovered line" },
      timestamp: now - 7_200_000,
    })}\n`,
  );
  setMtime(brokenTranscript, now - 7_200_000);
}

function setupCbc(home: string, now: number): void {
  const root = path.join(home, ".codebuddy");
  writeFile(
    path.join(root, "sessions", "fresh.json"),
    JSON.stringify({
      pid: 33333,
      sessionId: "cbc-run-1",
      cwd: "/tmp/cbc",
      lastHeartbeat: now - 1000,
      kind: "cbc",
      url: "http://127.0.0.1:1234",
      endpoint: "/rpc",
      mode: "default",
    }),
  );
  const freshTranscript = path.join(root, "projects", "-tmp-cbc", "cbc-run-1.jsonl");
  writeFile(
    freshTranscript,
    jsonl([
      {
        type: "message",
        role: "user",
        cwd: "/tmp/cbc",
        content:
          '<system-reminder data-role="command-caveat">Caveat: The user has not used any tools yet.</system-reminder>\nBuild feature',
        timestamp: now - 20_000,
      },
      { type: "message", role: "assistant", content: "Done", timestamp: now - 10_000 },
    ]),
  );
  setMtime(freshTranscript, now - 1000);

  writeFile(
    path.join(root, "sessions", "stale.json"),
    JSON.stringify({
      pid: 44444,
      sessionId: "cbc-stale-1",
      cwd: "/tmp/cbc-old",
      lastHeartbeat: now - 3_600_000,
      url: "http://127.0.0.1:9999",
    }),
  );
  const staleTranscript = path.join(root, "projects", "-tmp-cbc-old", "cbc-stale-1.jsonl");
  writeFile(
    staleTranscript,
    jsonl([{ type: "message", role: "user", content: "Stale task", timestamp: now - 3_600_000 }]),
  );
  setMtime(staleTranscript, now - 3_600_000);
}

function setupQoder(home: string, now: number): void {
  const root = path.join(home, ".qoder", "projects", "-tmp-qoder");
  writeFile(
    path.join(root, "qoder-1.jsonl"),
    jsonl([
      { type: "workspace-directories", directories: [{ path: "/tmp/qoder" }] },
      {
        type: "user",
        message: {
          role: "user",
          content:
            '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to them.</local-command-caveat>\nQoder task',
          cwd: "/tmp/qoder",
          sessionId: "qoder-1",
          timestamp: now - 5000,
        },
        timestamp: now - 5000,
      },
      { type: "assistant", message: { role: "assistant", content: "working" }, timestamp: now - 4000 },
    ]),
  );
  writeFile(
    path.join(root, "qoder-1.state.json"),
    JSON.stringify({
      sessionId: "qoder-1",
      revision: 3,
      createdAt: now - 60_000,
      updatedAt: now - 1000,
      pid: 55555,
      data: {},
      items: [{ id: 1 }, { id: 2 }, { id: 3 }],
    }),
  );

  writeFile(
    path.join(root, "qoder-shared-1.jsonl"),
    jsonl([
      {
        type: "user",
        message: { role: "user", content: "Shared qoder task", cwd: "/tmp/qoder-shared", sessionId: "qoder-shared-1" },
        timestamp: now - 5000,
      },
    ]),
  );
  writeFile(
    path.join(root, "qoder-shared-1.state.json"),
    JSON.stringify({ sessionId: "qoder-shared-1", createdAt: now - 60_000, updatedAt: now - 1000, items: [1] }),
  );

  writeFile(
    path.join(root, "qoder-proc-1.jsonl"),
    jsonl([
      {
        type: "user",
        message: { role: "user", content: "Process matched task", cwd: "/tmp/qoder-proc", sessionId: "qoder-proc-1" },
        timestamp: now - 5000,
      },
    ]),
  );
  writeFile(
    path.join(root, "qoder-proc-1.state.json"),
    JSON.stringify({ sessionId: "qoder-proc-1", createdAt: now - 60_000, updatedAt: now - 1000, items: [1] }),
  );

  const oldTranscript = path.join(root, "qoder-old-1.jsonl");
  writeFile(
    oldTranscript,
    jsonl([
      {
        type: "user",
        message: {
          role: "user",
          content:
            "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.",
          cwd: "/tmp/qoder-old",
          sessionId: "qoder-old-1",
        },
        timestamp: now - 3_600_000,
      },
      {
        type: "user",
        message: { role: "user", content: "Old qoder task", cwd: "/tmp/qoder-old", sessionId: "qoder-old-1" },
        timestamp: now - 3_600_000,
      },
    ]),
  );
  setMtime(oldTranscript, now - 3_600_000);
  writeFile(
    path.join(root, "qoder-old-1.state.json"),
    JSON.stringify({ sessionId: "qoder-old-1", createdAt: now - 3_600_000, updatedAt: now - 3_600_000, items: [1] }),
  );
}

function setupAgy(home: string, now: number): void {
  const root = path.join(home, ".gemini", "antigravity");
  mkdirSync(root, { recursive: true });
  const dbPath = path.join(root, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    `CREATE TABLE conversation_summaries (
      conversation_id TEXT,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time INTEGER,
      workspace_uris TEXT,
      status TEXT,
      source TEXT
    )`,
  );
  const insert = db.prepare(
    `INSERT INTO conversation_summaries
      (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    "agy-idle-1",
    "Agy summary title",
    "preview",
    5,
    now - 60_000,
    JSON.stringify(["file:///tmp/agy"]),
    "CASCADE_RUN_STATUS_IDLE",
    "CORTEX_TRAJECTORY_SOURCE_CLI",
  );
  insert.run(
    "agy-run-1",
    "",
    "running preview",
    2,
    now - 1000,
    "file:///tmp/agy-run",
    "CASCADE_RUN_STATUS_RUNNING",
    "CORTEX_TRAJECTORY_SOURCE_CLI",
  );
  db.close();
  writeFile(
    path.join(root, "history.jsonl"),
    jsonl([{ conversationId: "agy-run-1", display: "Agy history title", timestamp: now - 1000, workspace: "/tmp/agy-run" }]),
  );
}

function setupDsh(home: string, now: number): void {
  if (!zlib.zstdCompressSync) return;
  const root = path.join(home, ".dsh");
  const sessionFile = path.join(root, "sessions", "%2Ftmp%2Fdsh", "dsh-1", "session.v4.jsonl.zstd");
  const payload = jsonl([
    {
      type: "header",
      version: 4,
      id: "dsh-1",
      createdAt: now - 60_000,
      cwd: "/tmp/dsh",
      isSeeded: false,
      delegationDepth: 0,
    },
    { type: "user_message", seq: 1, time: now - 5000, data: { text: "DSH user prompt" } },
    { type: "assistant_message", seq: 2, time: now - 4000, data: { text: "sure" } },
    { type: "tool_call", seq: 3, time: now - 3000, data: { name: "bash" } },
  ]);
  writeFile(sessionFile, zlib.zstdCompressSync(Buffer.from(payload, "utf8")));
  setMtime(sessionFile, now - 1000);
  writeFile(
    path.join(root, "storages", "session_projcache", "sessions", "dsh-1.json"),
    JSON.stringify({
      version: 7,
      identity: { createdAt: now - 60_000, cwd: "/tmp/dsh", inheritedEventCount: 0 },
      rows: { title: { val: "DSH cache title" } },
    }),
  );

  const v4File = path.join(root, "sessions", "%2Ftmp%2Fdsh-v4", "dsh-v4-1", "session.v4.jsonl.zstd");
  const v4Payload = jsonl([
    { type: "session", version: 4, id: "dsh-v4-1", createdAt: now - 60_000, cwd: "/tmp/dsh-v4", isSeeded: false, delegationDepth: 0 },
    { type: "turn/start", seq: 0, time: now - 5000, data: { turn: 1 } },
    { type: "session/title", seq: 1, time: now - 4900, data: { title: "Slash schema title", source: { kind: "user" } } },
    { type: "step/start", seq: 2, time: now - 4800, data: { turn: 1, step: 1 } },
    {
      type: "user/message",
      seq: 3,
      time: now - 4700,
      data: { id: "u1", role: "user", content: [{ type: "text", text: "Real v4 prompt" }], source: { kind: "user" } },
      surfaceOp: "append",
    },
    { type: "assistant/chunk", seq: 4, time: now - 4600, data: { turn: 1, step: 1, chunk: { type: "text-delta", text: "ok" } } },
    {
      type: "assistant/message",
      seq: 5,
      time: now - 4500,
      data: { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
      surfaceOp: "append",
    },
    { type: "tool/call", seq: 6, time: now - 4400, data: { turn: 1, step: 1, callId: "c1", name: "bash", arguments: "{}" } },
    { type: "tool/result", seq: 7, time: now - 4300, data: { turn: 1, step: 1, message: { role: "tool", content: "done" } }, surfaceOp: "append" },
    { type: "step/end", seq: 8, time: now - 4200, data: { turn: 1, step: 1 } },
    { type: "turn/end", seq: 9, time: now - 4100, data: { turn: 1, reason: { kind: "completed" } } },
  ]);
  writeFile(v4File, zlib.zstdCompressSync(Buffer.from(v4Payload, "utf8")));
  setMtime(v4File, now - 1000);

  const oldFile = path.join(root, "sessions", "%2Ftmp%2Fold", "dsh-old-1", "session.v4.jsonl.zstd");
  const oldPayload = jsonl([
    { type: "header", version: 4, id: "dsh-old-1", createdAt: now - 3_600_000, cwd: "/tmp/old", isSeeded: false },
    { type: "user_message", seq: 1, time: now - 3_600_000, data: { text: "Old dsh" } },
  ]);
  writeFile(oldFile, zlib.zstdCompressSync(Buffer.from(oldPayload, "utf8")));
  setMtime(oldFile, now - 3_600_000);

  const corruptFile = path.join(root, "sessions", "%2Ftmp%2Fbad", "dsh-bad-1", "session.v4.jsonl.zstd");
  writeFile(corruptFile, Buffer.from("not-a-zstd-stream"));
  setMtime(corruptFile, now - 1000);

  const multiFile = path.join(root, "sessions", "%2Ftmp%2Fdsh-multi", "dsh-multi-1", "session.v4.jsonl.zstd");
  const multiFrames = [
    [{ type: "session", version: 4, id: "dsh-multi-1", createdAt: now - 60_000, cwd: "/tmp/dsh-multi", isSeeded: false }],
    [
      { type: "session/title", seq: 1, time: now - 5000, data: { title: "Multi-frame title", source: { kind: "user" } } },
      {
        type: "user/message",
        seq: 2,
        time: now - 4900,
        data: { role: "user", content: [{ type: "text", text: "Multi frame prompt" }], source: { kind: "user" } },
      },
    ],
    [
      {
        type: "assistant/message",
        seq: 3,
        time: now - 4800,
        data: { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      },
      { type: "step/start", seq: 4, time: now - 4700, data: { turn: 1, step: 1 } },
      { type: "tool/call", seq: 5, time: now - 4600, data: { name: "bash" } },
    ],
  ];
  const multiBuffer = Buffer.concat(
    multiFrames.map((records) => zlib.zstdCompressSync!(Buffer.from(jsonl(records), "utf8"))),
  );
  writeFile(multiFile, multiBuffer);
  setMtime(multiFile, now - 1000);
}

function setupOpencode(home: string, now: number): string {
  const dbPath = path.join(home, ".local", "share", "opencode", "opencode.db");
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      directory TEXT,
      title TEXT,
      time_created INTEGER,
      time_updated INTEGER,
      time_compacting INTEGER,
      time_archived INTEGER,
      agent TEXT,
      model TEXT,
      tokens_input INTEGER,
      tokens_output INTEGER,
      cost REAL,
      permission TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      data TEXT
    );
    CREATE TABLE event (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      time INTEGER
    );
  `);
  const insertSession = db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insertSession.run(
    "oc-1",
    "/tmp/opencode",
    "OpenCode fix",
    now - 60_000,
    now - 2000,
    null,
    null,
    "build",
    "model-x",
    100,
    50,
    0.012,
    "{}",
  );
  insertSession.run("oc-old-1", "/tmp/oc-old", "Archived session", now - 7_200_000, now - 3_600_000, null, now - 3_500_000, null, null, 0, 0, 0, "{}");
  insertSession.run("oc-compact-1", "/tmp/oc-compact", "Compacting session", now - 60_000, now - 3_600_000, now - 1000, null, null, null, 10, 5, 0.001, "{}");
  insertSession.run("oc-stale-1", "/tmp/oc-stale", "No event evidence", now - 7_200_000, now - 3_600_000, null, null, null, null, 0, 0, 0, "{}");
  const insertMessage = db.prepare("INSERT INTO message VALUES (?, ?, ?)");
  insertMessage.run("m1", "oc-1", JSON.stringify({ role: "user" }));
  insertMessage.run("m2", "oc-1", JSON.stringify({ role: "assistant" }));
  const insertEvent = db.prepare("INSERT INTO event VALUES (?, ?, ?, ?)");
  insertEvent.run("e1", "oc-1", "session.updated", now - 500);
  db.close();
  setMtime(dbPath, now);
  return dbPath;
}

function setupCodex(home: string, now: number): { dbPath: string; rolloutPath: string } {
  const root = path.join(home, ".codex");
  const rolloutPath = path.join(
    root,
    "sessions",
    "2026",
    "12",
    "17",
    "rollout-2026-12-17T11-00-00-11111111-1111-4111-8111-111111111111.jsonl",
  );
  writeFile(
    rolloutPath,
    jsonl([
      {
        type: "session_meta",
        payload: {
          session_id: "codex-1",
          id: "codex-1",
          timestamp: now - 60_000,
          cwd: "/tmp/codex",
          originator: "codex_cli",
          cli_version: "0.1.0",
          source: "cli",
          model_provider: "openai",
        },
      },
      { type: "event_msg", timestamp: now - 50_000, payload: { type: "task_started" } },
      {
        type: "response_item",
        timestamp: now - 40_000,
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix codex bug" }] },
      },
      {
        type: "event_msg",
        timestamp: now - 30_000,
        payload: { type: "user_message", message: "Fix codex bug" },
      },
      {
        type: "response_item",
        timestamp: now - 20_000,
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "On it" }] },
      },
      { type: "response_item", timestamp: now - 1000, payload: { type: "function_call", name: "shell" } },
    ]),
  );
  setMtime(rolloutPath, now - 1000);

  writeFile(
    path.join(root, "session_index.jsonl"),
    jsonl([
      { id: "codex-old-1", thread_name: "Indexed old thread", updated_at: now - 3_600_000 },
      { id: "codex-1", thread_name: "Indexed new thread", updated_at: now - 1000 },
    ]),
  );

  const dbPath = path.join(root, "state_5.sqlite");
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      source TEXT,
      cwd TEXT,
      title TEXT,
      approval_mode TEXT,
      archived INTEGER,
      git_branch TEXT,
      cli_version TEXT,
      first_user_message TEXT,
      model TEXT
    );
  `);
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(
    "codex-1",
    rolloutPath,
    now - 60_000,
    now - 1000,
    "cli",
    "/tmp/codex",
    "Codex thread title",
    "on-request",
    0,
    "main",
    "0.1.0",
    "Fix codex bug",
    "gpt-x",
  );
  insert.run(
    "codex-old-1",
    "",
    now - 7_200_000,
    now - 3_600_000,
    "cli",
    "/tmp/codex-old",
    "",
    "on-request",
    0,
    "main",
    "0.1.0",
    "Old codex",
    "gpt-x",
  );
  insert.run(
    "codex-archived-1",
    "",
    now - 7_200_000,
    now - 1000,
    "cli",
    "/tmp/codex-archived",
    "Archived codex thread",
    "never",
    1,
    "main",
    "0.1.0",
    "Archived",
    "gpt-x",
  );
  db.close();
  return { dbPath, rolloutPath };
}

function setupGemini(home: string, now: number): void {
  const root = path.join(home, ".gemini");
  writeFile(
    path.join(root, "projects.json"),
    JSON.stringify({ projects: { "proj-b": "/tmp/gemini-b" } }),
  );
  writeFile(path.join(root, "history", "proj-a", ".project_root"), "/tmp/gemini-a\n");
  const fresh = path.join(root, "tmp", "proj-a", "chats", "session-2026-12-17-abc.jsonl");
  writeFile(
    fresh,
    jsonl([
      {
        sessionId: "gem-1",
        projectHash: "hash-a",
        startTime: new Date(now - 60_000).toISOString(),
        lastUpdated: new Date(now - 1000).toISOString(),
        kind: "chat",
      },
      {
        id: "1",
        timestamp: new Date(now - 20_000).toISOString(),
        type: "user",
        content:
          "<session_context>\nThis is the Gemini CLI. We are setting up the context for our chat.\n</session_context>\nGemini question",
      },
      { id: "2", timestamp: new Date(now - 10_000).toISOString(), type: "assistant", content: { parts: [{ text: "Answer" }] } },
      { id: "3", $set: { type: "tool", content: "tool" } },
    ]),
  );
  setMtime(fresh, now - 1000);

  const old = path.join(root, "tmp", "proj-b", "chats", "session-old.jsonl");
  writeFile(
    old,
    jsonl([
      {
        sessionId: "gem-old-1",
        startTime: new Date(now - 3_600_000).toISOString(),
        lastUpdated: new Date(now - 3_600_000).toISOString(),
      },
      {
        id: "1",
        timestamp: new Date(now - 3_600_000).toISOString(),
        type: "user",
        content: "<session_context>\nThis is the Gemini CLI.\n</session_context>",
      },
      { id: "2", timestamp: new Date(now - 3_599_000).toISOString(), type: "user", content: "Old gemini" },
    ]),
  );
  setMtime(old, now - 3_600_000);
}

describe("local session scanners (all 8 CLIs)", () => {
  it("discovers claude active approval, stale residual, sanitized titles and corrupt lines", async () => {
    const { home, now } = makeHome();
    setupClaude(home, now);
    const result = await scanLocalSessions({
      homeDir: home,
      now,
      clis: ["claude"],
      pidAlive: (pid) => pid === 11111 || pid === 55555 || pid === 66666,
    });
    expect(result.errors).toEqual([]);
    expect(result.partial).toBe(false);
    expect(result.counts.claude).toBe(6);

    const waiting = findSession(result.sessions, "claude-wait-1");
    expect(waiting.status).toBe("waiting_approval");
    expect(waiting.needsApproval).toBe(true);
    expect(waiting.approvalKnown).toBe(true);
    expect(waiting.approvalHint).toBe("permission prompt");
    expect(waiting.evidence).toEqual(
      expect.arrayContaining(["status-field", "pid-alive", "socket-exists", "waiting-for-permission"]),
    );
    expect(waiting.stale).toBe(false);
    expect(waiting.projectPath).toBe("/tmp/demo");
    expect(waiting.resumable).toBe(true);
    expect(waiting.importBlockedReason).toContain("运行");
    expect(waiting.progress?.totalTokens).toBe(15);
    expect(waiting.progress?.messageCount).toBe(2);
    expect(waiting.progress?.toolCallCount).toBe(1);

    const oldWaiting = findSession(result.sessions, "claude-wait-old-1");
    expect(oldWaiting.status).toBe("waiting_approval");
    expect(oldWaiting.needsApproval).toBe(true);
    expect(oldWaiting.stale).toBe(false);
    expect(oldWaiting.evidence).toEqual(
      expect.arrayContaining(["status-field", "pid-alive", "socket-exists", "waiting-for-permission"]),
    );
    expect(oldWaiting.evidence).not.toContain("heartbeat-stale");

    const socketGone = findSession(result.sessions, "claude-socket-gone-1");
    expect(socketGone.status).toBe("idle");
    expect(socketGone.stale).toBe(true);
    expect(socketGone.evidence).toContain("socket-missing");
    expect(socketGone.needsApproval).toBe(false);

    const stale = findSession(result.sessions, "claude-stale-1");
    expect(stale.status).toBe("idle");
    expect(stale.stale).toBe(true);
    expect(stale.needsApproval).toBe(false);
    expect(stale.approvalKnown).toBe(false);
    expect(stale.evidence).toEqual(expect.arrayContaining(["pid-dead", "socket-missing", "heartbeat-stale"]));

    const redacted = findSession(result.sessions, "claude-redact-1");
    expect(redacted.title).toContain("[redacted]");
    expect(redacted.title).not.toContain("supersecret1234");
    expect(redacted.title).not.toContain("abcdefghijklmnop");

    const recovered = findSession(result.sessions, "claude-broken-1");
    expect(recovered.title).toBe("Recovered line");
  });

  it("discovers cbc heartbeat running state and stale residuals", async () => {
    const { home, now } = makeHome();
    setupCbc(home, now);
    const result = await scanLocalSessions({
      homeDir: home,
      now,
      clis: ["cbc"],
      pidAlive: (pid) => pid === 33333,
    });
    expect(result.errors).toEqual([]);
    expect(result.counts.cbc).toBe(2);

    const running = findSession(result.sessions, "cbc-run-1");
    expect(running.status).toBe("running");
    expect(running.statusSource).toBe("file-heartbeat");
    expect(running.evidence).toEqual(expect.arrayContaining(["pid-alive", "heartbeat-fresh", "http-endpoint"]));
    expect(running.needsApproval).toBe(false);
    expect(running.approvalKnown).toBe(false);
    expect(running.projectPath).toBe("/tmp/cbc");
    expect(running.title).toBe("Build feature");
    expect(running.title).not.toContain("Caveat");

    const stale = findSession(result.sessions, "cbc-stale-1");
    expect(stale.status).toBe("idle");
    expect(stale.stale).toBe(true);
    expect(stale.evidence).toEqual(expect.arrayContaining(["pid-dead", "heartbeat-stale"]));
  });

  it("requires process evidence for qodercli running and degrades shared state to unknown", async () => {
    const { home, now } = makeHome();
    setupQoder(home, now);
    const result = await scanLocalSessions({
      homeDir: home,
      now,
      clis: ["qodercli"],
      pidAlive: (pid) => pid === 55555,
      listProcesses: async () => [
        { pid: 77777, command: "node /usr/local/bin/qodercli --session-id qoder-proc-1" },
        { pid: 77778, command: "grep qodercli qoder-shared-1 /tmp/qoder-shared" },
        { pid: 77779, command: "bash -c 'echo qodercli --session-id qoder-shared-1'" },
        { pid: 77780, command: "/usr/local/bin/qodercli --session-id some-other-session" },
      ],
    });
    expect(result.errors).toEqual([]);
    expect(result.counts.qodercli).toBe(4);

    const recent = findSession(result.sessions, "qoder-1");
    expect(recent.status).toBe("running");
    expect(recent.statusSource).toBe("state-pid");
    expect(recent.evidence).toEqual(expect.arrayContaining(["state-pid", "pid-alive"]));
    expect(recent.projectPath).toBe("/tmp/qoder");
    expect(recent.title).toBe("Qoder task");
    expect(recent.progress?.stepCount).toBe(3);
    expect(recent.approvalKnown).toBe(false);

    const shared = findSession(result.sessions, "qoder-shared-1");
    expect(shared.status).toBe("unknown");
    expect(shared.statusSource).toBe("state-shared-updatedAt");
    expect(shared.evidence).toEqual(
      expect.arrayContaining(["state-updatedAt-recent", "no-process-evidence"]),
    );

    const proc = findSession(result.sessions, "qoder-proc-1");
    expect(proc.status).toBe("running");
    expect(proc.statusSource).toBe("process-match");
    expect(proc.evidence).toEqual(expect.arrayContaining(["process-matched", "pid-alive"]));

    const old = findSession(result.sessions, "qoder-old-1");
    expect(old.status).toBe("idle");
    expect(old.stale).toBe(false);
    expect(old.title).toBe("Old qoder task");
    expect(old.title).not.toContain("Caveat");
    expect(old.evidence).toContain("no-process-evidence");
  });

  it("reads agy sqlite summaries read-only with status mapping", async () => {
    const { home, now } = makeHome();
    setupAgy(home, now);
    const result = await scanLocalSessions({ homeDir: home, now, clis: ["agy"] });
    expect(result.errors).toEqual([]);
    expect(result.counts.agy).toBe(2);

    const idle = findSession(result.sessions, "agy-idle-1");
    expect(idle.status).toBe("idle");
    expect(idle.projectPath).toBe("/tmp/agy");
    expect(idle.progress?.stepCount).toBe(5);
    expect(idle.approvalKnown).toBe(false);
    expect(idle.needsApproval).toBe(false);
    expect(idle.evidence).toContain("sqlite-status-field");

    const running = findSession(result.sessions, "agy-run-1");
    expect(running.status).toBe("running");
    expect(running.title).toBe("Agy history title");
    expect(running.projectPath).toBe("/tmp/agy-run");
  });

  it("decompresses dsh zstd sessions with projcache title and skips corrupt archives", async () => {
    const { home, now } = makeHome();
    setupDsh(home, now);
    if (!zlib.zstdCompressSync) return;
    const result = await scanLocalSessions({ homeDir: home, now, clis: ["dsh"] });
    expect(result.errors).toEqual([]);
    expect(result.counts.dsh).toBe(4);

    const fresh = findSession(result.sessions, "dsh-1");
    expect(fresh.title).toBe("DSH cache title");
    expect(fresh.projectPath).toBe("/tmp/dsh");
    expect(fresh.status).toBe("running");
    expect(fresh.progress?.messageCount).toBe(2);
    expect(fresh.progress?.userMessageCount).toBe(1);
    expect(fresh.progress?.assistantMessageCount).toBe(1);
    expect(fresh.progress?.toolCallCount).toBe(1);
    expect(fresh.progress?.lastSeq).toBe(3);
    expect(fresh.evidence).toContain("zstd-session");

    const old = findSession(result.sessions, "dsh-old-1");
    expect(old.status).toBe("idle");
    expect(old.title).toBe("Old dsh");

    const v4 = findSession(result.sessions, "dsh-v4-1");
    expect(v4.title).toBe("Slash schema title");
    expect(v4.projectPath).toBe("/tmp/dsh-v4");
    expect(v4.status).toBe("running");
    expect(v4.progress?.messageCount).toBe(2);
    expect(v4.progress?.userMessageCount).toBe(1);
    expect(v4.progress?.assistantMessageCount).toBe(1);
    expect(v4.progress?.toolCallCount).toBe(1);
    expect(v4.progress?.stepCount).toBe(1);
    expect(v4.progress?.lastSeq).toBe(9);

    const multi = findSession(result.sessions, "dsh-multi-1");
    expect(multi.title).toBe("Multi-frame title");
    expect(multi.projectPath).toBe("/tmp/dsh-multi");
    expect(multi.status).toBe("running");
    expect(multi.progress?.messageCount).toBe(2);
    expect(multi.progress?.userMessageCount).toBe(1);
    expect(multi.progress?.assistantMessageCount).toBe(1);
    expect(multi.progress?.stepCount).toBe(1);
    expect(multi.progress?.toolCallCount).toBe(1);
    expect(multi.progress?.lastSeq).toBe(5);
    expect(result.sessions.some((s) => s.sessionId === "dsh-bad-1")).toBe(false);
  });

  it("decodes concatenated zstd frames in pure Node", async () => {
    const { home } = makeHome();
    if (!zlib.zstdCompressSync) return;
    const file = path.join(home, "multi.zstd");
    writeFile(
      file,
      Buffer.concat([
        zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"dsh-x"}\n')),
        zlib.zstdCompressSync(Buffer.from('{"type":"session/title","seq":1,"data":{"title":"Frames merged"}}\n')),
        zlib.zstdCompressSync(Buffer.from('{"type":"user/message","seq":2,"data":{"role":"user","content":"hello"}}\n')),
      ]),
    );
    const { text, truncated } = await readZstdHeadText(file, 64 * 1024);
    expect(truncated).toBe(false);
    expect(text).toContain('"id":"dsh-x"');
    expect(text).toContain("Frames merged");
    expect(text).toContain('"seq":2');
  });

  it("reads opencode sqlite sessions, aggregates messages/tokens and keeps db read-only", async () => {
    const { home, now } = makeHome();
    const dbPath = setupOpencode(home, now);
    const before = readFileSync(dbPath);
    const result = await scanLocalSessions({ homeDir: home, now, clis: ["opencode"] });
    expect(result.errors).toEqual([]);
    expect(result.counts.opencode).toBe(4);

    const running = findSession(result.sessions, "oc-1");
    expect(running.status).toBe("running");
    expect(running.statusSource).toBe("sqlite-event");
    expect(running.evidence).toEqual(expect.arrayContaining(["sqlite-session-row", "event-recent"]));
    expect(running.progress?.messageCount).toBe(2);
    expect(running.progress?.totalTokens).toBe(150);
    expect(running.progress?.estimatedCostUsd).toBeCloseTo(0.012);
    expect(running.title).toBe("OpenCode fix");
    expect(running.projectPath).toBe("/tmp/opencode");
    expect(running.approvalKnown).toBe(false);

    const archived = findSession(result.sessions, "oc-old-1");
    expect(archived.status).toBe("idle");
    expect(archived.evidence).toContain("archived");

    const compacting = findSession(result.sessions, "oc-compact-1");
    expect(compacting.status).toBe("unknown");
    expect(compacting.evidence).toEqual(expect.arrayContaining(["compacting", "no-event-evidence"]));

    const staleNoEvents = findSession(result.sessions, "oc-stale-1");
    expect(staleNoEvents.status).toBe("unknown");
    expect(staleNoEvents.updatedAt).toBe(now - 3_600_000);
    expect(staleNoEvents.updatedAt).not.toBe(now);

    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(() => withReadOnlySqlite(dbPath, (db) => db.exec("CREATE TABLE should_fail (x)"))).toThrow();
    expect(existsSync(dbPath)).toBe(true);
    const after = new DatabaseSync(dbPath, { readOnly: true });
    const tables = after.prepare("SELECT name FROM sqlite_master WHERE name = 'should_fail'").all();
    expect(tables).toEqual([]);
    after.close();
  });

  it("reads codex threads sqlite + rollout files and degrades when db is corrupt", async () => {
    const { home, now } = makeHome();
    const { dbPath } = setupCodex(home, now);
    const result = await scanLocalSessions({ homeDir: home, now, clis: ["codex"] });
    expect(result.errors).toEqual([]);
    expect(result.counts.codex).toBe(3);

    const running = findSession(result.sessions, "codex-1");
    expect(running.status).toBe("running");
    expect(running.title).toBe("Codex thread title");
    expect(running.projectPath).toBe("/tmp/codex");
    expect(running.approvalKnown).toBe(false);
    expect(running.needsApproval).toBe(false);
    expect(running.progress?.userMessageCount).toBeGreaterThanOrEqual(1);
    expect(running.progress?.assistantMessageCount).toBeGreaterThanOrEqual(1);
    expect(running.progress?.toolCallCount).toBeGreaterThanOrEqual(1);

    const old = findSession(result.sessions, "codex-old-1");
    expect(old.status).toBe("idle");
    expect(old.title).toBe("Indexed old thread");

    const archived = findSession(result.sessions, "codex-archived-1");
    expect(archived.status).toBe("idle");
    expect(archived.evidence).toContain("archived");

    writeFileSync(dbPath, "this is not sqlite");
    const fallback = await scanLocalSessions({ homeDir: home, now, clis: ["codex"], refresh: true });
    expect(fallback.errors).toEqual([]);
    const fromRollout = findSession(fallback.sessions, "codex-1");
    expect(fromRollout.status).toBe("running");
    expect(fromRollout.projectPath).toBe("/tmp/codex");
    expect(fromRollout.title).toBe("Indexed new thread");
  });

  it("reads gemini chat jsonl sessions with project roots", async () => {
    const { home, now } = makeHome();
    setupGemini(home, now);
    const result = await scanLocalSessions({ homeDir: home, now, clis: ["gemini"] });
    expect(result.errors).toEqual([]);
    expect(result.counts.gemini).toBe(2);

    const fresh = findSession(result.sessions, "gem-1");
    expect(fresh.status).toBe("running");
    expect(fresh.projectPath).toBe("/tmp/gemini-a");
    expect(fresh.title).toBe("Gemini question");
    expect(fresh.progress?.userMessageCount).toBe(1);
    expect(fresh.progress?.assistantMessageCount).toBe(1);
    expect(fresh.progress?.toolCallCount).toBe(1);
    expect(fresh.approvalKnown).toBe(false);

    expect(fresh.title).not.toContain("This is the Gemini CLI");
    expect(fresh.title).not.toContain("session_context");

    const old = findSession(result.sessions, "gem-old-1");
    expect(old.status).toBe("idle");
    expect(old.projectPath).toBe("/tmp/gemini-b");
    expect(old.title).toBe("Old gemini");
  });

  it("isolates a single failing CLI into errors and keeps partial results", async () => {
    const { home, now } = makeHome();
    setupClaude(home, now);
    writeFile(path.join(home, ".local", "share", "opencode", "opencode.db"), "not a sqlite database at all");
    const result = await scanLocalSessions({
      homeDir: home,
      now,
      clis: ["claude", "opencode"],
      pidAlive: (pid) => pid === 11111,
    });
    expect(result.partial).toBe(true);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].cli).toBe("opencode");
    expect(result.counts.claude).toBe(6);
    expect(result.counts.opencode).toBe(0);
    expect(result.sessions.some((s) => s.sessionId === "claude-wait-1")).toBe(true);
  });

  it("aggregates all CLI scanners, filters by cli and respects maxPerCli/cache", async () => {
    const { home, now } = makeHome();
    setupClaude(home, now);
    setupCbc(home, now);
    setupDsh(home, now);
    setupGemini(home, now);
    const result = await scanLocalSessions({
      homeDir: home,
      now,
      pidAlive: (pid) => pid === 11111 || pid === 33333,
    });
    expect(result.errors).toEqual([]);
    expect(result.counts.total).toBe(result.sessions.length);
    expect(result.counts.claude).toBe(6);
    expect(result.counts.cbc).toBe(2);
    expect(result.counts.gemini).toBe(2);
    if (zlib.zstdCompressSync) expect(result.counts.dsh).toBe(4);
    // waiting_approval sessions sort before idle ones
    expect(result.sessions[0].status).toBe("waiting_approval");

    const limited = await scanLocalSessions({
      homeDir: home,
      now,
      clis: ["claude"],
      maxPerCli: 2,
      refresh: true,
      pidAlive: (pid) => pid === 11111,
    });
    expect(limited.sessions).toHaveLength(2);
    expect(limited.counts.claude).toBe(2);

    const filtered = await scanLocalSessions({ homeDir: home, now, clis: ["cbc"], refresh: true });
    expect(filtered.sessions.every((s) => s.cli === "cbc")).toBe(true);
    expect(filtered.counts.claude).toBeUndefined();
  });

  it("paginates results with total/truncated metadata and keeps per-cli totals", async () => {
    const { home, now } = makeHome();
    setupClaude(home, now);
    const pidAlive = (pid: number) => pid === 11111 || pid === 55555 || pid === 66666;
    const first = await scanLocalSessions({ homeDir: home, now, clis: ["claude"], limit: 2, pidAlive });
    expect(first.sessions).toHaveLength(2);
    expect(first.total).toBe(6);
    expect(first.returned).toBe(2);
    expect(first.offset).toBe(0);
    expect(first.limit).toBe(2);
    expect(first.truncated).toBe(true);
    expect(first.hasMore).toBe(true);
    expect(first.counts.claude).toBe(6);
    expect(first.counts.total).toBe(6);

    const second = await scanLocalSessions({ homeDir: home, now, clis: ["claude"], limit: 2, offset: 2, pidAlive });
    expect(second.sessions).toHaveLength(2);
    expect(second.offset).toBe(2);
    expect(second.truncated).toBe(true);
    expect(second.sessions[0].id).not.toBe(first.sessions[0].id);
    expect(second.sessions[0].id).not.toBe(first.sessions[1].id);

    const last = await scanLocalSessions({ homeDir: home, now, clis: ["claude"], limit: 2, offset: 4, pidAlive });
    expect(last.sessions).toHaveLength(2);
    expect(last.hasMore).toBe(false);
    expect(last.truncated).toBe(false);
  });

  it("computes statusCounts for the full result and preserves them across pages", async () => {
    const { home, now } = makeHome();
    setupClaude(home, now);
    setupCbc(home, now);
    const pidAlive = (pid: number) => pid === 11111 || pid === 55555 || pid === 66666 || pid === 33333;
    const full = await scanLocalSessions({ homeDir: home, now, clis: ["claude", "cbc"], pidAlive });
    const status = full.statusCounts!;
    expect(status.total).toBe(full.sessions.length);
    expect(status.total).toBeGreaterThan(1);
    expect(status.waiting_approval).toBeGreaterThan(0);
    expect(status.stale).toBeGreaterThan(0);
    expect(
      status.running +
        status.waiting_approval +
        status.waiting_input +
        status.idle +
        status.unknown +
        status.stale,
    ).toBe(status.total);

    const paged = await scanLocalSessions({
      homeDir: home,
      now,
      clis: ["claude", "cbc"],
      limit: 2,
      pidAlive,
    });
    expect(paged.sessions).toHaveLength(2);
    expect(paged.statusCounts).toEqual(status);
  });

  it("keeps more than 200 agy CLI sessions by default", async () => {
    const { home, now } = makeHome();
    const root = path.join(home, ".gemini", "antigravity");
    mkdirSync(root, { recursive: true });
    const dbPath = path.join(root, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(
      `CREATE TABLE conversation_summaries (
        conversation_id TEXT,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time INTEGER,
        workspace_uris TEXT,
        status TEXT,
        source TEXT
      )`,
    );
    const insert = db.prepare(
      `INSERT INTO conversation_summaries
        (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < 210; i += 1) {
      insert.run(
        `agy-bulk-${i}`,
        `Agy bulk ${i}`,
        "",
        1,
        now - i * 1000,
        "file:///tmp/agy-bulk",
        "CASCADE_RUN_STATUS_IDLE",
        "CORTEX_TRAJECTORY_SOURCE_CLI",
      );
    }
    db.close();
    const result = await scanLocalSessions({ homeDir: home, now, clis: ["agy"] });
    expect(result.errors).toEqual([]);
    expect(result.counts.agy).toBe(210);
    expect(result.sessions).toHaveLength(210);
    expect(result.total).toBe(210);
    expect(result.truncated).toBe(false);
  });
});
