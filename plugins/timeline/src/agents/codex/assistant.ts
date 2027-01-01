#!/usr/bin/env node
// Reports Codex session activity to the OhMyC desktop assistant panel.
// Runs as a Codex hook: reads one hook payload on stdin and writes NDJSON
// frames to OhMyC's event socket. It must never affect the turn, so it
// prints nothing and always exits 0, whether or not OhMyC is listening.
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { managedInstallation } from '../../shared/assistant/installation'
import { assistantSocketPath, replyPreview, sendAssistantEvents, type TurnOrder } from '../../shared/assistant/wire'
import { object, type Payload } from '../../shared/payload'
import { readCodexThreads } from './threads'

// SessionEnd hooks are killed after one second.
const DEADLINE_MS = 800
const TITLE_MAX = 120
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

/**
 * Codex turn ids are UUIDv7, whose first 48 bits are the creation time in
 * milliseconds. Reading the start time from the id lets the start and finish
 * hooks agree on a turn's order without sharing state.
 */
export function turnOrder(turnId: unknown): TurnOrder | undefined {
  const id = text(turnId).toLowerCase()
  if (!UUID_V7.test(id)) return undefined
  return { hostStartedAtMs: Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16), turnId: id }
}

const FINISHED = new Map([['Stop', 'replied'], ['Interrupt', 'interrupted']])

/** The frames one hook payload produces. Empty when there is nothing to report. */
export function frames(input: unknown, now: number, title = '') {
  const payload = object(input)
  const sessionId = text(payload?.session_id)
  const hook = text(payload?.hook_event_name)
  // Subagent hooks carry the parent's session id; their turns are not the user's.
  if (!payload || !sessionId || !hook || payload.agent_id) return []
  const cwd = text(payload.cwd)
  const base = {
    key: { agent: 'codex', sessionId },
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    occurredAtMs: now,
  }
  const report = (open: boolean) => ({
    v: 1, type: 'sessionReported', eventId: `codex:${hook}:${sessionId}:${now}`, open, ...base,
  })
  if (hook === 'SessionStart') return [report(true)]
  if (hook === 'SessionEnd') return [report(false)]
  const order = turnOrder(payload.turn_id)
  // Another hook can still block the prompt. Only PreModelRequest starts work.
  if (hook === 'UserPromptSubmit') {
    if (!order || !UUID_V7.test(sessionId) || !text(payload.prompt)
      || (payload.thread_id !== undefined && payload.thread_id !== sessionId)) return [report(true)]
    return [report(true), {
      v: 1, type: 'promptSubmitted', key: base.key, turnOrder: order, eventId: `codex:submit:${order.turnId}`,
    }]
  }
  const outcome = FINISHED.get(hook)
  if (hook !== 'PreModelRequest' && !outcome) return []
  if (!order) return [report(true)]
  const preview = outcome === 'replied' && UUID_V7.test(sessionId) && (payload.thread_id === undefined || payload.thread_id === sessionId)
    ? replyPreview(payload.last_assistant_message) : undefined
  return [report(true), {
    v: 1,
    type: outcome ? 'turnFinished' : 'turnStarted',
    eventId: `codex:${outcome ? hook : 'start'}:${order.turnId}`,
    turnOrder: order,
    ...(outcome ? { outcome } : managedInstallation(new URL('../../', import.meta.url))),
    ...(preview ? { replyPreview: preview } : {}),
    ...base,
  }]
}

const firstLine = (value: unknown) => text(value).split('\n')[0].slice(0, TITLE_MAX)

/** The thread's name as Codex shows it, read from Codex's own state database. */
async function threadTitle(sessionId: string) {
  return firstLine(await readCodexThreads((nameFor, state) =>
    nameFor(sessionId) ?? state.prepare('SELECT title FROM threads WHERE id = ?').get(sessionId)?.title,
  ))
}

// Desktop thread/sample starts a temporary fork. Its prediction trigger is
// absent from hooks, so wait for the first prompt before reporting the fork.
function skipSuggestion(payload: Payload): boolean {
  const { session_id: id, hook_event_name: hook, transcript_path: transcript } = payload
  if (typeof id !== 'string' || !UUID_V7.test(id)) return false
  const dir = join(dirname(assistantSocketPath()), 'codex-forks')
  const file = join(dir, id)
  try {
    if (hook === 'SessionStart' && payload.source === 'fork' && transcript === null) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(file, JSON.stringify({ pending: true }), { mode: 0o600 })
      return true
    }
    if (!existsSync(file)) return false
    const state = object(JSON.parse(readFileSync(file, 'utf8')))
    if (!state) return false
    if (hook === 'SessionEnd' || hook === 'SessionStart') {
      unlinkSync(file)
      return hook === 'SessionEnd' && !state.reported
    }

    const turnId = turnOrder(payload.turn_id)?.turnId
    if (state.pending) {
      if (hook !== 'UserPromptSubmit' || transcript !== null || !turnId || typeof payload.prompt !== 'string'
        || !payload.prompt.startsWith('This is an app-generated request for a suggested ')) {
        unlinkSync(file)
        return false
      }
      writeFileSync(file, JSON.stringify({ turnId }))
      return true
    }
    if (turnId && turnId === state.turnId) return true
    if (!state.reported) writeFileSync(file, JSON.stringify({ turnId: state.turnId, reported: true }))
  } catch {}
  return false
}

async function main() {
  // Whatever happens, never outlive the hook's time budget.
  setTimeout(() => process.exit(0), DEADLINE_MS).unref()
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const payload = object(JSON.parse(input))
  if (!payload || payload.agent_id || skipSuggestion(payload)) return
  const title = await threadTitle(text(payload.session_id))
    || (payload.hook_event_name === 'UserPromptSubmit' ? firstLine(payload.prompt) : '')
  const out = frames(payload, Date.now(), title)
  if (!out.length) return
  await sendAssistantEvents(assistantSocketPath(), out, DEADLINE_MS)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {}).finally(() => process.exit(0))
}
