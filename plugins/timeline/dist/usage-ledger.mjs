#!/usr/bin/env node

// src/usage-ledger.mjs
import { existsSync, readFileSync, mkdirSync as mkdirSync2 } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

// ../../packages/timeline/src/db.ts
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// ../../packages/timeline/src/schema.ts
var CURRENT_SCHEMA_VERSION = 5;
var USAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS token_usage_events (
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  tokens_input INTEGER NOT NULL CHECK(tokens_input >= 0),
  tokens_output INTEGER NOT NULL CHECK(tokens_output >= 0),
  tokens_cached INTEGER NOT NULL CHECK(tokens_cached >= 0),
  model TEXT,
  ingested_at INTEGER NOT NULL,
  PRIMARY KEY(source, session_id, event_key)
);
CREATE INDEX IF NOT EXISTS idx_usage_time ON token_usage_events(occurred_at);
CREATE TABLE IF NOT EXISTS usage_event_coverage (
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('complete','partial','unavailable')),
  reconciled_total INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(source, session_id)
);
`;
var SCHEMA_SQL = `
CREATE TABLE sessions (
  session_id        TEXT PRIMARY KEY,
  project           TEXT NOT NULL,
  agent_name        TEXT,
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER NOT NULL,
  duration_ms       INTEGER NOT NULL,
  turns             INTEGER NOT NULL,
  tokens_input      INTEGER NOT NULL DEFAULT 0,
  tokens_output     INTEGER NOT NULL DEFAULT 0,
  tokens_cached     INTEGER NOT NULL DEFAULT 0,
  summary           TEXT,
  summary_source    TEXT NOT NULL,
  transcript_path   TEXT NOT NULL,
  last_offset       INTEGER NOT NULL,
  ingested_at       INTEGER NOT NULL,
  model             TEXT,
  token_status TEXT NOT NULL DEFAULT 'legacy'
);

CREATE INDEX idx_sessions_started_at ON sessions(started_at DESC);
CREATE INDEX idx_sessions_project    ON sessions(project, started_at DESC);

CREATE TABLE session_tools (
  session_id  TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  tool_name   TEXT NOT NULL,
  call_count  INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (session_id, tool_name)
);

CREATE TABLE session_skills (
  session_id  TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  skill_name  TEXT NOT NULL,
  PRIMARY KEY (session_id, skill_name)
);

CREATE TABLE meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
${USAGE_SCHEMA_SQL}
`;
var MIGRATIONS = {
  1: "",
  2: "ALTER TABLE sessions ADD COLUMN model TEXT;",
  3: "ALTER TABLE sessions ADD COLUMN agent_name TEXT;",
  4: "ALTER TABLE sessions ADD COLUMN token_status TEXT NOT NULL DEFAULT 'legacy';",
  5: USAGE_SCHEMA_SQL
};

// ../../packages/timeline/src/migrate.ts
function migrate(db2, options) {
  const apply = db2.transaction(() => {
    const targetVersion = options?.currentSchemaVersion ?? CURRENT_SCHEMA_VERSION;
    const migrations = options?.migrations ?? MIGRATIONS;
    const metaTable = db2.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
    if (!metaTable) {
      db2.exec(SCHEMA_SQL);
      db2.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(targetVersion));
      return;
    }
    const versionRow = db2.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    let currentVersion = versionRow ? Number.parseInt(versionRow.value, 10) : 0;
    if (Number.isNaN(currentVersion)) {
      currentVersion = 0;
    }
    const applyMigrations = () => {
      while (currentVersion < targetVersion) {
        const nextVersion = currentVersion + 1;
        const migrationSql = migrations[nextVersion];
        if (migrationSql === void 0) {
          throw new Error(`Missing migration for version ${nextVersion}`);
        }
        if (migrationSql) {
          try {
            db2.exec(migrationSql);
          } catch (error) {
            if (!/duplicate column name/i.test(error?.message ?? "")) {
              throw error;
            }
          }
        }
        db2.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(nextVersion));
        currentVersion = nextVersion;
      }
    };
    applyMigrations();
  });
  apply();
}

// ../../packages/timeline/src/node-sqlite.ts
function openNodeSqliteDatabase(dbPath2) {
  let nativeDb;
  try {
    const { DatabaseSync: DatabaseSync2 } = loadNodeSqliteModule();
    nativeDb = new DatabaseSync2(dbPath2);
  } catch (error) {
    if (isMissingNodeSqlite(error)) {
      throw new Error("Timeline requires Node 22+ because it uses node:sqlite");
    }
    throw error;
  }
  return wrapNodeSqlite(nativeDb);
}
function loadNodeSqliteModule() {
  const module = process.getBuiltinModule?.(`node:${"sqlite"}`);
  if (!module) {
    throw new Error("Timeline requires Node 22+ because it uses node:sqlite");
  }
  return module;
}
function wrapNodeSqlite(nativeDb) {
  return {
    exec: (sql) => nativeDb.exec(sql),
    prepare: (sql) => {
      const statement = nativeDb.prepare(sql);
      return {
        run: (...params) => {
          statement.run(...params);
        },
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params)
      };
    },
    transaction: (fn) => () => {
      nativeDb.exec("BEGIN IMMEDIATE");
      try {
        fn();
        nativeDb.exec("COMMIT");
      } catch (error) {
        nativeDb.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => nativeDb.close()
  };
}
function isMissingNodeSqlite(error) {
  return error instanceof Error && (error.message.includes("node:sqlite") || error.message.includes("No such built-in module") || error.message.includes("Unknown built-in module"));
}

// ../../packages/timeline/src/db.ts
function getDefaultDbPath() {
  const home = process.env.OHMYC_HOME || path.join(os.homedir(), ".config", "ohmyc");
  return path.join(home, "timeline.db");
}
function openDatabase(options) {
  const dbPath2 = options?.dbPath ?? getDefaultDbPath();
  const dbDir = path.dirname(dbPath2);
  mkdirSync(dbDir, { recursive: true });
  const db2 = openNodeSqliteDatabase(dbPath2);
  const busyTimeoutMs = options?.busyTimeoutMs ?? 2e3;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    db2.close();
    throw new Error("Invalid SQLite busy timeout");
  }
  try {
    db2.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db2.exec("PRAGMA journal_mode = WAL");
    db2.exec("PRAGMA foreign_keys = ON");
    migrate(db2);
  } catch (error) {
    db2.close();
    throw error;
  }
  return db2;
}
function closeDatabase(db2) {
  db2.close();
}

// ../../packages/timeline/src/claude-usage.ts
function collectClaudeUsage(records) {
  const messages = /* @__PURE__ */ new Map();
  let anonymous = 0;
  for (const value of records) {
    const row = object(value);
    const message = object(row?.message);
    const usage = object(message?.usage);
    if (row?.type !== "assistant" || message?.role !== "assistant" || !usage) {
      continue;
    }
    const id = typeof message.id === "string" && message.id ? `id:${message.id}` : `row:${anonymous++}`;
    messages.set(id, usage);
  }
  let tokensInput = 0;
  let tokensOutput = 0;
  let tokensCached = 0;
  for (const usage of messages.values()) {
    const parts = Array.isArray(usage.iterations) && usage.iterations.length > 0 ? usage.iterations : [usage];
    for (const part of parts) {
      const item = object(part);
      tokensInput += count(item?.input_tokens);
      tokensOutput += count(item?.output_tokens);
      tokensCached += count(item?.cache_read_input_tokens) + count(item?.cache_creation_input_tokens);
    }
  }
  return { tokensInput, tokensOutput, tokensCached };
}
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

// ../../packages/timeline/src/usage-events.ts
var record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
var count2 = (n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
function parseUsageEvents(content, source) {
  return readRows(content.split("\n"), source);
}
function readRows(lines, source, resume, visit) {
  const supported = ["codex", "claude", "claude-cli"].includes(source);
  let partial = false;
  let model = resume?.model ?? null;
  let offset = resume?.fileSize ?? 0;
  let previous = { input: resume?.tokensInput ?? 0, output: resume?.tokensOutput ?? 0, cached: resume?.tokensCached ?? 0 };
  let usesCumulative = false;
  let partialTurn = false;
  const events = /* @__PURE__ */ new Map();
  for (const line of lines) {
    const position = offset;
    offset += Buffer.byteLength(line, "utf8") + 1;
    if (!line.trim()) {
      continue;
    }
    let row;
    try {
      row = record(JSON.parse(line));
    } catch {
      partial = true;
      continue;
    }
    if (row) visit?.(row);
    if (!row || !supported) {
      continue;
    }
    const payload = record(row.payload);
    if (row.type === "turn_context" && typeof payload?.model === "string") {
      model = payload.model;
    }
    const occurredAt = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
    if (source === "codex") {
      const perTurn = row.type === "turn.completed";
      if (perTurn && usesCumulative) {
        continue;
      }
      const info = row.type === "event_msg" && payload?.type === "token_count" ? record(payload.info) : void 0;
      const usage = record(info?.total_token_usage) ?? (info && "input_tokens" in info ? info : void 0) ?? (row.type === "turn.completed" ? record(row.usage) : void 0);
      if (!usage) {
        continue;
      }
      if (!perTurn && !usesCumulative) {
        events.clear();
        usesCumulative = true;
      }
      const input = usage.input_tokens;
      const output = usage.output_tokens;
      const cached = usage.cached_input_tokens ?? 0;
      if (![input, output, cached].every(count2) || cached > input) {
        if (perTurn) partialTurn = true;
        else partial = true;
        continue;
      }
      const delta = perTurn ? { input, output, cached } : { input: input - previous.input, output: output - previous.output, cached: cached - previous.cached };
      if (!perTurn) {
        previous = { input, output, cached };
      }
      if (!Number.isFinite(occurredAt) || delta.input < 0 || delta.output < 0 || delta.cached < 0 || delta.cached > delta.input) {
        if (perTurn) partialTurn = true;
        else partial = true;
        continue;
      }
      if (delta.input + delta.output === 0) {
        continue;
      }
      events.set(`line:${position}`, {
        eventKey: `line:${position}`,
        occurredAt,
        tokensInput: delta.input - delta.cached,
        tokensOutput: delta.output,
        tokensCached: delta.cached,
        model
      });
    } else {
      const message = record(row.message);
      if (row.type !== "assistant" || message?.role !== "assistant" || !record(message.usage)) {
        continue;
      }
      const key = typeof message.id === "string" && message.id ? `message:${message.id}` : `line:${position}`;
      if (!Number.isFinite(occurredAt)) {
        partial = true;
        events.delete(key);
        continue;
      }
      const usage = collectClaudeUsage([row]);
      events.set(key, { eventKey: key, occurredAt, ...usage, model: typeof message.model === "string" ? message.model : null });
    }
  }
  if (!supported) return { events: [], status: "unavailable" };
  if (!usesCumulative && partialTurn) partial = true;
  return { events: [...events.values()], status: partial ? "partial" : resume || events.size > 0 ? "complete" : "unavailable" };
}

// ../../packages/timeline/src/tokens.ts
var TOKEN_TOTAL_SQL = "tokens_input + tokens_output + CASE WHEN agent_name = 'codex' THEN 0 ELSE tokens_cached END";
function totalSessionTokens(session) {
  return session.tokens_input + session.tokens_output + (session.agent_name === "codex" ? 0 : session.tokens_cached);
}

// ../../packages/timeline/src/usage-storage.ts
function storeUsageDetails(db2, session, details, ingestedAt, carriedTokens) {
  const insertUsage = db2.prepare(`INSERT INTO token_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, session_id, event_key) DO UPDATE SET
    occurred_at=excluded.occurred_at, tokens_input=excluded.tokens_input,
    tokens_output=excluded.tokens_output, tokens_cached=excluded.tokens_cached,
    model=excluded.model, ingested_at=excluded.ingested_at`);
  const clearUsage = db2.prepare("DELETE FROM token_usage_events WHERE source=? AND session_id=?");
  const coverage = db2.prepare(`INSERT INTO usage_event_coverage VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source, session_id) DO UPDATE SET status=excluded.status,
    reconciled_total=excluded.reconciled_total, updated_at=excluded.updated_at`);
  const source = session.agent_name ?? "unknown";
  const total = totalSessionTokens(session);
  const eventTotal = details.events.reduce((sum, e) => sum + e.tokensInput + e.tokensOutput + e.tokensCached, carriedTokens ?? 0);
  const status = details.status === "complete" && total !== eventTotal ? "partial" : details.status;
  if (status === "complete" && carriedTokens === void 0) {
    clearUsage.run(source, session.session_id);
  }
  for (const e of details.events) {
    if (!Number.isSafeInteger(e.occurredAt) || ![e.tokensInput, e.tokensOutput, e.tokensCached].every((n) => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error("Invalid usage event");
    }
    insertUsage.run(source, session.session_id, e.eventKey, e.occurredAt, e.tokensInput, e.tokensOutput, e.tokensCached, e.model, ingestedAt);
  }
  coverage.run(source, session.session_id, status, total, ingestedAt);
}
function backfillUsageDetails(db2, sessionId, details) {
  db2.transaction(() => {
    const session = db2.prepare("SELECT * FROM sessions WHERE session_id=?").get(sessionId);
    if (!session) {
      throw new Error("Session no longer exists");
    }
    if (details.status === "unavailable" && db2.prepare(
      "SELECT 1 FROM usage_event_coverage WHERE source=? AND session_id=?"
    ).get(session.agent_name ?? "unknown", sessionId)) {
      return;
    }
    storeUsageDetails(db2, session, details, Date.now());
  })();
}

// ../../packages/timeline/src/usage-query.ts
function setUsageMode(db2, mode) {
  if (!["session", "events"].includes(mode)) {
    throw new Error("Invalid usage mode");
  }
  if (mode === "events") {
    db2.prepare("SELECT 1 FROM token_usage_events LIMIT 1").get();
  }
  db2.prepare("INSERT INTO meta(key,value) VALUES('usage_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(mode);
}
function usageCoverage(db2) {
  const mode = "events";
  if (!hasTable(db2, "usage_event_coverage")) {
    const row2 = db2.prepare("SELECT COUNT(*) AS n FROM sessions").get();
    return { usageMode: mode, usageIncomplete: row2.n };
  }
  const row = db2.prepare(`SELECT COUNT(*) AS n FROM sessions s WHERE NOT EXISTS (
    SELECT 1 FROM usage_event_coverage c WHERE c.session_id=s.session_id
    AND c.source=COALESCE(s.agent_name,'unknown') AND c.status='complete'
    AND c.reconciled_total=(${TOKEN_TOTAL_SQL}))`).get();
  return { usageMode: mode, usageIncomplete: row.n };
}
function hasTable(db2, table) {
  return !!db2.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

// src/usage-ledger.mjs
var [command, file, extra] = process.argv.slice(2);
if (!["backfill", "session", "events", "status"].includes(command) || !file || !existsSync(file)) {
  throw new Error("Usage: node usage-ledger.mjs <backfill|session|events|status> <existing timeline.db> [opencode.db]");
}
var dbPath = resolve(file);
if (command === "backfill") {
  const folder = join(dirname(dbPath), "backups", "usage-ledger-" + (/* @__PURE__ */ new Date()).toISOString().replaceAll(/[:.]/g, "-"));
  mkdirSync2(folder, { recursive: true });
  const backup = join(folder, "timeline.db");
  const result = spawnSync("python3", ["-c", `import sqlite3,sys
a=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True)
b=sqlite3.connect(sys.argv[2])
a.backup(b)
assert b.execute("pragma integrity_check").fetchone()[0]=="ok"
b.close()
a.close()`, dbPath, backup], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || "Backup failed; no migration attempted");
  console.log(JSON.stringify({ backup }));
}
var db = command === "backfill" ? openDatabase({ dbPath }) : (() => {
  const native = new DatabaseSync(dbPath, { readOnly: command === "status" });
  return { prepare: (sql) => native.prepare(sql), close: () => native.close() };
})();
var sourceDb;
try {
  if (command === "backfill") {
    if (extra) sourceDb = new DatabaseSync(resolve(extra), { readOnly: true });
    const sessions = db.prepare("SELECT session_id, agent_name, transcript_path FROM sessions").all();
    let recovered = 0;
    for (const session of sessions) {
      let details = { events: [], status: "unavailable" };
      if (["claude", "claude-cli", "codex"].includes(session.agent_name) && existsSync(session.transcript_path)) {
        details = parseUsageEvents(readFileSync(session.transcript_path, "utf8"), session.agent_name);
      } else if (session.agent_name === "opencode" && sourceDb) {
        const messages = sourceDb.prepare(`WITH RECURSIVE tree(id) AS (
          SELECT id FROM session WHERE id=?
          UNION SELECT s.id FROM session s JOIN tree t ON s.parent_id=t.id
        ) SELECT m.id,m.session_id,m.time_created,m.data FROM message m JOIN tree t ON m.session_id=t.id`).all(session.session_id);
        let partial = false;
        for (const row of messages) {
          let data;
          try {
            data = JSON.parse(row.data);
          } catch {
            partial = true;
            continue;
          }
          if (data.role !== "assistant") continue;
          const time = data.time?.created ?? row.time_created;
          const tokens = data.tokens;
          if (!tokens || !Number.isSafeInteger(time)) {
            partial = true;
            continue;
          }
          const input = tokens.input ?? 0;
          const output = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
          const cached = (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);
          if (![input, output, cached].every((n) => Number.isSafeInteger(n) && n >= 0)) {
            partial = true;
            continue;
          }
          details.events.push({
            eventKey: JSON.stringify([row.session_id, row.id]),
            occurredAt: time,
            tokensInput: input,
            tokensOutput: output,
            tokensCached: cached,
            model: data.modelID ?? null
          });
        }
        details.status = partial ? "partial" : details.events.length ? "complete" : "unavailable";
      }
      backfillUsageDetails(db, session.session_id, details);
      if (details.events.length) recovered++;
    }
    console.log(JSON.stringify({ sessions: sessions.length, recovered }));
  } else if (command !== "status") {
    setUsageMode(db, command);
  }
  console.log(JSON.stringify(usageCoverage(db)));
  if (db.prepare("SELECT name FROM sqlite_master WHERE name='usage_event_coverage'").get()) {
    console.log(JSON.stringify(db.prepare("SELECT source,status,COUNT(*) AS sessions FROM usage_event_coverage GROUP BY source,status").all()));
  }
} finally {
  sourceDb?.close();
  closeDatabase(db);
}
