import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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
    const db = new DatabaseSync(join(home, 'archive', 'timeline.db'), { readOnly: true })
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
  afterEach(() => rmSync(home, { recursive: true, force: true }))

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
