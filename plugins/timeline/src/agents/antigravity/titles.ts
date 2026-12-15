import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ParsedSessionData, SqliteDatabase } from '@ohmyc/timeline'
import type { CollectorEvent } from '../../shared/collectors/types'
import { object, text } from '../../shared/payload'

function desktopId(sessionId: string, transcript: string) {
  const id = /^antigravity:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(sessionId)?.[1].toLowerCase()
  if (!id) return
  const logs = join(homedir(), '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs')
  if (transcript === join(logs, 'transcript.jsonl') || transcript === join(logs, 'transcript_full.jsonl')) return id
}

function readTitles(db: SqliteDatabase, sessionId: string, id: string, refresh: boolean) {
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const host = new DatabaseSync(join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db'), { readOnly: true })
    try {
      host.exec('BEGIN')
      const title = host.prepare(`
        SELECT title FROM conversation_summaries AS s
        WHERE conversation_id = ? AND parent_conversation_id = '' AND nesting_depth = 0
          AND NOT EXISTS (SELECT 1 FROM conversation_parents AS p WHERE p.conversation_id = s.conversation_id)
      `)
      const nameFor = (uuid: string) => text(title.get(uuid)?.title)?.trim()
      const changes: [string, string][] = []
      if (refresh) {
        const archived = db.prepare(`
          SELECT session_id, transcript_path, CASE WHEN summary_source = 'auto' THEN summary END AS title
          FROM sessions WHERE agent_name = 'antigravity' AND session_id GLOB 'antigravity:*' AND session_id <> ?
        `).all(sessionId) as { session_id: string, transcript_path: string, title: string | null }[]
        for (const row of archived) {
          const other = desktopId(row.session_id, row.transcript_path)
          const next = other && nameFor(other)
          if (next && next !== row.title) changes.push([next, row.session_id])
        }
      }
      return { title: nameFor(id), changes }
    } finally {
      host.close()
    }
  } catch {
    // Desktop can close or migrate its metadata while a hook is running.
    return undefined
  }
}

export function applyAntigravityTitles(db: SqliteDatabase, data: ParsedSessionData, events: readonly CollectorEvent[]) {
  const id = desktopId(data.sessionId, data.transcriptPath)
  if (!id) return
  // Only a fresh Stop carries a transcript. Tool calls and replays need just this conversation.
  const result = readTitles(db, data.sessionId, id, events.some(event => event.transcriptPath))
  if (result?.changes.length) {
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE agent_name = 'antigravity' AND session_id = ?
    `)
    db.transaction(() => {
      for (const change of result.changes) update.run(...change)
    })()
  }
  let title = result?.title
  if (!title) {
    const previous = db.prepare(`
      SELECT summary FROM sessions
      WHERE session_id = ? AND agent_name = 'antigravity' AND summary_source = 'auto'
    `).get(data.sessionId)
    const saved = text(object(previous)?.summary)?.trim()
    if (saved !== '(untitled session)') title = saved
  }
  if (title) {
    data.summary = title
    data.summarySource = 'auto'
  }
}
