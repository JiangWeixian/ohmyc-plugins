#!/usr/bin/env node

// src/agents/codex/assistant.ts
import { existsSync, mkdirSync, readFileSync as readFileSync2, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join as join2 } from "node:path";
import { pathToFileURL } from "node:url";

// src/shared/assistant/installation.ts
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
function managedInstallation(root) {
  try {
    const marker = new URL(".ohmyc-build.json", root);
    const file = lstatSync(marker, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size > 1024) return;
    const buildId = JSON.parse(readFileSync(marker, "utf8"))?.buildId;
    if (typeof buildId !== "string" || !/^[A-Za-z0-9._:+-]{1,128}$/.test(buildId)) return;
    const directory = realpathSync(root);
    const { dev, ino } = statSync(directory, { bigint: true });
    const installationId = createHash("sha256").update(`${directory}
${dev}
${ino}`).digest("hex");
    return { buildId, installationId };
  } catch {
    return void 0;
  }
}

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

// src/shared/payload.ts
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function text(value) {
  return typeof value === "string" && value.trim() ? value : void 0;
}

// src/agents/codex/threads.ts
import { readdirSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join } from "node:path";
async function readCodexThreads(read) {
  try {
    const codexHome = process.env.CODEX_HOME || join(process.env.HOME || homedir2(), ".codex");
    const versions = readdirSync(codexHome).map((name) => /^state_(\d+)\.sqlite$/.exec(name)).filter((match) => match !== null).sort((a, b) => Number(a[1]) - Number(b[1]));
    const latest = versions.at(-1);
    if (!latest) return;
    const { DatabaseSync } = await import("node:sqlite");
    const state = new DatabaseSync(join(codexHome, latest[0]), { readOnly: true });
    try {
      state.exec("BEGIN");
      const names = state.prepare("SELECT name FROM threads WHERE id = ?");
      return read((id) => text(names.get(id)?.name)?.trim(), state);
    } finally {
      state.close();
    }
  } catch {
    return void 0;
  }
}

// src/agents/codex/assistant.ts
var DEADLINE_MS = 800;
var TITLE_MAX = 120;
var UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var text2 = (value) => typeof value === "string" ? value.trim() : "";
function turnOrder(turnId) {
  const id = text2(turnId).toLowerCase();
  if (!UUID_V7.test(id)) return void 0;
  return { hostStartedAtMs: Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16), turnId: id };
}
var FINISHED = /* @__PURE__ */ new Map([["Stop", "replied"], ["Interrupt", "interrupted"]]);
function frames(input, now, title = "") {
  const payload = object(input);
  const sessionId = text2(payload?.session_id);
  const hook = text2(payload?.hook_event_name);
  if (!payload || !sessionId || !hook || payload.agent_id) return [];
  const cwd = text2(payload.cwd);
  const base = {
    key: { agent: "codex", sessionId },
    ...title ? { title } : {},
    ...cwd ? { cwd } : {},
    occurredAtMs: now
  };
  const report = (open) => ({
    v: 1,
    type: "sessionReported",
    eventId: `codex:${hook}:${sessionId}:${now}`,
    open,
    ...base
  });
  if (hook === "SessionStart") return [report(true)];
  if (hook === "SessionEnd") return [report(false)];
  const order = turnOrder(payload.turn_id);
  if (hook === "UserPromptSubmit") {
    if (!order || !UUID_V7.test(sessionId) || !text2(payload.prompt) || payload.thread_id !== void 0 && payload.thread_id !== sessionId) return [report(true)];
    return [report(true), {
      v: 1,
      type: "promptSubmitted",
      key: base.key,
      turnOrder: order,
      eventId: `codex:submit:${order.turnId}`
    }];
  }
  const outcome = FINISHED.get(hook);
  if (hook !== "PreModelRequest" && !outcome) return [];
  if (!order) return [report(true)];
  const preview = outcome === "replied" && UUID_V7.test(sessionId) && (payload.thread_id === void 0 || payload.thread_id === sessionId) ? replyPreview(payload.last_assistant_message) : void 0;
  return [report(true), {
    v: 1,
    type: outcome ? "turnFinished" : "turnStarted",
    eventId: `codex:${outcome ? hook : "start"}:${order.turnId}`,
    turnOrder: order,
    ...outcome ? { outcome } : managedInstallation(new URL("../../", import.meta.url)),
    ...preview ? { replyPreview: preview } : {},
    ...base
  }];
}
var firstLine = (value) => text2(value).split("\n")[0].slice(0, TITLE_MAX);
async function threadTitle(sessionId) {
  return firstLine(await readCodexThreads(
    (nameFor, state) => nameFor(sessionId) ?? state.prepare("SELECT title FROM threads WHERE id = ?").get(sessionId)?.title
  ));
}
function skipSuggestion(payload) {
  const { session_id: id, hook_event_name: hook, transcript_path: transcript } = payload;
  if (typeof id !== "string" || !UUID_V7.test(id)) return false;
  const dir = join2(dirname(assistantSocketPath()), "codex-forks");
  const file = join2(dir, id);
  try {
    if (hook === "SessionStart" && payload.source === "fork" && transcript === null) {
      mkdirSync(dir, { recursive: true, mode: 448 });
      writeFileSync(file, JSON.stringify({ pending: true }), { mode: 384 });
      return true;
    }
    if (!existsSync(file)) return false;
    const state = object(JSON.parse(readFileSync2(file, "utf8")));
    if (!state) return false;
    if (hook === "SessionEnd" || hook === "SessionStart") {
      unlinkSync(file);
      return hook === "SessionEnd" && !state.reported;
    }
    const turnId = turnOrder(payload.turn_id)?.turnId;
    if (state.pending) {
      if (hook !== "UserPromptSubmit" || transcript !== null || !turnId || typeof payload.prompt !== "string" || !payload.prompt.startsWith("This is an app-generated request for a suggested ")) {
        unlinkSync(file);
        return false;
      }
      writeFileSync(file, JSON.stringify({ turnId }));
      return true;
    }
    if (turnId && turnId === state.turnId) return true;
    if (!state.reported) writeFileSync(file, JSON.stringify({ turnId: state.turnId, reported: true }));
  } catch {
  }
  return false;
}
async function main() {
  setTimeout(() => process.exit(0), DEADLINE_MS).unref();
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const payload = object(JSON.parse(input));
  if (!payload || payload.agent_id || skipSuggestion(payload)) return;
  const title = await threadTitle(text2(payload.session_id)) || (payload.hook_event_name === "UserPromptSubmit" ? firstLine(payload.prompt) : "");
  const out = frames(payload, Date.now(), title);
  if (!out.length) return;
  await sendAssistantEvents(assistantSocketPath(), out, DEADLINE_MS);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
  }).finally(() => process.exit(0));
}
export {
  frames,
  turnOrder
};
