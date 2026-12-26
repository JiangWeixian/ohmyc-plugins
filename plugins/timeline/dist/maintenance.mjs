// src/maintenance.ts
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync as mkdirSync2,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync as statSync3,
  writeFileSync
} from "node:fs";
import path4 from "node:path";
import { fileURLToPath } from "node:url";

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
function migrate(db, options) {
  const apply = db.transaction(() => {
    const targetVersion = options?.currentSchemaVersion ?? CURRENT_SCHEMA_VERSION;
    const migrations = options?.migrations ?? MIGRATIONS;
    const metaTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
    if (!metaTable) {
      db.exec(SCHEMA_SQL);
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(targetVersion));
      return;
    }
    const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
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
            db.exec(migrationSql);
          } catch (error) {
            if (!/duplicate column name/i.test(error?.message ?? "")) {
              throw error;
            }
          }
        }
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(nextVersion));
        currentVersion = nextVersion;
      }
    };
    applyMigrations();
  });
  apply();
}

// ../../packages/timeline/src/node-sqlite.ts
function openNodeSqliteDatabase(dbPath) {
  let nativeDb;
  try {
    const { DatabaseSync } = loadNodeSqliteModule();
    nativeDb = new DatabaseSync(dbPath);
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
  const dbPath = options?.dbPath ?? getDefaultDbPath();
  const dbDir = path.dirname(dbPath);
  mkdirSync(dbDir, { recursive: true });
  const db = openNodeSqliteDatabase(dbPath);
  const busyTimeoutMs = options?.busyTimeoutMs ?? 2e3;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    db.close();
    throw new Error("Invalid SQLite busy timeout");
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
function closeDatabase(db) {
  db.close();
}

// ../../packages/timeline/src/ingest.ts
import { closeSync, openSync, readSync, statSync } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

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
function storeUsageDetails(db, session, details, ingestedAt, carriedTokens) {
  const insertUsage = db.prepare(`INSERT INTO token_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, session_id, event_key) DO UPDATE SET
    occurred_at=excluded.occurred_at, tokens_input=excluded.tokens_input,
    tokens_output=excluded.tokens_output, tokens_cached=excluded.tokens_cached,
    model=excluded.model, ingested_at=excluded.ingested_at`);
  const clearUsage = db.prepare("DELETE FROM token_usage_events WHERE source=? AND session_id=?");
  const coverage = db.prepare(`INSERT INTO usage_event_coverage VALUES (?, ?, ?, ?, ?)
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

// ../../packages/timeline/src/writer.ts
function createWriter(db) {
  const checkExisting = db.prepare("SELECT transcript_path, last_offset FROM sessions WHERE session_id = ?");
  const upsertSession = db.prepare(`
    INSERT INTO sessions (
      session_id, project, agent_name, started_at, ended_at, duration_ms,
      turns, tokens_input, tokens_output, tokens_cached,
      summary, summary_source, transcript_path, last_offset, ingested_at, model, token_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      project=excluded.project, agent_name=excluded.agent_name,
      started_at=excluded.started_at, ended_at=excluded.ended_at,
      duration_ms=excluded.duration_ms, turns=excluded.turns,
      tokens_input=excluded.tokens_input, tokens_output=excluded.tokens_output,
      tokens_cached=excluded.tokens_cached, summary=excluded.summary,
      summary_source=excluded.summary_source, transcript_path=excluded.transcript_path,
      last_offset=excluded.last_offset, ingested_at=excluded.ingested_at,
      model=excluded.model, token_status=excluded.token_status
  `);
  const deleteTools = db.prepare("DELETE FROM session_tools WHERE session_id = ?");
  const insertTool = db.prepare("INSERT OR REPLACE INTO session_tools (session_id, tool_name, call_count) VALUES (?, ?, ?)");
  const deleteSkills = db.prepare("DELETE FROM session_skills WHERE session_id = ?");
  const insertSkill = db.prepare("INSERT OR REPLACE INTO session_skills (session_id, skill_name) VALUES (?, ?)");
  return {
    writeSession(data, options) {
      let sessionsInserted = 0;
      let sessionsUpdated = 0;
      const transaction = db.transaction(() => {
        const previous = checkExisting.get(data.sessionId);
        if (options?.mode !== "snapshot" && previous?.transcript_path === data.transcriptPath && previous.last_offset > data.fileSize) {
          return;
        }
        sessionsInserted = previous ? 0 : 1;
        sessionsUpdated = previous ? 1 : 0;
        const ingestedAt = Date.now();
        options?.beforeWrite?.(ingestedAt);
        upsertSession.run(
          data.sessionId,
          data.project,
          data.agentName,
          data.startedAt,
          data.endedAt,
          data.durationMs,
          data.turns,
          data.tokensInput,
          data.tokensOutput,
          data.tokensCached,
          data.summary,
          data.summarySource,
          data.transcriptPath,
          data.fileSize,
          ingestedAt,
          data.model,
          data.tokenStatus ?? "legacy"
        );
        if (data.usageDetails) {
          storeUsageDetails(db, {
            session_id: data.sessionId,
            agent_name: data.agentName,
            tokens_input: data.tokensInput,
            tokens_output: data.tokensOutput,
            tokens_cached: data.tokensCached
          }, data.usageDetails, ingestedAt, options?.carriedTokens);
        }
        deleteTools.run(data.sessionId);
        for (const tool of data.tools) {
          insertTool.run(data.sessionId, tool.toolName, tool.callCount);
        }
        deleteSkills.run(data.sessionId);
        for (const skillName of data.skills) {
          insertSkill.run(data.sessionId, skillName);
        }
      });
      transaction();
      return {
        sessionId: data.sessionId,
        project: data.project,
        sessionsInserted,
        sessionsUpdated
      };
    }
  };
}

// ../../packages/timeline/src/ingest.ts
function* transcriptLines(file, size, offset = 0) {
  const fd = openSync(file, "r");
  try {
    let buffer = Buffer.allocUnsafe(256 * 1024);
    let pending = 0;
    while (offset < size) {
      const count3 = readSync(fd, buffer, pending, Math.min(size - offset, buffer.length - pending), offset);
      if (!count3) throw new Error("Transcript truncated during read");
      offset += count3;
      const chunk = buffer.subarray(0, pending + count3);
      let start = 0;
      for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
        yield chunk.toString("utf8", start, end);
      }
      pending = chunk.length - start;
      if (pending === buffer.length) buffer = Buffer.allocUnsafe(pending * 2);
      chunk.copy(buffer, 0, start);
    }
    if (pending) yield buffer.toString("utf8", 0, pending);
  } finally {
    closeSync(fd);
  }
}
function parseTranscript(sessionId, transcriptPath, options = {}) {
  const agentName = options.agentName ?? "claude";
  if (agentName === "codex") {
    return parseCodexTranscript(sessionId, transcriptPath, options);
  }
  const { resume } = options;
  const fileSize = statSync(transcriptPath).size;
  let firstTimestamp = resume?.startedAt ?? null;
  let lastTimestamp = resume?.endedAt ?? null;
  let turns = resume?.turns ?? 0;
  let firstUserMessage = resume?.turns ? resume.summary : null;
  const usageRecords = [];
  const toolCounts = new Map(resume?.tools.map((tool) => [tool.toolName, tool.callCount]));
  const skills = new Set(resume?.skills);
  let summary = resume?.summarySource === "auto" && (turns || resume.summary !== "(untitled session)") ? resume.summary : null;
  let summarySource = summary === null ? "first_message" : "auto";
  let model = resume?.model ?? null;
  const lines = transcriptLines(transcriptPath, fileSize, resume?.fileSize);
  const usageDetails = readRows(lines, agentName, resume, (parsed) => {
    const timestamp = parsed.timestamp;
    if (typeof timestamp === "string") {
      const ts = new Date(timestamp).getTime();
      if (!Number.isNaN(ts)) {
        if (firstTimestamp === null || ts < firstTimestamp) {
          firstTimestamp = ts;
        }
        if (lastTimestamp === null || ts > lastTimestamp) {
          lastTimestamp = ts;
        }
      }
    }
    const type = parsed.type;
    if (type === "user") {
      const message = parsed.message;
      if (message?.role === "user") {
        const content = message.content;
        if (typeof content === "string") {
          turns++;
          if (firstUserMessage === null) {
            firstUserMessage = content;
          }
        }
      }
    }
    if (type === "assistant") {
      const message = parsed.message;
      if (message?.role === "assistant") {
        if (typeof message.model === "string") {
          model = message.model;
        }
        if (message.usage) usageRecords.push({ type, message: { role: message.role, id: message.id, usage: message.usage } });
        const content = message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === "tool_use" && typeof block.name === "string") {
              const toolName = block.name;
              toolCounts.set(toolName, (toolCounts.get(toolName) || 0) + 1);
              if (toolName === "Skill") {
                const input = block.input;
                if (typeof input?.skill === "string") {
                  skills.add(input.skill);
                }
              }
            }
          }
        }
      }
    }
    if (type === "system") {
      const subtype = parsed.subtype;
      if (subtype === "away_summary" && typeof parsed.content === "string") {
        summary = parsed.content;
        summarySource = "auto";
      }
    }
  });
  if (summary === null && firstUserMessage !== null) {
    summary = truncateSummary(firstUserMessage);
  }
  if (summary === null) {
    summary = "(untitled session)";
  }
  const project = extractProjectFromPath(transcriptPath);
  const startedAt = firstTimestamp ?? Date.now();
  const endedAt = lastTimestamp ?? Date.now();
  const durationMs = endedAt - startedAt;
  return {
    sessionId,
    project,
    agentName,
    startedAt,
    endedAt,
    durationMs,
    turns,
    ...collectClaudeUsage(usageRecords),
    usageDetails,
    summary,
    summarySource,
    transcriptPath,
    fileSize,
    tools: [...toolCounts.entries()].map(([toolName, callCount]) => ({ toolName, callCount })),
    skills: [...skills],
    model
  };
}
function parseCodexTranscript(sessionId, transcriptPath, { resume, onCodexRecord }) {
  const fileSize = statSync(transcriptPath).size;
  let firstTimestamp = resume?.startedAt ?? null;
  let lastTimestamp = resume?.endedAt ?? null;
  let project = resume?.project ?? "unknown";
  let model = resume?.model ?? null;
  let firstUserMessage = resume?.turns ? resume.summary : null;
  let turns = resume?.turns ?? 0;
  let tokensInput = resume?.tokensInput ?? 0;
  let tokensOutput = resume?.tokensOutput ?? 0;
  let tokensCached = resume?.tokensCached ?? 0;
  let hasCumulativeUsage = false;
  const turnUsage = { input: tokensInput, output: tokensOutput, cached: tokensCached };
  const toolCounts = new Map(resume?.tools.map((tool) => [tool.toolName, tool.callCount]));
  const skills = new Set(resume?.skills);
  const lines = transcriptLines(transcriptPath, fileSize, resume?.fileSize);
  const usageDetails = readRows(lines, "codex", resume, (parsed) => {
    onCodexRecord?.(parsed);
    const timestamp = parsed.timestamp;
    if (typeof timestamp === "string") {
      const ts = new Date(timestamp).getTime();
      if (!Number.isNaN(ts)) {
        firstTimestamp = firstTimestamp === null ? ts : Math.min(firstTimestamp, ts);
        lastTimestamp = lastTimestamp === null ? ts : Math.max(lastTimestamp, ts);
      }
    }
    if (parsed.type === "turn.completed") {
      const usage = extractCodexTokenUsage(parsed.usage);
      if (usage) {
        turnUsage.input += usage.input ?? 0;
        turnUsage.output += usage.output ?? 0;
        turnUsage.cached += usage.cached ?? 0;
      }
    }
    const payload = parsed.payload;
    if (!payload) {
      return;
    }
    if (parsed.type === "session_meta" && typeof payload.cwd === "string") {
      project = payload.cwd;
    }
    if (parsed.type === "turn_context") {
      if (typeof payload.cwd === "string") {
        project = payload.cwd;
      }
      if (typeof payload.model === "string") {
        model = payload.model;
      }
    }
    if (parsed.type === "event_msg" && payload.type === "token_count") {
      const usage = extractCodexTokenUsage(payload.info);
      if (usage) {
        hasCumulativeUsage = true;
        tokensInput = usage.input ?? tokensInput;
        tokensOutput = usage.output ?? tokensOutput;
        tokensCached = usage.cached ?? tokensCached;
      }
    }
    if (parsed.type !== "response_item") {
      return;
    }
    if (payload.type === "message" && payload.role === "user") {
      const text = extractCodexMessageText(payload.content);
      if (text) {
        for (const skillName of extractCodexSkillNames(text)) {
          skills.add(skillName);
        }
        if (!isCodexSkillInjection(text)) {
          turns++;
          firstUserMessage ??= text;
        }
      }
    }
    if (payload.type === "function_call" && typeof payload.name === "string") {
      const toolName = payload.name;
      toolCounts.set(toolName, (toolCounts.get(toolName) || 0) + 1);
      if (toolName === "exec_command" || toolName === "functions.exec_command") {
        const skillName = extractCodexSkillNameFromCommandArguments(payload.arguments);
        if (skillName) {
          skills.add(skillName);
        }
      }
    }
  });
  if (!hasCumulativeUsage) {
    tokensInput = turnUsage.input;
    tokensOutput = turnUsage.output;
    tokensCached = turnUsage.cached;
  }
  const summary = firstUserMessage ? truncateSummary(firstUserMessage) : "(untitled session)";
  const startedAt = firstTimestamp ?? Date.now();
  const endedAt = lastTimestamp ?? Date.now();
  return {
    sessionId,
    project: displayProject(project),
    agentName: "codex",
    usageDetails,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    turns,
    tokensInput,
    tokensOutput,
    tokensCached,
    summary,
    summarySource: firstUserMessage ? "first_message" : "auto",
    transcriptPath,
    fileSize,
    tools: [...toolCounts.entries()].map(([toolName, callCount]) => ({ toolName, callCount })),
    skills: [...skills],
    model
  };
}
function extractCodexTokenUsage(value) {
  if (!isRecord(value)) {
    return null;
  }
  let candidate = null;
  if (isRecord(value.total_token_usage)) {
    candidate = value.total_token_usage;
  } else if (hasCodexTokenFields(value)) {
    candidate = value;
  } else if (isRecord(value.last_token_usage)) {
    candidate = value.last_token_usage;
  }
  if (!candidate) {
    return null;
  }
  const usage = {};
  const input = numberValue(candidate.input_tokens);
  const output = numberValue(candidate.output_tokens);
  const cached = numberValue(candidate.cached_input_tokens);
  if (input !== null) {
    usage.input = input;
  }
  if (output !== null) {
    usage.output = output;
  }
  if (cached !== null) {
    usage.cached = cached;
  }
  return Object.keys(usage).length > 0 ? usage : null;
}
function hasCodexTokenFields(value) {
  return "input_tokens" in value || "output_tokens" in value || "cached_input_tokens" in value;
}
function numberValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function extractCodexMessageText(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const text = content.map((part) => {
    if (!part || typeof part !== "object") {
      return "";
    }
    const record2 = part;
    if (typeof record2.text === "string") {
      return record2.text;
    }
    return "";
  }).filter(Boolean).join("\n").trim();
  return text || null;
}
function extractCodexSkillNames(text) {
  return [...text.matchAll(/<skill\b[^>]*>[\s\S]*?<name>([^<]+)<\/name>[\s\S]*?<\/skill>/g)].map((match) => match[1]?.trim()).filter(Boolean);
}
function isCodexSkillInjection(text) {
  const trimmed = text.trim();
  return trimmed.startsWith("<skill>") && trimmed.endsWith("</skill>") && extractCodexSkillNames(trimmed).length > 0;
}
function extractCodexSkillNameFromCommandArguments(argumentsValue) {
  if (typeof argumentsValue !== "string") {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(argumentsValue);
  } catch {
    return null;
  }
  if (typeof parsed.cmd !== "string") {
    return null;
  }
  const match = parsed.cmd.match(/(?:^|[\s"'])\S*\/skills\/([^/\s"']+)\/SKILL\.md(?:[\s"']|$)/);
  return match?.[1] ?? null;
}
function truncateSummary(value) {
  return value.length > 140 ? value.slice(0, 140) : value;
}
function displayProject(project) {
  const homeDir = os2.homedir();
  if (project.startsWith(homeDir)) {
    return `~${project.slice(homeDir.length)}`;
  }
  return project;
}
function upsertSessionData(db, _sessionId, data) {
  return createWriter(db).writeSession(data);
}
function ingestSession(db, sessionId, transcriptPath, options) {
  const data = parseTranscript(sessionId, transcriptPath, options);
  return upsertSessionData(db, sessionId, data);
}
function decodeProjectName(encodedName) {
  if (encodedName.startsWith("-")) {
    return `/${encodedName.slice(1).replaceAll("-", "/")}`;
  }
  return encodedName.replaceAll("-", "/");
}
function extractProjectFromPath(transcriptPath) {
  const parts = transcriptPath.split(path2.sep);
  const projectsIndex = parts.indexOf("projects");
  if (projectsIndex !== -1 && projectsIndex + 1 < parts.length) {
    const encodedName = parts[projectsIndex + 1];
    const absolutePath = decodeProjectName(encodedName);
    const homeDir = os2.homedir();
    if (absolutePath.startsWith(homeDir)) {
      return `~${absolutePath.slice(homeDir.length)}`;
    }
    return absolutePath;
  }
  return "unknown";
}

// ../../packages/timeline/src/backfill.ts
import { readdirSync, statSync as statSync2 } from "node:fs";
import os3 from "node:os";
import path3 from "node:path";
function getDefaultProjectsDir() {
  const agentHome = process.env.AGENT_HOME || process.env.CLAUDE_CONFIG_DIR;
  if (agentHome) {
    return path3.join(agentHome, "projects");
  }
  return path3.join(os3.homedir(), ".claude", "projects");
}
function findJsonlFiles(dir) {
  const results = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path3.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findJsonlFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        results.push(fullPath);
      }
    }
  } catch {
  }
  return results;
}
function backfillAll(db, options) {
  const projectsDir = options?.claudeProjectsDir ?? getDefaultProjectsDir();
  const transcriptPaths = findJsonlFiles(projectsDir);
  const lookup = db.prepare("SELECT transcript_path, last_offset, agent_name FROM sessions WHERE session_id = ?");
  let indexed = 0;
  let skipped = 0;
  let errors = 0;
  const total = transcriptPaths.length;
  for (const transcriptPath of transcriptPaths) {
    const sessionId = path3.basename(transcriptPath, ".jsonl");
    try {
      const previous = lookup.get(sessionId);
      if (previous && (previous.transcript_path !== transcriptPath || previous.agent_name !== null && previous.agent_name !== "claude" || statSync2(transcriptPath).size <= previous.last_offset)) {
        skipped++;
        continue;
      }
      const result = ingestSession(db, sessionId, transcriptPath);
      if (result.sessionsInserted > 0 || result.sessionsUpdated > 0) {
        indexed++;
      } else {
        skipped++;
      }
    } catch {
      errors++;
    } finally {
      options?.onProgress?.(indexed + skipped + errors, total);
    }
  }
  const completedAt = String(Date.now());
  db.prepare(`INSERT OR REPLACE INTO meta (key, value)
    VALUES ('last_full_backfill_at', ?), ('last_sync_at', ?)`).run(completedAt, completedAt);
  return { indexed, skipped, errors };
}

// ../../packages/timeline/src/usage-query.ts
function usageCoverage(db) {
  const mode = "events";
  if (!hasTable(db, "usage_event_coverage")) {
    const row2 = db.prepare("SELECT COUNT(*) AS n FROM sessions").get();
    return { usageMode: mode, usageIncomplete: row2.n };
  }
  const row = db.prepare(`SELECT COUNT(*) AS n FROM sessions s WHERE NOT EXISTS (
    SELECT 1 FROM usage_event_coverage c WHERE c.session_id=s.session_id
    AND c.source=COALESCE(s.agent_name,'unknown') AND c.status='complete'
    AND c.reconciled_total=(${TOKEN_TOTAL_SQL}))`).get();
  return { usageMode: mode, usageIncomplete: row.n };
}
function hasTable(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

// ../../packages/timeline/src/query.ts
function getStatus(db) {
  const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM sessions").get();
  const syncRow = db.prepare(`SELECT value FROM meta WHERE key IN ('last_sync_at', 'last_full_backfill_at')
      ORDER BY CAST(value AS INTEGER) DESC LIMIT 1`).get();
  return {
    ...usageCoverage(db),
    sessionCount: countRow.cnt,
    lastSyncAt: syncRow ? Number.parseInt(syncRow.value, 10) : void 0
  };
}

// src/maintenance.ts
function getPluginSourceDir() {
  return fileURLToPath(new URL("../", import.meta.url));
}
function getPluginsDir() {
  const base = process.env.AGENT_HOME || process.env.CLAUDE_CONFIG_DIR || path4.join(process.env.HOME ?? "~", ".claude");
  return path4.join(base, "plugins");
}
function getInstalledPluginsPath() {
  return path4.join(getPluginsDir(), "installed_plugins.json");
}
function readInstalledPlugins() {
  const file = getInstalledPluginsPath();
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return { version: 1, plugins: {} };
    }
    throw error;
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!data?.plugins || typeof data.plugins !== "object" || Array.isArray(data.plugins)) {
      throw new Error("Expected a plugins object");
    }
    return data;
  } catch (error) {
    throw new Error(`Invalid plugin registry at ${file}. Repair it before retrying.`, { cause: error });
  }
}
function writeInstalledPlugins(data) {
  mkdirSync2(getPluginsDir(), { recursive: true });
  const file = getInstalledPluginsPath();
  const target = lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(file) : file;
  const mode = statSync3(target, { throwIfNoEntry: false })?.mode ?? 384;
  const dir = mkdtempSync(path4.join(path4.dirname(target), ".ohmyc-"));
  try {
    const staged = path4.join(dir, "registry.json");
    writeFileSync(staged, JSON.stringify(data, null, 2), { mode });
    renameSync(staged, target);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function hasJq() {
  try {
    execFileSync("jq", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
function formatDate(ts) {
  if (ts === void 0 || Number.isNaN(ts)) {
    return "never";
  }
  return new Date(ts).toLocaleString();
}
async function runInstall() {
  const pluginSourceDir = getPluginSourceDir();
  if (!existsSync(path4.join(pluginSourceDir, "dist/ingest.mjs"))) {
    throw new Error("Missing plugin runtime. Build the plugin before installing.");
  }
  if (!hasJq()) {
    console.warn("jq is not installed. Some plugin operations may be limited.");
  }
  const registry = readInstalledPlugins();
  if (registry.plugins["timeline@ohmyc"]?.length) {
    throw new Error("Timeline is already managed by the marketplace. Use sync to import history.");
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const installRecord = {
    version: JSON.parse(readFileSync(path4.join(pluginSourceDir, "package.json"), "utf8")).version,
    installedAt: now,
    lastUpdated: now,
    installPath: pluginSourceDir,
    isLocal: true,
    scope: "user"
  };
  registry.plugins["ohmyc-timeline"] = [installRecord];
  writeInstalledPlugins(registry);
  console.log("Plugin ohmyc-timeline registered.");
  const db = openDatabase();
  try {
    const status = getStatus(db);
    if (status.lastSyncAt === void 0) {
      console.log("Database empty. Running initial backfill...");
      const result = backfillAll(db, {
        onProgress: (done, total) => {
          console.log(`Backfill: ${done}/${total}`);
        }
      });
      console.log(`Backfill complete: ${result.indexed} indexed, ${result.skipped} skipped, ${result.errors} errors`);
    } else {
      console.log(`Database already has ${status.sessionCount} sessions (last sync: ${formatDate(status.lastSyncAt)})`);
    }
  } finally {
    closeDatabase(db);
  }
  console.log(`Install complete. Plugin source: ${pluginSourceDir}`);
}
async function runUninstall() {
  const registry = readInstalledPlugins();
  if (registry.plugins["ohmyc-timeline"]) {
    delete registry.plugins["ohmyc-timeline"];
    writeInstalledPlugins(registry);
  }
  console.log("Legacy registration absent. Database preserved.");
}
async function runSync() {
  const db = openDatabase();
  try {
    console.log("Running sync...");
    const result = backfillAll(db, {
      onProgress: (done, total) => {
        console.log(`Sync: ${done}/${total}`);
      }
    });
    console.log(`Sync complete: ${result.indexed} indexed, ${result.skipped} skipped, ${result.errors} errors`);
  } finally {
    closeDatabase(db);
  }
}
async function runDoctor() {
  const issues = [];
  const registry = readInstalledPlugins();
  const installs = ["ohmyc-timeline", "timeline@ohmyc"].flatMap((id) => registry.plugins[id] ?? []);
  const pluginInstalled = installs.some((entry) => entry?.installPath && existsSync(path4.join(entry.installPath, "dist", "ingest.mjs")));
  if (!pluginInstalled) {
    issues.push("Plugin ohmyc-timeline is not installed.");
  }
  const jqAvailable = hasJq();
  if (!jqAvailable) {
    issues.push("jq is not available on PATH.");
  }
  let db = null;
  try {
    db = openDatabase();
    const integrityResult = db.prepare("PRAGMA integrity_check").all();
    const integrityOk = integrityResult.length > 0 && integrityResult[0].integrity_check === "ok";
    if (!integrityOk) {
      issues.push(`Database integrity check failed: ${JSON.stringify(integrityResult)}`);
    }
    const status = getStatus(db);
    console.log(`Sessions: ${status.sessionCount}`);
    console.log(`Last sync: ${formatDate(status.lastSyncAt)}`);
  } catch (error) {
    issues.push(`Database error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (db) {
      closeDatabase(db);
    }
  }
  if (issues.length > 0) {
    const summary = issues.join("\n  - ");
    throw new Error(`Issues found:
  - ${summary}`);
  }
  console.log("All checks passed.");
}

// src/manage.ts
var actions = /* @__PURE__ */ new Map([
  ["install", runInstall],
  ["uninstall", runUninstall],
  ["sync", runSync],
  ["doctor", runDoctor]
]);
var action = actions.get(process.argv[2]);
if (action && process.argv.length === 3) {
  action().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
} else {
  console.log("Usage: node dist/maintenance.mjs <install|uninstall|sync|doctor>");
  if (process.argv[2] !== "--help") process.exitCode = 1;
}
