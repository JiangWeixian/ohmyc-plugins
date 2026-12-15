import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { ParsedSessionData, SqliteDatabase } from '@ohmyc/timeline'
import { object, text } from '../../shared/payload'
import { userNames } from './registry'
import { sessionTitle } from './transcript'

const BLOCK = 1024 * 1024
const HISTORY_BUDGET = 16 * BLOCK

type Archived = {
  session_id: string
  transcript_path: string
  title: string | null
  cursor: string | null
}

type Cursor = { offset: number, ino?: number, mtime?: number, custom?: string, ai?: string }

function cursor(raw: string | null): Cursor {
  if (raw) {
    try {
      const value = JSON.parse(raw)
      if (Number.isSafeInteger(value?.offset) && value.offset >= 0) {
        return { offset: value.offset, ino: value.ino, mtime: value.mtime, custom: text(value.custom), ai: text(value.ai) }
      }
    } catch {}
  }
  return { offset: 0 }
}

function scanTitles(id: string, file: string, state: Cursor, budget: number) {
  if (!file || !isAbsolute(file) || basename(file) !== id + '.jsonl') return
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile()) return
    if (state.ino !== stat.ino || stat.size < state.offset
      || (stat.size === state.offset && stat.mtimeMs !== state.mtime)) state.offset = 0
    state.ino = stat.ino
    state.mtime = stat.mtimeMs
    if (state.offset === stat.size) return { bytes: 0, complete: true }

    const start = state.offset
    const buffer = Buffer.allocUnsafe(Math.min(BLOCK, stat.size - start + 1))
    while (state.offset < stat.size && state.offset - start < budget) {
      const from = Math.max(0, state.offset - 1)
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - from), from)
      if (!count) break
      const bytes = buffer.subarray(0, count)
      const last = bytes.lastIndexOf(10)
      if (from + last + 1 <= state.offset) {
        if (from + count === stat.size) break
        state.offset = from + count
        continue
      }
      state.offset = from + last + 1
      if (!bytes.includes('-title"')) continue
      const lines = bytes.subarray(from ? bytes.indexOf(10) + 1 : 0, last).toString('utf8').split('\n')
      for (const line of lines) {
        if (!line.includes('-title"')) continue
        try {
          const row = object(JSON.parse(line))
          if (row) sessionTitle([row], id, {}, state)
        } catch {}
      }
    }
    return { bytes: state.offset - start, complete: state.offset === stat.size }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function applyClaudeTitles(db: SqliteDatabase, data: ParsedSessionData) {
  const names = userNames()
  const prefix = data.agentName + ':title:'
  const archived = db.prepare(`
    SELECT session_id, transcript_path, meta.value AS cursor,
      CASE WHEN summary_source = 'auto' AND summary <> '(untitled session)' THEN summary END AS title
    FROM sessions LEFT JOIN meta ON meta.key = ? || session_id WHERE agent_name = ?
  `).all(prefix, data.agentName) as Archived[]
  if (!archived.some(row => row.session_id === data.sessionId)) {
    archived.push({ session_id: data.sessionId, transcript_path: data.transcriptPath, cursor: null, title: null })
  }

  let remaining = HISTORY_BUDGET
  const cursors: [string, string][] = []
  const changes: [string, string][] = []
  for (const row of archived) {
    const id = row.session_id
    const current = id === data.sessionId
    if (!current && remaining <= 0) continue
    const state = cursor(row.cursor)
    const scan = scanTitles(id, current ? data.transcriptPath : row.transcript_path, state,
      current ? Infinity : remaining)
    if (!current) remaining -= scan?.bytes ?? 0
    state.custom = names.get(id) ?? state.custom
    const serialized = JSON.stringify(state)
    if (serialized !== row.cursor && (scan || state.custom)) cursors.push([prefix + id, serialized])

    if (!current && !scan?.complete && !names.has(id)) continue
    const title = state.custom ?? state.ai ?? (!scan?.complete ? row.title : undefined)
    if (!title) continue
    if (current) {
      data.summary = title
      data.summarySource = 'auto'
    } else if (title !== row.title) changes.push([title, id])
  }
  if (cursors.length || changes.length) {
    const save = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE session_id = ? AND agent_name = ?
    `)
    db.transaction(() => {
      for (const entry of cursors) save.run(...entry)
      for (const [name, id] of changes) update.run(name, id, data.agentName)
    })()
  }
}

export function carryClaudeUsage(db: SqliteDatabase, data: ParsedSessionData, resume: ParsedSessionData) {
  const previous = db.prepare(`
    SELECT tokens_input, tokens_output, tokens_cached FROM token_usage_events
    WHERE source = ? AND session_id = ? AND event_key = ?
  `)
  const carried = { ...resume }
  for (const event of data.usageDetails?.events ?? []) {
    if (!event.eventKey.startsWith('message:')) continue
    const old = previous.get(data.agentName, data.sessionId, event.eventKey) as
      { tokens_input: number; tokens_output: number; tokens_cached: number } | undefined
    if (!old) continue
    carried.tokensInput -= old.tokens_input
    carried.tokensOutput -= old.tokens_output
    carried.tokensCached -= old.tokens_cached
  }
  data.tokensInput += carried.tokensInput
  data.tokensOutput += carried.tokensOutput
  data.tokensCached += carried.tokensCached
  return carried
}
