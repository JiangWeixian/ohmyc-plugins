// src/agents/claude/assistant.ts
import { spawn } from "node:child_process";
import { readFileSync as readFileSync2, statSync } from "node:fs";
import { createConnection as createConnection2 } from "node:net";
import path3 from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// src/shared/assistant/wire.ts
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
function replyPreview(value) {
  if (typeof value !== "string") return;
  const line = value.trim().replace(/\s+/gu, " ");
  const preview = line.match(/^.{1,180}/u)?.[0].trimEnd();
  if (preview && !/[\uD800-\uDFFF]/u.test(preview)) return preview;
}
function assistantSocketPath(home = process.env.OHMYC_HOME) {
  return path.join(home || path.join(homedir(), ".config", "ohmyc"), "assistant-events.sock");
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

// src/shared/assistant/tmux.ts
import { execFile } from "node:child_process";
import path2 from "node:path";
import { promisify } from "node:util";
var exec = promisify(execFile);
function tmuxPaneFromEnv(env) {
  const socketPath = /^(.+),\d+,\d+$/.exec(env.TMUX ?? "")?.[1];
  const paneId = env.TMUX_PANE;
  if (!socketPath || !path2.isAbsolute(socketPath) || !paneId || !/^%\d+$/.test(paneId)) return;
  return { socketPath, paneId };
}
async function locateTmuxPane(pane, pid) {
  const command = (program, args) => exec(program, args, { timeout: 750 }).then((result) => result.stdout.trim());
  const tmux = (...args) => command("tmux", ["-S", pane.socketPath, ...args]);
  try {
    const [info, tty] = await Promise.all([
      tmux("display-message", "-p", "-t", pane.paneId, "#{pane_id}	#{pane_tty}	#{session_id}"),
      command("/bin/ps", ["-p", String(pid), "-o", "tty="])
    ]);
    const [paneId, paneTty, sessionId] = info.split("	");
    if (paneId !== pane.paneId || !sessionId || !paneTty || !tty) return;
    if (paneTty !== (tty.startsWith("/dev/") ? tty : "/dev/" + tty)) return;
    const clients = (await tmux("list-clients", "-t", sessionId, "-F", "#{client_tty}").catch(() => "")).split("\n").filter((value) => value.startsWith("/dev/"));
    const locator = {
      kind: "tmuxPane",
      ...pane,
      clientPid: pid,
      boundAtMs: Date.now(),
      ...clients.length === 1 ? { clientTty: clients[0] } : {}
    };
    return { locator, attached: clients.length > 0 };
  } catch {
    return void 0;
  }
}

// src/shared/payload.ts
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function text(value) {
  return typeof value === "string" && value.trim() ? value : void 0;
}

// src/agents/claude/registry.ts
import { readdirSync, readFileSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join } from "node:path";
var registry = join(process.env.CLAUDE_CONFIG_DIR || join(homedir2(), ".claude"), "sessions");
function presence(pid) {
  try {
    process.kill(pid, 0);
    return object(JSON.parse(readFileSync(join(registry, `${pid}.json`), "utf8")));
  } catch {
    return void 0;
  }
}

// src/agents/claude/transcript.ts
import { closeSync as closeSync2, fstatSync as fstatSync2, openSync as openSync2, readSync as readSync2 } from "node:fs";
import { dirname, join as join2 } from "node:path";
import { isDeepStrictEqual } from "node:util";

// src/agents/claude/archive.ts
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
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
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return;
    if (state.head && state.ino === stat.ino && state.offset === stat.size && state.mtime === stat.mtimeMs) {
      return { bytes: 0, complete: true };
    }
    const head = Buffer.allocUnsafe(Math.min(4096, stat.size));
    if (readSync(fd, head, 0, head.length, 0) !== head.length) return;
    const fingerprint = () => createHash("sha256").update(head.subarray(0, state.offset)).digest("hex");
    if (state.ino !== stat.ino || stat.size <= state.offset || state.head !== fingerprint()) state.offset = 0;
    state.ino = stat.ino;
    state.mtime = stat.mtimeMs;
    const start = state.offset;
    const buffer = Buffer.allocUnsafe(Math.min(BLOCK, stat.size - start + 1));
    while (state.offset < stat.size && state.offset - start < budget) {
      const from = Math.max(0, state.offset - 1);
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - from), from);
      if (!count) break;
      const bytes = buffer.subarray(0, count);
      const last = bytes.lastIndexOf(10);
      if (from + last + 1 <= state.offset) {
        if (from + count === stat.size) break;
        state.offset = from + count;
        continue;
      }
      state.offset = from + last + 1;
      if (!bytes.includes('-title"')) continue;
      const lines = bytes.subarray(from ? bytes.indexOf(10) + 1 : 0, last).toString("utf8").split("\n");
      for (const line of lines) {
        if (!line.includes('-title"')) continue;
        try {
          const row = object(JSON.parse(line));
          if (!row || row.sessionId !== id || row.isSidechain || row.agentId || row.agent_id) continue;
          if (row.type === "custom-title") state.custom = text(row.customTitle)?.trim() ?? state.custom;
          if (row.type === "ai-title") state.ai = text(row.aiTitle)?.trim() ?? state.ai;
        } catch {
        }
      }
    }
    state.head = fingerprint();
    return { bytes: state.offset - start, complete: state.offset === stat.size };
  } catch {
    return void 0;
  } finally {
    if (fd !== void 0) closeSync(fd);
  }
}

// src/agents/claude/transcript.ts
var TAIL_BYTES = 8 * 1024 * 1024;
function transcriptAt(file, offset) {
  let fd;
  try {
    fd = openSync2(file, "r");
    const stat = fstatSync2(fd);
    if (!stat.isFile()) return;
    const start = offset ?? Math.max(0, stat.size - TAIL_BYTES);
    const size = stat.size - start;
    if (size < 0 || size > TAIL_BYTES) return;
    const buffer = Buffer.alloc(size);
    const bytes = readSync2(fd, buffer, 0, size, start);
    const lastNewline = buffer.lastIndexOf(10, bytes - 1);
    if (bytes === 0 || lastNewline < 0) return { rows: [], offset: start };
    const lines = buffer.subarray(0, lastNewline).toString("utf8").split("\n");
    if (offset === void 0 && start !== 0) lines.shift();
    const rows = [];
    for (const line of lines) {
      try {
        const row = object(JSON.parse(line));
        if (row) rows.push(row);
      } catch {
        continue;
      }
    }
    return { rows, offset: start + lastNewline + 1 };
  } catch {
    return void 0;
  } finally {
    if (fd !== void 0) closeSync2(fd);
  }
}
function mainRow(row, sessionId) {
  return row.sessionId === sessionId && !row.isSidechain;
}
function archivedTitleCursor(sessionId, file) {
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    db = new DatabaseSync(join2(dirname(assistantSocketPath()), "timeline.db"), { readOnly: true });
    const row = db.prepare(`
      SELECT value FROM meta JOIN sessions ON key = agent_name || ':title:' || session_id
      WHERE session_id = ? AND transcript_path = ? AND agent_name IN ('claude', 'claude-cli')
    `).get(sessionId, file);
    if (typeof row?.value === "string") return row.value;
  } catch {
    return void 0;
  } finally {
    db?.close();
  }
}
function paneTitle(sessionId, file) {
  let state = titleCursor();
  let archivedCustom;
  return (host) => {
    if (file) {
      const raw = archivedTitleCursor(sessionId, file);
      if (raw) {
        const saved = titleCursor(raw);
        const caughtUp = saved.offset >= state.offset;
        if (saved.custom && (!state.custom || caughtUp)) {
          if (saved.custom !== archivedCustom) state.custom = saved.custom;
          archivedCustom = saved.custom;
        }
        if (caughtUp) state = { ...saved, custom: state.custom, ai: saved.ai ?? state.ai };
      }
      scanTitles(sessionId, file, state);
    }
    const name = text(host.name)?.trim();
    if (host.nameSource === "user" && name) state.custom = name;
    return state.custom ?? state.ai ?? name;
  };
}
function promptTurn(rows, sessionId, promptId) {
  if (!promptId) return;
  const started = rows.find((row) => {
    if (!mainRow(row, sessionId) || row.type !== "user" || row.promptId !== promptId || row.isMeta || row.rowSource) return false;
    const content = object(row.message)?.content;
    return typeof content === "string" || Array.isArray(content) && content.some((part) => part?.type === "text");
  });
  if (typeof started?.timestamp !== "string") return;
  const hostStartedAtMs = Date.parse(started.timestamp);
  if (Number.isFinite(hostStartedAtMs)) return { turnId: promptId, hostStartedAtMs };
}
function pendingTool(rows, sessionId, promptId, toolName, toolInput) {
  const pending = /* @__PURE__ */ new Set();
  let inPrompt = false;
  for (const row of rows) {
    if (!mainRow(row, sessionId)) continue;
    if (row.type === "user" && row.promptId) inPrompt = row.promptId === promptId;
    const content = object(row.message)?.content;
    if (!inPrompt || !Array.isArray(content)) continue;
    for (const part of content) {
      if (row.type === "assistant" && part?.type === "tool_use" && part.name === toolName && typeof part.id === "string" && isDeepStrictEqual(part.input, toolInput)) pending.add(part.id);
      if (row.type === "user" && part?.type === "tool_result") pending.delete(part.tool_use_id);
    }
  }
  if (pending.size === 1) return pending.values().next().value;
}
function toolDecision(rows, sessionId, requestId) {
  for (const row of rows) {
    if (!mainRow(row, sessionId) || row.type !== "user") continue;
    const content = object(row.message)?.content;
    if (!Array.isArray(content)) continue;
    const result = content.find((part) => part?.type === "tool_result" && part.tool_use_id === requestId);
    if (!result) continue;
    if (object(row.permissionDecision)?.decision === "accept" || result.is_error === false) return "approved";
    if (row.toolDenialKind === "user-rejected" || typeof result.content === "string" && result.content.startsWith("The user doesn't want to proceed")) return "denied";
  }
}
function stopProgress(rows, sessionId, promptId, summary) {
  for (const row of rows) {
    if (!mainRow(row, sessionId)) continue;
    if (row.type === "user" && row.promptId && row.promptId !== promptId) return { kind: "superseded" };
    if (row.subtype === "stop_hook_summary" && row.type === "system" && typeof row.uuid === "string") {
      if (summary) return { kind: "superseded" };
      summary = row.uuid;
    }
    if (summary && row.subtype === "turn_duration" && row.type === "system" && row.parentUuid === summary) {
      const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
      if (Number.isFinite(at)) return { kind: "finished", at };
    }
  }
  return { kind: "waiting", summary };
}

// src/agents/claude/assistant.ts
var script = fileURLToPath(import.meta.url);
var endpoint = assistantSocketPath();
var uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function current(info) {
  const host = presence(info.pid);
  if (host?.kind === "interactive" && host.sessionId === info.key.sessionId && host.startedAt === info.startedAt) return host;
}
function openAssistant() {
  return new Promise((resolve) => {
    const socket = createConnection2(endpoint);
    const alarm = setTimeout(() => socket.destroy(), 400);
    socket.on("error", () => {
    });
    socket.once("connect", () => {
      clearTimeout(alarm);
      resolve(socket);
    });
    socket.once("close", () => {
      clearTimeout(alarm);
      resolve(void 0);
    });
  });
}
function write(socket, event) {
  return new Promise((resolve) => {
    if (socket.destroyed || socket.writableLength > 64 * 1024) {
      socket.destroy();
      resolve(false);
      return;
    }
    socket.write(encodeAssistantFrame(event), (error) => resolve(!error));
  });
}
async function waitForPrompt(info) {
  const deadline = Date.now() + 1500;
  do {
    const rows = transcriptAt(info.file)?.rows ?? [];
    const order = promptTurn(rows, info.key.sessionId, info.promptId);
    if (order) return order;
    await delay(125);
  } while (Date.now() < deadline);
}
async function finishHook(info, outcome, occurredAtMs, preview) {
  const title = paneTitle(info.key.sessionId, info.file);
  const order = await waitForPrompt(info);
  if (!order) return;
  return sendAssistantEvents(endpoint, [{
    type: "turnFinished",
    ...outcome === "replied" && preview ? { replyPreview: preview } : {},
    eventId: `claude:finish:${info.key.sessionId}:${order.turnId}`,
    key: info.key,
    turnOrder: order,
    title: title(current(info) ?? info),
    cwd: info.cwd,
    outcome,
    occurredAtMs
  }], 400);
}
async function observeStop(info) {
  let offset = info.offset;
  let summary;
  const deadline = Date.now() + 3e4;
  while (Date.now() < deadline) {
    const chunk = transcriptAt(info.file, offset);
    if (!chunk) return;
    offset = chunk.offset;
    const progress = stopProgress(chunk.rows, info.key.sessionId, info.promptId, summary);
    if (progress.kind === "superseded") return;
    if (progress.kind === "finished") return finishHook(info, "replied", progress.at, info.replyPreview);
    summary = progress.summary;
    if (!current(info)) return;
    await delay(125);
  }
}
function sameRequest(host, info) {
  return host?.status === "waiting" && host.waitingFor === "permission prompt" && host.statusUpdatedAt === info.request.occurredAtMs;
}
async function watchPermission(info) {
  let socket;
  let announced = false;
  let reconnectAt = 0;
  try {
    await delay(150);
    while (sameRequest(current(info), info)) {
      if ((!socket || socket.destroyed) && Date.now() >= reconnectAt) {
        socket = await openAssistant();
        reconnectAt = Date.now() + 1e3;
        if (socket && sameRequest(current(info), info)) {
          announced = await write(socket, {
            type: "syncPendingApprovals",
            agent: "claude",
            sourceId: info.sourceId,
            activeRequests: [info.request],
            snapshotStartedAtMs: Date.now()
          }) || announced;
        }
      }
      await delay(200);
    }
    if (!announced) return;
    let outcome;
    for (let attempt = 0; attempt < 16 && !outcome; attempt++) {
      const chunk = transcriptAt(info.file, info.offset);
      outcome = toolDecision(chunk?.rows ?? [], info.key.sessionId, info.request.requestId);
      if (!outcome) await delay(125);
    }
    const now = Date.now();
    const resolved = outcome || !current(info) ? {
      type: "approvalResolved",
      eventId: `claude:resolved:${info.request.requestId}`,
      key: info.key,
      requestId: info.request.requestId,
      sourceId: info.sourceId,
      outcome: outcome ?? "cancelled",
      occurredAtMs: now
    } : { type: "syncPendingApprovals", agent: "claude", sourceId: info.sourceId, activeRequests: [], snapshotStartedAtMs: now };
    const deadline = now + 3e4;
    do {
      if (!socket || socket.destroyed) socket = await openAssistant();
      if (socket && await write(socket, resolved)) return;
      await delay(1e3);
    } while (Date.now() < deadline);
  } finally {
    socket?.end();
  }
}
async function bindPane(info) {
  const title = paneTitle(info.key.sessionId, info.file);
  let socket;
  let refresh = 0;
  try {
    while (current(info)) {
      if (!socket || socket.destroyed) {
        socket = await openAssistant();
        refresh = 0;
      }
      if (socket && Date.now() >= refresh) {
        const locator = (await locateTmuxPane(info.locator, info.pid))?.locator;
        const host = current(info);
        if (!locator || !host) return;
        await write(socket, {
          type: "clientBound",
          eventId: `claude:bind:${info.pid}:${locator.boundAtMs}`,
          key: info.key,
          cwd: info.cwd,
          title: title(host),
          locator,
          occurredAtMs: locator.boundAtMs
        });
        refresh = Date.now() + 5e3;
      }
      await delay(1e3);
    }
  } finally {
    socket?.end();
  }
}
function detach(info) {
  const child = spawn(process.execPath, [script, "--observe"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
  child.on("error", () => {
  });
  child.stdin.on("error", () => {
  });
  child.stdin.end(JSON.stringify(info));
  child.unref();
}
function hook(input) {
  const sessionId = input?.session_id;
  if (typeof sessionId !== "string" || !uuid.test(sessionId) || input.agent_id) return;
  const pid = process.ppid;
  const host = presence(pid);
  if (host?.kind !== "interactive" || host.sessionId !== sessionId || host.pid !== pid || typeof host.startedAt !== "number" || !Number.isSafeInteger(host.startedAt)) return;
  const info = {
    key: { agent: "claude", sessionId },
    pid,
    startedAt: host.startedAt,
    cwd: typeof input.cwd === "string" ? input.cwd : void 0,
    name: text(host.name),
    nameSource: text(host.nameSource)
  };
  const supplied = input.transcript_path;
  const file = typeof supplied === "string" && path3.isAbsolute(supplied) && path3.basename(supplied) === sessionId + ".jsonl" ? supplied : void 0;
  if (input.hook_event_name === "SessionStart") {
    if (typeof input.source !== "string" || !["startup", "resume", "clear"].includes(input.source)) return;
    const locator = tmuxPaneFromEnv(process.env);
    if (locator) detach({ ...info, kind: "bind", locator, file });
    return;
  }
  if (!file) return;
  const promptId = input.prompt_id;
  if (typeof promptId !== "string" || !uuid.test(promptId)) return;
  if (input.hook_event_name === "UserPromptSubmit") {
    if (text(input.prompt)) detach({ ...info, file, promptId, kind: "submit" });
  } else if (input.hook_event_name === "StopFailure" || input.hook_event_name === "Interrupt") {
    detach({
      ...info,
      file,
      promptId,
      kind: "terminal",
      occurredAtMs: Date.now(),
      outcome: input.hook_event_name === "Interrupt" ? "interrupted" : "failed"
    });
  } else if (input.hook_event_name === "Stop") {
    detach({
      ...info,
      kind: "stop",
      file,
      promptId,
      offset: statSync(file).size,
      replyPreview: replyPreview(input.last_assistant_message)
    });
  } else if (input.hook_event_name === "PermissionRequest" && host.status === "waiting" && host.waitingFor === "permission prompt" && typeof input.tool_name === "string" && typeof host.statusUpdatedAt === "number" && Number.isSafeInteger(host.statusUpdatedAt)) {
    const transcript = transcriptAt(file);
    if (!transcript) return;
    const requestId = pendingTool(transcript.rows, sessionId, promptId, input.tool_name, input.tool_input);
    if (!requestId) return;
    detach({
      ...info,
      kind: "permission",
      file,
      offset: transcript.offset,
      sourceId: `claude:${sessionId}:${requestId}`,
      request: { key: info.key, requestId, summary: input.tool_name.slice(0, 140), occurredAtMs: host.statusUpdatedAt }
    });
  }
}
async function observe(payload) {
  switch (payload.kind) {
    case "submit": {
      const turnOrder = await waitForPrompt(payload);
      if (!turnOrder) return;
      return sendAssistantEvents(endpoint, [{
        type: "promptSubmitted",
        key: payload.key,
        turnOrder
      }], 400);
    }
    case "stop":
      return observeStop(payload);
    case "terminal":
      return finishHook(payload, payload.outcome, payload.occurredAtMs);
    case "permission":
      return watchPermission(payload);
    case "bind":
      return bindPane(payload);
  }
}
try {
  const input = JSON.parse(readFileSync2(0, "utf8"));
  if (process.argv[2] === "--observe") await observe(input);
  else hook(input);
} catch {
}
