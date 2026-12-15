import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'

const cli = resolve(import.meta.dirname, '../../../dist/ingest.mjs')
let home: string
let zcode: DatabaseSync

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'timeline-archive-'))
  const directory = join(home, '.zcode/cli/db')
  mkdirSync(directory, { recursive: true })
  zcode = new DatabaseSync(join(directory, 'db.sqlite'))
  zcode.exec('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, title_source TEXT, parent_id TEXT)')
})

afterEach(() => {
  zcode.close()
  rmSync(home, { recursive: true, force: true })
})

function stop(host: 'cursor' | 'zcode', id: string) {
  const hook = host === 'cursor'
    ? { hook_event_name: 'stop', conversation_id: id, generation_id: 'turn', workspace_roots: [home] }
    : { hookEventName: 'Stop', sessionId: id, turnId: 'turn', cwd: home }
  execFileSync(process.execPath, [cli, '--hook', host], {
    env: { HOME: home, OHMYC_HOME: home }, input: JSON.stringify(hook),
  })
}

function cursor(id: string, title: string, bucket = 'project', isSubagent = false) {
  const directory = join(home, '.cursor/chats', bucket, id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'meta.json'), JSON.stringify({ title, isSubagent, hasConversation: true }))
}

function row(id: string) {
  const db = new DatabaseSync(join(home, 'timeline.db'), { readOnly: true })
  try {
    return db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id)
  } finally {
    db.close()
  }
}

it('updates only the matching Cursor or ZCode title after the last turn', () => {
  cursor('a', 'Cursor A')
  cursor('b', 'Cursor B')
  zcode.exec("INSERT INTO session VALUES ('a', 'ZCode A', 'generated', NULL), ('b', 'ZCode B', 'custom', NULL)")
  stop('cursor', 'a')
  stop('zcode', 'a')
  const a = row('cursor:a')
  const z = row('zcode:a')
  expect(a).toMatchObject({ summary: 'Cursor A', summary_source: 'auto' })
  expect(z).toMatchObject({ summary: 'ZCode A', summary_source: 'auto' })

  cursor('a', 'Renamed A')
  zcode.exec("UPDATE session SET title = 'Manual A', title_source = 'custom' WHERE id = 'a'")
  stop('cursor', 'b')
  expect(row('cursor:a')).toEqual({ ...a, summary: 'Renamed A' })
  expect(row('cursor:b')?.summary).toBe('Cursor B')
  expect(row('zcode:a')).toEqual(z)
  stop('zcode', 'b')
  expect(row('zcode:a')).toEqual({ ...z, summary: 'Manual A' })
  expect(row('zcode:b')?.summary).toBe('ZCode B')

  rmSync(join(home, '.cursor/chats'), { recursive: true })
  zcode.exec('DROP TABLE session')
  stop('cursor', 'a')
  stop('zcode', 'a')
  expect(row('cursor:a')?.summary).toBe('Renamed A')
  expect(row('zcode:a')?.summary).toBe('Manual A')
})

it('ignores ambiguous and nested conversations and does not follow Cursor links', () => {
  cursor('a', 'One')
  cursor('a', 'Two', 'other')
  cursor('b', 'Child', 'project', true)
  symlinkSync('a', join(home, '.cursor/chats/project/c'))
  zcode.exec("INSERT INTO session VALUES ('a', 'Child', 'generated', 'parent'), ('b', 'Prompt', 'first_input', NULL)")
  for (const id of ['a', 'b', 'c']) {
    stop('cursor', id)
    expect(row('cursor:' + id)?.summary).toBe('(untitled session)')
  }
  for (const id of ['a', 'b']) {
    stop('zcode', id)
    expect(row('zcode:' + id)?.summary).toBe('(untitled session)')
  }
})
