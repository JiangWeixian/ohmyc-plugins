#!/usr/bin/env node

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
    const timestamp2 = parsed.timestamp;
    if (typeof timestamp2 === "string") {
      const ts = new Date(timestamp2).getTime();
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
  const project2 = extractProjectFromPath(transcriptPath);
  const startedAt = firstTimestamp ?? Date.now();
  const endedAt = lastTimestamp ?? Date.now();
  const durationMs = endedAt - startedAt;
  return {
    sessionId,
    project: project2,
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
  let project2 = resume?.project ?? "unknown";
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
    const timestamp2 = parsed.timestamp;
    if (typeof timestamp2 === "string") {
      const ts = new Date(timestamp2).getTime();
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
      project2 = payload.cwd;
    }
    if (parsed.type === "turn_context") {
      if (typeof payload.cwd === "string") {
        project2 = payload.cwd;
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
      const text2 = extractCodexMessageText(payload.content);
      if (text2) {
        for (const skillName of extractCodexSkillNames(text2)) {
          skills.add(skillName);
        }
        if (!isCodexSkillInjection(text2)) {
          turns++;
          firstUserMessage ??= text2;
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
    project: displayProject(project2),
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
  const number2 = Number(value);
  return Number.isFinite(number2) ? number2 : null;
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
  const text2 = content.map((part) => {
    if (!part || typeof part !== "object") {
      return "";
    }
    const record2 = part;
    if (typeof record2.text === "string") {
      return record2.text;
    }
    return "";
  }).filter(Boolean).join("\n").trim();
  return text2 || null;
}
function extractCodexSkillNames(text2) {
  return [...text2.matchAll(/<skill\b[^>]*>[\s\S]*?<name>([^<]+)<\/name>[\s\S]*?<\/skill>/g)].map((match) => match[1]?.trim()).filter(Boolean);
}
function isCodexSkillInjection(text2) {
  const trimmed = text2.trim();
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
function displayProject(project2) {
  const homeDir = os2.homedir();
  if (project2.startsWith(homeDir)) {
    return `~${project2.slice(homeDir.length)}`;
  }
  return project2;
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

// ../../node_modules/.bun/cac@6.7.14/node_modules/cac/dist/index.mjs
import { EventEmitter } from "events";
function toArr(any) {
  return any == null ? [] : Array.isArray(any) ? any : [any];
}
function toVal(out, key, val, opts) {
  var x, old = out[key], nxt = !!~opts.string.indexOf(key) ? val == null || val === true ? "" : String(val) : typeof val === "boolean" ? val : !!~opts.boolean.indexOf(key) ? val === "false" ? false : val === "true" || (out._.push((x = +val, x * 0 === 0) ? x : val), !!val) : (x = +val, x * 0 === 0) ? x : val;
  out[key] = old == null ? nxt : Array.isArray(old) ? old.concat(nxt) : [old, nxt];
}
function mri2(args, opts) {
  args = args || [];
  opts = opts || {};
  var k, arr, arg, name, val, out = { _: [] };
  var i = 0, j = 0, idx = 0, len = args.length;
  const alibi = opts.alias !== void 0;
  const strict = opts.unknown !== void 0;
  const defaults = opts.default !== void 0;
  opts.alias = opts.alias || {};
  opts.string = toArr(opts.string);
  opts.boolean = toArr(opts.boolean);
  if (alibi) {
    for (k in opts.alias) {
      arr = opts.alias[k] = toArr(opts.alias[k]);
      for (i = 0; i < arr.length; i++) {
        (opts.alias[arr[i]] = arr.concat(k)).splice(i, 1);
      }
    }
  }
  for (i = opts.boolean.length; i-- > 0; ) {
    arr = opts.alias[opts.boolean[i]] || [];
    for (j = arr.length; j-- > 0; ) opts.boolean.push(arr[j]);
  }
  for (i = opts.string.length; i-- > 0; ) {
    arr = opts.alias[opts.string[i]] || [];
    for (j = arr.length; j-- > 0; ) opts.string.push(arr[j]);
  }
  if (defaults) {
    for (k in opts.default) {
      name = typeof opts.default[k];
      arr = opts.alias[k] = opts.alias[k] || [];
      if (opts[name] !== void 0) {
        opts[name].push(k);
        for (i = 0; i < arr.length; i++) {
          opts[name].push(arr[i]);
        }
      }
    }
  }
  const keys = strict ? Object.keys(opts.alias) : [];
  for (i = 0; i < len; i++) {
    arg = args[i];
    if (arg === "--") {
      out._ = out._.concat(args.slice(++i));
      break;
    }
    for (j = 0; j < arg.length; j++) {
      if (arg.charCodeAt(j) !== 45) break;
    }
    if (j === 0) {
      out._.push(arg);
    } else if (arg.substring(j, j + 3) === "no-") {
      name = arg.substring(j + 3);
      if (strict && !~keys.indexOf(name)) {
        return opts.unknown(arg);
      }
      out[name] = false;
    } else {
      for (idx = j + 1; idx < arg.length; idx++) {
        if (arg.charCodeAt(idx) === 61) break;
      }
      name = arg.substring(j, idx);
      val = arg.substring(++idx) || (i + 1 === len || ("" + args[i + 1]).charCodeAt(0) === 45 || args[++i]);
      arr = j === 2 ? [name] : name;
      for (idx = 0; idx < arr.length; idx++) {
        name = arr[idx];
        if (strict && !~keys.indexOf(name)) return opts.unknown("-".repeat(j) + name);
        toVal(out, name, idx + 1 < arr.length || val, opts);
      }
    }
  }
  if (defaults) {
    for (k in opts.default) {
      if (out[k] === void 0) {
        out[k] = opts.default[k];
      }
    }
  }
  if (alibi) {
    for (k in out) {
      arr = opts.alias[k] || [];
      while (arr.length > 0) {
        out[arr.shift()] = out[k];
      }
    }
  }
  return out;
}
var removeBrackets = (v) => v.replace(/[<[].+/, "").trim();
var findAllBrackets = (v) => {
  const ANGLED_BRACKET_RE_GLOBAL = /<([^>]+)>/g;
  const SQUARE_BRACKET_RE_GLOBAL = /\[([^\]]+)\]/g;
  const res = [];
  const parse = (match) => {
    let variadic = false;
    let value = match[1];
    if (value.startsWith("...")) {
      value = value.slice(3);
      variadic = true;
    }
    return {
      required: match[0].startsWith("<"),
      value,
      variadic
    };
  };
  let angledMatch;
  while (angledMatch = ANGLED_BRACKET_RE_GLOBAL.exec(v)) {
    res.push(parse(angledMatch));
  }
  let squareMatch;
  while (squareMatch = SQUARE_BRACKET_RE_GLOBAL.exec(v)) {
    res.push(parse(squareMatch));
  }
  return res;
};
var getMriOptions = (options) => {
  const result = { alias: {}, boolean: [] };
  for (const [index, option] of options.entries()) {
    if (option.names.length > 1) {
      result.alias[option.names[0]] = option.names.slice(1);
    }
    if (option.isBoolean) {
      if (option.negated) {
        const hasStringTypeOption = options.some((o, i) => {
          return i !== index && o.names.some((name) => option.names.includes(name)) && typeof o.required === "boolean";
        });
        if (!hasStringTypeOption) {
          result.boolean.push(option.names[0]);
        }
      } else {
        result.boolean.push(option.names[0]);
      }
    }
  }
  return result;
};
var findLongest = (arr) => {
  return arr.sort((a, b) => {
    return a.length > b.length ? -1 : 1;
  })[0];
};
var padRight = (str, length) => {
  return str.length >= length ? str : `${str}${" ".repeat(length - str.length)}`;
};
var camelcase = (input) => {
  return input.replace(/([a-z])-([a-z])/g, (_, p1, p2) => {
    return p1 + p2.toUpperCase();
  });
};
var setDotProp = (obj, keys, val) => {
  let i = 0;
  let length = keys.length;
  let t = obj;
  let x;
  for (; i < length; ++i) {
    x = t[keys[i]];
    t = t[keys[i]] = i === length - 1 ? val : x != null ? x : !!~keys[i + 1].indexOf(".") || !(+keys[i + 1] > -1) ? {} : [];
  }
};
var setByType = (obj, transforms) => {
  for (const key of Object.keys(transforms)) {
    const transform = transforms[key];
    if (transform.shouldTransform) {
      obj[key] = Array.prototype.concat.call([], obj[key]);
      if (typeof transform.transformFunction === "function") {
        obj[key] = obj[key].map(transform.transformFunction);
      }
    }
  }
};
var getFileName = (input) => {
  const m = /([^\\\/]+)$/.exec(input);
  return m ? m[1] : "";
};
var camelcaseOptionName = (name) => {
  return name.split(".").map((v, i) => {
    return i === 0 ? camelcase(v) : v;
  }).join(".");
};
var CACError = class extends Error {
  constructor(message) {
    super(message);
    this.name = this.constructor.name;
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(this, this.constructor);
    } else {
      this.stack = new Error(message).stack;
    }
  }
};
var Option = class {
  constructor(rawName, description, config) {
    this.rawName = rawName;
    this.description = description;
    this.config = Object.assign({}, config);
    rawName = rawName.replace(/\.\*/g, "");
    this.negated = false;
    this.names = removeBrackets(rawName).split(",").map((v) => {
      let name = v.trim().replace(/^-{1,2}/, "");
      if (name.startsWith("no-")) {
        this.negated = true;
        name = name.replace(/^no-/, "");
      }
      return camelcaseOptionName(name);
    }).sort((a, b) => a.length > b.length ? 1 : -1);
    this.name = this.names[this.names.length - 1];
    if (this.negated && this.config.default == null) {
      this.config.default = true;
    }
    if (rawName.includes("<")) {
      this.required = true;
    } else if (rawName.includes("[")) {
      this.required = false;
    } else {
      this.isBoolean = true;
    }
  }
};
var processArgs = process.argv;
var platformInfo = `${process.platform}-${process.arch} node-${process.version}`;
var Command = class {
  constructor(rawName, description, config = {}, cli2) {
    this.rawName = rawName;
    this.description = description;
    this.config = config;
    this.cli = cli2;
    this.options = [];
    this.aliasNames = [];
    this.name = removeBrackets(rawName);
    this.args = findAllBrackets(rawName);
    this.examples = [];
  }
  usage(text2) {
    this.usageText = text2;
    return this;
  }
  allowUnknownOptions() {
    this.config.allowUnknownOptions = true;
    return this;
  }
  ignoreOptionDefaultValue() {
    this.config.ignoreOptionDefaultValue = true;
    return this;
  }
  version(version, customFlags = "-v, --version") {
    this.versionNumber = version;
    this.option(customFlags, "Display version number");
    return this;
  }
  example(example) {
    this.examples.push(example);
    return this;
  }
  option(rawName, description, config) {
    const option = new Option(rawName, description, config);
    this.options.push(option);
    return this;
  }
  alias(name) {
    this.aliasNames.push(name);
    return this;
  }
  action(callback) {
    this.commandAction = callback;
    return this;
  }
  isMatched(name) {
    return this.name === name || this.aliasNames.includes(name);
  }
  get isDefaultCommand() {
    return this.name === "" || this.aliasNames.includes("!");
  }
  get isGlobalCommand() {
    return this instanceof GlobalCommand;
  }
  hasOption(name) {
    name = name.split(".")[0];
    return this.options.find((option) => {
      return option.names.includes(name);
    });
  }
  outputHelp() {
    const { name, commands } = this.cli;
    const {
      versionNumber,
      options: globalOptions,
      helpCallback
    } = this.cli.globalCommand;
    let sections = [
      {
        body: `${name}${versionNumber ? `/${versionNumber}` : ""}`
      }
    ];
    sections.push({
      title: "Usage",
      body: `  $ ${name} ${this.usageText || this.rawName}`
    });
    const showCommands = (this.isGlobalCommand || this.isDefaultCommand) && commands.length > 0;
    if (showCommands) {
      const longestCommandName = findLongest(commands.map((command) => command.rawName));
      sections.push({
        title: "Commands",
        body: commands.map((command) => {
          return `  ${padRight(command.rawName, longestCommandName.length)}  ${command.description}`;
        }).join("\n")
      });
      sections.push({
        title: `For more info, run any command with the \`--help\` flag`,
        body: commands.map((command) => `  $ ${name}${command.name === "" ? "" : ` ${command.name}`} --help`).join("\n")
      });
    }
    let options = this.isGlobalCommand ? globalOptions : [...this.options, ...globalOptions || []];
    if (!this.isGlobalCommand && !this.isDefaultCommand) {
      options = options.filter((option) => option.name !== "version");
    }
    if (options.length > 0) {
      const longestOptionName = findLongest(options.map((option) => option.rawName));
      sections.push({
        title: "Options",
        body: options.map((option) => {
          return `  ${padRight(option.rawName, longestOptionName.length)}  ${option.description} ${option.config.default === void 0 ? "" : `(default: ${option.config.default})`}`;
        }).join("\n")
      });
    }
    if (this.examples.length > 0) {
      sections.push({
        title: "Examples",
        body: this.examples.map((example) => {
          if (typeof example === "function") {
            return example(name);
          }
          return example;
        }).join("\n")
      });
    }
    if (helpCallback) {
      sections = helpCallback(sections) || sections;
    }
    console.log(sections.map((section) => {
      return section.title ? `${section.title}:
${section.body}` : section.body;
    }).join("\n\n"));
  }
  outputVersion() {
    const { name } = this.cli;
    const { versionNumber } = this.cli.globalCommand;
    if (versionNumber) {
      console.log(`${name}/${versionNumber} ${platformInfo}`);
    }
  }
  checkRequiredArgs() {
    const minimalArgsCount = this.args.filter((arg) => arg.required).length;
    if (this.cli.args.length < minimalArgsCount) {
      throw new CACError(`missing required args for command \`${this.rawName}\``);
    }
  }
  checkUnknownOptions() {
    const { options, globalCommand } = this.cli;
    if (!this.config.allowUnknownOptions) {
      for (const name of Object.keys(options)) {
        if (name !== "--" && !this.hasOption(name) && !globalCommand.hasOption(name)) {
          throw new CACError(`Unknown option \`${name.length > 1 ? `--${name}` : `-${name}`}\``);
        }
      }
    }
  }
  checkOptionValue() {
    const { options: parsedOptions, globalCommand } = this.cli;
    const options = [...globalCommand.options, ...this.options];
    for (const option of options) {
      const value = parsedOptions[option.name.split(".")[0]];
      if (option.required) {
        const hasNegated = options.some((o) => o.negated && o.names.includes(option.name));
        if (value === true || value === false && !hasNegated) {
          throw new CACError(`option \`${option.rawName}\` value is missing`);
        }
      }
    }
  }
};
var GlobalCommand = class extends Command {
  constructor(cli2) {
    super("@@global@@", "", {}, cli2);
  }
};
var __assign = Object.assign;
var CAC = class extends EventEmitter {
  constructor(name = "") {
    super();
    this.name = name;
    this.commands = [];
    this.rawArgs = [];
    this.args = [];
    this.options = {};
    this.globalCommand = new GlobalCommand(this);
    this.globalCommand.usage("<command> [options]");
  }
  usage(text2) {
    this.globalCommand.usage(text2);
    return this;
  }
  command(rawName, description, config) {
    const command = new Command(rawName, description || "", config, this);
    command.globalCommand = this.globalCommand;
    this.commands.push(command);
    return command;
  }
  option(rawName, description, config) {
    this.globalCommand.option(rawName, description, config);
    return this;
  }
  help(callback) {
    this.globalCommand.option("-h, --help", "Display this message");
    this.globalCommand.helpCallback = callback;
    this.showHelpOnExit = true;
    return this;
  }
  version(version, customFlags = "-v, --version") {
    this.globalCommand.version(version, customFlags);
    this.showVersionOnExit = true;
    return this;
  }
  example(example) {
    this.globalCommand.example(example);
    return this;
  }
  outputHelp() {
    if (this.matchedCommand) {
      this.matchedCommand.outputHelp();
    } else {
      this.globalCommand.outputHelp();
    }
  }
  outputVersion() {
    this.globalCommand.outputVersion();
  }
  setParsedInfo({ args, options }, matchedCommand, matchedCommandName) {
    this.args = args;
    this.options = options;
    if (matchedCommand) {
      this.matchedCommand = matchedCommand;
    }
    if (matchedCommandName) {
      this.matchedCommandName = matchedCommandName;
    }
    return this;
  }
  unsetMatchedCommand() {
    this.matchedCommand = void 0;
    this.matchedCommandName = void 0;
  }
  parse(argv = processArgs, {
    run = true
  } = {}) {
    this.rawArgs = argv;
    if (!this.name) {
      this.name = argv[1] ? getFileName(argv[1]) : "cli";
    }
    let shouldParse = true;
    for (const command of this.commands) {
      const parsed = this.mri(argv.slice(2), command);
      const commandName = parsed.args[0];
      if (command.isMatched(commandName)) {
        shouldParse = false;
        const parsedInfo = __assign(__assign({}, parsed), {
          args: parsed.args.slice(1)
        });
        this.setParsedInfo(parsedInfo, command, commandName);
        this.emit(`command:${commandName}`, command);
      }
    }
    if (shouldParse) {
      for (const command of this.commands) {
        if (command.name === "") {
          shouldParse = false;
          const parsed = this.mri(argv.slice(2), command);
          this.setParsedInfo(parsed, command);
          this.emit(`command:!`, command);
        }
      }
    }
    if (shouldParse) {
      const parsed = this.mri(argv.slice(2));
      this.setParsedInfo(parsed);
    }
    if (this.options.help && this.showHelpOnExit) {
      this.outputHelp();
      run = false;
      this.unsetMatchedCommand();
    }
    if (this.options.version && this.showVersionOnExit && this.matchedCommandName == null) {
      this.outputVersion();
      run = false;
      this.unsetMatchedCommand();
    }
    const parsedArgv = { args: this.args, options: this.options };
    if (run) {
      this.runMatchedCommand();
    }
    if (!this.matchedCommand && this.args[0]) {
      this.emit("command:*");
    }
    return parsedArgv;
  }
  mri(argv, command) {
    const cliOptions = [
      ...this.globalCommand.options,
      ...command ? command.options : []
    ];
    const mriOptions = getMriOptions(cliOptions);
    let argsAfterDoubleDashes = [];
    const doubleDashesIndex = argv.indexOf("--");
    if (doubleDashesIndex > -1) {
      argsAfterDoubleDashes = argv.slice(doubleDashesIndex + 1);
      argv = argv.slice(0, doubleDashesIndex);
    }
    let parsed = mri2(argv, mriOptions);
    parsed = Object.keys(parsed).reduce((res, name) => {
      return __assign(__assign({}, res), {
        [camelcaseOptionName(name)]: parsed[name]
      });
    }, { _: [] });
    const args = parsed._;
    const options = {
      "--": argsAfterDoubleDashes
    };
    const ignoreDefault = command && command.config.ignoreOptionDefaultValue ? command.config.ignoreOptionDefaultValue : this.globalCommand.config.ignoreOptionDefaultValue;
    let transforms = /* @__PURE__ */ Object.create(null);
    for (const cliOption of cliOptions) {
      if (!ignoreDefault && cliOption.config.default !== void 0) {
        for (const name of cliOption.names) {
          options[name] = cliOption.config.default;
        }
      }
      if (Array.isArray(cliOption.config.type)) {
        if (transforms[cliOption.name] === void 0) {
          transforms[cliOption.name] = /* @__PURE__ */ Object.create(null);
          transforms[cliOption.name]["shouldTransform"] = true;
          transforms[cliOption.name]["transformFunction"] = cliOption.config.type[0];
        }
      }
    }
    for (const key of Object.keys(parsed)) {
      if (key !== "_") {
        const keys = key.split(".");
        setDotProp(options, keys, parsed[key]);
        setByType(options, transforms);
      }
    }
    return {
      args,
      options
    };
  }
  runMatchedCommand() {
    const { args, options, matchedCommand: command } = this;
    if (!command || !command.commandAction)
      return;
    command.checkUnknownOptions();
    command.checkOptionValue();
    command.checkRequiredArgs();
    const actionArgs = [];
    command.args.forEach((arg, index) => {
      if (arg.variadic) {
        actionArgs.push(args.slice(index));
      } else {
        actionArgs.push(args[index]);
      }
    });
    actionArgs.push(options);
    return command.commandAction.apply(this, actionArgs);
  }
};
var cac = (name = "") => new CAC(name);

// src/ingest.ts
import { spawnSync } from "node:child_process";
import { lstatSync as lstatSync6 } from "node:fs";
import os7 from "node:os";
import path13 from "node:path";

// src/agents/claude/archive.ts
import { createHash } from "node:crypto";
import { closeSync as closeSync2, constants, fstatSync, openSync as openSync2, readSync as readSync2 } from "node:fs";
import { basename, isAbsolute } from "node:path";

// src/shared/payload.ts
function object2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function text(value) {
  return typeof value === "string" && value.trim() ? value : void 0;
}

// src/agents/claude/registry.ts
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var registry = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");
function presence(pid) {
  try {
    process.kill(pid, 0);
    return object2(JSON.parse(readFileSync(join(registry, `${pid}.json`), "utf8")));
  } catch {
    return void 0;
  }
}
function userNames() {
  const names2 = /* @__PURE__ */ new Map();
  let files;
  try {
    files = readdirSync(registry);
  } catch {
    return names2;
  }
  for (const file of files) {
    if (!/^[1-9]\d*\.json$/.test(file)) continue;
    const pid = Number.parseInt(file, 10);
    const host = presence(pid);
    if (host?.kind !== "interactive" || host.pid !== pid || host.nameSource !== "user") continue;
    const name = text(host.name)?.trim();
    if (name && typeof host.sessionId === "string") names2.set(host.sessionId, name);
  }
  return names2;
}

// src/agents/claude/archive.ts
var BLOCK = 1024 * 1024;
var HISTORY_BUDGET = 16 * BLOCK;
function titleCursor(raw = null) {
  if (raw) {
    try {
      const value = JSON.parse(raw);
      if (Number.isSafeInteger(value?.offset) && value.offset >= 0) {
        return {
          offset: value.offset,
          ino: value.ino,
          mtime: value.mtime,
          head: text(value.head),
          custom: text(value.custom),
          ai: text(value.ai)
        };
      }
    } catch {
    }
  }
  return { offset: 0 };
}
function scanTitles(id, file, state, budget = Infinity) {
  if (!file || !isAbsolute(file) || basename(file) !== id + ".jsonl") return;
  let fd;
  try {
    fd = openSync2(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat4 = fstatSync(fd);
    if (!stat4.isFile()) return;
    if (state.head && state.ino === stat4.ino && state.offset === stat4.size && state.mtime === stat4.mtimeMs) {
      return { bytes: 0, complete: true };
    }
    const head = Buffer.allocUnsafe(Math.min(4096, stat4.size));
    if (readSync2(fd, head, 0, head.length, 0) !== head.length) return;
    const fingerprint2 = () => createHash("sha256").update(head.subarray(0, state.offset)).digest("hex");
    if (state.ino !== stat4.ino || stat4.size <= state.offset || state.head !== fingerprint2()) state.offset = 0;
    state.ino = stat4.ino;
    state.mtime = stat4.mtimeMs;
    const start = state.offset;
    const buffer = Buffer.allocUnsafe(Math.min(BLOCK, stat4.size - start + 1));
    while (state.offset < stat4.size && state.offset - start < budget) {
      const from = Math.max(0, state.offset - 1);
      const count3 = readSync2(fd, buffer, 0, Math.min(buffer.length, stat4.size - from), from);
      if (!count3) break;
      const bytes = buffer.subarray(0, count3);
      const last = bytes.lastIndexOf(10);
      if (from + last + 1 <= state.offset) {
        if (from + count3 === stat4.size) break;
        state.offset = from + count3;
        continue;
      }
      state.offset = from + last + 1;
      if (!bytes.includes('-title"')) continue;
      const lines = bytes.subarray(from ? bytes.indexOf(10) + 1 : 0, last).toString("utf8").split("\n");
      for (const line of lines) {
        if (!line.includes('-title"')) continue;
        try {
          const row = object2(JSON.parse(line));
          if (!row || row.sessionId !== id || row.isSidechain || row.agentId || row.agent_id) continue;
          if (row.type === "custom-title") state.custom = text(row.customTitle)?.trim() ?? state.custom;
          if (row.type === "ai-title") state.ai = text(row.aiTitle)?.trim() ?? state.ai;
        } catch {
        }
      }
    }
    state.head = fingerprint2();
    return { bytes: state.offset - start, complete: state.offset === stat4.size };
  } catch {
    return void 0;
  } finally {
    if (fd !== void 0) closeSync2(fd);
  }
}
function applyClaudeTitles(db, data) {
  const names2 = userNames();
  const prefix = data.agentName + ":title:";
  const archived = db.prepare(`
    SELECT session_id, transcript_path, meta.value AS cursor,
      CASE WHEN summary_source = 'auto' AND summary <> '(untitled session)' THEN summary END AS title
    FROM sessions LEFT JOIN meta ON meta.key = ? || session_id WHERE agent_name = ?
  `).all(prefix, data.agentName);
  if (!archived.some((row) => row.session_id === data.sessionId)) {
    archived.push({ session_id: data.sessionId, transcript_path: data.transcriptPath, cursor: null, title: null });
  }
  let remaining = HISTORY_BUDGET;
  const cursors = [];
  const changes = [];
  for (const row of archived) {
    const id = row.session_id;
    const current = id === data.sessionId;
    if (!current && remaining <= 0) continue;
    const state = titleCursor(row.cursor);
    const scan = scanTitles(
      id,
      current ? data.transcriptPath : row.transcript_path,
      state,
      current ? Infinity : remaining
    );
    if (!current) remaining -= scan?.bytes ?? 0;
    state.custom = names2.get(id) ?? state.custom;
    const serialized = JSON.stringify(state);
    if (serialized !== row.cursor && (scan || state.custom)) cursors.push([prefix + id, serialized]);
    if (!current && !scan?.complete && !names2.has(id)) continue;
    const title = state.custom ?? state.ai ?? (!scan?.complete ? row.title : void 0);
    if (!title) continue;
    if (current) {
      data.summary = title;
      data.summarySource = "auto";
    } else if (title !== row.title) changes.push([title, id]);
  }
  if (cursors.length || changes.length) {
    const save = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE session_id = ? AND agent_name = ?
    `);
    db.transaction(() => {
      for (const entry of cursors) save.run(...entry);
      for (const [name, id] of changes) update.run(name, id, data.agentName);
    })();
  }
}
function carryClaudeUsage(db, data, resume) {
  const previous = db.prepare(`
    SELECT tokens_input, tokens_output, tokens_cached FROM token_usage_events
    WHERE source = ? AND session_id = ? AND event_key = ?
  `);
  const carried = { ...resume };
  for (const event of data.usageDetails?.events ?? []) {
    if (!event.eventKey.startsWith("message:")) continue;
    const old = previous.get(data.agentName, data.sessionId, event.eventKey);
    if (!old) continue;
    carried.tokensInput -= old.tokens_input;
    carried.tokensOutput -= old.tokens_output;
    carried.tokensCached -= old.tokens_cached;
  }
  data.tokensInput += carried.tokensInput;
  data.tokensOutput += carried.tokensOutput;
  data.tokensCached += carried.tokensCached;
  return carried;
}

// src/agents/codex/skill.ts
function codexJqGuard(turns) {
  let turnCwd = turns === void 0 ? void 0 : null;
  let firstPrompt = !turns;
  return (value) => {
    const row = object2(value);
    const payload = object2(row?.payload);
    if (row?.type === "turn_context" && typeof payload?.cwd === "string") turnCwd = payload.cwd;
    if (row?.type === "session_meta") {
      return turnCwd !== void 0 && typeof payload?.cwd === "string" && payload.cwd !== turnCwd;
    }
    if (row?.type !== "response_item" || payload?.type !== "message" || payload.role !== "user") return false;
    const parts = Array.isArray(payload.content) ? payload.content.map((part) => object2(part)?.text).filter((text2) => typeof text2 === "string") : void 0;
    const content = parts ? parts.join("\n") : payload.content;
    if (typeof content !== "string" || !content) return false;
    const trimmed = content.trim();
    if (/<skill\b/.test(content)) {
      return !trimmed.startsWith("<skill>") || !trimmed.endsWith("</skill>") || /<skill\b/.test(trimmed.slice(7)) || !/<name>[^<]+<\/name>/.test(trimmed) || /<name>\s|\s<\/name>/.test(trimmed);
    }
    if (parts && (!trimmed || firstPrompt && (content !== trimmed || parts.includes("")))) return true;
    firstPrompt = false;
    return false;
  };
}
function collectCodexReadSkills(value, skills) {
  const row = object2(value);
  const payload = object2(row?.payload);
  if (row?.type !== "event_msg" || payload?.type !== "item_completed") return;
  const item = object2(payload.item);
  if (item?.type !== "CommandExecution" || item.status !== "completed" || item.exit_code !== 0 || !Array.isArray(item.parsed_cmd)) return;
  for (const command of item.parsed_cmd) {
    const read = object2(command);
    if (read?.type !== "read" || typeof read.path !== "string") continue;
    const match = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/.exec(read.path);
    if (match) skills.add(match[1]);
  }
}

// src/agents/codex/threads.ts
import { readdirSync as readdirSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
async function readCodexThreads(read) {
  try {
    const codexHome = process.env.CODEX_HOME || join2(process.env.HOME || homedir2(), ".codex");
    const versions = readdirSync2(codexHome).map((name) => /^state_(\d+)\.sqlite$/.exec(name)).filter((match) => match !== null).sort((a, b) => Number(a[1]) - Number(b[1]));
    const latest = versions.at(-1);
    if (!latest) return;
    const { DatabaseSync } = await import("node:sqlite");
    const state = new DatabaseSync(join2(codexHome, latest[0]), { readOnly: true });
    try {
      state.exec("BEGIN");
      const names2 = state.prepare("SELECT name FROM threads WHERE id = ?");
      return read((id) => text(names2.get(id)?.name)?.trim(), state);
    } finally {
      state.close();
    }
  } catch {
    return void 0;
  }
}
async function applyCodexNames(db, data) {
  const archived = db.prepare(`
    SELECT session_id, CASE WHEN summary_source = 'auto' THEN summary END AS name
    FROM sessions WHERE agent_name = 'codex' AND session_id <> ?
  `).all(data.sessionId);
  const result = await readCodexThreads((nameFor) => {
    const changes = [];
    for (const row of archived) {
      const next = nameFor(row.session_id);
      if (next && next !== row.name) changes.push([next, row.session_id]);
    }
    return { name: nameFor(data.sessionId), changes };
  });
  if (result?.changes.length) {
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE agent_name = 'codex' AND session_id = ?
    `);
    db.transaction(() => {
      for (const change of result.changes) update.run(...change);
    })();
  }
  let name = result?.name;
  if (!name) {
    const previous = db.prepare(`
      SELECT summary FROM sessions
      WHERE session_id = ? AND agent_name = 'codex' AND summary_source = 'auto'
    `).get(data.sessionId);
    const saved = text(object2(previous)?.summary)?.trim();
    if (saved !== "(untitled session)") name = saved;
  }
  if (name) {
    data.summary = name;
    data.summarySource = "auto";
  }
}

// src/shared/collectors/skill.ts
import path3 from "node:path";
function skillFromReadPaths(input, output, cwd) {
  if (typeof input !== "string" || !input.trim() || typeof output !== "string" || !path3.isAbsolute(output)) return void 0;
  if (!path3.isAbsolute(input) && (!cwd || !path3.isAbsolute(cwd))) return void 0;
  const requested = path3.resolve(cwd ?? "/", input);
  if (requested !== path3.normalize(output) || path3.basename(requested) !== "SKILL.md") return void 0;
  const skill = path3.basename(path3.dirname(requested));
  return skill || void 0;
}

// src/agents/cursor/skill.ts
function cursorReadSkill(name, input, output, succeeded, cwd) {
  if (!succeeded || name !== "Read") return void 0;
  let result = output;
  if (typeof result === "string") {
    try {
      result = JSON.parse(result);
    } catch {
      return void 0;
    }
  }
  const read = object2(result);
  if (!read || read.is_error === true || read.isError === true) return void 0;
  if (typeof read.content_length !== "number" || !Number.isInteger(read.content_length) || read.content_length < 0) return void 0;
  const requested = object2(input);
  return skillFromReadPaths(requested?.file_path ?? requested?.path, read.file_path, cwd);
}

// src/agents/cursor/hooks.ts
import path4 from "node:path";

// src/shared/collectors/identity.ts
import { createHash as createHash2 } from "node:crypto";
function hasText(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function sessionKey(agent, nativeSessionId) {
  if (!nativeSessionId.trim()) throw new Error("empty session id");
  return `${agent}:${nativeSessionId}`;
}
function eventKey(event) {
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(
      Object.entries(value).filter(([, v]) => v !== void 0).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])
    );
    return value;
  };
  return createHash2("sha256").update(JSON.stringify(canonical(event))).digest("hex");
}
function createEvent(semantic, observedAt, identity) {
  return { ...semantic, eventId: eventKey(identity ? { ...semantic, ...identity } : semantic), observedAt };
}
function withoutIdentity(source) {
  const { eventId: _eventId, observedAt: _observedAt, ...semantic } = source;
  return semantic;
}
function detectHost(input, env) {
  const payload = object2(input) ?? {};
  if (hasText(env.ZCODE_SESSION_ID) && hasText(payload.sessionId) && hasText(payload.hookEventName)) {
    return env.ZCODE_SESSION_ID === payload.sessionId && payload.session_id === payload.sessionId && payload.hook_event_name === payload.hookEventName && !hasText(payload.conversation_id) && payload.client_type !== "kimi_code_cli" ? "zcode" : null;
  }
  const nativeGrok = hasText(payload.sessionId) && hasText(payload.hookEventName);
  const nativeCursor = hasText(payload.conversation_id) && (hasText(payload.hook_event_name) || hasText(payload.cursor_version));
  const nativeKimi = payload.client_type === "kimi_code_cli" && hasText(payload.session_id) && hasText(payload.hook_event_name);
  const candidates = [];
  if (nativeGrok) candidates.push("grok");
  if (nativeCursor) candidates.push("cursor");
  if (nativeKimi) candidates.push("kimi");
  if (candidates.length > 1) {
    console.warn(`[timeline] conflicting native host evidence: ${candidates.join(",")}`);
    return null;
  }
  if (candidates.length === 1) return candidates[0];
  if (hasText(env.GROK_SESSION_ID) || hasText(env.GROK_HOOK_EVENT)) return "grok";
  if (hasText(payload.conversation_id) && hasText(env.CURSOR_VERSION)) return "cursor";
  return null;
}

// src/agents/cursor/hooks.ts
function strings(value) {
  return Array.isArray(value) ? value.filter((item) => text(item) !== void 0) : [];
}
function project(payload) {
  const cwd = text(payload.cwd);
  const roots = strings(payload.workspace_roots);
  if (!cwd) return roots[0];
  const containing = roots.filter((root) => {
    const relative = path4.relative(root, cwd);
    return relative === "" || !relative.startsWith("..") && !path4.isAbsolute(relative);
  });
  if (containing.length === 1) return containing[0];
  return cwd;
}
function parseCursorHook(input, observedAt) {
  const payload = object2(input);
  if (!payload || !Number.isFinite(observedAt)) return [];
  const nativeSessionId = text(payload.conversation_id);
  const hook = text(payload.hook_event_name);
  if (!nativeSessionId || !hook) return [];
  const generationId = text(payload.generation_id);
  const reliableTurnId = generationId && generationId !== nativeSessionId ? generationId : void 0;
  const transcriptPath = text(payload.transcript_path);
  const rootSession = (hook === "sessionStart" || hook === "sessionEnd") && payload.is_background_agent === false ? true : void 0;
  const base = {
    version: 1,
    agent: "cursor",
    nativeSessionId,
    turnId: reliableTurnId,
    project: project(payload),
    model: text(payload.model_id) ?? text(payload.model),
    transcriptPath,
    rootSession
  };
  const identity = {
    cursorHook: hook,
    nativeStatus: text(payload.final_status) ?? text(payload.reason),
    nativeDuration: typeof payload.duration_ms === "number" ? payload.duration_ms : void 0
  };
  if (hook === "beforeSubmitPrompt") {
    const prompt = text(payload.prompt);
    if (!prompt || !reliableTurnId) return [];
    return [createEvent(
      { ...base, prompt: prompt.slice(0, 140) },
      observedAt,
      { ...identity, fullPrompt: prompt }
    )];
  }
  if (hook === "postToolUse" || hook === "postToolUseFailure") {
    const id = text(payload.tool_use_id);
    const name = text(payload.tool_name);
    if (!id || !name) return [];
    const skill = cursorReadSkill(
      name,
      payload.tool_input,
      payload.tool_output,
      hook === "postToolUse" && payload.is_error !== true && payload.isError !== true && !payload.error_message && !payload.failure_type,
      text(payload.cwd) ?? project(payload)
    );
    const unresolvedParent = reliableTurnId === void 0 && rootSession !== true ? true : void 0;
    return [createEvent({
      ...base,
      confirmsTurn: true,
      tool: { id, name, ...skill ? { skill } : {} },
      unresolvedParent,
      needsHydration: unresolvedParent && transcriptPath ? true : void 0
    }, observedAt, { ...identity, cursorHook: "tool" })];
  }
  if (hook === "afterAgentResponse") {
    return [createEvent({ ...base, confirmsTurn: true }, observedAt, identity)];
  }
  if (hook === "stop") {
    return [createEvent({ ...base, confirmsTurn: true, needsHydration: true }, observedAt, identity)];
  }
  if (hook === "sessionStart") {
    return [createEvent(base, observedAt, identity)];
  }
  if (hook === "sessionEnd") {
    return [createEvent({ ...base, needsHydration: true }, observedAt, identity)];
  }
  return [];
}

// src/agents/cursor/titles.ts
import { lstatSync, readdirSync as readdirSync3, readFileSync as readFileSync2 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { join as join3 } from "node:path";
function directories(root) {
  try {
    return readdirSync3(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}
var cursorTitles = (sessions) => {
  const root = join3(homedir3(), ".cursor", "chats");
  const paths = /* @__PURE__ */ new Map();
  for (const bucket of directories(root)) {
    const path14 = join3(root, bucket.name);
    for (const { name: id } of directories(path14)) {
      if (!sessions.has(id)) continue;
      paths.set(id, paths.has(id) ? "" : join3(path14, id, "meta.json"));
    }
  }
  const titles = /* @__PURE__ */ new Map();
  for (const [id, file] of paths) {
    if (!file) continue;
    try {
      if (!lstatSync(file).isFile()) continue;
      const meta = object2(JSON.parse(readFileSync2(file, "utf8")));
      const title = text(meta?.title)?.trim();
      if (title && !meta?.isSubagent && meta?.hasConversation !== false) titles.set(id, title);
    } catch {
      continue;
    }
  }
  return titles;
};

// src/agents/cursor/transcript.ts
import { createHash as createHash3 } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => {
    const value = object2(block);
    return value?.type === "text" && typeof value.text === "string" ? [value.text] : [];
  }).join("\n");
}
function nativeUserQuery(value) {
  const match = value.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  const query = match?.[1]?.trim();
  return query ? query : void 0;
}
function attachedSkillNames(content) {
  const block = /^<manually_attached_skills>\r?\n([\s\S]*?)\r?\n<\/manually_attached_skills>/.exec(content);
  if (!block) return [];
  return [...block[1].matchAll(/^Skill Name: ([^\r\n]+)\r?\nPath: [^\r\n]+\/SKILL\.md\r?$/gm)].map((match) => match[1].trim()).filter(Boolean);
}
async function readTranscript(transcriptPath) {
  let info;
  try {
    info = await stat(transcriptPath);
    if (!info.isFile()) return null;
  } catch {
    return null;
  }
  let raw;
  try {
    raw = await readFile(transcriptPath, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n");
  const hasTrailingNewline = raw.endsWith("\n");
  if (hasTrailingNewline) lines.pop();
  let complete = true;
  let warned = false;
  const parsed = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const value = object2(JSON.parse(line));
      if (value) parsed.push(value);
    } catch {
      if (index === lines.length - 1 && !hasTrailingNewline) {
        complete = false;
      } else if (!warned) {
        console.warn("[timeline] Cursor transcript contains an invalid JSONL line");
        warned = true;
      }
    }
  }
  const occurrences = /* @__PURE__ */ new Map();
  const turns = [];
  const pendingTools = /* @__PURE__ */ new Map();
  let current;
  for (const row of parsed) {
    const role = typeof row.role === "string" ? row.role : void 0;
    const message = object2(row.message);
    const content = contentText(message?.content);
    const blocks = Array.isArray(message?.content) ? message.content : [];
    for (const block of blocks) {
      const result = object2(block);
      if (result?.type !== "tool_result" || typeof result.tool_use_id !== "string") continue;
      const pending = pendingTools.get(result.tool_use_id);
      if (!pending) continue;
      const skill = cursorReadSkill(
        pending.tool.name,
        pending.input,
        result.content,
        result.is_error !== true && result.isError !== true
      );
      if (skill) pending.tool.skill = skill;
      pendingTools.delete(result.tool_use_id);
    }
    if (role === "user" && blocks.some((block) => object2(block)?.type === "tool_result")) continue;
    if (role === "user") {
      const prompt = nativeUserQuery(content);
      if (!prompt) {
        current = void 0;
        continue;
      }
      const ordinal = occurrences.get(prompt) ?? 0;
      occurrences.set(prompt, ordinal + 1);
      current = { prompt, ordinal, hasAssistantActivity: false, skills: attachedSkillNames(content), tools: [] };
      turns.push(current);
    } else if (role === "assistant" && current) {
      const hasTool = blocks.some((block) => object2(block)?.type === "tool_use");
      if (content.trim() || hasTool) current.hasAssistantActivity = true;
      for (const block of blocks) {
        const tool = object2(block);
        if (tool?.type === "tool_use" && typeof tool.id === "string" && tool.id.trim() && typeof tool.name === "string" && tool.name.trim()) {
          const collected = { id: tool.id, name: tool.name };
          current.tools.push(collected);
          pendingTools.set(tool.id, { tool: collected, input: tool.input });
        }
      }
    }
  }
  return { turns, complete, fileSize: info.size };
}
function turnId(prompt, ordinal) {
  const hash = createHash3("sha256").update(prompt).digest("hex");
  return `transcript:${hash}:${ordinal}`;
}
async function hydrateCursor(events) {
  const cursorEvents = events.filter((item) => item.agent === "cursor");
  if (cursorEvents.length === 0) return [];
  if (new Set(cursorEvents.map((item) => item.nativeSessionId)).size > 1) {
    throw new Error("mixed Cursor hydration sessions");
  }
  const output = [];
  const rootProven = cursorEvents.some((item) => item.rootSession === true);
  const reliableHookTurns = cursorEvents.some((item) => item.turnId?.startsWith("transcript:") === false);
  const requests = cursorEvents.filter((item) => item.needsHydration === true);
  const paths = [...new Set(requests.map((item) => item.transcriptPath).filter(
    (value) => typeof value === "string" && value.length > 0
  ))];
  const loaded = /* @__PURE__ */ new Map();
  for (const transcriptPath of paths) {
    const transcript2 = await readTranscript(transcriptPath);
    if (transcript2) loaded.set(transcriptPath, transcript2);
  }
  const unresolvedContext = cursorEvents.some((item) => item.unresolvedParent) && !rootProven;
  const observedAt = Math.min(...cursorEvents.map((item) => item.observedAt));
  const exemplar = cursorEvents[0];
  const hookToolIds = new Set(cursorEvents.flatMap((item) => item.tool ? [item.tool.id] : []));
  const transcript = loaded.values().next().value;
  if (!reliableHookTurns) {
    for (const turn of transcript?.turns ?? []) {
      if (!turn.hasAssistantActivity) continue;
      const id = turnId(turn.prompt, turn.ordinal);
      const base = {
        version: 1,
        agent: "cursor",
        nativeSessionId: exemplar.nativeSessionId,
        turnId: id,
        project: exemplar.project,
        model: exemplar.model,
        transcriptPath: exemplar.transcriptPath,
        unresolvedParent: unresolvedContext ? true : void 0
      };
      output.push(createEvent({ ...base, prompt: turn.prompt.slice(0, 140) }, observedAt));
      output.push(createEvent({ ...base, confirmsTurn: true }, observedAt));
      for (const tool of turn.tools) {
        if (!hookToolIds.has(tool.id)) output.push(createEvent({ ...base, tool }, observedAt));
      }
    }
  }
  if (transcript) {
    const skills = [...new Set(transcript.turns.filter((turn) => turn.hasAssistantActivity).flatMap((turn) => turn.skills))];
    output.push(createEvent({
      version: 1,
      agent: "cursor",
      nativeSessionId: exemplar.nativeSessionId,
      project: exemplar.project,
      model: exemplar.model,
      transcriptPath: exemplar.transcriptPath,
      fileSize: transcript.fileSize,
      ...skills.length ? { skills } : {},
      usage: { input: 0, output: 0, cached: 0, status: "unavailable" },
      unresolvedParent: unresolvedContext ? true : void 0
    }, observedAt));
  }
  for (const request of requests) {
    const transcript2 = request.transcriptPath ? loaded.get(request.transcriptPath) : void 0;
    if (request.transcriptPath && !transcript2?.complete) continue;
    if (request.unresolvedParent && !rootProven) continue;
    output.push(createEvent({
      ...withoutIdentity(request),
      unresolvedParent: false,
      rootSession: request.rootSession ?? (rootProven ? true : void 0),
      needsHydration: false,
      resolvesEventId: request.eventId
    }, request.observedAt));
  }
  for (const request of cursorEvents.filter((item) => item.unresolvedParent && !item.needsHydration)) {
    if (!rootProven) continue;
    output.push(createEvent({
      ...withoutIdentity(request),
      unresolvedParent: false,
      rootSession: true,
      resolvesEventId: request.eventId
    }, request.observedAt));
  }
  return output;
}

// src/agents/grok/skill.ts
function grokReadSkill(name, input, output, succeeded, cwd) {
  if (!succeeded || name !== "read_file") return void 0;
  const result = object2(output);
  const content = object2(result?.FileContent);
  if (result?.type !== "ReadFile" || "FileNotFound" in result || result.is_error === true || result.isError === true || typeof content?.content !== "string") return void 0;
  return skillFromReadPaths(object2(input)?.target_file, content.absolute_path, cwd);
}
function grokAttachedSkills(history) {
  const skills = /* @__PURE__ */ new Set();
  for (const line of history.split("\n")) {
    if (!line.includes("<skills_referenced>")) continue;
    let row;
    try {
      row = object2(JSON.parse(line));
    } catch {
      continue;
    }
    if (row?.type !== "user" || !Array.isArray(row.content)) continue;
    for (const block of row.content) {
      const value = object2(block);
      if (value?.type !== "text" || typeof value.text !== "string") continue;
      const references = /^<user_query>\r?\n[\s\S]*?\r?\n<\/user_query>\r?\n<skill_information>\r?\n<skills_referenced>\r?\n([\s\S]*?)\r?\n<\/skills_referenced>/.exec(value.text);
      if (!references) continue;
      for (const match of references[1].matchAll(/^<skill name="([^"\r\n]+)" path="[^"\r\n]+\/SKILL\.md"\s*\/>$/gm)) {
        skills.add(match[1]);
      }
    }
  }
  return [...skills];
}

// src/agents/grok/hooks.ts
var compatibilityEvents = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  PostToolUse: "post_tool_use",
  PostToolUseFailure: "post_tool_use_failure",
  Stop: "stop",
  StopFailure: "stop_failure",
  StopCancelled: "stop_cancelled",
  SessionEnd: "session_end",
  SubagentStart: "subagent_start",
  SubagentStop: "subagent_stop"
};
var lifecycle = /* @__PURE__ */ new Set(["stop", "stop_failure", "stop_cancelled", "session_end"]);
var confirms = /* @__PURE__ */ new Set([
  "post_tool_use",
  "post_tool_use_failure",
  "stop",
  "stop_failure",
  "stop_cancelled"
]);
function sourceTime(value) {
  if (typeof value !== "string") return void 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : void 0;
}
function parseGrokHook(input, observedAt) {
  const payload = object2(input);
  if (!payload || !Number.isFinite(observedAt)) return [];
  const nativeSessionId = text(payload.sessionId);
  const nativeHook = text(payload.hookEventName);
  const hook = nativeHook ?? compatibilityEvents[text(payload.hook_event_name) ?? ""];
  if (!nativeSessionId || !hook) return [];
  const promptId = text(payload.promptId);
  const subagentType = text(payload.subagentType);
  const isSubagentStart = hook === "subagent_start";
  const child = subagentType !== void 0 && !isSubagentStart;
  const base = {
    version: 1,
    agent: "grok",
    nativeSessionId,
    turnId: promptId,
    sourceAt: sourceTime(payload.timestamp),
    project: text(payload.workspaceRoot) ?? text(payload.cwd),
    transcriptPath: text(payload.transcriptPath),
    rootSession: isSubagentStart || !child && (hook === "session_start" || hook === "session_end") ? true : void 0,
    unresolvedParent: child ? true : void 0
  };
  const identity = {
    grokHook: hook,
    nativeReason: text(payload.reason) ?? text(payload.phase),
    subagentId: text(payload.subagentId),
    subagentType
  };
  if (hook === "user_prompt_submit") {
    const prompt = text(payload.prompt);
    if (!prompt || !promptId || child) return [];
    return [createEvent(
      { ...base, prompt: prompt.slice(0, 140) },
      observedAt,
      { ...identity, fullPrompt: prompt }
    )];
  }
  if (hook === "post_tool_use" || hook === "post_tool_use_failure") {
    const id = text(payload.toolUseId);
    const name = text(payload.toolName);
    if (!id || !name) return [];
    const skill = grokReadSkill(
      name,
      payload.toolInput,
      payload.toolResult,
      hook === "post_tool_use" && payload.is_error !== true && payload.isError !== true && payload.toolInputTruncated !== true && payload.toolResultTruncated !== true,
      text(payload.cwd) ?? text(payload.workspaceRoot)
    );
    return [createEvent({
      ...base,
      confirmsTurn: true,
      tool: { id, name, ...skill ? { skill } : {} },
      needsHydration: child ? true : void 0
    }, observedAt, { ...identity, grokHook: "tool" })];
  }
  if (hook === "subagent_start") {
    const subagentId = text(payload.subagentId);
    if (!subagentId) return [];
    return [createEvent(base, observedAt, identity)];
  }
  if (hook === "subagent_stop") {
    return [createEvent({
      ...base,
      confirmsTurn: promptId ? true : void 0,
      needsHydration: true
    }, observedAt, identity)];
  }
  if (hook === "session_start") return [createEvent(base, observedAt, identity)];
  if (lifecycle.has(hook)) {
    return [createEvent({
      ...base,
      confirmsTurn: confirms.has(hook) && promptId ? true : void 0,
      needsHydration: true
    }, observedAt, identity)];
  }
  return [];
}

// src/agents/grok/session.ts
import { lstatSync as lstatSync2, readdirSync as readdirSync4, readFileSync as readFileSync3, realpathSync } from "node:fs";
import { readdir, readFile as readFile2, stat as stat2 } from "node:fs/promises";
import os3 from "node:os";
import path5 from "node:path";
function nonnegativeInteger(value) {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}
function timestamp(value) {
  if (typeof value !== "string") return void 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : void 0;
}
function parseGrokUsage(input, nativeSessionId) {
  const payload = object2(input);
  const session = object2(payload?.session);
  if (text(payload?.sessionId) !== nativeSessionId || !session) return null;
  const inputTokens = session.inputTokens;
  const outputTokens = session.outputTokens;
  const cachedReadTokens = session.cachedReadTokens;
  const incomplete = session.usageIsIncomplete;
  if (!nonnegativeInteger(inputTokens) || !nonnegativeInteger(outputTokens) || !nonnegativeInteger(cachedReadTokens) || incomplete !== void 0 && incomplete !== true && incomplete !== false || cachedReadTokens > inputTokens) return null;
  return {
    input: inputTokens - cachedReadTokens,
    output: outputTokens,
    cached: cachedReadTokens,
    status: incomplete === true ? "partial" : "complete"
  };
}
async function stableRead(filePath) {
  try {
    const before = await stat2(filePath);
    if (!before.isFile()) return null;
    const raw = await readFile2(filePath, "utf8");
    const after = await stat2(filePath);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return null;
    return { path: filePath, raw, size: after.size, mtimeMs: after.mtimeMs };
  } catch {
    return null;
  }
}
function parseSummaryPayload(raw, expectedId) {
  let payload;
  try {
    payload = object2(JSON.parse(raw));
  } catch {
    return null;
  }
  const info = object2(payload?.info);
  if (text(info?.id) !== expectedId) return null;
  if (payload?.chat_format_version !== 1) {
    console.warn("[timeline] unsupported Grok chat format");
    return null;
  }
  return payload;
}
function parseSummary(file, expectedId) {
  const payload = parseSummaryPayload(file.raw, expectedId);
  if (!payload) return null;
  return {
    id: expectedId,
    project: text(object2(payload.info)?.cwd),
    title: text(payload?.generated_title) ?? text(payload?.session_summary),
    model: text(payload?.current_model_id),
    updatedAt: timestamp(payload?.updated_at),
    kind: text(payload?.session_kind) ?? "",
    directory: path5.dirname(file.path),
    fileSize: file.size,
    mtimeMs: file.mtimeMs,
    parentId: text(payload?.parent_session_id)
  };
}
function grokTitles(sessions) {
  const titles = /* @__PURE__ */ new Map();
  const home = process.env.GROK_HOME ?? path5.join(os3.homedir(), ".grok");
  let root;
  try {
    root = path5.join(realpathSync(home), "sessions");
    if (!lstatSync2(root).isDirectory()) return titles;
  } catch {
    return titles;
  }
  const directories2 = /* @__PURE__ */ new Map();
  for (const [id, transcript] of sessions) {
    if (path5.isAbsolute(transcript)) directories2.set(id, path5.dirname(transcript));
  }
  if (directories2.size !== sessions.size) {
    const register = (name, directory) => {
      if (sessions.get(name) !== "grok://" + name) return;
      directories2.set(name, directories2.has(name) ? "" : directory);
    };
    let projects;
    try {
      projects = readdirSync4(root, { withFileTypes: true });
    } catch {
      projects = [];
    }
    for (const project2 of projects) {
      if (!project2.isDirectory()) continue;
      const directory = path5.join(root, project2.name);
      register(project2.name, directory);
      try {
        for (const name of readdirSync4(directory)) register(name, path5.join(directory, name));
      } catch {
        continue;
      }
    }
  }
  for (const [id, directory] of directories2) {
    if (!directory || path5.basename(directory) !== id) continue;
    try {
      const actual = realpathSync(directory);
      if (!actual.startsWith(root + path5.sep) || path5.basename(actual) !== id) continue;
      const file = path5.join(actual, "summary.json");
      if (!lstatSync2(file).isFile()) continue;
      const summary = parseSummaryPayload(readFileSync3(file, "utf8"), id);
      const title = text(summary?.generated_title)?.trim();
      if (title && !text(summary?.session_kind)?.startsWith("subagent")) titles.set(id, title);
    } catch {
      continue;
    }
  }
  return titles;
}
async function directoriesNamed(root, expectedId) {
  const found = [];
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project2 of projects) {
    if (!project2.isDirectory()) continue;
    const projectPath = path5.join(root, project2.name);
    if (project2.name === expectedId) found.push(projectPath);
    let sessions;
    try {
      sessions = await readdir(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (session.isDirectory() && session.name === expectedId) {
        found.push(path5.join(projectPath, session.name));
      }
    }
  }
  return [...new Set(found)];
}
async function locateSummary(events, grokHome, expectedId) {
  const candidates = [];
  for (const transcriptPath of events.map((item) => item.transcriptPath)) {
    if (transcriptPath) candidates.push(path5.dirname(transcriptPath));
  }
  candidates.push(...await directoriesNamed(path5.join(grokHome, "sessions"), expectedId));
  for (const directory of [...new Set(candidates)]) {
    const file = await stableRead(path5.join(directory, "summary.json"));
    if (!file) continue;
    const summary = parseSummary(file, expectedId);
    if (summary) return summary;
  }
  return null;
}
async function readUsage(summary) {
  const file = await stableRead(path5.join(summary.directory, "usage.json"));
  if (!file) return null;
  let payload;
  try {
    payload = JSON.parse(file.raw);
  } catch {
    return null;
  }
  const usage = parseGrokUsage(payload, summary.id);
  if (!usage) return null;
  const summaryAfter = await stat2(path5.join(summary.directory, "summary.json")).catch(() => null);
  if (!summaryAfter || summaryAfter.size !== summary.fileSize || summaryAfter.mtimeMs !== summary.mtimeMs) return null;
  return {
    usage,
    sourceAt: timestamp(object2(payload)?.updatedAt),
    fileSize: file.size
  };
}
function isSubagentKind(kind) {
  return kind === "subagent" || kind === "subagent_fork";
}
async function findParent(child, grokHome) {
  if (child.kind !== "" && !isSubagentKind(child.kind)) return null;
  const sessionsRoot = path5.join(grokHome, "sessions");
  if (child.parentId) {
    for (const directory of await directoriesNamed(sessionsRoot, child.parentId)) {
      const summaryFile = await stableRead(path5.join(directory, "summary.json"));
      if (!summaryFile) continue;
      const parent = parseSummary(summaryFile, child.parentId);
      if (parent) return parent;
    }
  }
  let projects;
  try {
    projects = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const project2 of projects) {
    if (!project2.isDirectory()) continue;
    const projectPath = path5.join(sessionsRoot, project2.name);
    let parents;
    try {
      parents = await readdir(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const parent of parents) {
      if (!parent.isDirectory()) continue;
      const parentDirectory = path5.join(projectPath, parent.name);
      const metaFile = await stableRead(path5.join(
        parentDirectory,
        "subagents",
        child.id,
        "meta.json"
      ));
      if (!metaFile) continue;
      let meta;
      try {
        meta = object2(JSON.parse(metaFile.raw));
      } catch {
        continue;
      }
      const parentId = text(meta?.parent_session_id);
      if (!parentId || text(meta?.child_session_id) !== child.id || text(meta?.subagent_id) !== child.id) continue;
      const summaryFile = await stableRead(path5.join(parentDirectory, "summary.json"));
      if (!summaryFile) continue;
      const parentSummary = parseSummary(summaryFile, parentId);
      if (parentSummary && parentSummary.directory === parentDirectory) return parentSummary;
    }
  }
  return null;
}
function metadataEvent(summary, usage, exemplar) {
  return createEvent({
    version: 1,
    agent: "grok",
    nativeSessionId: summary.id,
    rootSession: true,
    project: summary.project,
    title: summary.title,
    model: summary.model,
    transcriptPath: path5.join(summary.directory, "chat_history.jsonl"),
    fileSize: summary.fileSize + (usage?.fileSize ?? 0),
    sourceAt: usage?.sourceAt ?? summary.updatedAt,
    usage: usage?.usage
  }, exemplar.observedAt);
}
function uniqueRequests(events) {
  const requests = /* @__PURE__ */ new Map();
  for (const item of events) {
    if (item.needsHydration === true && !item.resolvesEventId) requests.set(item.eventId, item);
  }
  return [...requests.values()];
}
async function hydrateGrok(events, grokHome = process.env.GROK_HOME ?? path5.join(os3.homedir(), ".grok")) {
  const grokEvents = events.filter((item) => item.agent === "grok");
  if (grokEvents.length === 0) return [];
  if (new Set(grokEvents.map((item) => item.nativeSessionId)).size > 1) {
    throw new Error("mixed Grok hydration sessions");
  }
  const exemplar = grokEvents[0];
  const requests = uniqueRequests(grokEvents);
  if (requests.length === 0) return [];
  const summary = await locateSummary(grokEvents, grokHome, exemplar.nativeSessionId);
  if (!summary) return [];
  if (requests.some((item) => item.unresolvedParent)) {
    const parent = await findParent(summary, grokHome);
    if (!parent) return [];
    return requests.map((request) => createEvent({
      ...withoutIdentity(request),
      nativeSessionId: parent.id,
      sourceSessionId: request.nativeSessionId,
      project: parent.project,
      model: parent.model,
      title: parent.title,
      rootSession: void 0,
      unresolvedParent: false,
      needsHydration: false,
      resolvesEventId: request.eventId,
      usage: void 0,
      prompt: void 0
    }, request.observedAt));
  }
  const usage = await readUsage(summary);
  const output = [metadataEvent(summary, usage, exemplar)];
  if (grokEvents.some((item) => item.prompt?.trimStart().startsWith("/"))) {
    const history = await stableRead(path5.join(summary.directory, "chat_history.jsonl"));
    const skills = grokAttachedSkills(history?.raw ?? "");
    if (skills.length) output.push(createEvent({
      version: 1,
      agent: "grok",
      nativeSessionId: summary.id,
      skills
    }, exemplar.observedAt));
  }
  if (!usage || usage.usage.status === "partial") return output;
  for (const request of requests) {
    if (request.turnId && request.sourceAt !== void 0 && usage.sourceAt !== void 0 && usage.sourceAt < request.sourceAt) continue;
    output.push(createEvent({
      ...withoutIdentity(request),
      project: summary.project,
      model: summary.model,
      title: summary.title,
      transcriptPath: path5.join(summary.directory, "chat_history.jsonl"),
      rootSession: true,
      unresolvedParent: false,
      needsHydration: false,
      resolvesEventId: request.eventId
    }, request.observedAt));
  }
  return output;
}

// src/agents/zcode/hooks.ts
import { readFile as readFile3 } from "node:fs/promises";
async function transcriptPrompt(file) {
  if (!file) return void 0;
  try {
    const raw = await readFile3(file, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const message = object2(object2(JSON.parse(line))?.message);
      if (message?.role !== "user" || !Array.isArray(message.content)) continue;
      const prompt = message.content.map((block) => {
        const data = object2(block);
        return data?.type === "text" ? text(data.text) ?? "" : "";
      }).join("\n");
      if (prompt.trim()) return prompt;
    }
  } catch {
    return void 0;
  }
  return void 0;
}
async function parseZcodeHook(input, observedAt) {
  const data = object2(input);
  const id = text(data?.sessionId);
  const hook = text(data?.hookEventName);
  if (!data || !id || !hook || !Number.isFinite(observedAt) || data.session_id !== void 0 && data.session_id !== id || data.hook_event_name !== void 0 && data.hook_event_name !== hook) return [];
  const nativeTime = typeof data.timestamp === "string" ? Date.parse(data.timestamp) : NaN;
  const base = {
    version: 1,
    agent: "zcode",
    nativeSessionId: id,
    project: text(data.cwd),
    ...Number.isFinite(nativeTime) ? { sourceAt: nativeTime } : {}
  };
  const makeEvent = (facts) => {
    return createEvent({ ...base, ...facts }, observedAt);
  };
  if (hook === "SessionStart") {
    return [makeEvent({ model: text(data.model), rootSession: true })];
  }
  const turnId3 = text(data.turnId);
  if (!turnId3) return [];
  if (hook === "UserPromptSubmit") {
    const prompt = text(data.prompt) ?? await transcriptPrompt(text(data.transcriptPath) ?? text(data.transcript_path));
    return prompt ? [makeEvent({ turnId: turnId3, prompt: prompt.slice(0, 140) })] : [];
  }
  if (hook === "Stop") return [makeEvent({ turnId: turnId3, confirmsTurn: true })];
  if (hook !== "PostToolUse" && hook !== "PostToolUseFailure") return [];
  const toolId = text(data.toolCallId);
  const name = text(data.toolName);
  if (!toolId || !name) return [];
  let skill;
  if (hook === "PostToolUse" && data.error === void 0 && data.toolResponse !== void 0) {
    const args = object2(data.toolInput);
    if (name === "Skill") skill = text(args?.skill);
    const requested = text(args?.file_path);
    const cwd = text(data.cwd);
    if (name === "Read") skill = skillFromReadPaths(requested, object2(data.toolResponse)?.filePath, cwd);
  }
  return [
    makeEvent({ turnId: turnId3, confirmsTurn: true }),
    makeEvent({ tool: { id: toolId, name, ...skill ? { skill } : {} } })
  ];
}

// src/agents/zcode/titles.ts
import { homedir as homedir4 } from "node:os";
import { join as join4 } from "node:path";

// src/shared/collectors/titles.ts
function sqliteTitles(sessions, file, query, nativeId = (id) => id) {
  const titles = /* @__PURE__ */ new Map();
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const host = new DatabaseSync(file, { readOnly: true });
    try {
      host.exec("BEGIN");
      const statement = host.prepare(query);
      for (const [id, transcript] of sessions) {
        const key = nativeId(id, transcript);
        const title = key && text(statement.get(key)?.title)?.trim();
        if (title) titles.set(id, title);
      }
    } finally {
      host.close();
    }
  } catch {
  }
  return titles;
}
function applyCollectorTitles(db, data, read, refresh, hookTitle) {
  const prefix = data.agentName + ":";
  const id = data.sessionId.slice(prefix.length);
  const sessions = /* @__PURE__ */ new Map([[id, data.transcriptPath]]);
  const archived = refresh ? db.prepare(`
    SELECT session_id, transcript_path, CASE WHEN summary_source = 'auto' THEN summary END AS title
    FROM sessions WHERE agent_name = ? AND session_id GLOB ? AND session_id <> ?
  `).all(data.agentName, prefix + "*", data.sessionId) : [];
  for (const row of archived) sessions.set(row.session_id.slice(prefix.length), row.transcript_path);
  const titles = read?.(sessions);
  const changes = [];
  for (const row of archived) {
    const next = titles?.get(row.session_id.slice(prefix.length));
    if (next && next !== row.title) changes.push([next, row.session_id]);
  }
  if (changes.length) {
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE session_id = ? AND agent_name = ?
    `);
    db.transaction(() => {
      for (const [title2, session] of changes) update.run(title2, session, data.agentName);
    })();
  }
  const hostTitle = titles?.get(id);
  let title = hostTitle;
  if (!title) {
    const previous = db.prepare(`
      SELECT summary FROM sessions
      WHERE session_id = ? AND agent_name = ? AND summary_source = 'auto'
    `).get(data.sessionId, data.agentName);
    const saved = text(object2(previous)?.summary)?.trim();
    if (saved && saved !== "(untitled session)") title = saved;
    else if (hostTitle === void 0) title = hookTitle;
  }
  if (title) {
    data.summary = title;
    data.summarySource = "auto";
  }
}

// src/agents/zcode/titles.ts
var zcodeTitles = (sessions) => sqliteTitles(
  sessions,
  join4(homedir4(), ".zcode", "cli", "db", "db.sqlite"),
  `SELECT title FROM session
   WHERE id = ? AND parent_id IS NULL AND title_source IN ('generated', 'custom')`
);

// src/agents/kimi/hooks.ts
import path6 from "node:path";
function turnId2(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : void 0;
}
function kimiEvent(id, observedAt, facts, identity = {}) {
  const semantic = { version: 1, agent: "kimi", nativeSessionId: id, ...facts };
  return createEvent(semantic, observedAt, identity);
}
function kimiSkill(name, input, succeeded, cwd) {
  if (!succeeded) return void 0;
  const args = object2(input);
  if (name === "Skill") return text(args?.skill);
  const requested = text(args?.path);
  if (name !== "Read" || !requested || !path6.isAbsolute(requested) && !cwd) return void 0;
  return skillFromReadPaths(requested, path6.resolve(cwd ?? "/", requested), cwd);
}
function parseKimiHook(input, observedAt) {
  const data = object2(input);
  const id = text(data?.session_id);
  const hook = text(data?.hook_event_name);
  if (!data || !id || !hook || data.client_type !== "kimi_code_cli" || !Number.isFinite(observedAt)) return [];
  const base = { project: text(data.cwd) };
  if (hook === "TurnStarted") {
    const nativeTurn = turnId2(data.turn_id);
    const prompt = text(data.prompt);
    if (data.origin_kind !== "user" || nativeTurn === void 0 || !prompt) return [];
    return [kimiEvent(id, observedAt, { ...base, turnId: nativeTurn, prompt: prompt.slice(0, 140), confirmsTurn: true }, { hook, fullPrompt: prompt })];
  }
  if (hook === "PostToolUse" || hook === "PostToolUseFailure") {
    const toolId = text(data.tool_call_id);
    const name = text(data.tool_name);
    if (!toolId || !name) return [];
    const skill = kimiSkill(name, data.tool_input, hook === "PostToolUse" && data.error === void 0 && text(data.tool_output) !== void 0, text(data.cwd));
    return [kimiEvent(id, observedAt, { ...base, tool: { id: toolId, name, ...skill ? { skill } : {} } }, { hook: "tool" })];
  }
  if (hook === "SessionStart") {
    return [kimiEvent(id, observedAt, { ...base, model: text(data.model), rootSession: true, needsHydration: true }, { hook, source: text(data.source) })];
  }
  if (["Stop", "StopFailure", "Interrupt", "SessionEnd", "SubagentStop", "PostCompact"].includes(hook)) {
    return [kimiEvent(id, observedAt, { ...base, needsHydration: true }, { hook, nativeTurn: turnId2(data.turn_id), reason: text(data.reason) })];
  }
  return [];
}

// src/agents/kimi/session.ts
import { lstatSync as lstatSync3, readFileSync as readFileSync4, realpathSync as realpathSync2 } from "node:fs";
import { readFile as readFile4, realpath, stat as stat3 } from "node:fs/promises";
import os4 from "node:os";
import path7 from "node:path";
function time(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value !== "string") return void 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : void 0;
}
function parseKimiWire(raw, id, observedAt, cwd, since) {
  const records = [];
  let partial = false;
  for (const source of raw.split("\n")) {
    if (!source.trim()) continue;
    try {
      const data = object2(JSON.parse(source));
      if (!data) partial = true;
      else records.push(data);
    } catch {
      partial = true;
    }
  }
  const metadata = records[0];
  if (metadata?.type !== "metadata" || !["1.0", "1.1", "1.2", "1.3", "1.4", "1.5"].includes(String(metadata.protocol_version))) return [];
  const events = [kimiEvent(id, observedAt, { sourceAt: since ?? time(metadata.created_at), rootSession: true })];
  const calls = /* @__PURE__ */ new Map();
  let project2 = cwd;
  let model;
  let lastAt = since ?? time(metadata.created_at) ?? observedAt;
  let input = 0;
  let cached = 0;
  let output = 0;
  let usages = 0;
  for (const data of records.slice(1)) {
    if (data.agentId !== void 0 && data.agentId !== "main") continue;
    const sourceAt = time(data.time);
    lastAt = Math.max(lastAt, sourceAt ?? 0);
    if (data.type === "config.update") {
      project2 = text(data.cwd) ?? project2;
      model = text(data.model) ?? model;
    }
    if (since !== void 0 && data.type !== "config.update" && (sourceAt === void 0 || sourceAt < since)) continue;
    if (data.type === "turn.prompt") {
      const nativeTurn = turnId2(data.turnId);
      const origin = object2(data.origin);
      const prompt = Array.isArray(data.input) ? data.input.map((part) => {
        const value = object2(part);
        return value?.type === "text" ? text(value.text) ?? "" : "";
      }).join("") : "";
      if (origin?.kind === "user" && nativeTurn !== void 0 && prompt.trim()) {
        events.push(kimiEvent(id, observedAt, { sourceAt, turnId: nativeTurn, prompt: prompt.slice(0, 140), confirmsTurn: true }, { fullPrompt: prompt }));
      }
    }
    if (data.type === "context.append_loop_event") {
      const native = object2(data.event);
      const callId = text(native?.toolCallId);
      const name = text(native?.name);
      if (native?.type === "tool.call" && callId && name) calls.set(callId, { name, args: native.args });
      if (native?.type === "tool.result" && callId) {
        const call = calls.get(callId);
        const result = object2(native.result);
        if (call && result) {
          const skill = kimiSkill(call.name, call.args, result.isError !== true && result.truncated !== true, project2);
          events.push(kimiEvent(id, observedAt, { sourceAt, tool: { id: callId, name: call.name, ...skill ? { skill } : {} } }));
        }
      }
    }
    if (data.type === "usage.record") {
      const usage = object2(data.usage);
      const values = [usage?.inputOther, usage?.inputCacheCreation, usage?.inputCacheRead, usage?.output];
      if (!values.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
        partial = true;
        continue;
      }
      input += usage.inputOther + usage.inputCacheCreation;
      cached += usage.inputCacheRead;
      output += usage.output;
      usages += 1;
      model = text(data.model) ?? model;
    }
  }
  events.push(kimiEvent(id, observedAt, {
    sourceAt: lastAt,
    project: project2,
    model,
    usage: usages > 0 ? { input, cached, output, status: partial ? "partial" : "complete" } : void 0
  }));
  return events;
}
async function stableRead2(file) {
  try {
    const before = await stat3(file);
    if (!before.isFile()) return null;
    const raw = await readFile4(file, "utf8");
    const after = await stat3(file);
    return before.size === after.size && before.mtimeMs === after.mtimeMs ? { raw, size: after.size, mtimeMs: after.mtimeMs } : null;
  } catch {
    return null;
  }
}
function inside(root, candidate) {
  const relative = path7.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path7.sep}`) && !path7.isAbsolute(relative);
}
function sessionIndex(raw) {
  const entries = /* @__PURE__ */ new Map();
  for (const line of raw.split("\n")) {
    try {
      const value = object2(JSON.parse(line));
      if (typeof value?.sessionId === "string") entries.set(value.sessionId, value);
    } catch {
      continue;
    }
  }
  return entries;
}
function sessionTitle(state) {
  return state.titleKind === "replaceable" ? null : text(state.title)?.trim();
}
function kimiTitles(sessions) {
  const titles = /* @__PURE__ */ new Map();
  const home = process.env.KIMI_CODE_HOME ?? path7.join(os4.homedir(), ".kimi-code");
  let root, entries;
  try {
    root = path7.join(realpathSync2(home), "sessions");
    const index = path7.join(home, "session_index.jsonl");
    if (!lstatSync3(index).isFile()) return titles;
    entries = sessionIndex(readFileSync4(index, "utf8"));
  } catch {
    return titles;
  }
  for (const id of sessions.keys()) {
    const directory = text(entries.get(id)?.sessionDir);
    if (!directory || !path7.isAbsolute(directory) || path7.basename(directory) !== id) continue;
    try {
      const actual = realpathSync2(directory);
      if (!inside(root, actual) || path7.basename(actual) !== id) continue;
      const file = path7.join(actual, "state.json");
      if (!lstatSync3(file).isFile()) continue;
      const state = object2(JSON.parse(readFileSync4(file, "utf8")));
      if (state?.id !== id) continue;
      const title = sessionTitle(state);
      if (title !== void 0) titles.set(id, title);
    } catch {
      continue;
    }
  }
  return titles;
}
async function hydrateKimi(events, home = process.env.KIMI_CODE_HOME ?? path7.join(os4.homedir(), ".kimi-code")) {
  const id = events[0]?.nativeSessionId;
  if (!id || !events.some((event) => event.needsHydration)) return [];
  const index = await stableRead2(path7.join(home, "session_index.jsonl"));
  if (!index) return [];
  const entry = sessionIndex(index.raw).get(id);
  const directory = text(entry?.sessionDir);
  if (!directory || !path7.isAbsolute(directory) || path7.basename(directory) !== id) return [];
  const sessionsRoot = await realpath(path7.join(home, "sessions")).catch(() => "");
  const actualDirectory = await realpath(directory).catch(() => "");
  if (!sessionsRoot || !actualDirectory || !inside(sessionsRoot, actualDirectory)) return [];
  const wirePath = path7.join(actualDirectory, "agents/main/wire.jsonl");
  const statePath = path7.join(actualDirectory, "state.json");
  const actualWire = await realpath(wirePath).catch(() => "");
  const actualState = await realpath(statePath).catch(() => "");
  if (!inside(actualDirectory, actualWire) || !inside(actualDirectory, actualState)) return [];
  const [wire, state] = await Promise.all([stableRead2(actualWire), stableRead2(actualState)]);
  if (!wire || !state) return [];
  let metadata;
  try {
    metadata = object2(JSON.parse(state.raw));
  } catch {
    return [];
  }
  if (!metadata) return [];
  if (metadata.id !== void 0 && metadata.id !== id) return [];
  const since = metadata.forkedFrom ? time(metadata.createdAt) : void 0;
  if (metadata.forkedFrom && since === void 0) return [];
  const observedAt = Math.max(...events.map((event) => event.observedAt));
  const parsed = parseKimiWire(wire.raw, id, observedAt, text(entry?.workDir), since);
  if (parsed.length === 0) return [];
  const after = await stat3(actualWire).catch(() => null);
  if (!after || after.size !== wire.size || after.mtimeMs !== wire.mtimeMs) return [];
  const stateAfter = await stat3(actualState).catch(() => null);
  if (!stateAfter || stateAfter.size !== state.size || stateAfter.mtimeMs !== state.mtimeMs) return [];
  const enriched = parsed.map((event, index2) => {
    if (index2 !== parsed.length - 1) return event;
    const { eventId: _eventId, observedAt: _observedAt, ...facts } = event;
    const agents = object2(metadata.agents);
    const hasChildren = agents && Object.keys(agents).some((agent) => agent !== "main");
    return kimiEvent(id, observedAt, {
      ...facts,
      sourceAt: Math.max(event.sourceAt ?? 0, wire.mtimeMs),
      title: sessionTitle(metadata) ?? void 0,
      transcriptPath: actualWire,
      fileSize: wire.size,
      usage: event.usage ? { ...event.usage, status: hasChildren && event.usage.status === "complete" ? "partial" : event.usage.status } : void 0
    });
  });
  for (const original of events.filter((event) => event.needsHydration && !event.resolvesEventId)) {
    const { eventId, observedAt: _observedAt, ...facts } = original;
    enriched.push(kimiEvent(id, observedAt, { ...facts, sourceAt: original.sourceAt ?? original.observedAt, needsHydration: false, resolvesEventId: eventId }));
  }
  return enriched;
}

// src/agents/antigravity/assistant.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { constants as constants2 } from "node:fs";
import { lstat, mkdir as mkdir2, open, readdir as readdir2, readFile as readFile7, realpath as realpath2, rename, unlink as unlink2, writeFile as writeFile2 } from "node:fs/promises";
import os6 from "node:os";
import path11 from "node:path";
import { setTimeout as delay2 } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// src/shared/assistant/installation.ts
import { createHash as createHash4 } from "node:crypto";
import { lstatSync as lstatSync4, readFileSync as readFileSync5, realpathSync as realpathSync3, statSync as statSync2 } from "node:fs";
function managedInstallation(root) {
  try {
    const marker = new URL(".ohmyc-build.json", root);
    const file = lstatSync4(marker, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size > 1024) return;
    const buildId = JSON.parse(readFileSync5(marker, "utf8"))?.buildId;
    if (typeof buildId !== "string" || !/^[A-Za-z0-9._:+-]{1,128}$/.test(buildId)) return;
    const directory = realpathSync3(root);
    const { dev, ino } = statSync2(directory, { bigint: true });
    const installationId = createHash4("sha256").update(`${directory}
${dev}
${ino}`).digest("hex");
    return { buildId, installationId };
  } catch {
    return void 0;
  }
}

// src/shared/assistant/wire.ts
import { createConnection } from "node:net";
import { homedir as homedir5 } from "node:os";
import path8 from "node:path";
function replyPreview(value) {
  if (typeof value !== "string") return;
  const line = value.trim().replace(/\s+/gu, " ");
  const preview = line.match(/^.{1,180}/u)?.[0].trimEnd();
  if (preview && !/[\uD800-\uDFFF]/u.test(preview)) return preview;
}
function assistantSocketPath(home = process.env.OHMYC_HOME) {
  return path8.join(home || path8.join(homedir5(), ".config", "ohmyc"), "assistant-events.sock");
}
function encodeAssistantFrame(event) {
  return JSON.stringify({ ...event, v: 1 }) + "\n";
}
function sendAssistantEvents(socketPath, events, timeoutMs) {
  const lines = events.map(encodeAssistantFrame).join("");
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    const timeout = setTimeout(() => socket.destroy(), timeoutMs);
    socket.once("connect", () => socket.end(lines));
    socket.once("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

// src/shared/collectors/lock.ts
import { createHash as createHash5, randomUUID } from "node:crypto";
import { link, mkdir, readFile as readFile5, unlink, writeFile } from "node:fs/promises";
import path9 from "node:path";
import { setTimeout as delay } from "node:timers/promises";
function lockPath(home, key) {
  return path9.join(home, "collectors", createHash5("sha256").update(key).digest("hex"), "lock");
}
async function readLock(filePath) {
  let raw;
  try {
    raw = await readFile5(filePath, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { status: "missing" } : { status: "malformed" };
  }
  try {
    const value = JSON.parse(raw);
    if (Number.isInteger(value.pid) && value.pid > 0 && typeof value.token === "string") {
      return { status: "record", record: value };
    }
  } catch {
  }
  return { status: "malformed" };
}
function isDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}
async function releaseLock(filePath, token) {
  const current = await readLock(filePath);
  if (current.status === "record" && current.record.token === token && current.record.pid === process.pid) {
    await unlink(filePath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
async function acquireLock(filePath, deadline, depth = 0) {
  if (depth > 16) return null;
  const token = randomUUID();
  const temporary = `${filePath}.${token}.tmp`;
  while (true) {
    let linked = false;
    try {
      await writeFile(temporary, JSON.stringify({ pid: process.pid, token }), { mode: 384 });
      await link(temporary, filePath);
      linked = true;
    } catch (error) {
      await unlink(temporary).catch((unlinkError) => {
        if (unlinkError.code !== "ENOENT") throw unlinkError;
      });
      if (error.code !== "EEXIST") throw error;
    }
    if (linked) {
      await unlink(temporary).catch((unlinkError) => {
        if (unlinkError.code !== "ENOENT") throw unlinkError;
      });
      const current = await readLock(filePath);
      if (current.status === "record" && current.record.token === token && current.record.pid === process.pid) {
        return token;
      }
      if (Date.now() >= deadline) return null;
      continue;
    }
    const existing = await readLock(filePath);
    if (existing.status === "missing") {
      if (Date.now() >= deadline) return null;
      continue;
    }
    if (existing.status === "malformed") {
      console.warn(`[timeline] preserving malformed session lock ${filePath}`);
      return null;
    }
    if (isDead(existing.record.pid)) {
      const guardPath = `${filePath}.reclaim`;
      const guardToken = await acquireLock(guardPath, deadline, depth + 1);
      if (guardToken) {
        try {
          const guard = await readLock(guardPath);
          const current = await readLock(filePath);
          if (guard.status === "record" && guard.record.token === guardToken && guard.record.pid === process.pid && current.status === "record" && current.record.token === existing.record.token && current.record.pid === existing.record.pid && isDead(current.record.pid)) {
            await unlink(filePath).catch((error) => {
              if (error.code !== "ENOENT") throw error;
            });
          }
        } finally {
          await releaseLock(guardPath, guardToken);
        }
        continue;
      }
    }
    if (Date.now() >= deadline) return null;
    await delay(20);
  }
}
async function withSessionLock(home, key, action, waitMs = 300) {
  const filePath = lockPath(home, key);
  await mkdir(path9.dirname(filePath), { recursive: true, mode: 448 });
  const token = await acquireLock(filePath, Date.now() + waitMs);
  if (!token) return { acquired: false };
  try {
    return { acquired: true, value: await action() };
  } finally {
    await releaseLock(filePath, token);
  }
}

// src/agents/antigravity/transcript.ts
import { readFile as readFile6 } from "node:fs/promises";
import os5 from "node:os";
import path10 from "node:path";
function isStepIndex(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function usageStep(step) {
  const occurredAt = Date.parse(text(step.created_at) ?? "");
  const { step_index: index, input_tokens: input, output_tokens: output, cache_read_tokens: cached } = step;
  if (!Number.isFinite(occurredAt) || occurredAt < 0 || !isStepIndex(index) || !isStepIndex(input) || !isStepIndex(output) || !isStepIndex(cached)) return void 0;
  return {
    eventKey: `step:${index}`,
    occurredAt,
    tokensInput: input,
    tokensOutput: output,
    tokensCached: cached,
    model: text(step.model) ?? null
  };
}
function promptDetails(content) {
  const request = /^<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/.exec(content);
  if (!request) return { prompt: content };
  const metadata = /^\r?\n<ADDITIONAL_METADATA>\r?\n([\s\S]*?)\r?\n<\/ADDITIONAL_METADATA>/.exec(content.slice(request[0].length));
  const skills = metadata ? [...metadata[1].matchAll(
    /^<SKILL>The user has explicitly invoked the \(([^()\r\n]+)\) skill\./gm
  )].map((match) => match[1]) : [];
  return { prompt: request[1], ...skills.length ? { skills } : {} };
}
async function readTranscript2(suppliedPath, makeEvent) {
  const transcriptPath = suppliedPath.startsWith("~/") ? path10.join(os5.homedir(), suppliedPath.slice(2)) : suppliedPath;
  if (!path10.isAbsolute(transcriptPath)) return [];
  const raw = await readFile6(transcriptPath, "utf8").catch(() => "");
  const events = [];
  const usageEvents = /* @__PURE__ */ new Map();
  let partial = false;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let step;
    try {
      step = object2(JSON.parse(line));
    } catch {
      partial = true;
      continue;
    }
    if (step?.status !== "DONE") continue;
    if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL" || step.type === "CHECKPOINT" && step.source === "SYSTEM") {
      const usage2 = usageStep(step);
      if (usage2) usageEvents.set(usage2.eventKey, usage2);
      else partial = true;
      continue;
    }
    if (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT") continue;
    const content = text(step.content);
    if (!content || !isStepIndex(step.step_index)) continue;
    const { prompt, skills } = promptDetails(content);
    if (!text(prompt)) continue;
    const sourceAt = Date.parse(text(step.created_at) ?? "");
    events.push(makeEvent({
      turnId: String(step.step_index),
      prompt: prompt.slice(0, 140),
      ...skills ? { skills } : {},
      confirmsTurn: true,
      ...Number.isFinite(sourceAt) && sourceAt >= 0 ? { sourceAt } : {}
    }));
  }
  const last = events.at(-1);
  if (!last) return [];
  const details = [...usageEvents.values()];
  const status = partial ? "partial" : "complete";
  const usage = details.length ? {
    input: details.reduce((sum, row) => sum + row.tokensInput, 0),
    output: details.reduce((sum, row) => sum + row.tokensOutput, 0),
    cached: details.reduce((sum, row) => sum + row.tokensCached, 0),
    status,
    details: { events: details, status }
  } : void 0;
  events.push(makeEvent({
    turnId: last.turnId,
    confirmsTurn: true,
    ...usage ? { usage } : {},
    transcriptPath,
    fileSize: Buffer.byteLength(raw)
  }));
  return events;
}

// src/agents/antigravity/assistant.ts
var UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
var PROMPT_WINDOW_MS = 12e4;
var TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
var TIMELINE_HOOKS = fileURLToPath(new URL("../hooks.json", import.meta.url));
var TIMELINE_COMMAND = "node --no-warnings ./dist/ingest.mjs --hook antigravity";
function stopOutcome(hook) {
  if (hook.fullyIdle !== true || !isStepIndex(hook.executionNum)) return;
  switch (hook.terminationReason) {
    case "NO_TOOL_CALL":
      return hook.error === void 0 || hook.error === "" ? "replied" : void 0;
    case "ERROR":
    case "MAX_INVOCATIONS":
    case "MAX_FORCED_INVOCATIONS":
    case "MAX_TOKEN_BUDGET_EXCEEDED":
      return "failed";
    case "USER_CANCELED":
      return "interrupted";
  }
}
function finalReply(step, promptIndex) {
  if (step?.type !== "PLANNER_RESPONSE" || step.source !== "MODEL" || step.status !== "DONE" || !isStepIndex(step.step_index) || step.step_index <= promptIndex) return;
  if (step.tool_calls !== void 0 && (!Array.isArray(step.tool_calls) || step.tool_calls.length)) return;
  return replyPreview(step.content);
}
async function latestPrompt(transcript) {
  const file = await open(transcript, constants2.O_RDONLY | constants2.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) return;
    const { size } = info;
    const offset = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const bytes = Buffer.alloc(size - offset);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
    if (offset > 0) lines.shift();
    let hasResponse = false;
    let lastStep;
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      const step = object2(JSON.parse(line));
      if (!step) return;
      if (step.type !== "CHECKPOINT" || step.source !== "SYSTEM") lastStep ??= step;
      if (step.status !== "DONE") continue;
      if (step.type === "PLANNER_RESPONSE" && step.source === "MODEL") hasResponse = true;
      if (step.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT") continue;
      if (!isStepIndex(step.step_index) || typeof step.created_at !== "string" || typeof step.content !== "string") return;
      const hostStartedAtMs = Date.parse(step.created_at);
      if (!isStepIndex(hostStartedAtMs)) return;
      return {
        order: { hostStartedAtMs, turnId: `step:${String(step.step_index).padStart(16, "0")}` },
        prompt: promptDetails(step.content).prompt.trim(),
        hasResponse,
        preview: finalReply(lastStep, step.step_index)
      };
    }
  } finally {
    await file.close();
  }
}
async function readOptional(file) {
  return readFile7(file, "utf8").catch((error) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
}
async function hasOtherStop(hook) {
  const workspaces = Array.isArray(hook.workspacePaths) ? hook.workspacePaths : [];
  const configRoots = /* @__PURE__ */ new Set([
    path11.join(os6.homedir(), ".gemini", "config"),
    ...[hook.cwd, ...workspaces].filter((cwd) => typeof cwd === "string" && path11.isAbsolute(cwd)).map((cwd) => path11.join(cwd, ".agents"))
  ]);
  const hookFiles = [];
  for (const config of configRoots) {
    const plugins = path11.join(config, "plugins");
    const entries = await readdir2(plugins).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return [];
    });
    hookFiles.push(path11.join(config, "hooks.json"), ...entries.map((name) => path11.join(plugins, name, "hooks.json")));
  }
  for (const file of hookFiles) {
    const raw = await readOptional(file);
    if (raw === void 0) continue;
    const groups = object2(JSON.parse(raw));
    if (!groups) return true;
    for (const [name, value] of Object.entries(groups)) {
      const group = object2(value);
      if (!group || group.enabled === false || !Array.isArray(group.Stop) || !group.Stop.length) continue;
      if (name === "ohmyc-timeline" && group.Stop.length === 1 && object2(group.Stop[0])?.command === TIMELINE_COMMAND && await realpath2(file) === await realpath2(TIMELINE_HOOKS)) continue;
      return true;
    }
  }
  return false;
}
async function loadState(file) {
  const raw = await readOptional(file);
  if (raw === void 0) return;
  const value = object2(JSON.parse(raw));
  if (!isStepIndex(value?.hostStartedAtMs) || typeof value.turnId !== "string" || value.phase !== "started" && value.phase !== "finished") return;
  return { hostStartedAtMs: value.hostStartedAtMs, turnId: value.turnId, phase: value.phase };
}
async function saveState(file, state) {
  await mkdir2(path11.dirname(file), { recursive: true, mode: 448 });
  const temporary = `${file}.${randomUUID2()}`;
  try {
    await writeFile2(temporary, JSON.stringify(state), { mode: 384, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await unlink2(temporary).catch(() => void 0);
  }
}
function isSideQuestion(id, root) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path11.join(os6.homedir(), ".gemini", "antigravity", "conversation_summaries.db"), { readOnly: true });
  try {
    const parent = db.prepare("SELECT parent_id FROM conversation_parents WHERE conversation_id = ?");
    for (let depth = 0; depth < 15; depth++) {
      const next = parent.get(id)?.parent_id;
      if (typeof next !== "string" || !UUID.test(next)) return false;
      if (next === root) return true;
      id = next;
    }
    return false;
  } finally {
    db.close();
  }
}
async function reportAntigravityTurn(input, home, observedAt) {
  const hook = object2(input);
  if (!hook || typeof hook.conversationId !== "string" || typeof hook.rootConversationId !== "string") return;
  const sessionId = hook.conversationId.toLowerCase();
  const root = hook.rootConversationId.toLowerCase();
  if (!UUID.test(sessionId) || !UUID.test(root)) return;
  const starting = hook.hookEventName === "PreInvocation" && hook.invocationNum === 0;
  const outcome = hook.hookEventName === "Stop" ? stopOutcome(hook) : void 0;
  if (!starting && !outcome) return;
  if (typeof hook.transcriptPath !== "string" || typeof hook.lastUserInput !== "string" || !hook.lastUserInput.trim()) return;
  const prompt = promptDetails(hook.lastUserInput).prompt.trim();
  const transcript = hook.transcriptPath.startsWith("~/") ? path11.join(os6.homedir(), hook.transcriptPath.slice(2)) : hook.transcriptPath;
  const desktopTranscript = path11.join(
    os6.homedir(),
    ".gemini",
    "antigravity",
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );
  if (transcript !== desktopTranscript) return;
  const socket = assistantSocketPath(home);
  if (!(await lstat(socket).catch(() => void 0))?.isSocket() || await hasOtherStop(hook)) return;
  if (sessionId !== root && !isSideQuestion(sessionId, root)) return;
  const file = path11.join(home, "assistant-antigravity", sessionId + ".json");
  await withSessionLock(home, `assistant:antigravity:${sessionId}`, async () => {
    const previous = await loadState(file);
    if (!starting && previous?.phase !== "started") return;
    let latest = await latestPrompt(transcript).catch(() => void 0);
    if (starting && latest?.prompt !== prompt) {
      await delay2(75);
      latest = await latestPrompt(transcript).catch(() => void 0);
    }
    if (!latest || latest.prompt !== prompt) return;
    const turnOrder = sessionId === root ? latest.order : { ...latest.order, turnId: `btw:${sessionId}:${latest.order.turnId}` };
    const { hostStartedAtMs, turnId: turnId3 } = turnOrder;
    const sameTurn = previous?.hostStartedAtMs === hostStartedAtMs && previous.turnId === turnId3;
    if (starting) {
      if (latest.hasResponse || hostStartedAtMs > observedAt || observedAt - hostStartedAtMs > PROMPT_WINDOW_MS) return;
      if (previous && (sameTurn || previous.hostStartedAtMs > hostStartedAtMs || previous.hostStartedAtMs === hostStartedAtMs && previous.turnId > turnId3)) return;
    } else if (!sameTurn || outcome === "replied" && !latest.hasResponse) return;
    const type = starting ? "turnStarted" : "turnFinished";
    await saveState(file, { ...turnOrder, phase: starting ? "started" : "finished" });
    await sendAssistantEvents(socket, [{
      type,
      eventId: `antigravity:${type}:${sessionId}:${hostStartedAtMs}:${turnId3}`,
      key: { agent: "antigravity", sessionId: root },
      turnOrder,
      occurredAtMs: starting ? hostStartedAtMs : observedAt,
      ...outcome ? { outcome } : managedInstallation(new URL("../", import.meta.url)),
      ...outcome === "replied" && latest.preview ? { replyPreview: latest.preview } : {}
    }], 150);
  });
}

// src/agents/antigravity/hooks.ts
async function parseAntigravityHook(input, observedAt) {
  const hook = object2(input);
  const nativeSessionId = text(hook?.conversationId);
  if (!hook || !nativeSessionId) return [];
  const workspace = Array.isArray(hook.workspacePaths) ? hook.workspacePaths.find(text) : void 0;
  const base = {
    version: 1,
    agent: "antigravity",
    nativeSessionId,
    project: text(workspace) ?? text(hook.cwd),
    model: text(hook.modelName)
  };
  const makeEvent = (facts) => {
    return createEvent({ ...base, ...facts }, observedAt);
  };
  if (hook.hookEventName === "PostToolUse") {
    const call = object2(hook.toolCall);
    const name = text(call?.name);
    if (!name || !isStepIndex(hook.stepIdx)) return [];
    const args = object2(call?.args);
    const file = name === "read_file" ? args?.Path : name === "view_file" && args?.IsSkillFile === true ? args.AbsolutePath : void 0;
    const skill = text(hook.error) ? void 0 : skillFromReadPaths(file, file);
    return [makeEvent({ tool: { id: String(hook.stepIdx), name, skill } })];
  }
  if (hook.hookEventName !== "Stop" || text(hook.terminationReason)?.toLowerCase() === "error" || text(hook.error)) return [];
  const suppliedPath = text(hook.transcriptPath);
  if (!suppliedPath) return [];
  return readTranscript2(suppliedPath, makeEvent);
}
async function runAntigravityHook(input, home, archive) {
  const observedAt = Date.now();
  const assistant = reportAntigravityTurn(input, home, observedAt).catch(() => void 0);
  const events = await parseAntigravityHook(input, observedAt);
  if (events.length) await archive(events);
  await assistant;
  process.stdout.write("{}\n");
}

// src/agents/antigravity/titles.ts
import { homedir as homedir6 } from "node:os";
import { join as join5 } from "node:path";
function desktopId(nativeId, transcript) {
  const id = nativeId.toLowerCase();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return;
  const logs = join5(homedir6(), ".gemini", "antigravity", "brain", id, ".system_generated", "logs");
  if (transcript === join5(logs, "transcript.jsonl") || transcript === join5(logs, "transcript_full.jsonl")) return id;
}
function desktopStop(input, events) {
  const root = text(object2(input)?.rootConversationId)?.toLowerCase();
  return events.some((event) => {
    if (!event.transcriptPath) return false;
    const id = desktopId(event.nativeSessionId, event.transcriptPath);
    return id && (!root || id === root);
  });
}
var antigravityTitles = (sessions) => sqliteTitles(
  sessions,
  join5(homedir6(), ".gemini", "antigravity", "conversation_summaries.db"),
  `SELECT title FROM conversation_summaries AS s
   WHERE conversation_id = ? AND parent_conversation_id = '' AND nesting_depth = 0
     AND NOT EXISTS (SELECT 1 FROM conversation_parents AS p WHERE p.conversation_id = s.conversation_id)`,
  desktopId
);

// src/shared/transcript.ts
import { createHash as createHash6 } from "node:crypto";
import { closeSync as closeSync3, lstatSync as lstatSync5, openSync as openSync3, readSync as readSync3 } from "node:fs";
var LARGE_TRANSCRIPT = 8 * 1024 * 1024;
var staleTranscript = new Error("Transcript changed during ingest");
function fingerprint(file, offset) {
  const block = Buffer.allocUnsafe(4096);
  const hash = createHash6("sha256");
  const fd = openSync3(file, "r");
  try {
    for (const start of [0, offset - block.length]) {
      if (readSync3(fd, block, 0, block.length, start) !== block.length) return;
      hash.update(block);
    }
    if (block.at(-1) === 10) return hash.digest("hex");
  } finally {
    closeSync3(fd);
  }
}
function reconciles(data, resume) {
  if (data.usageDetails?.status !== "complete") return false;
  if (data.agentName !== "codex" && !data.turns && data.summary === "(untitled session)" && data.summarySource === "auto") return false;
  let input = resume?.tokensInput ?? 0;
  let output = resume?.tokensOutput ?? 0;
  let cached = resume?.tokensCached ?? 0;
  for (const event of data.usageDetails.events) {
    input += event.tokensInput + (data.agentName === "codex" ? event.tokensCached : 0);
    output += event.tokensOutput;
    cached += event.tokensCached;
  }
  return input === data.tokensInput && output === data.tokensOutput && cached === data.tokensCached;
}
function discardCursor(db, id) {
  db.prepare("DELETE FROM meta WHERE key = ?").run("jsonl:1:" + id);
}
function transcriptCursor(db, id, file, agent, preserveJq) {
  const stat4 = lstatSync5(file);
  if (!stat4.isFile() || stat4.size < LARGE_TRANSCRIPT) return;
  const key = "jsonl:1:" + id;
  const version = db.prepare("SELECT ingested_at FROM sessions WHERE session_id = ?");
  const current = () => object2(version.get(id))?.ingested_at;
  const original = current();
  const stamp = (data, ingestedAt) => {
    const hash = fingerprint(file, data.fileSize);
    if (hash) return [
      stat4.dev,
      stat4.ino,
      Number(preserveJq),
      ingestedAt,
      data.fileSize,
      data.tokensInput,
      data.tokensOutput,
      data.tokensCached,
      hash
    ].join(":") + ":";
  };
  const row = db.prepare(`
    SELECT s.session_id AS sessionId, project, agent_name AS agentName,
      started_at AS startedAt, ended_at AS endedAt, duration_ms AS durationMs,
      turns, tokens_input AS tokensInput, tokens_output AS tokensOutput, tokens_cached AS tokensCached,
      summary, summary_source AS summarySource, transcript_path AS transcriptPath, last_offset AS fileSize,
      model, meta.value AS cursor
    FROM sessions s JOIN meta ON meta.key = ?
    JOIN usage_event_coverage c ON c.session_id = s.session_id AND c.source = s.agent_name
    WHERE s.session_id = ? AND s.agent_name = ? AND transcript_path = ?
      AND c.status = 'complete' AND c.updated_at = s.ingested_at
      AND c.reconciled_total = s.tokens_input + s.tokens_output
        + CASE WHEN s.agent_name = 'codex' THEN 0 ELSE s.tokens_cached END
  `).get(key, id, agent, file);
  let resume;
  if (row && typeof original === "number" && row.fileSize >= LARGE_TRANSCRIPT && row.fileSize <= stat4.size) {
    const expected = stamp(row, original);
    if (expected && (row.fileSize === stat4.size ? row.cursor === expected + stat4.mtimeMs : row.cursor.startsWith(expected))) {
      row.tools = db.prepare("SELECT tool_name AS toolName, call_count AS callCount FROM session_tools WHERE session_id = ?").all(id);
      row.skills = db.prepare("SELECT skill_name FROM session_skills WHERE session_id = ?").all(id).map((entry) => entry.skill_name);
      resume = row;
    }
  }
  return {
    resume,
    writeOptions(data, carried) {
      const complete = reconciles(data, carried);
      return {
        carriedTokens: carried && carried.tokensInput + carried.tokensOutput + (agent === "codex" ? 0 : carried.tokensCached),
        beforeWrite(ingestedAt) {
          const latest = lstatSync5(file);
          if (current() !== original || stat4.dev !== latest.dev || stat4.ino !== latest.ino || stat4.size !== latest.size || stat4.mtimeMs !== latest.mtimeMs) throw staleTranscript;
          const next = complete && stamp(data, ingestedAt);
          if (next) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, next + stat4.mtimeMs);
          else discardCursor(db, id);
        }
      };
    }
  };
}

// src/shared/collectors/journal.ts
import { createHash as createHash7, randomUUID as randomUUID3 } from "node:crypto";
import { link as link2, mkdir as mkdir3, open as open2, readdir as readdir3, readFile as readFile8, rename as rename2, unlink as unlink3 } from "node:fs/promises";
import path12 from "node:path";

// src/shared/collectors/state.ts
var HOSTS = ["cursor", "grok", "kimi", "zcode", "antigravity"];
var HEX_HASH = /^[a-f0-9]{64}$/;
function hostOf(key) {
  const separator = key.indexOf(":");
  const host = key.slice(0, separator);
  return separator > 0 && separator < key.length - 1 && HOSTS.includes(host) ? host : void 0;
}
function usageEvent(value) {
  const event = object2(value);
  return !!event && typeof event.eventKey === "string" && !!event.eventKey && [event.occurredAt, event.tokensInput, event.tokensOutput, event.tokensCached].every((value2) => number(value2) && Number.isSafeInteger(value2)) && (event.model === null || typeof event.model === "string");
}
function number(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function validEvent(value, key, id) {
  const data = object2(value);
  if (!data || data.version !== 1 || !hostOf(key) || data.agent !== hostOf(key) || typeof data.nativeSessionId !== "string" || `${data.agent}:${data.nativeSessionId}` !== key || data.eventId !== id || !HEX_HASH.test(id) || !number(data.observedAt)) return false;
  for (const field of ["sourceSessionId", "resolvesEventId", "turnId", "prompt", "project", "model", "title", "transcriptPath"]) {
    if (data[field] !== void 0 && typeof data[field] !== "string") return false;
  }
  for (const field of ["sourceAt", "fileSize"]) {
    if (data[field] !== void 0 && !number(data[field])) return false;
  }
  for (const field of ["rootSession", "unresolvedParent", "confirmsTurn", "needsHydration"]) {
    if (data[field] !== void 0 && typeof data[field] !== "boolean") return false;
  }
  if (data.skills !== void 0 && (!Array.isArray(data.skills) || !data.skills.every((skill) => typeof skill === "string"))) return false;
  if (data.tool !== void 0) {
    const tool = object2(data.tool);
    if (!tool || typeof tool.id !== "string" || !tool.id || typeof tool.name !== "string" || !tool.name || tool.skill !== void 0 && typeof tool.skill !== "string") return false;
  }
  if (data.usage !== void 0) {
    const usage = object2(data.usage);
    if (!usage || ![usage.input, usage.output, usage.cached].every(number) || !["complete", "partial", "unavailable"].includes(String(usage.status))) return false;
    if (usage.details !== void 0) {
      const details = object2(usage.details);
      if (!details || details.status !== usage.status || !Array.isArray(details.events) || !details.events.every(usageEvent)) return false;
    }
  }
  return true;
}
var UnsupportedCollectorStateError = class extends Error {
  constructor() {
    super("unsupported collector agent or state version; preserving data");
  }
};
function parseState(raw, key) {
  const state = object2(JSON.parse(raw));
  if (state && (typeof state.version === "number" && state.version > 1 || typeof state.agent === "string" && !HOSTS.includes(state.agent))) {
    throw new UnsupportedCollectorStateError();
  }
  const events = object2(state?.events);
  if (!state || state.version !== 1 || !hostOf(key) || state.agent !== hostOf(key) || typeof state.nativeSessionId !== "string" || `${state.agent}:${state.nativeSessionId}` !== key || !events || !Object.entries(events).every(([id, event]) => validEvent(event, key, id))) {
    throw new Error("invalid collector state");
  }
  return state;
}

// src/shared/collectors/reduce.ts
function eventTime(event) {
  return event.sourceAt ?? event.observedAt;
}
function hasText2(value) {
  return typeof value === "string" && value.trim().length > 0;
}
function validUsage(usage) {
  return usage !== void 0 && [usage.input, usage.output, usage.cached].every((value) => Number.isFinite(value) && value >= 0);
}
function rootEvent(event) {
  return event.sourceSessionId === void 0;
}
function reduceEvents(state, events) {
  if (!state && events.length === 0) throw new Error("empty collector batch");
  const first = state ?? events[0];
  const next = {
    version: 1,
    agent: first.agent,
    nativeSessionId: first.nativeSessionId,
    events: { ...state?.events ?? {} }
  };
  for (const event of events) {
    if (event.agent !== next.agent || event.nativeSessionId !== next.nativeSessionId) {
      throw new Error("mixed collector sessions");
    }
    const prior = next.events[event.eventId];
    if (!prior || event.observedAt < prior.observedAt) next.events[event.eventId] = event;
  }
  const snapshots = Object.values(next.events).filter((event) => event.usage?.details);
  snapshots.sort((a, b) => b.observedAt - a.observedAt || b.eventId.localeCompare(a.eventId));
  for (const snapshot of snapshots.slice(1)) delete next.events[snapshot.eventId];
  return next;
}
function toSnapshot(state) {
  const events = Object.values(state.events).filter((event) => !event.unresolvedParent).sort((a, b) => eventTime(a) - eventTime(b) || a.eventId.localeCompare(b.eventId));
  if (events.length === 0) return null;
  const prompts = /* @__PURE__ */ new Map();
  const confirmed = /* @__PURE__ */ new Set();
  const toolCalls = /* @__PURE__ */ new Map();
  const skills = /* @__PURE__ */ new Set();
  let hasActivity = false;
  for (const event of events) {
    if (rootEvent(event) && event.turnId && hasText2(event.prompt)) {
      prompts.set(event.turnId, event.prompt);
    }
    if (rootEvent(event) && event.turnId && event.confirmsTurn) confirmed.add(event.turnId);
    if (event.tool || rootEvent(event) && (event.confirmsTurn || event.usage)) {
      hasActivity = true;
    }
    for (const skill of event.skills ?? []) {
      if (hasText2(skill)) skills.add(skill);
    }
    if (event.tool) {
      const source = event.sourceSessionId ?? event.nativeSessionId;
      const key = JSON.stringify([source, event.turnId ?? "", event.tool.id]);
      if (!toolCalls.has(key)) toolCalls.set(key, event.tool);
      if (hasText2(event.tool.skill)) skills.add(event.tool.skill);
    }
  }
  const confirmedPrompts = [...prompts].filter(([turnId3]) => confirmed.has(turnId3)).map(([, prompt]) => prompt);
  if (!hasActivity && confirmedPrompts.length === 0) return null;
  const rootEvents = events.filter(rootEvent);
  const rootEventsById = new Map(rootEvents.map((event) => [event.eventId, event]));
  const exactResolutions = /* @__PURE__ */ new Map();
  for (const event of rootEvents) {
    if (event.needsHydration !== false || !event.resolvesEventId) continue;
    const original = rootEventsById.get(event.resolvesEventId);
    if (!original || original.needsHydration !== true || eventTime(original) !== eventTime(event)) continue;
    const resolutions = exactResolutions.get(original.eventId) ?? [];
    resolutions.push(event);
    exactResolutions.set(original.eventId, resolutions);
  }
  const latestValue = (select, usable) => {
    let value;
    for (const event of rootEvents) {
      const candidate = select(event);
      if (!usable(candidate)) continue;
      const superseded = exactResolutions.get(event.eventId)?.some((resolution) => usable(select(resolution))) ?? false;
      if (!superseded) value = candidate;
    }
    return value;
  };
  const latestText = (select) => latestValue(select, hasText2);
  let usage;
  for (const event of rootEvents) {
    if (validUsage(event.usage)) usage = event.usage;
  }
  const toolCounts = /* @__PURE__ */ new Map();
  for (const tool of toolCalls.values()) {
    if (!tool) continue;
    toolCounts.set(tool.name, (toolCounts.get(tool.name) ?? 0) + 1);
  }
  const title = latestText((event) => event.title);
  const firstPrompt = confirmedPrompts[0]?.slice(0, 140);
  const summary = title ?? firstPrompt ?? "(untitled session)";
  const firstTime = eventTime(events[0]);
  const lastTime = eventTime(events.at(-1));
  return {
    sessionId: sessionKey(state.agent, state.nativeSessionId),
    project: latestText((event) => event.project) ?? "",
    agentName: state.agent,
    startedAt: firstTime,
    endedAt: lastTime,
    durationMs: Math.max(0, lastTime - firstTime),
    turns: confirmedPrompts.length,
    tokensInput: usage?.input ?? 0,
    tokensOutput: usage?.output ?? 0,
    tokensCached: usage?.cached ?? 0,
    tokenStatus: usage?.status ?? "unavailable",
    ...usage?.details ? { usageDetails: usage.details } : {},
    summary,
    summarySource: title || !firstPrompt ? "auto" : "first_message",
    transcriptPath: latestText((event) => event.transcriptPath) ?? `${state.agent}://${state.nativeSessionId}`,
    fileSize: latestValue((event) => event.fileSize, (value) => value !== void 0) ?? 0,
    tools: [...toolCounts].sort(([a], [b]) => a.localeCompare(b)).map(([toolName, callCount]) => ({ toolName, callCount })),
    skills: [...skills].sort((a, b) => a.localeCompare(b)),
    model: latestText((event) => event.model) ?? null
  };
}

// src/shared/collectors/journal.ts
function legacyDirectory(home, key) {
  return path12.join(home, "collectors", createHash7("sha256").update(key).digest("hex"));
}
function collectorDirectory(home, key) {
  const host = hostOf(key);
  const legacy = legacyDirectory(home, key);
  return host === "kimi" || host === "zcode" ? path12.join(path12.dirname(legacy), host, path12.basename(legacy)) : legacy;
}
async function names(directory) {
  try {
    return await readdir3(directory);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
function eventFiles(files) {
  return files.filter((name) => name.endsWith(".json") && HEX_HASH.test(name.slice(0, -5))).sort();
}
async function ensureDirectory(home, key) {
  const directory = collectorDirectory(home, key);
  await mkdir3(path12.join(directory, "outbox"), { recursive: true, mode: 448 });
  return directory;
}
async function durableWrite(filePath, value) {
  const tempPath = path12.join(path12.dirname(filePath), `.tmp-${randomUUID3()}`);
  const file = await open2(tempPath, "wx", 384);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename2(tempPath, filePath);
  } finally {
    await unlink3(tempPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
async function writeOnce(filePath, raw) {
  const tempPath = path12.join(path12.dirname(filePath), `.tmp-${randomUUID3()}`);
  const file = await open2(tempPath, "wx", 384);
  try {
    await file.writeFile(raw);
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await link2(tempPath, filePath);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    await unlink3(tempPath);
  }
}
var CorruptCollectorStateError = class extends Error {
  constructor(corruptPath) {
    super(`corrupt collector state moved to ${corruptPath}; host hydration required`);
    this.corruptPath = corruptPath;
  }
  corruptPath;
};
function createJournal(home) {
  return {
    async prepare(key) {
      const host = hostOf(key);
      if (host !== "kimi" && host !== "zcode") return;
      const legacy = legacyDirectory(home, key);
      let identity;
      try {
        identity = JSON.parse(await readFile8(path12.join(legacy, "identity.json"), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (identity.key !== key) throw new Error("legacy collector identity mismatch");
      const files = await names(legacy);
      const quarantined = files.filter((name) => name.startsWith("state.json.") && name.endsWith(".corrupt"));
      const stateName = files.includes("state.json") ? "state.json" : quarantined.length === 1 ? quarantined[0] : void 0;
      if (!stateName && quarantined.length > 0) throw new CorruptCollectorStateError(legacy);
      const directory = await ensureDirectory(home, key);
      if (stateName) {
        const original = parseState(await readFile8(path12.join(legacy, stateName), "utf8"), key);
        const current = await this.load(key);
        await this.save(key, reduceEvents(current ?? original, current ? Object.values(original.events) : []));
      } else {
        await this.load(key);
      }
      await writeOnce(path12.join(directory, "identity.json"), JSON.stringify({ key }));
      for (const name of eventFiles(await names(path12.join(legacy, "outbox")))) {
        const source = path12.join(legacy, "outbox", name);
        await writeOnce(path12.join(directory, "outbox", name), await readFile8(source, "utf8"));
        await unlink3(source);
      }
      const backup = path12.join(home, "collector-backups", host, path12.basename(legacy));
      const stateFiles = files.filter((name) => name === "state.json" || quarantined.includes(name));
      if (stateFiles.length > 0) {
        await mkdir3(backup, { recursive: true, mode: 448 });
        for (const name of stateFiles) await rename2(path12.join(legacy, name), path12.join(backup, `${name}.${randomUUID3()}.recovered`));
      }
      if (eventFiles(await names(path12.join(legacy, "outbox"))).length === 0) {
        await unlink3(path12.join(legacy, "identity.json"));
      }
    },
    async enqueue(event) {
      if (!HEX_HASH.test(event.eventId)) throw new Error("invalid collector event id");
      const key = sessionKey(event.agent, event.nativeSessionId);
      const directory = await ensureDirectory(home, key);
      await writeOnce(path12.join(directory, "identity.json"), JSON.stringify({ key }));
      await writeOnce(path12.join(directory, "outbox", `${event.eventId}.json`), JSON.stringify(event));
    },
    async pending(key) {
      const outbox = path12.join(collectorDirectory(home, key), "outbox");
      let names2;
      try {
        names2 = await readdir3(outbox);
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
      const events = [];
      for (const name of eventFiles(names2)) {
        try {
          const event = JSON.parse(await readFile8(path12.join(outbox, name), "utf8"));
          if (validEvent(event, key, name.slice(0, -5))) events.push(event);
          else console.warn(`[timeline] unsupported or invalid outbox event preserved: ${name}`);
        } catch (error) {
          console.warn(`[timeline] unreadable outbox event ${name}: ${String(error)}`);
        }
      }
      return events;
    },
    async load(key) {
      const statePath = path12.join(collectorDirectory(home, key), "state.json");
      try {
        return parseState(await readFile8(statePath, "utf8"), key);
      } catch (error) {
        if (error instanceof UnsupportedCollectorStateError) throw error;
        if (error.code === "ENOENT") {
          const names2 = await readdir3(path12.dirname(statePath)).catch(() => []);
          const corrupt = names2.find((name) => name.startsWith("state.json.") && name.endsWith(".corrupt"));
          if (corrupt) throw new CorruptCollectorStateError(path12.join(path12.dirname(statePath), corrupt));
          return null;
        }
        const corruptPath = `${statePath}.${Date.now()}-${randomUUID3()}.corrupt`;
        await rename2(statePath, corruptPath).catch(() => void 0);
        throw new CorruptCollectorStateError(corruptPath);
      }
    },
    async save(key, state) {
      const directory = await ensureDirectory(home, key);
      await durableWrite(path12.join(directory, "state.json"), state);
    },
    async ack(key, eventIds) {
      const outbox = path12.join(collectorDirectory(home, key), "outbox");
      await Promise.all(eventIds.filter((id) => HEX_HASH.test(id)).map(async (id) => {
        await unlink3(path12.join(outbox, `${id}.json`)).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
      }));
    },
    async keys() {
      const root = path12.join(home, "collectors");
      const directories2 = (await names(root)).filter((name) => HEX_HASH.test(name)).map((name) => path12.join(root, name));
      for (const host of ["kimi", "zcode"]) {
        directories2.push(...(await names(path12.join(root, host))).filter((name) => HEX_HASH.test(name)).map((name) => path12.join(root, host, name)));
      }
      const keys = /* @__PURE__ */ new Set();
      for (const base of directories2) {
        try {
          const identity = JSON.parse(await readFile8(path12.join(base, "identity.json"), "utf8"));
          if (typeof identity.key !== "string" || !hostOf(identity.key)) continue;
          if (base !== collectorDirectory(home, identity.key) && base !== legacyDirectory(home, identity.key)) continue;
          if (eventFiles(await names(path12.join(base, "outbox"))).length > 0) keys.add(identity.key);
        } catch (error) {
          if (error.code === "ENOENT") continue;
          console.warn(`[timeline] unreadable collector identity ${base}: ${String(error)}`);
        }
      }
      return [...keys].sort();
    }
  };
}

// src/shared/collectors/ingest-event.ts
var SOFT_BUDGET_MS = 1e3;
function keyOf(event) {
  return sessionKey(event.agent, event.nativeSessionId);
}
function sqliteBusy(error) {
  const value = error;
  return value.code === "SQLITE_BUSY" || value.code === "SQLITE_LOCKED" || typeof value.message === "string" && /database is (?:busy|locked)/i.test(value.message);
}
async function writeWithRetry(write, snapshot) {
  const waits = [25, 75, 150];
  for (let attempt = 0; ; attempt += 1) {
    try {
      write(snapshot);
      return;
    } catch (error) {
      if (!sqliteBusy(error) || attempt === waits.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
}
async function hydrateWithinBudget(hydrate2, events, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("collector soft budget exhausted");
  let timer;
  try {
    return await Promise.race([
      hydrate2(events),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("collector hydration exceeded soft budget")), remaining);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function forwardedEvent(event) {
  return createEvent(withoutIdentity(event), event.observedAt);
}
function resolves(original, candidate) {
  if (candidate.resolvesEventId !== original.eventId || candidate.agent !== original.agent) return false;
  return candidate.nativeSessionId === original.nativeSessionId || candidate.sourceSessionId === original.nativeSessionId;
}
async function processKey(key, deps, deadline) {
  if (Date.now() >= deadline) return { status: "queued", forwarded: [] };
  const journal = createJournal(deps.home);
  const locked = await withSessionLock(deps.home, key, async () => {
    try {
      await journal.prepare(key);
    } catch (error) {
      console.warn(`[timeline] collector migration queued: ${String(error)}`);
      return { status: "queued", forwarded: [] };
    }
    const pending = await journal.pending(key);
    if (pending.length === 0) return { status: "ignored", forwarded: [] };
    let previous;
    try {
      previous = await journal.load(key);
    } catch (error) {
      if (error instanceof CorruptCollectorStateError) console.warn(`[timeline] ${error.message}`);
      else console.warn(`[timeline] failed to load collector state: ${String(error)}`);
      return { status: "queued", forwarded: [] };
    }
    let hydrated;
    try {
      hydrated = await hydrateWithinBudget(deps.hydrate, [
        ...Object.values(previous?.events ?? {}),
        ...pending
      ], deadline);
    } catch (error) {
      console.warn(`[timeline] collector hydration failed: ${String(error)}`);
      return { status: "queued", forwarded: [] };
    }
    const local = hydrated.filter((event) => keyOf(event) === key);
    const crossSession = hydrated.filter((event) => keyOf(event) !== key).map(forwardedEvent);
    const forwarded = /* @__PURE__ */ new Set();
    try {
      for (const event of crossSession) {
        await journal.enqueue(event);
        forwarded.add(keyOf(event));
      }
    } catch (error) {
      console.warn(`[timeline] collector forwarding failed: ${String(error)}`);
      return { status: "queued", forwarded: [] };
    }
    const unresolved = pending.filter((event) => event.unresolvedParent);
    const unresolvedAck = unresolved.filter((event) => crossSession.some((forwarded2) => resolves(event, forwarded2)) || local.some((resolved) => !resolved.unresolvedParent && resolves(event, resolved))).map((event) => event.eventId);
    const hydrationAck = pending.filter((event) => event.needsHydration && !event.resolvesEventId && [...local, ...crossSession].some((completed) => completed.needsHydration === false && resolves(event, completed))).map((event) => event.eventId);
    const retained = new Set(pending.filter((event) => event.unresolvedParent && !unresolvedAck.includes(event.eventId) || event.needsHydration && !event.resolvesEventId && !hydrationAck.includes(event.eventId)).map((event) => event.eventId));
    const reduciblePending = pending.filter((event) => !event.unresolvedParent);
    if (!previous && reduciblePending.length === 0 && local.length === 0) {
      await journal.ack(key, pending.filter((event) => !retained.has(event.eventId)).map((event) => event.eventId));
      return {
        status: retained.size > 0 ? "queued" : "ignored",
        forwarded: [...forwarded]
      };
    }
    const state = reduceEvents(previous, [...reduciblePending, ...local]);
    const snapshot = toSnapshot(state);
    try {
      if (snapshot) await writeWithRetry(deps.write, snapshot);
      await journal.save(key, state);
      await journal.ack(key, pending.filter((event) => !retained.has(event.eventId)).map((event) => event.eventId));
    } catch (error) {
      console.warn(`[timeline] collector snapshot queued: ${String(error)}`);
      return { status: "queued", forwarded: [...forwarded] };
    }
    return {
      status: retained.size > 0 ? "queued" : snapshot ? "written" : "ignored",
      forwarded: [...forwarded]
    };
  });
  return locked.acquired ? locked.value : { status: "queued", forwarded: [] };
}
async function ingestEvents(events, deps) {
  if (events.length === 0) return "ignored";
  const deadline = Date.now() + SOFT_BUDGET_MS;
  const journal = createJournal(deps.home);
  const grouped = /* @__PURE__ */ new Map();
  for (const event of events) {
    await journal.enqueue(event);
    const key = keyOf(event);
    grouped.set(key, [...grouped.get(key) ?? [], event]);
  }
  let aggregate = "ignored";
  const followups = /* @__PURE__ */ new Set();
  for (const key of grouped.keys()) {
    const result = await processKey(key, deps, deadline);
    if (result.status === "queued") aggregate = "queued";
    else if (result.status === "written" && aggregate === "ignored") aggregate = "written";
    result.forwarded.forEach((forwarded) => followups.add(forwarded));
  }
  for (const key of followups) {
    const result = await processKey(key, deps, deadline);
    if (result.status === "queued") aggregate = "queued";
    else if (result.status === "written" && aggregate === "ignored") aggregate = "written";
  }
  return aggregate;
}
async function replayPending(deps) {
  const journal = createJournal(deps.home);
  const deadline = Date.now() + SOFT_BUDGET_MS;
  let written = 0;
  let queued = 0;
  const queue = await journal.keys();
  const seen = /* @__PURE__ */ new Set();
  while (queue.length > 0) {
    const key = queue.shift();
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await processKey(key, deps, deadline);
    if (result.status === "written") written += 1;
    if (result.status === "queued") queued += 1;
    queue.push(...result.forwarded);
  }
  return { written, queued };
}

// src/ingest.ts
var transcriptUsageAgents = /* @__PURE__ */ new Set(["claude", "claude-cli", "codex"]);
var cli = cac("ohmyc-timeline-ingest");
cli.command("", "Ingest a single session into the timeline DB").option("--session-id <id>", "Session UUID (disk-path mode)").option("--transcript-path <path>", "Path to JSONL transcript (disk-path mode)").option("--agent-name <name>", "Agent name for disk-path mode", { default: "claude" }).option("--raw", "Read pre-parsed ParsedSessionData JSON from stdin").option("--hook <host>", "Read native cursor, grok, kimi, zcode, antigravity, or auto hook JSON from stdin").option("--replay-pending", "Replay durable collector events").option("--detect-host", "Print cursor, grok, kimi, zcode, or legacy for hook JSON on stdin").option("--stop", "Archive a large Stop transcript or print the fallback hook route").action(async (options) => {
  if (options.detectHost || options.stop) {
    const mode = options.detectHost ? "--detect-host" : "--stop";
    if (options.detectHost && options.stop || options.raw || options.hook || options.replayPending || options.sessionId || options.transcriptPath) {
      fail(`${mode} cannot be combined with a write mode`);
    }
    const input = await readJsonStdin(mode);
    const host = detectHost(input, process.env);
    const archived = !host && options.stop && await archiveLargeStop(input);
    process.stdout.write(`${archived ? "archived" : host ?? "legacy"}
`);
    return;
  }
  const diskMode = options.sessionId !== void 0 || options.transcriptPath !== void 0;
  const writeModes = [options.raw, options.hook !== void 0, options.replayPending, diskMode].filter(Boolean).length;
  if (writeModes > 1) {
    fail("--hook, --raw, --replay-pending, and disk mode are mutually exclusive");
  }
  if (options.raw) {
    await runRawMode();
    return;
  }
  if (options.hook !== void 0) {
    await runHookMode(options.hook);
    return;
  }
  if (options.replayPending) {
    await runReplayMode();
    return;
  }
  if (!options.sessionId || !options.transcriptPath) {
    console.error("error: --session-id and --transcript-path are required when --raw is not set");
    process.exit(1);
  }
  await runDiskMode(options.sessionId, options.transcriptPath, options.agentName ?? "claude");
});
cli.help();
cli.parse();
async function archiveLargeStop(input) {
  const hook = object2(input);
  if (hook?.hook_event_name !== "Stop" || hook.conversation_id || hook.sessionId || hook.client_type) return false;
  const id = text(hook.session_id);
  const file = text(hook.transcript_path);
  if (!id || !file || !path13.isAbsolute(file)) return false;
  const { PLUGIN_ROOT, CLAUDE_PLUGIN_ROOT, CLAUDE_SESSION_ID, AGENT_HOME } = process.env;
  if (Boolean(PLUGIN_ROOT) === Boolean(CLAUDE_PLUGIN_ROOT)) return false;
  if (PLUGIN_ROOT) {
    const name = path13.basename(file);
    if (!name.startsWith("rollout-") || !name.endsWith(`-${id}.jsonl`)) return false;
  } else {
    if (CLAUDE_SESSION_ID && CLAUDE_SESSION_ID !== id) return false;
    const projects = path13.join(AGENT_HOME || path13.join(os7.homedir(), ".claude"), "projects");
    if (path13.dirname(path13.dirname(file)) !== projects || path13.basename(file) !== id + ".jsonl") return false;
  }
  const stat4 = lstatSync6(file, { throwIfNoEntry: false });
  if (!stat4?.isFile() || stat4.size < LARGE_TRANSCRIPT) return false;
  if (spawnSync("jq", ["-n", "empty"], { stdio: "ignore" }).status !== 0) return false;
  return runDiskMode(id, file, PLUGIN_ROOT ? "codex" : "claude", true);
}
function readSession(sessionId, transcriptPath, agentName, options = {}) {
  const skills = /* @__PURE__ */ new Set();
  const needsCodexJq = options.preserveJq && codexJqGuard(options.resume?.turns);
  let requiresJq = false;
  let hasTurnUsage = false;
  const parsed = parseTranscript(sessionId, transcriptPath, {
    agentName,
    resume: options.resume,
    onCodexRecord(row) {
      if (object2(row)?.type === "turn.completed") hasTurnUsage = true;
      if (needsCodexJq) requiresJq ||= needsCodexJq(row);
      collectCodexReadSkills(row, skills);
    }
  });
  const target = options.raw ?? parsed;
  if (skills.size) target.skills = [.../* @__PURE__ */ new Set([...target.skills ?? [], ...skills])];
  return { parsed, requiresJq, hasTurnUsage };
}
async function runDiskMode(sessionId, transcriptPath, agentName, preserveJq = false, retry = true) {
  const db = openDatabase();
  try {
    let cursor = transcriptUsageAgents.has(agentName) ? transcriptCursor(db, sessionId, transcriptPath, agentName, preserveJq) : void 0;
    let session = readSession(sessionId, transcriptPath, agentName, { preserveJq, resume: cursor?.resume });
    if (cursor && session.hasTurnUsage) {
      if (cursor.resume) session = readSession(sessionId, transcriptPath, agentName, { preserveJq });
      cursor = void 0;
    }
    let { parsed, requiresJq } = session;
    if (requiresJq) return false;
    if (preserveJq && parsed.summarySource === "first_message" && parsed.summary.length === 140 && /[\uD800-\uDBFF]/.test(parsed.summary)) return false;
    if (preserveJq && agentName === "claude") {
      if (parsed.usageDetails?.status === "partial") return false;
      parsed.startedAt = Math.floor(parsed.startedAt / 1e3) * 1e3;
      parsed.endedAt = Math.floor(parsed.endedAt / 1e3) * 1e3;
      parsed.durationMs = parsed.endedAt - parsed.startedAt;
      if (!parsed.turns) parsed.summarySource = "auto";
    }
    if (cursor?.resume && agentName !== "codex" && parsed.usageDetails?.status !== "complete") {
      cursor = void 0;
      parsed = readSession(sessionId, transcriptPath, agentName).parsed;
    }
    await archiveSession(db, parsed, cursor);
    return true;
  } catch (error) {
    if (!retry || error !== staleTranscript) throw error;
  } finally {
    closeDatabase(db);
  }
  return runDiskMode(sessionId, transcriptPath, agentName, preserveJq, false);
}
function applyTranscriptUsage(data) {
  const agentName = data.agentName ?? "";
  if (!transcriptUsageAgents.has(agentName)) return;
  try {
    const { parsed } = readSession(data.sessionId, data.transcriptPath, agentName, { raw: data });
    data.tokensInput = parsed.tokensInput;
    data.tokensOutput = parsed.tokensOutput;
    data.tokensCached = parsed.tokensCached;
    data.usageDetails = parsed.usageDetails;
  } catch {
    data.usageDetails = { events: [], status: "unavailable" };
  }
}
async function runRawMode() {
  const data = await readJsonStdin("--raw");
  applyTranscriptUsage(data);
  const db = openDatabase();
  try {
    await archiveSession(db, data);
  } finally {
    closeDatabase(db);
  }
}
async function archiveSession(db, data, cursor) {
  if (data.agentName === "codex") await applyCodexNames(db, data);
  let carried = cursor?.resume;
  if (data.agentName === "claude" || data.agentName === "claude-cli") {
    if (carried) carried = carryClaudeUsage(db, data, carried);
    applyClaudeTitles(db, data);
  }
  createWriter(db).writeSession(data, cursor?.writeOptions(data, carried) ?? {
    beforeWrite() {
      if (transcriptUsageAgents.has(data.agentName ?? "")) discardCursor(db, data.sessionId);
    }
  });
}
function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}
async function readJsonStdin(mode) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) fail(`${mode} expects JSON on stdin`);
  try {
    return JSON.parse(raw);
  } catch (parseError) {
    fail(`invalid JSON on stdin: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
  }
}
function collectorHome() {
  return process.env.OHMYC_HOME ?? path13.join(os7.homedir(), ".config", "ohmyc");
}
function hydrate(events) {
  const agent = events[0]?.agent;
  if (agent === "cursor") return hydrateCursor(events);
  if (agent === "grok") return hydrateGrok(events);
  if (agent === "kimi") return hydrateKimi(events);
  return Promise.resolve([]);
}
var hookParsers = {
  cursor: parseCursorHook,
  grok: parseGrokHook,
  kimi: parseKimiHook,
  zcode: parseZcodeHook
};
var titleReaders = {
  cursor: cursorTitles,
  zcode: zcodeTitles,
  grok: grokTitles,
  kimi: kimiTitles,
  antigravity: antigravityTitles
};
async function withCollectorWriter(action, source, refresh = false, hookTitle) {
  let db;
  let writer;
  try {
    await action((data) => {
      db ??= openDatabase({ busyTimeoutMs: 100 });
      writer ??= createWriter(db);
      if (data.agentName) {
        const current = source && sessionKey(source.agent, source.nativeSessionId) === data.sessionId;
        const sync = Boolean(current && refresh);
        const fallback = current ? hookTitle : void 0;
        const read = sync || !source || fallback ? titleReaders[data.agentName] : void 0;
        applyCollectorTitles(db, data, read, sync, fallback);
      }
      return writer.writeSession(data, { mode: "snapshot" });
    });
  } finally {
    if (db) closeDatabase(db);
  }
}
async function runHookMode(requestedHost) {
  if (!["cursor", "grok", "kimi", "zcode", "antigravity", "auto"].includes(requestedHost)) {
    fail("--hook must be cursor, grok, kimi, zcode, antigravity, or auto");
  }
  const input = await readJsonStdin("--hook");
  const host = requestedHost === "auto" ? detectHost(input, process.env) : requestedHost;
  if (!host) fail("unable to detect native hook host");
  const home = collectorHome();
  const archive = (events2) => {
    const refresh = host === "antigravity" ? desktopStop(input, events2) : host === "zcode" ? object2(input)?.hookEventName === "Stop" : events2.some((event) => event.needsHydration && !event.unresolvedParent);
    return withCollectorWriter(async (write) => {
      await ingestEvents(events2, { home, hydrate, write });
    }, events2[0], refresh, host === "kimi" ? text(object2(input)?.session_title) : void 0);
  };
  if (host === "antigravity") return runAntigravityHook(input, home, archive);
  const events = await hookParsers[host](input, Date.now());
  if (!events.length) fail(`invalid ${host} hook payload`);
  await archive(events);
}
async function runReplayMode() {
  await withCollectorWriter(async (write) => {
    await replayPending({ home: collectorHome(), hydrate, write });
  });
}
