import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { paneTitle } from '../../../src/agents/claude/transcript'

const root = resolve(import.meta.dirname, '../../..')
const a = '018bcfe5-6800-7000-8000-000000000001'
const b = '018bcfe5-6800-7000-8000-000000000002'
const other = '018bcfe5-6800-7000-8000-000000000003'

describe('built Claude archive titles', () => {
  let home: string
  let env: NodeJS.ProcessEnv
  const file = (id: string) => join(home, 'config', 'projects', '-tmp-project', id + '.jsonl')
  function append(id: string, ...rows: object[]) {
    appendFileSync(file(id), rows.map(row => JSON.stringify({ sessionId: id, ...row })).join('\n') + '\n')
  }
  function registry(id: string, nameSource: string, name: string) {
    writeFileSync(join(home, 'config', 'sessions', process.pid + '.json'), JSON.stringify({
      kind: 'interactive', sessionId: id, startedAt: 1, pid: process.pid, nameSource, name,
    }))
  }
  function disk(id: string, agent = 'claude') {
    execFileSync(process.execPath, [join(root, 'dist/ingest.mjs'), '--session-id', id,
      '--transcript-path', file(id), '--agent-name', agent], { env })
  }
  function snapshot(id: string) {
    const db = new DatabaseSync(join(env.OHMYC_HOME!, 'timeline.db'), { readOnly: true })
    try {
      return {
        session: db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id),
        usage: db.prepare('SELECT * FROM token_usage_events WHERE session_id = ?').all(id),
        coverage: db.prepare('SELECT * FROM usage_event_coverage WHERE session_id = ?').all(id),
      }
    } finally {
      db.close()
    }
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'claude-archive-'))
    env = {
      HOME: home, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(home, 'config'), CLAUDE_PLUGIN_ROOT: root,
      OHMYC_HOME: join(home, 'archive'), NODE_NO_WARNINGS: '1',
    }
    mkdirSync(join(home, 'config', 'sessions'), { recursive: true })
    mkdirSync(join(home, 'config', 'projects', '-tmp-project'), { recursive: true })
    for (const id of [a, b, other]) append(id,
      { type: 'user', timestamp: '2026-04-30T10:00:00Z', message: { role: 'user', content: 'first prompt' } },
      { type: 'assistant', timestamp: '2026-04-30T10:00:03Z', message: {
        role: 'assistant', id: 'msg', usage: { input_tokens: 23, output_tokens: 9 },
      } },
    )
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  it('refreshes a live pane when a user name arrives only through the archive', () => {
    vi.stubEnv('OHMYC_HOME', env.OHMYC_HOME)
    const host = { nameSource: 'derived', name: 'project-1' }
    append(a, { type: 'ai-title', aiTitle: 'AI' })
    const current = paneTitle(a, file(a))
    expect(current(host)).toBe('AI')
    for (const name of ['Manual', 'Renamed']) {
      registry(a, 'user', name)
      disk(a)
      registry(a, host.nameSource, host.name)
      expect(snapshot(a).session?.summary).toBe(name)
      expect.soft(current(host)).toBe(name)
      expect.soft(current(host)).toBe(name)
      expect.soft(paneTitle(a, file(a))(host)).toBe(name)
    }
    rmSync(file(a))
    expect(current(host)).toBe('Renamed')
  })

  it('recovers an archived user name after a gap without overriding a newer local rename', () => {
    const host = { nameSource: 'derived', name: 'project-1' }
    registry(a, 'user', 'Manual')
    disk(a)
    registry(a, host.nameSource, host.name)
    vi.stubEnv('OHMYC_HOME', join(home, 'unavailable'))
    append(a, { type: 'ai-title', aiTitle: 'AI' })
    const current = paneTitle(a, file(a))
    expect(current(host)).toBe('AI')
    vi.stubEnv('OHMYC_HOME', env.OHMYC_HOME)
    expect.soft(current(host)).toBe('Manual')
    expect.soft(current(host)).toBe('Manual')
    expect(current({ nameSource: 'user', name: 'Live' })).toBe('Live')
    append(a, { type: 'system', content: 'More activity' })
    disk(a)
    expect(snapshot(a).session?.summary).toBe('Manual')
    expect.soft(current(host)).toBe('Live')

    vi.stubEnv('OHMYC_HOME', join(home, 'unavailable'))
    append(a, { type: 'custom-title', customTitle: 'Local' })
    const renamed = paneTitle(a, file(a))
    expect(renamed(host)).toBe('Local')
    vi.stubEnv('OHMYC_HOME', env.OHMYC_HOME)
    expect(renamed(host)).toBe('Local')
  })

  it('matches a fresh archive after an in-place title rewrite and another turn', () => {
    function rewrite(customTitle: string, input: number) {
      writeFileSync(file(a), '')
      append(a, { type: 'custom-title', customTitle },
        { type: 'user', message: { role: 'user', content: 'First' } },
        { type: 'assistant', timestamp: '2026-04-30T10:00:03Z',
          message: { role: 'assistant', id: 'one', usage: { input_tokens: input } } },
        { type: 'system', content: 'x'.repeat(8 * 1024 * 1024) })
    }
    rewrite('Name-A', 2)
    disk(a)
    expect(snapshot(a).session?.summary).toBe('Name-A')
    const inode = statSync(file(a)).ino
    rewrite('Name-B', 7)
    append(a, { type: 'user', message: { role: 'user', content: 'Second' } },
      { type: 'assistant', timestamp: '2026-04-30T10:00:05Z',
        message: { role: 'assistant', id: 'two', usage: { input_tokens: 9 } } })
    expect(statSync(file(a)).ino).toBe(inode)
    disk(a)
    const updated = snapshot(a).session
    env.OHMYC_HOME = join(home, 'fresh')
    disk(a)
    const fresh = snapshot(a).session
    expect(fresh).toMatchObject({ summary: 'Name-B', turns: 2, tokens_input: 16 })
    expect(updated).toEqual({ ...fresh, ingested_at: updated?.ingested_at })
  })

  it('uses the matching main session AI title on the jq path and custom title on disk', () => {
    registry(a, 'derived', 'project-1')
    append(a,
      { type: 'ai-title', aiTitle: 'Generated' },
      { type: 'custom-title', customTitle: 'Different session', sessionId: b },
      { type: 'custom-title', customTitle: 'Child', isSidechain: true },
      { type: 'custom-title', customTitle: 'Child', agentId: 'agent' },
    )
    const hook = spawnSync('bash', [join(root, 'hooks/claude/ingest.sh')], {
      env, encoding: 'utf8', input: JSON.stringify({ session_id: a, transcript_path: file(a) }),
    })
    expect(hook.status, hook.stderr).toBe(0)
    expect(hook.stderr).toContain('Using jq fast path')
    expect(hook.stderr).not.toContain('slow path')
    expect(snapshot(a).session).toMatchObject({ summary: 'Generated', summary_source: 'auto' })

    append(a,
      { type: 'custom-title', customTitle: 'Renamed' },
      { type: 'ai-title', aiTitle: 'Later AI suggestion' },
      { type: 'system', subtype: 'away_summary', content: 'Different summary' },
    )
    disk(a)
    expect(snapshot(a).session?.summary).toBe('Renamed')
  })

  it('accepts only a matching user-set registry name and preserves it through transcript gaps', () => {
    registry(a, 'user', 'Live rename')
    disk(b)
    expect(snapshot(b).session?.summary).toBe('first prompt')
    disk(a)
    expect(snapshot(a).session?.summary).toBe('Live rename')
    registry(a, 'derived', 'project-1')
    writeFileSync(file(a), '{"type":"ai-title"')
    disk(a)
    expect(snapshot(a).session?.summary).toBe('Live rename')
  })

  it('keeps an earlier manual name when the transcript grows beyond the assistant tail', () => {
    append(a, { type: 'custom-title', customTitle: 'Manual' })
    disk(a)
    const before = snapshot(a)
    expect(before.session?.summary).toBe('Manual')
    append(a,
      { type: 'system', content: 'x'.repeat(8 * 1024 * 1024 + 100) },
      { type: 'ai-title', aiTitle: 'Generated' },
    )
    disk(b)
    expect.soft(snapshot(a)).toEqual(before)
    disk(a)
    expect.soft(snapshot(a).session?.summary).toBe('Manual')
    append(a, { type: 'custom-title', customTitle: 'Renamed again' })
    disk(b)
    expect(snapshot(a).session?.summary).toBe('Renamed again')
  })

  it('repairs legacy summaries and titles outside the last 64 KiB on another session’s Stop', () => {
    disk(b)
    const large = '018bcfe5-6800-7000-8000-000000000004'
    append(a, { type: 'custom-title', customTitle: 'Manual A' },
      { type: 'system', subtype: 'away_summary', content: 'Away A' })
    append(other, { type: 'custom-title', customTitle: 'Manual other' },
      { type: 'system', content: 'x'.repeat(72000) })
    append(large, { type: 'ai-title', aiTitle: 'Old AI' },
      { type: 'system', content: 'x'.repeat(20 * 1024 * 1024) },
      { type: 'custom-title', customTitle: 'Manual large' })
    const db = new DatabaseSync(join(home, 'archive', 'timeline.db'))
    try {
      const seed = db.prepare(`
        INSERT INTO sessions (session_id, agent_name, transcript_path, last_offset, summary, summary_source,
          project, started_at, ended_at, duration_ms, turns, tokens_input, tokens_output, tokens_cached, ingested_at)
        VALUES (?, 'claude', ?, ?, ?, ?, 'project', 10, 15, 5, 1, 13, 7, 3, 25)
      `)
      seed.run(a, file(a), statSync(file(a)).size, 'Away A', 'auto')
      seed.run(other, file(other), statSync(file(other)).size, 'first prompt', 'first_message')
      seed.run(large, file(large), statSync(file(large)).size, 'Manual large', 'auto')
    } finally {
      db.close()
    }
    const previous = snapshot(a)
    disk(b)
    expect.soft(snapshot(a)).toEqual({ ...previous, session: { ...previous.session, summary: 'Manual A' } })
    expect.soft(snapshot(other).session?.summary).toBe('Manual other')
    expect.soft(snapshot(large).session?.summary).toBe('Manual large')
    append(large, { type: 'custom-title', customTitle: 'Latest name' })
    disk(b)
    expect(snapshot(large).session?.summary).toBe('Latest name')
  })

  it('updates the latest away summary until a session has a name', () => {
    for (const content of ['Away 1', 'Away 2']) {
      append(a, { type: 'system', subtype: 'away_summary', content })
      disk(a)
      expect(snapshot(a).session).toMatchObject({ summary: content, summary_source: 'auto' })
    }
  })

  it('repairs late titles on another session’s Stop without re-archiving usage or touching other agents', () => {
    disk(a)
    disk(other, 'cursor')
    const original = snapshot(a)
    expect(original.usage).toHaveLength(1)
    const cursor = snapshot(other)
    append(other, { type: 'custom-title', customTitle: 'Wrong host' })
    append(a, { type: 'ai-title', aiTitle: 'Late AI title' })
    disk(b)
    expect(snapshot(a)).toEqual({
      ...original, session: { ...original.session, summary: 'Late AI title', summary_source: 'auto' },
    })
    append(a, { type: 'custom-title', customTitle: 'Late rename' })
    disk(b)
    expect(snapshot(a)).toEqual({
      ...original, session: { ...original.session, summary: 'Late rename', summary_source: 'auto' },
    })
    append(a,
      { type: 'system', content: 'x'.repeat(72000) },
      { type: 'ai-title', aiTitle: 'Later AI suggestion' },
    )
    disk(b)
    expect(snapshot(a).session?.summary).toBe('Late rename')
    expect(snapshot(other)).toEqual(cursor)
    expect(snapshot(b).session?.summary).toBe('first prompt')
  })
})
