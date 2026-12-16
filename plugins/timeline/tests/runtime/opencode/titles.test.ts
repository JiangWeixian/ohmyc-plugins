import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

function runBundle() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'oc-titles-'))
  try {
    const worker = path.join(import.meta.dirname, 'title-worker.ts')
    return JSON.parse(execFileSync('bun', [worker], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: home, TMPDIR: home, OHMYC_HOME: home,
        XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
      },
    }))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

it('keeps v2 root titles current without re-archiving turns in the shipped plugin', () => {
  const { initial, generated, renamed, unavailable, missing, restarted, resumed } = runBundle()
  const [a, b, c] = initial.rows
  expect(a).toMatchObject({ session_id: 'A', summary: 'First prompt', summary_source: 'first_message' })
  expect(b).toMatchObject({ session_id: 'B', summary: 'B title' })
  expect(initial.usage).toHaveLength(3)
  expect.soft(generated).toEqual({ ...initial, rows: [{ ...a, summary: 'Generated title', summary_source: 'auto' }, b, c] })
  expect.soft(renamed).toEqual({ ...initial, rows: [{ ...a, summary: 'Manual title', summary_source: 'auto' }, b, c] })
  expect.soft(unavailable.rows[0]).toMatchObject({ summary: 'Manual title', summary_source: 'auto' })
  expect.soft(missing.rows[0]).toMatchObject({ summary: 'Manual title', summary_source: 'auto' })
  expect.soft(restarted).toEqual({ ...missing, rows: [missing.rows[0], { ...b, summary: 'After restart' }, c] })
  expect(resumed).toEqual({ ...missing, rows: [missing.rows[0], { ...b, summary: 'Renamed while offline' }, c] })
})

it('applies v1 title updates after idle and restart without changing the archived turn', () => {
  const { before, after, cold, hydrated, idle } = runBundle()
  const rows = [...before.rows]
  const row = rows.pop()
  expect(row).toMatchObject({ session_id: 'test-session-001', summary_source: 'first_message' })
  const expected = (summary: string) => ({ ...before, rows: [...rows, { ...row, summary, summary_source: 'auto' }] })
  expect.soft(after).toEqual(expected('Fix token accounting'))
  expect.soft(cold).toEqual(expected('Manual rename'))
  expect(hydrated).toEqual(expected('Manual rename'))
  expect(idle.rows.at(-1)).toMatchObject({
    session_id: row.session_id, summary: 'Manual rename', summary_source: 'auto', tokens_input: row.tokens_input,
  })
})
