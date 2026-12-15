import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { it, expect } from 'vitest'

const cli = resolve(import.meta.dirname, '../../../dist/ingest.mjs')

it.each(['grok', 'kimi'])('keeps a late %s rename across another Stop and missing metadata', host => {
  const home = mkdtempSync(join(tmpdir(), 'timeline-titles-'))
  const env = { HOME: home, OHMYC_HOME: home, GROK_HOME: home, KIMI_CODE_HOME: home }
  const directory = (id: string) => join(home, 'sessions', 'project', id)
  const metadata = (id: string) => join(directory(id), host === 'grok' ? 'summary.json' : 'state.json')
  const rename = (id: string, title: string) => writeFileSync(metadata(id), JSON.stringify(
    host === 'grok' ? { info: { id }, chat_format_version: 1, generated_title: title } : { id, title },
  ))
  const stop = (id: string) => {
    const hook = host === 'grok'
      ? { hookEventName: 'stop', sessionId: id, promptId: 'p', transcriptPath: join(directory(id), 'updates.jsonl') }
      : { hook_event_name: 'Stop', session_id: id, client_type: 'kimi_code_cli', turn_id: 0 }
    execFileSync(process.execPath, [cli, '--hook', host], { env, input: JSON.stringify(hook) })
  }

  try {
    for (const id of ['a', 'b']) {
      const main = join(directory(id), 'agents/main')
      mkdirSync(main, { recursive: true })
      if (host === 'kimi') {
        copyFileSync(resolve(import.meta.dirname, '../../fixtures/kimi/wire.jsonl'), join(main, 'wire.jsonl'))
        const entry = { sessionId: id, sessionDir: directory(id) }
        writeFileSync(join(home, 'session_index.jsonl'), JSON.stringify(entry) + '\n', { flag: 'a' })
      }
      rename(id, 'Generated ' + id)
    }
    stop('a')
    const db = new DatabaseSync(join(home, 'timeline.db'), { readOnly: true })
    try {
      const row = db.prepare('SELECT * FROM sessions WHERE session_id = ?')
      const before = row.get(host + ':a')
      expect(before).toMatchObject({ summary: 'Generated a' })
      rename('a', 'Manual')
      stop('b')
      expect(row.get(host + ':a')).toEqual({ ...before, summary: 'Manual' })
      expect(row.get(host + ':b')).toMatchObject({ summary: 'Generated b' })
      writeFileSync(metadata('a'), JSON.stringify(host === 'grok'
        ? { info: { id: 'a' }, chat_format_version: 1, session_summary: 'Prompt' }
        : { id: 'a', title: 'Prompt', titleKind: 'replaceable' }))
      stop('b')
      expect(row.get(host + ':a')).toEqual({ ...before, summary: 'Manual' })
      rmSync(metadata('a'))
      stop('a')
      expect(row.get(host + ':a')).toMatchObject({ summary: 'Manual' })
    } finally {
      db.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
