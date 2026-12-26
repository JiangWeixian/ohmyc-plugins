import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'

const bundle = join(import.meta.dirname, '../../dist/usage-ledger.mjs')

it('backs up v3 before ledger migration and preserves legacy rows and mode switches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'))
  const file = join(dir, 'timeline.db')
  const run = (action: string, ...args: string[]) => execFileSync(process.execPath, [bundle, action, file, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, OHMYC_HOME: dir }, stdio: 'pipe',
  }).trim().split('\n').map(line => JSON.parse(line))
  const meta = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT session_id, tokens_input FROM sessions').all())
        .toEqual([{ session_id: 'legacy-session', tokens_input: 10 }])
      return Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map(row => [row.key, row.value]))
    } finally {
      db.close()
    }
  }
  try {
    const db = new DatabaseSync(file)
    try {
      db.exec(readFileSync(join(import.meta.dirname, '../fixtures/schema-v3.sql'), 'utf8'))
    } finally {
      db.close()
    }
    expect(run('status')[0].usageIncomplete).toBe(1)
    expect(meta(file).schema_version).toBe('3')
    const [backup, result] = run('backfill')
    expect(meta(backup.backup).schema_version).toBe('3')
    expect(result).toEqual({ sessions: 1, recovered: 0 })
    expect(meta(file).schema_version).toBe('5')
    const source = join(dir, 'opencode.db')
    const opencode = new DatabaseSync(source)
    try {
      opencode.exec(`
        CREATE TABLE session (id TEXT, parent_id TEXT);
        CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
        INSERT INTO session VALUES ('legacy-session', NULL);
        INSERT INTO message VALUES ('msg', 'legacy-session', 1500,
          '{"role":"assistant","tokens":{"input":10,"output":20,"cache":{"read":5}}}');
      `)
    } finally {
      opencode.close()
    }
    expect(run('backfill', source)[1]).toEqual({ sessions: 1, recovered: 1 })
    expect(run('status')[0].usageIncomplete).toBe(0)
    expect(run('backfill')[1]).toEqual({ sessions: 1, recovered: 0 })
    expect(run('status')[0].usageIncomplete).toBe(0)
    for (const mode of ['events', 'session']) {
      run(mode)
      expect(meta(file).usage_mode).toBe(mode)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
