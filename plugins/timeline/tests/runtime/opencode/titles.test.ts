import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

it('keeps v2 root titles current without re-archiving turns in the shipped plugin', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'oc-titles-'))
  try {
    const worker = path.join(import.meta.dirname, 'title-worker.ts')
    const { initial, generated, renamed, missing, restarted, resumed } = JSON.parse(execFileSync('bun', [worker], {
      encoding: 'utf8',
      env: {
        ...process.env, HOME: home, TMPDIR: home, OHMYC_HOME: home,
        XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
      },
    }))
    const [a, b, c] = initial.rows
    expect(a).toMatchObject({ session_id: 'A', summary: 'First prompt', summary_source: 'first_message' })
    expect(b).toMatchObject({ session_id: 'B', summary: 'B title' })
    expect(initial.usage).toHaveLength(3)
    expect.soft(generated).toEqual({ ...initial, rows: [{ ...a, summary: 'Generated title', summary_source: 'auto' }, b, c] })
    expect.soft(renamed).toEqual({ ...initial, rows: [{ ...a, summary: 'Manual title', summary_source: 'auto' }, b, c] })
    expect.soft(missing.rows[0]).toMatchObject({ summary: 'Manual title', summary_source: 'auto' })
    expect.soft(restarted).toEqual({ ...missing, rows: [missing.rows[0], { ...b, summary: 'After restart' }, c] })
    expect(resumed).toEqual({ ...missing, rows: [missing.rows[0], { ...b, summary: 'Renamed while offline' }, c] })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
