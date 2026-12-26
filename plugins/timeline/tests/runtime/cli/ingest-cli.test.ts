import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { closeDatabase, openDatabase } from '@ohmyc/timeline'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest'

const INGEST_MJS = path.resolve(import.meta.dirname, '../../../dist/ingest.mjs')

const MINIMAL_TRANSCRIPT = [
  '{"type":"user","timestamp":"2026-04-30T10:00:00.000Z","message":{"role":"user","content":"hello"}}',
  '{"type":"assistant","timestamp":"2026-04-30T10:00:05.000Z","message":{"role":"assistant","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":5,"output_tokens":3}}}',
].join('\n')

describe('dist/ingest.mjs (node entry)', () => {
  let tmpDir: string
  let dbDir: string
  let transcriptPath: string
  let home: NodeJS.ProcessEnv

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ingest-node-'))
    dbDir = path.join(tmpDir, 'ohmyc')
    home = { HOME: tmpDir, CODEX_HOME: path.join(tmpDir, 'codex'), OHMYC_HOME: dbDir }
    mkdirSync(dbDir, { recursive: true })
    transcriptPath = path.join(tmpDir, 'session-aaa.jsonl')
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function run(args: string[], stdin?: string, env: NodeJS.ProcessEnv = {}) {
    return spawnSync('node', [INGEST_MJS, ...args], {
      env: { ...process.env, ...home, ...env },
      input: stdin,
      encoding: 'utf8',
    })
  }

  function runFromCacheWithoutNodeModules(args: string[], stdin?: string) {
    const cacheDir = path.join(tmpDir, 'cache-plugin')
    const cacheDist = path.join(cacheDir, 'dist')
    mkdirSync(cacheDist, { recursive: true })
    copyFileSync(INGEST_MJS, path.join(cacheDist, 'ingest.mjs'))

    return spawnSync('node', [path.join(cacheDist, 'ingest.mjs'), ...args], {
      env: { ...process.env, ...home },
      input: stdin,
      encoding: 'utf8',
    })
  }

  function readDb<QueryResult>(query: (db: ReturnType<typeof openDatabase>) => QueryResult): QueryResult {
    const db = openDatabase({ dbPath: path.join(dbDir, 'timeline.db') })
    try {
      return query(db)
    } finally {
      closeDatabase(db)
    }
  }

  it('ingests from disk via --session-id + --transcript-path', () => {
    writeFileSync(transcriptPath, `${MINIMAL_TRANSCRIPT}\n`)
    const result = run(['--session-id', 'session-aaa', '--transcript-path', transcriptPath])

    expect(result.status).toBe(0)

    const row = readDb(db =>
      db.prepare('SELECT session_id, turns FROM sessions WHERE session_id = ?').get('session-aaa') as
      | { session_id: string; turns: number }
      | undefined,
    )

    expect(row).toBeDefined()
    expect(row?.session_id).toBe('session-aaa')
    expect(row?.turns).toBe(1)
  })

  it.each([false, true])('records successful Codex command reads with raw input: %s', raw => {
    const completion = (status: string, exitCode: number, name: string, type = 'read') => ({
      type: 'event_msg', timestamp: '2026-06-12T14:05:25.000Z',
      payload: { type: 'item_completed', item: {
        type: 'CommandExecution', status, exit_code: exitCode,
        parsed_cmd: [{ type, path: `.agents/skills/${name}/SKILL.md` }],
      } },
    })
    writeFileSync(transcriptPath, [
      { type: 'session_meta', timestamp: '2026-06-12T14:05:24.000Z', payload: { cwd: '/tmp/project' } },
      completion('completed', 0, 'read-skill'),
      completion('failed', 1, 'missing-skill'),
      completion('completed', 0, 'search-only', 'search'),
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const sessionId = 'codex-skill'
    const result = raw
      ? run(['--raw'], JSON.stringify({
        sessionId, transcriptPath, agentName: 'codex', project: '/tmp/project',
        startedAt: 1, endedAt: 2, durationMs: 1, turns: 1, model: null,
        summary: 'Read a skill', summarySource: 'first_message',
        fileSize: 0, tools: [], skills: ['attached-skill'],
      }))
      : run(['--session-id', sessionId, '--transcript-path', transcriptPath, '--agent-name', 'codex'])
    expect(result.status, result.stderr).toBe(0)
    const skills = readDb(db => db.prepare(
      'SELECT skill_name FROM session_skills WHERE session_id = ? ORDER BY skill_name',
    ).all(sessionId) as { skill_name: string }[]).map(row => row.skill_name)
    expect(skills).toEqual(raw ? ['attached-skill', 'read-skill'] : ['read-skill'])
  })

  it('ingests Codex transcripts from disk via --agent-name codex', () => {
    const codexTranscript = [
      '{"timestamp":"2026-06-12T14:05:24.091Z","type":"session_meta","payload":{"id":"codex-session-001","timestamp":"2026-06-12T14:04:08.529Z","cwd":"/tmp/codex-project","originator":"Codex Desktop"}}',
      '{"timestamp":"2026-06-12T14:05:24.153Z","type":"turn_context","payload":{"turn_id":"turn-001","cwd":"/tmp/codex-project","model":"gpt-5.5"}}',
      '{"timestamp":"2026-06-12T14:05:24.165Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"review this plan"}]}}',
      String.raw`{"timestamp":"2026-06-12T14:05:30.000Z","type":"response_item","payload":{"type":"function_call","name":"functions.exec_command","arguments":"{\"cmd\":\"pwd\"}"}}`,
      '{"timestamp":"2026-06-12T14:05:40.000Z","type":"event_msg","payload":{"type":"token_count","info":{"input_tokens":10,"output_tokens":5,"cached_input_tokens":2}}}',
    ].join('\n')
    writeFileSync(transcriptPath, `${codexTranscript}\n`)

    const result = run([
      '--session-id',
      'codex-session-001',
      '--transcript-path',
      transcriptPath,
      '--agent-name',
      'codex',
    ])

    expect(result.status).toBe(0)

    const row = readDb(db =>
      db
        .prepare('SELECT session_id, agent_name, project, turns FROM sessions WHERE session_id = ?')
        .get('codex-session-001') as {
          session_id: string
          agent_name: string
          project: string
          turns: number
        } | undefined,
    )

    expect(row).toMatchObject({
      session_id: 'codex-session-001',
      agent_name: 'codex',
      project: '/tmp/codex-project',
      turns: 1,
    })
  })

  it('keeps byte offsets and cumulative deltas across a long UTF-8 record and malformed JSONL', () => {
    const usage = (input: number) => JSON.stringify({
      type: 'event_msg', timestamp: '2026-06-12T14:05:40.000Z',
      payload: { type: 'token_count', info: { input_tokens: input, output_tokens: 2 } },
    })
    const header = JSON.stringify({
      type: 'turn_context', payload: { model: 'demo', context: '界'.repeat(200_000) },
    }) + '\r\n'
    const prefix = header + usage(5) + '\r\n{broken\r\n'
    writeFileSync(transcriptPath, prefix + usage(12))

    const result = run(['--session-id', 'long', '--transcript-path', transcriptPath, '--agent-name', 'codex'])
    expect(result.status, result.stderr).toBe(0)
    expect(readDb(db => db.prepare(
      'SELECT event_key, tokens_input, model FROM token_usage_events ORDER BY tokens_input',
    ).all())).toEqual([
      { event_key: `line:${Buffer.byteLength(header)}`, tokens_input: 5, model: 'demo' },
      { event_key: `line:${Buffer.byteLength(prefix)}`, tokens_input: 7, model: 'demo' },
    ])
    expect(readDb(db => db.prepare('SELECT status FROM usage_event_coverage').get())).toEqual({ status: 'partial' })
  })

  it('counts the final usage once per Claude message ID across large records', () => {
    const message = (input: number) => JSON.stringify({
      type: 'assistant', timestamp: '2026-06-12T14:05:40.000Z',
      message: { role: 'assistant', id: 'same', content: 'x'.repeat(300_000), usage: { input_tokens: input } },
    })
    writeFileSync(transcriptPath, [message(6), message(9)].join('\n'))

    const result = run(['--session-id', 'session-aaa', '--transcript-path', transcriptPath])
    expect(result.status, result.stderr).toBe(0)
    expect(readDb(db => db.prepare('SELECT tokens_input FROM sessions').get())).toEqual({ tokens_input: 9 })
    expect(readDb(db => db.prepare('SELECT event_key, tokens_input FROM token_usage_events').all()))
      .toEqual([{ event_key: 'message:same', tokens_input: 9 }])
  })

  describe('Codex archive titles', () => {
    function setNames(names: Record<string, string | null>, version = 10) {
      const dir = path.join(tmpDir, 'codex')
      mkdirSync(dir, { recursive: true })
      const state = new DatabaseSync(path.join(dir, `state_${version}.sqlite`))
      try {
        state.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, name TEXT, title TEXT)')
        const set = state.prepare('INSERT OR REPLACE INTO threads VALUES (?, ?, ?)')
        for (const [id, name] of Object.entries(names)) set.run(id, name, '# Selected text:')
      } finally {
        state.close()
      }
    }

    function archive(sessionId: string, mode = 'disk') {
      writeFileSync(transcriptPath, [
        '{"timestamp":"2026-06-12T14:05:24.000Z","type":"session_meta","payload":{"cwd":"/tmp/project"}}',
        '{"timestamp":"2026-06-12T14:05:25.000Z","type":"response_item","payload":{"type":"message","role":"user","content":"Review this plan"}}',
        '{"timestamp":"2026-06-12T14:05:26.000Z","type":"event_msg","payload":{"type":"token_count","info":{"input_tokens":10,"output_tokens":5}}}',
      ].join('\n') + '\n')
      const result = mode === 'raw'
        ? run(['--raw'], JSON.stringify({
          sessionId, transcriptPath, agentName: 'codex', project: '/tmp/project',
          startedAt: 1, endedAt: 2, durationMs: 1, turns: 1, model: null,
          summary: 'Review this plan', summarySource: 'first_message', fileSize: 0, tools: [], skills: [],
        }))
        : run(['--session-id', sessionId, '--transcript-path', transcriptPath, '--agent-name', 'codex'])
      expect(result.status, result.stderr).toBe(0)
    }

    const session = (id: string) => readDb(db =>
      db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(id) as Record<string, unknown>,
    )

    it.each(['raw', 'disk'])('archives the latest Codex name and subsequent rename via %s', mode => {
      setNames({ a: 'Stale' }, 9)
      setNames({ a: '  Generated name  ', b: 'Other thread' })
      archive('a', mode)
      expect(session('a')).toMatchObject({ summary: 'Generated name', summary_source: 'auto' })
      setNames({ a: 'Renamed' })
      archive('a', mode)
      expect(session('a')).toMatchObject({ summary: 'Renamed', summary_source: 'auto' })
    })

    it('keeps the last known name when state is unavailable and ignores untitled placeholders', () => {
      archive('a')
      archive('b')
      readDb(db => db.exec(`UPDATE sessions SET summary_source = 'auto',
        summary = CASE session_id WHEN 'a' THEN 'Known name' ELSE '(untitled session)' END`))
      archive('a')
      archive('b')
      expect(session('a')).toMatchObject({ summary: 'Known name', summary_source: 'auto' })
      expect(session('b')).toMatchObject({ summary: 'Review this plan', summary_source: 'first_message' })
    })

    it('refreshes late names and renames on another thread’s Stop without changing other data', () => {
      setNames({ a: '   ', b: null })
      archive('a')
      archive('b')
      expect(session('a')).toMatchObject({ summary: 'Review this plan', summary_source: 'first_message' })
      expect(run(['--session-id', 'other', '--transcript-path', transcriptPath]).status).toBe(0)
      const other = session('other')
      const first = session('a')
      setNames({ a: 'Late name', other: 'Wrong agent', untracked: 'Never archived' })
      archive('b', 'raw')
      expect(session('a')).toEqual({ ...first, summary: 'Late name', summary_source: 'auto' })
      setNames({ a: 'Renamed' })
      archive('b')
      expect(session('a')).toEqual({ ...first, summary: 'Renamed', summary_source: 'auto' })
      expect(session('b')).toMatchObject({ summary: 'Review this plan', summary_source: 'first_message' })
      expect(session('other')).toEqual(other)
      expect(session('untracked')).toBeUndefined()
    })
  })

  it('ingests pre-parsed JSON from stdin via --raw', () => {
    writeFileSync(transcriptPath, `${MINIMAL_TRANSCRIPT}\n`)
    const parsed = {
      sessionId: 'session-bbb',
      project: 'demo',
      agentName: 'claude',
      startedAt: 1_714_478_400_000,
      endedAt: 1_714_478_405_000,
      durationMs: 5000,
      turns: 1,
      tokensInput: 100,
      tokensOutput: 50,
      tokensCached: 9,
      summary: 'hello',
      summarySource: 'first_message',
      transcriptPath,
      fileSize: 0,
      tools: [],
      skills: [],
      model: null,
    }

    const result = run(['--raw'], JSON.stringify(parsed))
    expect(result.status).toBe(0)

    const row = readDb(db =>
      db.prepare('SELECT session_id, project FROM sessions WHERE session_id = ?').get('session-bbb') as
      | { session_id: string; project: string }
      | undefined,
    )

    expect(row?.session_id).toBe('session-bbb')
    expect(row?.project).toBe('demo')
    expect(readDb(db => db.prepare(
      'SELECT tokens_input, tokens_output, tokens_cached FROM sessions WHERE session_id = ?',
    ).get('session-bbb'))).toEqual({ tokens_input: 5, tokens_output: 3, tokens_cached: 0 })
    expect(run(['--raw'], JSON.stringify(parsed)).status).toBe(0)
    expect(readDb(db => db.prepare('SELECT COUNT(*) AS n, SUM(tokens_input+tokens_output+tokens_cached) AS total FROM token_usage_events').get())).toEqual({ n: 1, total: 8 })
  })

  it('ingests a Cursor hook from stdin', () => {
    const result = run(['--hook', 'cursor'], JSON.stringify({
      hook_event_name: 'postToolUse',
      conversation_id: 'c1',
      generation_id: 't1',
      tool_use_id: 'call1',
      tool_name: 'Shell',
      workspace_roots: ['/tmp/demo'],
    }))

    expect(result.status).toBe(0)
    expect(readDb(db => db.prepare(
      'SELECT agent_name FROM sessions WHERE session_id = ?',
    ).get('cursor:c1'))).toEqual({ agent_name: 'cursor' })
  })

  it('replays a hook after database opening fails under a write lock', () => {
    readDb(() => undefined)
    const locked = new DatabaseSync(path.join(dbDir, 'timeline.db'))
    locked.exec('BEGIN IMMEDIATE')
    try {
      const result = run(['--hook', 'cursor'], JSON.stringify({
        hook_event_name: 'postToolUse',
        conversation_id: 'busy-session',
        generation_id: 'busy-turn',
        tool_use_id: 'busy-read',
        tool_name: 'Read',
        workspace_roots: ['/tmp/demo'],
      }))
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      expect(locked.prepare('SELECT count(*) AS count FROM sessions').get()).toEqual({ count: 0 })
    } finally {
      locked.exec('ROLLBACK')
      locked.close()
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(run(['--replay-pending']).status).toBe(0)
      expect(readDb(db => db.prepare(
        'SELECT session_id, turns FROM sessions',
      ).all())).toEqual([{ session_id: 'cursor:busy-session', turns: 0 }])
      expect(readDb(db => db.prepare(
        'SELECT session_id, tool_name, call_count FROM session_tools',
      ).all())).toEqual([{ session_id: 'cursor:busy-session', tool_name: 'Read', call_count: 1 }])
    }
  })

  it('detects native hook hosts without opening the database', () => {
    const result = run(['--detect-host'], JSON.stringify({
      sessionId: 'g1',
      hookEventName: 'stop',
    }))

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('grok\n')
    expect(result.stderr).toBe('')
    expect(existsSync(path.join(dbDir, 'timeline.db'))).toBe(false)
  })

  it('prefers native payload evidence over inherited host variables', () => {
    const result = run(['--detect-host'], JSON.stringify({
      sessionId: 'g1',
      hookEventName: 'stop',
    }), { CURSOR_VERSION: 'fixture' })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('grok\n')
  })

  it('deduplicates one native Grok event across native and compatibility loading', () => {
    const payload = JSON.stringify({
      sessionId: 'g1',
      hookEventName: 'post_tool_use',
      hook_event_name: 'PostToolUse',
      promptId: 'p1',
      toolUseId: 'call1',
      toolName: 'read_file',
      workspaceRoot: '/tmp/demo',
    })

    expect(run(['--hook', 'auto'], payload, { CLAUDE_PLUGIN_ROOT: '/compat' }).status).toBe(0)
    expect(run(['--hook', 'auto'], payload, { GROK_HOME: '/native' }).status).toBe(0)
    expect(readDb(db => db.prepare(
      'SELECT call_count FROM session_tools WHERE session_id = ? AND tool_name = ?',
    ).get('grok:g1', 'read_file'))).toEqual({ call_count: 1 })
  })

  it('records Antigravity usage at the native step time across repeated Stop hooks', () => {
    const transcriptPath = path.join(tmpDir, 'antigravity.log')
    const started = '2026-11-29T15:59:00Z'
    const responded = '2026-11-29T16:01:00Z'
    const prompt = {
      type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
      step_index: 0, created_at: started, content: 'Test prompt',
    }
    const planner = {
      type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
      step_index: 1, created_at: responded, model: 'gemini',
      input_tokens: 12, output_tokens: 4, cache_read_tokens: 30,
    }
    const checkpoint = {
      type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE',
      step_index: 2, created_at: '2026-11-29T16:02:00Z',
      input_tokens: 2, output_tokens: 11, cache_read_tokens: 5,
    }
    const writeTranscript = (...rows: object[]) => {
      const content = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
      writeFileSync(transcriptPath, content)
      return Buffer.byteLength(content)
    }
    const ingest = () => {
      const result = run(['--hook', 'antigravity'], JSON.stringify({
        hookEventName: 'Stop', conversationId: 'agy-test', transcriptPath,
      }))
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({})
    }
    const stats = () => readDb(db => ({
      session: db.prepare('SELECT started_at, tokens_input, tokens_output, tokens_cached, token_status FROM sessions').get(),
      events: db.prepare('SELECT event_key, occurred_at, tokens_input, tokens_output, tokens_cached, model FROM token_usage_events ORDER BY event_key').all(),
    }))
    writeTranscript(prompt, planner)
    ingest()
    const completeSize = writeTranscript(prompt, planner, checkpoint, { ...planner, status: 'ERROR', step_index: 3 })
    ingest()
    ingest()
    expect(stats()).toEqual({
      session: {
        started_at: Date.parse(started), tokens_input: 14, tokens_output: 15, tokens_cached: 35, token_status: 'complete',
      },
      events: [
        {
          event_key: 'step:1', occurred_at: Date.parse(responded),
          tokens_input: 12, tokens_output: 4, tokens_cached: 30, model: 'gemini',
        },
        {
          event_key: 'step:2', occurred_at: Date.parse(checkpoint.created_at),
          tokens_input: 2, tokens_output: 11, tokens_cached: 5, model: null,
        },
      ],
    })
    const partialSize = writeTranscript(prompt, planner, checkpoint, { ...planner, step_index: 3, input_tokens: -1 })
    expect(partialSize).toBeLessThan(completeSize)
    ingest()
    expect(stats()).toMatchObject({ session: { token_status: 'partial', tokens_input: 14 } })
    expect(stats().events).toHaveLength(2)
    expect(readDb(db => db.prepare('SELECT last_offset FROM sessions').get())).toEqual({ last_offset: partialSize })
  })

  it('replays pending collector events', () => {
    const result = run(['--replay-pending'])

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
  })

  it('rejects multiple write modes', () => {
    const result = run(['--hook', 'cursor', '--raw'], '{}')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--hook, --raw, --replay-pending, and disk mode are mutually exclusive')
  })

  it('rejects invalid hook JSON', () => {
    const result = run(['--hook', 'cursor'], 'not json')

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('invalid JSON on stdin')
  })

  it('ingests pre-parsed JSON from an installed Codex cache without node_modules', () => {
    const parsed = {
      sessionId: 'session-cache',
      project: 'demo-cache',
      agentName: 'codex',
      startedAt: 1_714_478_400_000,
      endedAt: 1_714_478_405_000,
      durationMs: 5000,
      turns: 1,
      tokensInput: 5,
      tokensOutput: 3,
      tokensCached: 0,
      summary: 'hello from cache',
      summarySource: 'first_message',
      transcriptPath: '/dev/null',
      fileSize: 0,
      tools: [{ toolName: 'exec_command', callCount: 1 }],
      skills: ['test-driven-development'],
      model: 'gpt-5.5',
    }

    const result = runFromCacheWithoutNodeModules(['--raw'], JSON.stringify(parsed))
    expect(result.status).toBe(0)

    const { row, skill } = readDb((db) => {
      const row = db
        .prepare('SELECT session_id, agent_name, project FROM sessions WHERE session_id = ?')
        .get('session-cache') as { session_id: string; agent_name: string; project: string } | undefined
      const skill = db
        .prepare('SELECT skill_name FROM session_skills WHERE session_id = ?')
        .get('session-cache') as { skill_name: string } | undefined

      return { row, skill }
    })

    expect(row).toMatchObject({
      session_id: 'session-cache',
      agent_name: 'codex',
      project: 'demo-cache',
    })
    expect(skill?.skill_name).toBe('test-driven-development')
  })

  it('exits 1 when neither --raw nor required disk args are provided', () => {
    const result = run([])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--session-id and --transcript-path are required')
  })

  it('exits 1 when --raw receives empty stdin', () => {
    const result = run(['--raw'], '')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--raw expects JSON on stdin')
  })

  it('exits 1 when --raw receives invalid JSON', () => {
    const result = run(['--raw'], 'not json')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('invalid JSON on stdin')
  })
})
