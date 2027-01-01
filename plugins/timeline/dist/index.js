// @bun
// src/agents/opencode/opencode.ts
import { appendFileSync, mkdirSync } from "fs";
import os from "os";
import path3 from "path";
import { Database } from "bun:sqlite";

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
        if (migrationSql === undefined) {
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
  if (status === "complete" && carriedTokens === undefined) {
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
        upsertSession.run(data.sessionId, data.project, data.agentName, data.startedAt, data.endedAt, data.durationMs, data.turns, data.tokensInput, data.tokensOutput, data.tokensCached, data.summary, data.summarySource, data.transcriptPath, data.fileSize, ingestedAt, data.model, data.tokenStatus ?? "legacy");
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
// src/agents/opencode/assistant.ts
import { createHash as createHash2, randomUUID } from "crypto";
import path2 from "path";

// src/shared/assistant/installation.ts
import { createHash } from "crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "fs";
function managedInstallation(root) {
  try {
    const marker = new URL(".ohmyc-build.json", root);
    const file = lstatSync(marker, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size > 1024)
      return;
    const buildId = JSON.parse(readFileSync(marker, "utf8"))?.buildId;
    if (typeof buildId !== "string" || !/^[A-Za-z0-9._:+-]{1,128}$/.test(buildId))
      return;
    const directory = realpathSync(root);
    const { dev, ino } = statSync(directory, { bigint: true });
    const installationId = createHash("sha256").update(`${directory}
${dev}
${ino}`).digest("hex");
    return { buildId, installationId };
  } catch {
    return;
  }
}

// src/shared/assistant/wire.ts
import { homedir } from "os";
import path from "path";
function replyPreview(value) {
  if (typeof value !== "string")
    return;
  const line = value.trim().replace(/\s+/gu, " ");
  const preview = line.match(/^.{1,180}/u)?.[0].trimEnd();
  if (preview && !/[\uD800-\uDFFF]/u.test(preview))
    return preview;
}
function assistantSocketPath(home = process.env.OHMYC_HOME) {
  return path.join(home || path.join(homedir(), ".config", "ohmyc"), "assistant-events.sock");
}
function encodeAssistantFrame(event) {
  return JSON.stringify({ ...event, v: 1 }) + `
`;
}

// src/agents/opencode/assistant-wire.ts
import { createConnection } from "net";
var opencodeKey = (sessionId) => ({ agent: "opencode", sessionId });
var maxFrameBytes = 1 << 20;
function connectAssistantSocket(options = {}) {
  let socket;
  let retry;
  let closed = false;
  let ready = false;
  let backlog = [];
  let backlogBytes = 0;
  function write(stream, line) {
    if (stream.writableLength + Buffer.byteLength(line) >= maxFrameBytes) {
      stream.destroy();
      return;
    }
    stream.write(line);
  }
  function connect() {
    if (closed)
      return;
    ready = false;
    const stream = createConnection(options.path ?? assistantSocketPath());
    socket = stream;
    stream.unref();
    const handshake = setTimeout(() => stream.destroy(), 5000);
    handshake.unref();
    stream.on("error", () => {});
    stream.once("close", () => {
      clearTimeout(handshake);
      socket = undefined;
      ready = false;
      backlog = [];
      backlogBytes = 0;
      if (!closed) {
        retry = setTimeout(connect, options.retryMs ?? 1500);
        retry.unref();
      }
    });
    stream.once("connect", async () => {
      try {
        const first = await options.snapshot?.();
        if (stream.destroyed)
          return;
        if (first)
          write(stream, encodeAssistantFrame(first));
        for (const line of backlog) {
          if (stream.destroyed)
            return;
          write(stream, line);
        }
        backlog = [];
        backlogBytes = 0;
        clearTimeout(handshake);
        if (stream.destroyed)
          return;
        ready = true;
        options.onReady?.();
      } catch {
        stream.destroy();
      }
    });
  }
  connect();
  return {
    connected: () => Boolean(socket && !socket.connecting && !socket.destroyed),
    send(event) {
      const stream = socket;
      if (!stream || stream.connecting || stream.destroyed)
        return false;
      const line = encodeAssistantFrame(event);
      const bytes = Buffer.byteLength(line);
      if (bytes >= maxFrameBytes)
        return false;
      if (ready) {
        write(stream, line);
        return !stream.destroyed;
      }
      if (backlogBytes + bytes >= maxFrameBytes) {
        stream.destroy();
        return false;
      }
      backlog.push(line);
      backlogBytes += bytes;
      return true;
    },
    close() {
      closed = true;
      clearTimeout(retry);
      socket?.destroy();
    }
  };
}

// src/agents/opencode/title.ts
var defaultTitlePattern = /^(?:New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function isDefaultSessionTitle(title) {
  return !title?.trim() || defaultTitlePattern.test(title);
}
async function renamedRootTitle(ctx, sessionID) {
  const info = await ctx.session.get({ sessionID });
  if (info.id !== sessionID || info.parentID || info.location.directory !== ctx.location.directory)
    return;
  const title = info.title?.trim();
  if (!isDefaultSessionTitle(title))
    return title;
}

// src/agents/opencode/assistant.ts
var installation = managedInstallation(new URL("../", import.meta.url));
var serverID = randomUUID();
function knownRequests(raw) {
  const known = new Map;
  if (!Array.isArray(raw))
    return known;
  for (const entry of raw) {
    if (!Array.isArray(entry))
      continue;
    const [id, request] = entry;
    if (typeof id === "string" && request && typeof request === "object" && "sessionID" in request && typeof request.sessionID === "string" && "occurredAtMs" in request && Number.isSafeInteger(request.occurredAtMs)) {
      known.set(id, { sessionID: request.sessionID, occurredAtMs: request.occurredAtMs });
    }
  }
  return known;
}
function storedTurn(raw) {
  if (!raw || typeof raw !== "object" || !("order" in raw) || !("seq" in raw) || !("finished" in raw) || typeof raw.seq !== "number" || typeof raw.finished !== "boolean")
    return;
  const order = raw.order;
  if (!order || typeof order !== "object" || !("turnId" in order) || !("hostStartedAtMs" in order) || typeof order.turnId !== "string" || typeof order.hostStartedAtMs !== "number")
    return;
  return { order: { turnId: order.turnId, hostStartedAtMs: order.hostStartedAtMs }, seq: raw.seq, finished: raw.finished };
}
function createOpenCodeAssistant(ctx, options) {
  const scope = createHash2("sha256").update(JSON.stringify([ctx.location.directory, ctx.location.workspaceID])).digest("hex").slice(0, 24);
  const sourceId = `opencode:${serverID}:${scope}`;
  const requestsKey = `assistant.requests.${scope}`;
  const controller = new AbortController;
  const restore = ctx.storage.get(requestsKey).then(knownRequests, () => new Map);
  const roots = new Map;
  const turns = new Map;
  const steps = new WeakMap;
  const renameSeq = new Map;
  const remember = (cache, key, value) => {
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > 256) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined)
        cache.delete(oldest);
    }
  };
  const report = (error) => options.log("debug", "OpenCode assistant event unavailable", { error: String(error) });
  const store = (key, value) => ctx.storage.set(key, value).catch(report);
  let requestWrites = Promise.resolve(undefined);
  let watermark = 0;
  function saveRequests(requests) {
    const snapshot2 = [...requests];
    requestWrites = requestWrites.then(() => store(requestsKey, snapshot2));
  }
  async function rootOf(sessionID) {
    const cached = roots.get(sessionID);
    if (cached)
      return cached;
    const seen = new Set;
    let id = sessionID;
    while (!seen.has(id) && seen.size < 32) {
      seen.add(id);
      const session = await ctx.session.get({ sessionID: id });
      if (!session.parentID) {
        remember(roots, sessionID, session);
        return session;
      }
      id = session.parentID;
    }
    throw Error("Cannot resolve OpenCode root session");
  }
  async function approval(request, occurredAtMs) {
    const root = await rootOf(request.sessionID);
    return {
      key: opencodeKey(root.id),
      requestId: request.id,
      summary: request.action.slice(0, 140),
      ...root.id !== request.sessionID ? { subagentSessionId: request.sessionID } : {},
      occurredAtMs
    };
  }
  async function snapshot() {
    const snapshotStartedAtMs = Date.now() - 1;
    watermark = snapshotStartedAtMs;
    const requests = await restore;
    const before = new Map(requests);
    const ids = [...new Set([...before.values()].map((request) => request.sessionID))];
    const pending = (await Promise.all(ids.map((sessionID) => ctx.permission.list({ sessionID })))).flat();
    const activeRequests = await Promise.all(pending.map((request) => approval(request, requests.get(request.id)?.occurredAtMs ?? snapshotStartedAtMs)));
    const active = new Set(activeRequests.map((request) => request.requestId));
    for (const [id, request] of before) {
      if (!active.has(id) && request.occurredAtMs <= snapshotStartedAtMs && requests.get(id) === request)
        requests.delete(id);
    }
    saveRequests(requests);
    return { type: "syncPendingApprovals", agent: "opencode", sourceId, snapshotStartedAtMs, activeRequests };
  }
  const wire = connectAssistantSocket({ ...options, snapshot });
  async function resolveInterrupted(sessionID, eventId, occurredAtMs) {
    const requests = await restore;
    const candidates = [...requests].filter(([, request]) => request.sessionID === sessionID);
    if (!candidates.length)
      return;
    const active = new Set((await ctx.permission.list({ sessionID })).map((request) => request.id));
    const root = await rootOf(sessionID);
    for (const [requestId, request] of candidates) {
      if (active.has(requestId) || requests.get(requestId) !== request)
        continue;
      requests.delete(requestId);
      wire.send({
        type: "approvalResolved",
        eventId: `${eventId}:${requestId}`,
        key: opencodeKey(root.id),
        sourceId,
        requestId,
        outcome: "cancelled",
        occurredAtMs
      });
    }
    saveRequests(requests);
  }
  async function handle(event) {
    if (event.location && (event.location.directory !== ctx.location.directory || ("workspaceID" in event.location) && event.location.workspaceID !== ctx.location.workspaceID))
      return;
    const type = event.type;
    if (type === "session.renamed") {
      const { sessionID: sessionID2 } = event.data;
      const { seq: seq2 } = event.durable;
      if (!wire.connected() || seq2 <= (renameSeq.get(sessionID2) ?? -1))
        return;
      const title = await renamedRootTitle(ctx, sessionID2);
      if (title && wire.send({
        type: "metadataUpdated",
        eventId: event.id,
        key: opencodeKey(sessionID2),
        title,
        occurredAtMs: Math.trunc(event.created)
      }))
        remember(renameSeq, sessionID2, seq2);
      return;
    }
    if (type === "permission.asked" || type === "permission.replied") {
      const requests = await restore;
      if (!event.location) {
        const owner = await ctx.session.get({ sessionID: event.data.sessionID });
        if (owner.location.directory !== ctx.location.directory)
          return;
      }
      if (type === "permission.asked") {
        const request = event.data;
        if (requests.has(request.id))
          return;
        let occurredAtMs2 = Math.trunc(event.created);
        if (occurredAtMs2 <= watermark) {
          const pending = await ctx.permission.list({ sessionID: request.sessionID });
          if (!pending.some((item) => item.id === request.id))
            return;
          occurredAtMs2 = Math.max(Date.now(), watermark + 1);
        }
        requests.set(request.id, { sessionID: request.sessionID, occurredAtMs: occurredAtMs2 });
        saveRequests(requests);
        wire.send({ type: "approvalRequested", eventId: event.id, sourceId, ...await approval(request, occurredAtMs2) });
      } else {
        const { sessionID: sessionID2, requestID, reply } = event.data;
        requests.delete(requestID);
        saveRequests(requests);
        const root2 = await rootOf(sessionID2);
        wire.send({
          type: "approvalResolved",
          eventId: event.id,
          key: opencodeKey(root2.id),
          sourceId,
          requestId: requestID,
          outcome: reply === "reject" ? "denied" : "approved",
          occurredAtMs: Math.trunc(event.created)
        });
      }
      return;
    }
    if (type === "session.step.started" || type === "session.text.ended" || type === "session.step.ended" || type === "session.step.failed") {
      const turn = turns.get(event.data.sessionID);
      if (!turn || turn.finished)
        return;
      const seq2 = event.durable.seq;
      const step = steps.get(turn);
      if (seq2 <= (step?.seq ?? turn.seq))
        return;
      const messageID = event.data.assistantMessageID;
      if (type === "session.step.started") {
        steps.set(turn, { seq: seq2, messageID });
      } else if (!messageID || step?.messageID !== messageID || step.complete) {
        steps.set(turn, { seq: seq2 });
      } else if (type === "session.text.ended") {
        const text = replyPreview(event.data.text);
        step.seq = seq2;
        if (text)
          step.text = step.text ? replyPreview(step.text + " " + text) : text;
      } else if (type === "session.step.ended" && event.data.finish === "stop") {
        steps.set(turn, { ...step, seq: seq2, complete: true });
      } else {
        steps.set(turn, { seq: seq2 });
      }
      return;
    }
    if (type !== "session.execution.started" && type !== "session.execution.succeeded" && type !== "session.execution.failed" && type !== "session.execution.interrupted")
      return;
    const { sessionID } = event.data;
    const root = await ctx.session.get({ sessionID });
    if (root.location.directory !== ctx.location.directory)
      return;
    const occurredAtMs = Math.trunc(event.created);
    if (type === "session.execution.interrupted") {
      await resolveInterrupted(sessionID, event.id, occurredAtMs).catch(report);
    }
    if (root.parentID)
      return;
    const storageKey = `assistant.turn.${sessionID}`;
    const previous = turns.get(sessionID) ?? storedTurn(await ctx.storage.get(storageKey).catch(() => {
      return;
    }));
    const seq = event.durable.seq;
    if (previous && seq <= previous.seq)
      return;
    const base = {
      eventId: event.id,
      key: opencodeKey(sessionID),
      title: root.title,
      cwd: root.location.directory,
      project: path2.basename(root.location.directory),
      occurredAtMs
    };
    if (type === "session.execution.started") {
      const order = { hostStartedAtMs: occurredAtMs, turnId: `${String(seq).padStart(16, "0")}:${event.id}` };
      const turn = { order, seq, finished: false };
      remember(turns, sessionID, turn);
      wire.send({ ...base, ...installation, type: "turnStarted", turnOrder: order });
      await store(storageKey, turn);
    } else if (previous && !previous.finished) {
      const turn = { ...previous, seq, finished: true };
      const step = steps.get(previous);
      const preview = type === "session.execution.succeeded" && step?.complete && step.seq < seq ? step.text : undefined;
      remember(turns, sessionID, turn);
      wire.send({
        ...base,
        type: "turnFinished",
        turnOrder: turn.order,
        ...preview ? { replyPreview: preview } : {},
        outcome: type === "session.execution.succeeded" ? "replied" : type === "session.execution.failed" ? "failed" : "interrupted"
      });
      await store(storageKey, turn);
    }
  }
  const done = (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (controller.signal.aborted)
        break;
      await handle(event).catch(report);
    }
  })().catch((error) => {
    if (!controller.signal.aborted)
      report(error);
  });
  return async () => {
    controller.abort();
    wire.close();
    await done;
    await requestWrites;
  };
}

// src/agents/opencode/v2.ts
var checkpointEvents = new Set([
  "session.inbox.delivered",
  "session.step.ended",
  "session.step.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.renamed",
  "session.skill.activated",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.revert.committed",
  "session.deleted"
]);
var key = (id) => `timeline.v2.session.${id}`;
function normalizeMessages(messages) {
  return messages.flatMap((message) => {
    if (message.type === "compaction" && message.status !== "running" && message.tokens) {
      return [{ info: {
        id: message.id,
        role: "assistant",
        time: message.time,
        modelID: message.status === "completed" ? message.model?.id : undefined,
        tokens: message.tokens
      }, parts: [] }];
    }
    if (message.type !== "user" && message.type !== "assistant")
      return [];
    const info = {
      id: message.id,
      role: message.type,
      time: message.time,
      ...message.type === "assistant" ? { modelID: message.model.id, tokens: message.tokens } : {}
    };
    const parts = message.type === "user" ? [{ id: `${message.id}:text`, messageID: message.id, type: "text", text: message.text }] : message.content.flatMap((part) => part.type !== "tool" || part.state.status === "streaming" ? [] : [{
      id: part.id,
      messageID: message.id,
      type: "tool",
      callID: part.id,
      tool: part.name,
      state: { input: part.state.input }
    }]);
    return [{ info, parts }];
  });
}
function messageSkillNames(message) {
  if (message.type === "skill")
    return [message.name];
  if (message.type === "user")
    return message.skills?.map((skill) => skill.name) ?? [];
  if (message.type !== "assistant")
    return [];
  return message.content.flatMap((part) => {
    if (part.type !== "tool" || part.name !== "skill" || part.state.status !== "completed")
      return [];
    const input = part.state.input;
    return input && typeof input === "object" && "id" in input && typeof input.id === "string" && input.id.trim() ? [input.id] : [];
  });
}
function createOpenCodeV2Runtime(ctx, deps) {
  let tail = Promise.resolve();
  const compacting = new Set;
  const saved = async (id) => await ctx.storage.get(key(id));
  const save = async (id, snapshot) => {
    await ctx.storage.set(key(id), JSON.parse(JSON.stringify(snapshot)));
  };
  async function checkpoint(sessionID, options = {}) {
    if (options.renamed) {
      const title = await renamedRootTitle(ctx, sessionID);
      if (!title)
        return;
      deps.updateTitle(sessionID, title);
      const previous = await saved(sessionID);
      if (previous)
        await save(sessionID, { ...previous, info: { ...previous.info, title } });
      return;
    }
    if (options.compactionFailed)
      compacting.delete(sessionID);
    const loaded = new Map;
    const completedCompactions = new Set;
    async function load(id) {
      const existing = loaded.get(id);
      if (existing)
        return existing;
      const previous = await saved(id);
      if (previous?.deleted || id === sessionID && options.deleted) {
        if (!previous)
          throw new Error("Deleted session has no collected snapshot");
        const snapshot3 = { ...previous, deleted: true };
        loaded.set(id, snapshot3);
        return snapshot3;
      }
      let info;
      let context;
      try {
        [info, context] = await Promise.all([
          ctx.session.get({ sessionID: id }),
          ctx.session.context({ sessionID: id })
        ]);
      } catch (error) {
        if (!previous || !error || typeof error !== "object" || !("_tag" in error) || error._tag !== "Session.NotFoundError")
          throw error;
        const snapshot3 = { ...previous, deleted: true };
        loaded.set(id, snapshot3);
        return snapshot3;
      }
      const compaction = context.findLast((message) => message.type === "compaction" && message.status === "completed")?.id;
      const historyIDs = previous?.historyIDs ?? [];
      const boundary = compaction ? historyIDs.indexOf(compaction) : -1;
      const legacyRoot = !previous && !info.parentID && deps.hasExistingSession(id);
      const complete2 = !legacyRoot && previous?.complete !== false && (!compaction || boundary >= 0 || compacting.has(id));
      const prefix = compaction ? historyIDs.slice(0, boundary >= 0 ? boundary : undefined) : [];
      const prefixIDs = new Set(prefix);
      const retain = (messageID) => prefixIDs.has(messageID);
      const messages = new Map((previous?.messages ?? []).filter((message) => retain(String(message.info.id))).map((message) => [message.info.id, message]));
      for (const message of normalizeMessages(context))
        messages.set(message.info.id, message);
      const skillMessages = new Map((previous?.skillMessages ?? []).filter((message) => retain(message.id)).map((message) => [message.id, message]));
      for (const message of context) {
        const names = messageSkillNames(message);
        if (names.length)
          skillMessages.set(message.id, { id: message.id, names });
      }
      const snapshot2 = {
        info: {
          id: info.id,
          parentID: info.parentID,
          title: isDefaultSessionTitle(info.title) ? previous?.info.title : info.title?.trim(),
          time: info.time,
          model: info.model,
          directory: info.location.directory
        },
        messages: [...messages.values()],
        historyIDs: [...new Set([...prefix, ...context.filter((message) => message.type !== "compaction" || message.status !== "running").map((message) => message.id)])],
        skillMessages: [...skillMessages.values()],
        skills: [...new Set([...skillMessages.values()].flatMap((message) => message.names))],
        children: previous?.children ?? [],
        complete: complete2,
        compaction
      };
      if (compaction && compaction !== previous?.compaction)
        completedCompactions.add(id);
      loaded.set(id, snapshot2);
      return snapshot2;
    }
    let rootID = sessionID;
    let snapshot = await load(rootID);
    if (snapshot.info.directory !== ctx.location.directory)
      return;
    const parents = new Set;
    while (snapshot.info.parentID) {
      if (parents.has(rootID))
        throw new Error("Cyclic OpenCode session parent");
      parents.add(rootID);
      const childID = rootID;
      rootID = String(snapshot.info.parentID);
      snapshot = await load(rootID);
      snapshot.children = [...new Set([...snapshot.children, childID])];
    }
    let complete = true;
    const visited = new Set;
    async function tree(id) {
      if (visited.has(id))
        throw new Error("Cyclic OpenCode session tree");
      visited.add(id);
      const node = await load(id);
      complete &&= node.complete;
      return { info: node.info, messages: node.messages, skills: node.skills, children: await Promise.all(node.children.map(tree)) };
    }
    const root = await tree(rootID);
    for (const [id, node] of loaded) {
      await save(id, node);
      if (completedCompactions.has(id))
        compacting.delete(id);
    }
    if (options.compacting)
      compacting.add(sessionID);
    if (!complete) {
      if (!snapshot.deleted && root.info.title)
        deps.updateTitle(rootID, root.info.title);
      deps.log("warn", "OpenCode v2 history incomplete; preserving existing Timeline statistics", { sessionID: rootID });
      return;
    }
    await deps.writeTree(root);
  }
  function enqueue(sessionID, options) {
    tail = tail.then(() => checkpoint(sessionID, options)).catch((error) => {
      deps.log("error", "OpenCode v2 checkpoint failed", { sessionID, error: error instanceof Error ? error.message : String(error) });
    });
    return tail;
  }
  return {
    handleEvent(event) {
      if (!checkpointEvents.has(event.type) || event.location && event.location.directory !== ctx.location.directory)
        return Promise.resolve();
      const data = event.data;
      if (!data?.sessionID)
        return Promise.resolve();
      return enqueue(data.sessionID, {
        renamed: event.type === "session.renamed",
        deleted: event.type === "session.deleted",
        compactionFailed: event.type === "session.compaction.failed"
      });
    },
    beforeCompaction: (sessionID) => enqueue(sessionID, { compacting: true }),
    dispose: () => tail
  };
}

// src/agents/opencode/opencode.ts
var LOG_FILE = path3.join(os.tmpdir(), "timeline-plugin.log");
function responseData(label, response) {
  if (response.error || response.data === undefined) {
    throw new Error(`${label} failed: ${JSON.stringify(response.error ?? "missing data")}`);
  }
  return response.data;
}
function createSessionTreeLoader(client) {
  const session = client.session;
  return async (observedSessionId) => {
    const nodes = new Map;
    function loadNode(sessionId, knownInfo) {
      const existing = nodes.get(sessionId);
      if (existing)
        return existing;
      const node = Promise.all([
        knownInfo ? Promise.resolve({ data: knownInfo }) : session.get({ path: { id: sessionId }, url: "/session/{id}" }),
        session.messages({ path: { id: sessionId }, url: "/session/{id}/message" }),
        session.children({ path: { id: sessionId }, url: "/session/{id}/children" })
      ]).then(async ([infoResponse, messagesResponse, childrenResponse]) => {
        const info = responseData("session.get", infoResponse);
        const messages = responseData("session.messages", messagesResponse);
        const childInfos = responseData("session.children", childrenResponse);
        const children = await Promise.all(childInfos.map((child) => loadNode(String(child.id), child)));
        return { info, messages, children };
      });
      nodes.set(sessionId, node);
      node.catch(() => {
        if (nodes.get(sessionId) === node)
          nodes.delete(sessionId);
      });
      return node;
    }
    const observed = await loadNode(observedSessionId);
    if (!observed.info.parentID)
      return observed;
    let rootInfo = observed.info;
    while (rootInfo.parentID) {
      rootInfo = responseData("session.get", await session.get({ path: { id: String(rootInfo.parentID) }, url: "/session/{id}" }));
    }
    return loadNode(String(rootInfo.id), rootInfo);
  };
}
function log(level, message, extra) {
  const entry = `[${new Date().toISOString()}] [${level}] ${message}${extra ? ` ${JSON.stringify(extra)}` : ""}
`;
  try {
    appendFileSync(LOG_FILE, entry);
  } catch {
    console.log(entry);
  }
}
function getDbPath() {
  const home = process.env.OHMYC_HOME || path3.join(os.homedir(), ".config", "ohmyc");
  return path3.join(home, "timeline.db");
}
function ensureDb() {
  const dbPath = getDbPath();
  mkdirSync(path3.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  ensureSchema(db);
  return db;
}
function ensureSchema(db) {
  migrate({
    exec: (sql) => db.exec(sql),
    prepare: (sql) => db.query(sql),
    transaction: (fn) => () => db.transaction(fn).immediate()
  });
}
function createOpenCodeWriter(db) {
  const writer = createWriter(db);
  return {
    writeSession(data) {
      if (data.summarySource === "first_message" || data.summary === "(untitled session)") {
        const saved = db.query(`
          SELECT summary FROM sessions
          WHERE session_id = ? AND agent_name = 'opencode' AND summary_source = 'auto'
        `).get(data.sessionId)?.summary;
        if (saved && saved !== "(untitled session)" && !isDefaultSessionTitle(saved)) {
          return writer.writeSession({ ...data, summary: saved, summarySource: "auto" });
        }
      }
      return writer.writeSession(data);
    },
    hasExistingSession: (id) => Boolean(db.query("SELECT 1 FROM sessions WHERE session_id = ?").get(id)),
    updateTitle(id, title) {
      if (isDefaultSessionTitle(title))
        return;
      db.query(`
        UPDATE sessions SET summary = ?, summary_source = 'auto'
        WHERE session_id = ? AND agent_name = 'opencode'
          AND (summary IS NOT ? OR summary_source <> 'auto')
      `).run(title, id, title);
    }
  };
}
function keyed(sessionId, id) {
  return `${sessionId}:${id}`;
}
function createAccumulator(sessionId, project = "unknown") {
  const now = Date.now();
  return {
    sessionId,
    project,
    startedAt: now,
    endedAt: now,
    title: null,
    sessionModel: null,
    messages: new Map,
    textParts: new Map,
    toolCalls: new Map,
    toolPartIndex: new Map,
    taskHookAliases: new Map,
    liveMessageKeys: new Set,
    livePartKeys: new Set,
    liveToolCallKeys: new Set,
    messageTombstones: new Set,
    partTombstones: new Set,
    liveRootMetadataFields: new Set,
    legacySkills: new Set,
    dirty: false,
    checkpointPending: false,
    hydrated: false
  };
}
function getProjectName(input) {
  if (input.project?.worktree) {
    return path3.basename(input.project.worktree);
  }
  if (input.directory) {
    return path3.basename(input.directory);
  }
  return "unknown";
}
function toParsedSessionData(acc) {
  const messages = [...acc.messages.values()];
  const userMessages = messages.filter((message) => message.role === "user");
  const assistantMessages = messages.filter((message) => message.role === "assistant");
  const rootUserMessages = userMessages.filter((message) => message.sessionId === acc.sessionId).sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId));
  const firstText = rootUserMessages.flatMap((message) => [...acc.textParts.values()].filter((part) => part.sessionId === acc.sessionId && part.messageId === message.messageId).filter((part) => !part.synthetic && !part.ignored && part.text.trim()).sort((a, b) => a.partId.localeCompare(b.partId)).map((part) => part.text.trim()))[0];
  const explicitTitle = isDefaultSessionTitle(acc.title) ? null : acc.title.trim();
  const summary = explicitTitle ?? firstText ?? "(untitled session)";
  const tokensInput = assistantMessages.reduce((sum, message) => sum + message.tokens.input, 0);
  const tokensOutput = assistantMessages.reduce((sum, message) => sum + message.tokens.output, 0);
  const tokensCached = assistantMessages.reduce((sum, message) => sum + message.tokens.cached, 0);
  const latestAssistant = assistantMessages.sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId)).at(-1);
  const toolCounts = new Map;
  const skills = new Set(acc.legacySkills);
  for (const call of acc.toolCalls.values()) {
    toolCounts.set(call.toolName, (toolCounts.get(call.toolName) ?? 0) + 1);
    if ((call.toolName === "Skill" || call.toolName === "skill") && typeof call.args.name === "string") {
      skills.add(call.args.name);
    }
  }
  const usageEvents = assistantMessages.filter((message) => message.usageAt !== null).map((message) => ({
    eventKey: JSON.stringify([message.sessionId, message.messageId]),
    occurredAt: message.usageAt,
    tokensInput: message.tokens.input,
    tokensOutput: message.tokens.output,
    tokensCached: message.tokens.cached,
    model: message.model
  }));
  return {
    usageDetails: {
      status: usageEvents.length !== assistantMessages.length ? "partial" : usageEvents.length ? "complete" : "unavailable",
      events: usageEvents
    },
    sessionId: acc.sessionId,
    project: acc.project,
    agentName: "opencode",
    startedAt: acc.startedAt,
    endedAt: acc.endedAt,
    durationMs: acc.endedAt - acc.startedAt,
    turns: userMessages.length,
    tokensInput,
    tokensOutput,
    tokensCached,
    summary,
    summarySource: explicitTitle || !firstText ? "auto" : "first_message",
    transcriptPath: `opencode://${acc.sessionId}`,
    fileSize: 0,
    tools: [...toolCounts.entries()].map(([toolName, callCount]) => ({ toolName, callCount })),
    skills: [...skills],
    model: latestAssistant?.model ?? acc.sessionModel
  };
}
function getEventSessionID(event) {
  const properties = event.properties;
  return properties?.sessionID ?? properties?.info?.sessionID ?? properties?.info?.session_id ?? properties?.part?.sessionID ?? properties?.part?.session_id ?? properties?.info?.id;
}
function createEventHandler(deps) {
  const sessions = new Map;
  const childToParent = new Map;
  const rootSessionIds = new Set;
  const queues = new Map;
  const hydrations = new Map;
  let routingTail = Promise.resolve();
  let legacyCallCount = 0;
  function enqueue(rootId, work) {
    const previous = queues.get(rootId) ?? Promise.resolve();
    const current = previous.catch(() => {
      return;
    }).then(work);
    queues.set(rootId, current);
    return current.finally(() => {
      if (queues.get(rootId) === current)
        queues.delete(rootId);
    });
  }
  function canCheckpoint(acc) {
    if (!rootSessionIds.has(acc.sessionId)) {
      deps.log("warn", "Skipped non-root OpenCode checkpoint", { sessionID: acc.sessionId });
      return false;
    }
    return true;
  }
  async function checkpoint(acc) {
    acc.checkpointPending = true;
    if (!canCheckpoint(acc))
      return false;
    acc.endedAt = Date.now();
    try {
      deps.writer.writeSession(toParsedSessionData(acc));
      acc.dirty = false;
      acc.checkpointPending = false;
      return true;
    } catch (error) {
      acc.dirty = true;
      deps.log("error", "Failed to write OpenCode checkpoint", {
        sessionID: acc.sessionId,
        error: error instanceof Error ? error.message : String(error)
      });
      return false;
    }
  }
  function getRootSessionID(sessionID) {
    let rootID = sessionID;
    const visited = new Set;
    while (childToParent.has(rootID) && !visited.has(rootID)) {
      visited.add(rootID);
      rootID = childToParent.get(rootID);
    }
    return rootID;
  }
  function getAccumulator(sessionId) {
    const targetId = getRootSessionID(sessionId);
    let acc = sessions.get(targetId);
    if (!acc) {
      acc = createAccumulator(targetId, deps.project);
      sessions.set(targetId, acc);
    }
    return acc;
  }
  function isChild(sessionId) {
    return childToParent.has(sessionId);
  }
  function putToolCall(acc, value, callKey = keyed(value.sessionId, value.callId), source = "live") {
    const partKey = value.partId ? keyed(value.sessionId, value.partId) : null;
    if (source === "hydrated" && (partKey !== null && (acc.livePartKeys.has(partKey) || acc.partTombstones.has(partKey)) || value.messageId !== null && acc.messageTombstones.has(keyed(value.sessionId, value.messageId))))
      return;
    const existing = acc.toolCalls.get(callKey);
    if (source === "hydrated" && acc.liveToolCallKeys.has(callKey) && existing) {
      const messageId = existing.messageId ?? value.messageId;
      const partId = existing.partId ?? value.partId;
      acc.toolCalls.set(callKey, { ...existing, messageId, partId });
      if (partId)
        acc.toolPartIndex.set(keyed(value.sessionId, partId), callKey);
      acc.dirty = true;
      return;
    }
    if (source === "live") {
      acc.liveToolCallKeys.add(callKey);
      if (partKey !== null)
        acc.partTombstones.delete(partKey);
    }
    acc.toolCalls.set(callKey, { ...existing, ...value });
    if (partKey !== null)
      acc.toolPartIndex.set(partKey, callKey);
    acc.dirty = true;
  }
  function isTaskTool(toolName) {
    return typeof toolName === "string" && toolName.toLowerCase() === "task";
  }
  function reconcileTaskHookAlias(acc, sessionID, part) {
    const partId = String(part.id);
    const callId = String(part.callID);
    const partKey = keyed(sessionID, partId);
    const callKey = keyed(sessionID, callId);
    const alias = acc.toolCalls.get(partKey);
    const canonical = acc.toolCalls.get(callKey);
    if (partKey === callKey || !isTaskTool(part.tool) || canonical && !isTaskTool(canonical.toolName) || alias && isTaskTool(alias.toolName) && alias.partId !== null)
      return;
    if (alias && isTaskTool(alias.toolName)) {
      acc.toolCalls.delete(partKey);
      acc.liveToolCallKeys.delete(partKey);
      acc.toolCalls.set(callKey, {
        ...canonical,
        ...alias,
        callId,
        messageId: part.messageID === undefined ? null : String(part.messageID),
        partId
      });
      acc.liveToolCallKeys.add(callKey);
    }
    acc.taskHookAliases.set(partKey, callKey);
    const existing = acc.toolCalls.get(callKey);
    return acc.liveToolCallKeys.has(callKey) ? existing?.args : undefined;
  }
  function getArgs(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }
  function putMessageSnapshot(acc, sessionID, info, source = "live") {
    if (!info || info.role !== "user" && info.role !== "assistant" || info.id === undefined)
      return;
    const messageKey = keyed(sessionID, String(info.id));
    if (source === "hydrated" && (acc.liveMessageKeys.has(messageKey) || acc.messageTombstones.has(messageKey)))
      return;
    const cache = info.tokens?.cache;
    const snapshot = {
      sessionId: sessionID,
      messageId: String(info.id),
      role: info.role,
      createdAt: Number(info.time?.created ?? Date.now()),
      usageAt: typeof info.time?.created === "number" && Number.isSafeInteger(info.time.created) ? info.time.created : null,
      model: info.modelID ? String(info.modelID) : null,
      tokens: {
        input: Number(info.tokens?.input ?? 0),
        output: Number(info.tokens?.output ?? 0) + Number(info.tokens?.reasoning ?? 0),
        cached: Number(cache?.read ?? 0) + Number(cache?.write ?? 0)
      }
    };
    if (source === "live") {
      acc.liveMessageKeys.add(messageKey);
      acc.messageTombstones.delete(messageKey);
    }
    acc.messages.set(messageKey, snapshot);
    acc.dirty = true;
  }
  function putPartSnapshot(acc, sessionID, part, source = "live") {
    if (part?.type === "text" && part.id !== undefined && part.messageID !== undefined) {
      const partKey = keyed(sessionID, String(part.id));
      const messageKey = keyed(sessionID, String(part.messageID));
      if (source === "hydrated" && (acc.livePartKeys.has(partKey) || acc.partTombstones.has(partKey) || acc.messageTombstones.has(messageKey)))
        return;
      const snapshot = {
        sessionId: sessionID,
        partId: String(part.id),
        messageId: String(part.messageID),
        text: String(part.text ?? ""),
        synthetic: Boolean(part.synthetic),
        ignored: Boolean(part.ignored)
      };
      if (source === "live") {
        acc.livePartKeys.add(partKey);
        acc.partTombstones.delete(partKey);
      }
      acc.textParts.set(partKey, snapshot);
      acc.dirty = true;
    } else if (part?.type === "tool" && part.id !== undefined && part.callID !== undefined && part.tool !== undefined) {
      const partKey = keyed(sessionID, String(part.id));
      const messageKey = part.messageID === undefined ? null : keyed(sessionID, String(part.messageID));
      if (source === "hydrated" && (acc.livePartKeys.has(partKey) || acc.partTombstones.has(partKey) || messageKey !== null && acc.messageTombstones.has(messageKey)))
        return;
      if (source === "live") {
        acc.livePartKeys.add(partKey);
        acc.partTombstones.delete(partKey);
      }
      const liveArgs = reconcileTaskHookAlias(acc, sessionID, part);
      putToolCall(acc, {
        sessionId: sessionID,
        callId: String(part.callID),
        toolName: String(part.tool),
        args: liveArgs ?? getArgs(part.state?.input),
        messageId: part.messageID === undefined ? null : String(part.messageID),
        partId: String(part.id)
      }, keyed(sessionID, String(part.callID)), source);
    }
  }
  function applyRootMetadata(acc, info, source) {
    function assign(field, value) {
      if (source === "hydrated" && acc.liveRootMetadataFields.has(field))
        return;
      if (field === "title")
        acc.title = value;
      else if (field === "startedAt")
        acc.startedAt = value;
      else if (field === "endedAt")
        acc.endedAt = value;
      else
        acc.sessionModel = value;
      if (source === "live")
        acc.liveRootMetadataFields.add(field);
    }
    if (!isDefaultSessionTitle(info.title))
      assign("title", info.title.trim());
    if (info.time?.created !== undefined)
      assign("startedAt", Number(info.time.created));
    if (info.time?.updated !== undefined)
      assign("endedAt", Number(info.time.updated));
    if (info.model?.id)
      assign("sessionModel", String(info.model.id));
    else if (info.modelID)
      assign("sessionModel", String(info.modelID));
  }
  function collectHydratedNodes(tree) {
    const nodes = [];
    function visit(node) {
      if (!node.info?.id)
        throw new Error("Hydrated OpenCode session is missing an ID");
      nodes.push({ sessionID: String(node.info.id), node });
      for (const child of node.children)
        visit(child);
    }
    visit(tree);
    return nodes;
  }
  function mergeAccumulator(target, source) {
    for (const [key2, value] of source.messages) {
      if (!target.messages.has(key2))
        target.messages.set(key2, value);
    }
    for (const [key2, value] of source.textParts) {
      if (!target.textParts.has(key2))
        target.textParts.set(key2, value);
    }
    for (const [key2, value] of source.toolCalls) {
      if (!target.toolCalls.has(key2))
        target.toolCalls.set(key2, value);
    }
    for (const [key2, value] of source.toolPartIndex) {
      if (!target.toolPartIndex.has(key2))
        target.toolPartIndex.set(key2, value);
    }
    for (const [key2, value] of source.taskHookAliases) {
      target.taskHookAliases.set(key2, value);
    }
    for (const key2 of source.liveMessageKeys)
      target.liveMessageKeys.add(key2);
    for (const key2 of source.livePartKeys)
      target.livePartKeys.add(key2);
    for (const key2 of source.liveToolCallKeys)
      target.liveToolCallKeys.add(key2);
    for (const key2 of source.messageTombstones)
      target.messageTombstones.add(key2);
    for (const key2 of source.partTombstones)
      target.partTombstones.add(key2);
    for (const skill of source.legacySkills)
      target.legacySkills.add(skill);
    target.dirty ||= source.dirty;
    target.checkpointPending ||= source.checkpointPending;
  }
  function clearSessionTombstones(acc, sessionID) {
    const prefix = `${sessionID}:`;
    for (const key2 of acc.messageTombstones) {
      if (key2.startsWith(prefix))
        acc.messageTombstones.delete(key2);
    }
    for (const key2 of acc.partTombstones) {
      if (key2.startsWith(prefix))
        acc.partTombstones.delete(key2);
    }
  }
  function clearTaskHookAliases(acc, sessionID) {
    const prefix = `${sessionID}:`;
    for (const key2 of acc.taskHookAliases.keys()) {
      if (key2.startsWith(prefix))
        acc.taskHookAliases.delete(key2);
    }
  }
  function mergeHydratedTree(tree, observedSessionID) {
    const nodes = collectHydratedNodes(tree);
    const rootSessionID = nodes[0].sessionID;
    const acc = getAccumulator(rootSessionID);
    const migratedSessionIDs = new Set([...nodes.map(({ sessionID }) => sessionID), observedSessionID]);
    for (const sessionID of migratedSessionIDs) {
      const source = sessions.get(sessionID);
      if (source && source !== acc) {
        mergeAccumulator(acc, source);
        sessions.delete(sessionID);
      }
    }
    for (const { sessionID } of nodes.slice(1))
      childToParent.set(sessionID, rootSessionID);
    if (observedSessionID !== rootSessionID)
      childToParent.set(observedSessionID, rootSessionID);
    applyRootMetadata(acc, tree.info, "hydrated");
    acc.dirty = true;
    for (const { sessionID, node } of nodes) {
      for (const message of node.messages)
        putMessageSnapshot(acc, sessionID, message.info, "hydrated");
      for (const skill of node.skills ?? [])
        acc.legacySkills.add(skill);
    }
    for (const { sessionID, node } of nodes) {
      for (const message of node.messages) {
        for (const part of message.parts)
          putPartSnapshot(acc, sessionID, part, "hydrated");
      }
    }
    acc.hydrated = true;
    rootSessionIds.add(rootSessionID);
    return rootSessionID;
  }
  function ensureRootRoute(sessionID) {
    const knownRoot = getRootSessionID(sessionID);
    if (rootSessionIds.has(knownRoot) || sessions.get(knownRoot)?.hydrated) {
      return Promise.resolve(knownRoot);
    }
    const existing = hydrations.get(sessionID);
    if (existing)
      return existing;
    const hydration = deps.loadSessionTree(sessionID).then((tree) => mergeHydratedTree(tree, sessionID)).catch((error) => {
      deps.log("warn", "OpenCode session hydration failed", {
        sessionID,
        error: error instanceof Error ? error.message : String(error)
      });
      return getRootSessionID(sessionID);
    });
    hydrations.set(sessionID, hydration);
    hydration.finally(() => {
      if (hydrations.get(sessionID) === hydration)
        hydrations.delete(sessionID);
    });
    return hydration;
  }
  function routeAndEnqueue(sessionID, work, metadataOnly = false) {
    let queued = Promise.resolve();
    const routed = routingTail.catch(() => {
      return;
    }).then(async () => {
      const known = getRootSessionID(sessionID);
      const skipHydrationForArchivedUpdate = metadataOnly && !rootSessionIds.has(known) && !sessions.get(known)?.checkpointPending && deps.writer.hasExistingSession(known);
      const rootID = skipHydrationForArchivedUpdate ? known : await ensureRootRoute(sessionID);
      queued = enqueue(rootID, () => work(rootID));
    });
    routingTail = routed.catch(() => {
      return;
    });
    return routed.then(() => queued);
  }
  async function recordToolCall(hookInput, args) {
    await routeAndEnqueue(hookInput.sessionID, async () => {
      const acc = getAccumulator(hookInput.sessionID);
      const realCallID = typeof hookInput.callID === "string" && hookInput.callID ? hookInput.callID : null;
      const directCallID = realCallID ?? `legacy-${++legacyCallCount}`;
      const directCallKey = realCallID ? keyed(hookInput.sessionID, realCallID) : Symbol(`legacy-tool-call:${directCallID}`);
      const taskAlias = realCallID && isTaskTool(hookInput.tool) ? acc.taskHookAliases.get(keyed(hookInput.sessionID, realCallID)) : undefined;
      const callKey = taskAlias && acc.toolCalls.has(taskAlias) ? taskAlias : directCallKey;
      const existing = acc.toolCalls.get(callKey);
      putToolCall(acc, {
        sessionId: hookInput.sessionID,
        callId: existing?.callId ?? directCallID,
        toolName: hookInput.tool,
        args,
        messageId: existing?.messageId ?? null,
        partId: existing?.partId ?? null
      }, callKey);
    });
  }
  return {
    sessions,
    childToParent,
    handler: ({ event }) => {
      const sessionID = getEventSessionID(event);
      if (!sessionID)
        return Promise.resolve();
      const info = event.properties?.info;
      if (event.type === "session.updated" && (info?.parentID || info?.id && info.id !== sessionID)) {
        return Promise.resolve();
      }
      const metadataOnly = event.type === "session.updated" && info?.id === sessionID;
      const parentID = event.type === "session.created" ? info?.parentID : undefined;
      if (parentID) {
        const rootParentID = getRootSessionID(parentID);
        childToParent.set(sessionID, rootParentID);
        deps.log("debug", "Subagent session detected", { sessionID, parentID: rootParentID });
      }
      const isNewRoot = event.type === "session.created" && !parentID;
      if (isNewRoot)
        rootSessionIds.add(sessionID);
      return routeAndEnqueue(sessionID, async () => {
        try {
          const acc = getAccumulator(sessionID);
          if (isNewRoot) {
            acc.hydrated = true;
          }
          switch (event.type) {
            case "session.created":
            case "session.updated": {
              if (info && !isChild(sessionID)) {
                applyRootMetadata(acc, info, "live");
                if (!metadataOnly)
                  acc.dirty = true;
                else if (!acc.checkpointPending && info.title?.trim())
                  deps.writer.updateTitle(sessionID, info.title.trim());
              }
              if (event.type === "session.updated" && acc.checkpointPending)
                await checkpoint(acc);
              break;
            }
            case "session.idle": {
              if (isChild(sessionID)) {
                if (acc.dirty || acc.checkpointPending)
                  await checkpoint(acc);
                return;
              }
              await checkpoint(acc);
              break;
            }
            case "session.deleted": {
              if (isChild(sessionID)) {
                clearSessionTombstones(acc, sessionID);
                clearTaskHookAliases(acc, sessionID);
                childToParent.delete(sessionID);
                return;
              }
              const checkpointed = await checkpoint(acc);
              if (checkpointed) {
                clearTaskHookAliases(acc, sessionID);
                sessions.delete(sessionID);
                for (const [childID, rootID] of childToParent) {
                  if (rootID === sessionID)
                    childToParent.delete(childID);
                }
                rootSessionIds.delete(sessionID);
              }
              break;
            }
            case "session.error": {
              if (isChild(sessionID)) {
                if (acc.dirty || acc.checkpointPending)
                  await checkpoint(acc);
                return;
              }
              await checkpoint(acc);
              break;
            }
            case "message.updated": {
              const info2 = event.properties?.info || event.properties?.message;
              putMessageSnapshot(acc, sessionID, info2);
              break;
            }
            case "message.part.updated": {
              const part = event.properties?.part;
              putPartSnapshot(acc, sessionID, part);
              break;
            }
            case "message.part.removed": {
              const partID = event.properties?.partID;
              if (partID === undefined)
                break;
              const partKey = keyed(sessionID, String(partID));
              const callKey = acc.toolPartIndex.get(partKey);
              if (callKey) {
                acc.toolCalls.delete(callKey);
                acc.liveToolCallKeys.delete(callKey);
              }
              acc.taskHookAliases.delete(partKey);
              acc.toolPartIndex.delete(partKey);
              acc.textParts.delete(partKey);
              acc.livePartKeys.delete(partKey);
              acc.partTombstones.add(partKey);
              acc.dirty = true;
              break;
            }
            case "message.removed": {
              const messageID = event.properties?.messageID;
              if (messageID === undefined)
                break;
              const normalizedMessageID = String(messageID);
              const messageKey = keyed(sessionID, normalizedMessageID);
              let removed = acc.messages.delete(messageKey);
              acc.liveMessageKeys.delete(messageKey);
              acc.messageTombstones.add(messageKey);
              for (const [partKey, part] of acc.textParts) {
                if (part.sessionId === sessionID && part.messageId === normalizedMessageID) {
                  acc.textParts.delete(partKey);
                  acc.livePartKeys.delete(partKey);
                  acc.partTombstones.add(partKey);
                  removed = true;
                }
              }
              for (const [callKey, call] of acc.toolCalls) {
                if (call.sessionId === sessionID && call.messageId === normalizedMessageID) {
                  acc.toolCalls.delete(callKey);
                  acc.liveToolCallKeys.delete(callKey);
                  if (call.partId) {
                    const partKey = keyed(sessionID, call.partId);
                    acc.taskHookAliases.delete(partKey);
                    acc.toolPartIndex.delete(partKey);
                    acc.livePartKeys.delete(partKey);
                    acc.partTombstones.add(partKey);
                  }
                  removed = true;
                }
              }
              acc.dirty = removed || acc.messageTombstones.has(messageKey);
              break;
            }
          }
        } catch (error) {
          deps.log("error", "Event handler error", { error: error instanceof Error ? error.message : String(error) });
        }
      }, metadataOnly);
    },
    toolExecuteBefore: async (hookInput, hookOutput) => {
      try {
        await recordToolCall(hookInput, getArgs(hookOutput?.args));
      } catch (error) {
        deps.log("error", "Tool execute error", { error: error instanceof Error ? error.message : String(error) });
      }
    },
    toolExecuteAfter: async (hookInput, _hookOutput) => {
      try {
        const args = getArgs(hookInput.args);
        if (typeof hookInput.callID === "string" && hookInput.callID) {
          await recordToolCall(hookInput, args);
        } else if (hookInput.tool === "Skill" || hookInput.tool === "skill") {
          await routeAndEnqueue(hookInput.sessionID, async () => {
            const acc = getAccumulator(hookInput.sessionID);
            if (typeof args.name === "string") {
              acc.legacySkills.add(args.name);
              acc.dirty = true;
            }
          });
        }
      } catch (error) {
        deps.log("error", "Tool execute error", { error: error instanceof Error ? error.message : String(error) });
      }
    },
    dispose: async () => {
      await routingTail.catch(() => {
        return;
      });
      const pendingQueues = [...new Set(queues.values())];
      await Promise.allSettled(pendingQueues);
      const dirtyRoots = [...sessions.values()].filter((acc) => acc.dirty);
      await Promise.all(dirtyRoots.map((acc) => checkpoint(acc)));
      for (const acc of sessions.values())
        acc.taskHookAliases.clear();
      queues.clear();
      sessions.clear();
      childToParent.clear();
      rootSessionIds.clear();
      hydrations.clear();
    }
  };
}
async function disposeTimelineRuntime(disposeRuntime, close) {
  try {
    await disposeRuntime();
  } finally {
    close();
  }
}
function createTimelineHooks(input) {
  const runtime = createEventHandler({
    project: input.project,
    writer: input.writer,
    log,
    loadSessionTree: createSessionTreeLoader(input.client)
  });
  return {
    event: runtime.handler,
    "tool.execute.before": runtime.toolExecuteBefore,
    "tool.execute.after": runtime.toolExecuteAfter,
    dispose: () => disposeTimelineRuntime(runtime.dispose, input.close)
  };
}
var TimelinePlugin = async (input) => {
  const project = getProjectName(input);
  let db;
  let writer;
  try {
    db = ensureDb();
    writer = createOpenCodeWriter(db);
  } catch (error) {
    log("error", "Database init failed", { error: error instanceof Error ? error.message : String(error) });
    return {};
  }
  return createTimelineHooks({
    project,
    writer,
    client: input.client,
    close: () => db?.close()
  });
};
async function setupOpenCodeV2(ctx) {
  const db = ensureDb();
  const writer = createOpenCodeWriter(db);
  const runtime = createOpenCodeV2Runtime(ctx, {
    log,
    hasExistingSession: writer.hasExistingSession,
    updateTitle: writer.updateTitle,
    writeTree: async (tree) => {
      const handler = createEventHandler({
        project: path3.basename(tree.info.directory),
        writer,
        log,
        loadSessionTree: async () => tree
      });
      await handler.handler({ event: { type: "session.idle", properties: { sessionID: tree.info.id } } });
      await handler.dispose();
    }
  });
  const controller = new AbortController;
  let events;
  try {
    await ctx.session.hook("compaction", (event) => runtime.beforeCompaction(event.sessionID));
    events = (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal }))
        await runtime.handleEvent(event);
    })().catch((error) => {
      if (!controller.signal.aborted)
        log("error", "OpenCode v2 event subscription failed", { error: String(error) });
    });
  } catch (error) {
    controller.abort();
    await disposeTimelineRuntime(runtime.dispose, () => db.close());
    throw error;
  }
  let stopAssistant;
  try {
    stopAssistant = createOpenCodeAssistant(ctx, { log });
  } catch (error) {
    log("debug", "OpenCode assistant unavailable", { error: String(error) });
  }
  return async () => {
    controller.abort();
    const assistantStopped = stopAssistant?.();
    await events;
    await disposeTimelineRuntime(runtime.dispose, () => db.close());
    await assistantStopped?.catch((error) => log("debug", "OpenCode assistant cleanup failed", { error: String(error) }));
  };
}
var opencode_default = {
  id: "ohmyc.timeline",
  setup: setupOpenCodeV2,
  server: TimelinePlugin
};
export {
  setupOpenCodeV2,
  isDefaultSessionTitle,
  disposeTimelineRuntime,
  opencode_default as default,
  createTimelineHooks,
  createSessionTreeLoader,
  createEventHandler,
  createAccumulator,
  TimelinePlugin
};
