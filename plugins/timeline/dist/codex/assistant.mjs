#!/usr/bin/env node

// src/agents/codex/assistant.ts
import { readdirSync } from "node:fs";
import { homedir as homedir2 } from "node:os";
import path2 from "node:path";
import { pathToFileURL } from "node:url";

// src/shared/assistant/wire.ts
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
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

// src/agents/codex/assistant.ts
var DEADLINE_MS = 800;
var TITLE_MAX = 120;
var text = (value) => typeof value === "string" ? value.trim() : "";
function turnOrder(turnId) {
  const id = text(turnId).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return void 0;
  return { hostStartedAtMs: Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16), turnId: id };
}
var FINISHED = /* @__PURE__ */ new Map([["Stop", "replied"], ["Interrupt", "interrupted"]]);
function frames(input, now, title = "") {
  const payload = object(input);
  const sessionId = text(payload?.session_id);
  const hook = text(payload?.hook_event_name);
  if (!payload || !sessionId || !hook || payload.agent_id) return [];
  const cwd = text(payload.cwd);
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
  if (hook === "UserPromptSubmit") return [report(true)];
  const outcome = FINISHED.get(hook);
  if (hook !== "PreModelRequest" && !outcome) return [];
  const order = turnOrder(payload.turn_id);
  if (!order) return [report(true)];
  return [report(true), {
    v: 1,
    type: outcome ? "turnFinished" : "turnStarted",
    eventId: `codex:${outcome ? hook : "start"}:${order.turnId}`,
    turnOrder: order,
    ...outcome ? { outcome } : {},
    ...base
  }];
}
var firstLine = (value) => text(value).split("\n")[0].slice(0, TITLE_MAX);
async function threadTitle(sessionId, codexHome) {
  try {
    const versions = readdirSync(codexHome).map((name) => /^state_(\d+)\.sqlite$/.exec(name)).filter((match) => match !== null).sort((a, b) => Number(a[1]) - Number(b[1]));
    const latest = versions.at(-1);
    if (!latest) return "";
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path2.join(codexHome, latest[0]), { readOnly: true });
    try {
      const row = db.prepare("SELECT COALESCE(NULLIF(name, ''), title) AS title FROM threads WHERE id = ?").get(sessionId);
      return firstLine(row?.title);
    } finally {
      db.close();
    }
  } catch {
    return "";
  }
}
async function main() {
  setTimeout(() => process.exit(0), DEADLINE_MS).unref();
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const payload = object(JSON.parse(input));
  const home = process.env.HOME || homedir2();
  const title = await threadTitle(text(payload?.session_id), process.env.CODEX_HOME || path2.join(home, ".codex")) || firstLine(payload?.prompt);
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
