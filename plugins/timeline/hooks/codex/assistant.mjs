#!/usr/bin/env node
// Reports Codex session activity to the OhMyC desktop assistant panel.
// Runs as a Codex hook: reads one hook payload on stdin and writes NDJSON
// frames to OhMyC's event socket. It must never affect the turn, so it
// prints nothing and always exits 0, whether or not OhMyC is listening.
import { readdirSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// SessionEnd hooks are killed after one second.
const DEADLINE_MS = 800
const TITLE_MAX = 120

const text = value => (typeof value === 'string' ? value.trim() : '')

/**
 * Codex turn ids are UUIDv7, whose first 48 bits are the creation time in
 * milliseconds. Reading the start time from the id lets the start and finish
 * hooks agree on a turn's order without sharing state.
 */
export function turnOrder(turnId) {
  const id = text(turnId).toLowerCase()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return undefined
  return { hostStartedAtMs: Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16), turnId: id }
}

const FINISHED = { Stop: 'replied', Interrupt: 'interrupted' }

/** The frames one hook payload produces. Empty when there is nothing to report. */
export function frames(payload, now, title = '') {
  const sessionId = text(payload?.session_id)
  const hook = text(payload?.hook_event_name)
  // Subagent hooks carry the parent's session id; their turns are not the user's.
  if (!sessionId || !hook || payload.agent_id) return []
  const cwd = text(payload.cwd)
  const base = {
    key: { agent: 'codex', sessionId },
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    occurredAtMs: now,
  }
  const report = open => ({
    v: 1, type: 'sessionReported', eventId: `codex:${hook}:${sessionId}:${now}`, open, ...base,
  })
  if (hook === 'SessionStart') return [report(true)]
  if (hook === 'SessionEnd') return [report(false)]
  // A submitted prompt can still be blocked by another hook, so it only
  // keeps the session listed. The first model request is what proves the
  // turn is running; later requests in the same turn repeat the same event.
  if (hook === 'UserPromptSubmit') return [report(true)]
  const outcome = FINISHED[hook]
  if (hook !== 'PreModelRequest' && !outcome) return []
  const order = turnOrder(payload.turn_id)
  if (!order) return [report(true)]
  return [report(true), {
    v: 1,
    type: outcome ? 'turnFinished' : 'turnStarted',
    eventId: `codex:${outcome ? hook : 'start'}:${order.turnId}`,
    turnOrder: order,
    ...(outcome ? { outcome } : {}),
    ...base,
  }]
}

const firstLine = value => text(value).split('\n')[0].slice(0, TITLE_MAX)

/** The thread's name as Codex shows it, read from Codex's own state database. */
async function threadTitle(sessionId, codexHome) {
  try {
    const versions = readdirSync(codexHome)
      .map(name => /^state_(\d+)\.sqlite$/.exec(name))
      .filter(Boolean)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
    const latest = versions.at(-1)
    if (!latest) return ''
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(codexHome, latest[0]), { readOnly: true })
    try {
      const row = db.prepare("SELECT COALESCE(NULLIF(name, ''), title) AS title FROM threads WHERE id = ?").get(sessionId)
      return firstLine(row?.title)
    } finally {
      db.close()
    }
  } catch {
    return ''
  }
}

function send(socketPath, lines) {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath)
    socket.on('error', resolve)
    socket.on('close', resolve)
    socket.on('connect', () => socket.end(lines.join('')))
  })
}

async function main() {
  // Whatever happens, never outlive the hook's time budget.
  setTimeout(() => process.exit(0), DEADLINE_MS).unref()
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const payload = JSON.parse(input)
  const home = process.env.HOME || homedir()
  const title = await threadTitle(text(payload?.session_id), process.env.CODEX_HOME || path.join(home, '.codex'))
    || firstLine(payload?.prompt)
  const out = frames(payload, Date.now(), title)
  if (!out.length) return
  const ohmycHome = process.env.OHMYC_HOME || path.join(home, '.config', 'ohmyc')
  await send(path.join(ohmycHome, 'assistant-events.sock'), out.map(frame => `${JSON.stringify(frame)}\n`))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {}).finally(() => process.exit(0))
}
