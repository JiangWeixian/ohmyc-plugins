import { statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { ParsedSessionData, SqliteDatabase } from '@ohmyc/timeline'
import { userNames } from './registry'
import { sessionTitle, transcriptAt } from './transcript'

const HISTORY_TAIL = 64 * 1024

type Archived = {
  session_id: string
  transcript_path: string
  last_offset: number
  title: string | null
}

function transcriptTitle(id: string, file: string, archived?: Archived) {
  if (!file || !isAbsolute(file) || basename(file) !== id + '.jsonl') return
  if (archived) {
    // A late title is appended after Stop. Don't replay historical conversations.
    try {
      const stat = statSync(file)
      if (!stat.isFile() || (archived.title && stat.size === archived.last_offset)) return
    } catch {
      return
    }
  }
  const chunk = transcriptAt(file, undefined, archived ? HISTORY_TAIL : undefined)
  if (!chunk) return
  const title = sessionTitle(chunk.rows, id, {})
  // An earlier custom title still outranks a newly appended AI suggestion.
  if (archived && chunk.offset > HISTORY_TAIL && title && title !== archived.title) {
    return sessionTitle(transcriptAt(file)?.rows ?? [], id, {})
  }
  return title
}

export function applyClaudeTitles(db: SqliteDatabase, data: ParsedSessionData) {
  const names = userNames()
  const archived = db.prepare(`
    SELECT session_id, transcript_path, last_offset,
      CASE WHEN summary_source = 'auto' AND summary <> '(untitled session)' THEN summary END AS title
    FROM sessions WHERE agent_name = ?
  `).all(data.agentName) as Archived[]

  const title = names.get(data.sessionId) ?? transcriptTitle(data.sessionId, data.transcriptPath)
    ?? archived.find(row => row.session_id === data.sessionId)?.title
  if (title) {
    data.summary = title
    data.summarySource = 'auto'
  }

  const changes: [string, string][] = []
  for (const row of archived) {
    if (row.session_id === data.sessionId) continue
    const next = names.get(row.session_id) ?? transcriptTitle(row.session_id, row.transcript_path, row)
    if (next && next !== row.title) changes.push([next, row.session_id])
  }
  if (changes.length) {
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE session_id = ? AND agent_name = ?
    `)
    db.transaction(() => {
      for (const [name, id] of changes) update.run(name, id, data.agentName)
    })()
  }
}
