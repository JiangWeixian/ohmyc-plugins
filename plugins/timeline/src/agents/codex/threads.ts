import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ParsedSessionData, SqliteDatabase } from '@ohmyc/timeline'
import { object, text } from '../../shared/payload'

type NameFor = (id: string) => string | undefined

export async function readCodexThreads<T>(read: (nameFor: NameFor, state: DatabaseSync) => T) {
  try {
    const codexHome = process.env.CODEX_HOME || join(process.env.HOME || homedir(), '.codex')
    const versions = readdirSync(codexHome)
      .map(name => /^state_(\d+)\.sqlite$/.exec(name))
      .filter(match => match !== null)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
    const latest = versions.at(-1)
    if (!latest) return
    const { DatabaseSync } = await import('node:sqlite')
    const state = new DatabaseSync(join(codexHome, latest[0]), { readOnly: true })
    try {
      state.exec('BEGIN')
      const names = state.prepare('SELECT name FROM threads WHERE id = ?')
      return read(id => text(names.get(id)?.name)?.trim(), state)
    } finally {
      state.close()
    }
  } catch {
    return undefined
  }
}

export async function applyCodexNames(db: SqliteDatabase, data: ParsedSessionData) {
  // Codex can name or rename a thread after its final Stop.
  const archived = db.prepare(`
    SELECT session_id, CASE WHEN summary_source = 'auto' THEN summary END AS name
    FROM sessions WHERE agent_name = 'codex' AND session_id <> ?
  `).all(data.sessionId) as { session_id: string, name: string | null }[]
  const result = await readCodexThreads(nameFor => {
    const changes: [string, string][] = []
    for (const row of archived) {
      const next = nameFor(row.session_id)
      if (next && next !== row.name) changes.push([next, row.session_id])
    }
    return { name: nameFor(data.sessionId), changes }
  })
  if (result?.changes.length) {
    const update = db.prepare(`
      UPDATE sessions SET summary = ?, summary_source = 'auto'
      WHERE agent_name = 'codex' AND session_id = ?
    `)
    db.transaction(() => {
      for (const change of result.changes) update.run(...change)
    })()
  }

  let name = result?.name
  if (!name) {
    const previous = db.prepare(`
      SELECT summary FROM sessions
      WHERE session_id = ? AND agent_name = 'codex' AND summary_source = 'auto'
    `).get(data.sessionId)
    const saved = text(object(previous)?.summary)?.trim()
    if (saved !== '(untitled session)') name = saved
  }
  if (name) {
    data.summary = name
    data.summarySource = 'auto'
  }
}
