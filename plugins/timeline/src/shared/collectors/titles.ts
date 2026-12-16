import type { ParsedSessionData, SqliteDatabase } from '@ohmyc/timeline'
import { object, text } from '../payload'

export type TitleReader = (sessions: ReadonlyMap<string, string>) => ReadonlyMap<string, string | null>

export function sqliteTitles(
  sessions: ReadonlyMap<string, string>,
  file: string,
  query: string,
  nativeId: (id: string, transcript: string) => string | undefined = id => id,
) {
  const titles = new Map<string, string>()
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const host = new DatabaseSync(file, { readOnly: true })
    try {
      host.exec('BEGIN')
      const statement = host.prepare(query)
      for (const [id, transcript] of sessions) {
        const key = nativeId(id, transcript)
        const title = key && text(statement.get(key)?.title)?.trim()
        if (title) titles.set(id, title)
      }
    } finally {
      host.close()
    }
  } catch {
  }
  return titles
}

type Archived = { session_id: string, transcript_path: string, title: string | null }

export function applyCollectorTitles(
  db: SqliteDatabase,
  data: ParsedSessionData,
  read: TitleReader | undefined,
  refresh: boolean,
  hookTitle?: string,
) {
  const prefix = data.agentName + ':'
  const id = data.sessionId.slice(prefix.length)
  const sessions = new Map([[id, data.transcriptPath]])
  const archived = refresh ? db.prepare(`
    SELECT session_id, transcript_path, CASE WHEN summary_source = 'auto' THEN summary END AS title
    FROM sessions WHERE agent_name = ? AND session_id GLOB ? AND session_id <> ?
  `).all(data.agentName, prefix + '*', data.sessionId) as Archived[] : []
  for (const row of archived) sessions.set(row.session_id.slice(prefix.length), row.transcript_path)

  const titles = read?.(sessions)
  const changes: [string, string][] = []
  for (const row of archived) {
    const next = titles?.get(row.session_id.slice(prefix.length))
    if (next && next !== row.title) changes.push([next, row.session_id])
  }
  if (changes.length) {
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE session_id = ? AND agent_name = ?
    `)
    db.transaction(() => {
      for (const [title, session] of changes) update.run(title, session, data.agentName)
    })()
  }

  const hostTitle = titles?.get(id)
  let title = hostTitle
  if (!title) {
    const previous = db.prepare(`
      SELECT summary FROM sessions
      WHERE session_id = ? AND agent_name = ? AND summary_source = 'auto'
    `).get(data.sessionId, data.agentName)
    const saved = text(object(previous)?.summary)?.trim()
    if (saved && saved !== '(untitled session)') title = saved
    else if (hostTitle === undefined) title = hookTitle
  }
  if (title) {
    data.summary = title
    data.summarySource = 'auto'
  }
}
