import { spawn } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { markInstallation } from '../managed-install'

const plugin = path.resolve(import.meta.dirname, '../../..')
const A = '52e87c55-a3d1-4d18-85f5-01b101021042'
const B = '669a43b6-4645-4875-8f99-7e0b94043bee'

describe('Antigravity Desktop assistant hooks from the installed manifest', () => {
  let tmp: string
  let home: string
  let ohmyc: string
  let installed: string
  let workspace: string
  let received: unknown[]
  let server: Server | undefined
  const commands = JSON.parse(readFileSync(path.join(plugin, 'hooks.json'), 'utf8'))['ohmyc-timeline']

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-'))
    home = path.join(tmp, 'home')
    ohmyc = path.join(tmp, 'o')
    workspace = path.join(tmp, 'workspace')
    installed = path.join(home, '.gemini', 'config', 'plugins', 'ohmyc-timeline')
    mkdirSync(installed, { recursive: true })
    mkdirSync(ohmyc)
    cpSync(path.join(plugin, 'hooks.json'), path.join(installed, 'hooks.json'))
    cpSync(path.join(plugin, 'dist'), path.join(installed, 'dist'), { recursive: true })
    received = []
  })

  async function closeSocket() {
    const current = server
    server = undefined
    if (current) await new Promise<void>((resolve, reject) =>
      current.close(error => error ? reject(error) : resolve()))
  }

  afterEach(async () => {
    await closeSocket()
    rmSync(tmp, { recursive: true, force: true })
  })

  async function listen() {
    const listener = createServer(socket => {
      socket.setEncoding('utf8')
      let buffer = ''
      socket.on('data', chunk => { buffer += chunk })
      socket.on('end', () => {
        expect(buffer).toMatch(/\n$/)
        received.push(...buffer.trimEnd().split('\n').map(line => JSON.parse(line)))
      })
    })
    server = listener
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(path.join(ohmyc, 'assistant-events.sock'), resolve)
    })
  }

  function transcript(id: string, host = 'antigravity') {
    return path.join(home, '.gemini', host, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  }

  function writeTranscript(file: string, ...rows: (object | null)[]) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  }

  function user(step: number, time: number, prompt: string) {
    return {
      step_index: step, created_at: new Date(time).toISOString(),
      type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
      content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
    }
  }

  function response(step: number, time: number) {
    return {
      step_index: step, created_at: new Date(time).toISOString(),
      type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
      input_tokens: 12, output_tokens: 4, cache_read_tokens: 30, model: 'gemini',
    }
  }

  async function hook(id: string, name: 'PreInvocation' | 'Stop', lastUserInput: string, fields: object = {}) {
    const payload = {
      hookEventName: name, cwd: workspace, workspacePaths: [workspace],
      conversationId: id.toUpperCase(), rootConversationId: id, transcriptPath: transcript(id),
      lastUserInput,
      ...(name === 'Stop' ? { executionNum: 0, terminationReason: 'NO_TOOL_CALL', fullyIdle: true } :
        { initialNumSteps: 1, invocationNum: 0 }),
      ...fields,
    }
    const result = await new Promise<{ code: number | null, stdout: string, stderr: string }>((resolve, reject) => {
      const child = spawn('sh', ['-c', commands[name][0].command], {
        cwd: installed, env: { ...process.env, HOME: home, OHMYC_HOME: ohmyc },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      child.on('error', reject)
      child.on('close', code => resolve({ code, stdout, stderr }))
      child.stdin.end(JSON.stringify(payload))
    })
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toBe('{}\n')
  }

  function summaries() {
    const db = new DatabaseSync(path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'))
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT '', nesting_depth INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
    `)
    return db
  }

  it('uses Desktop titles by ID and refreshes late names without replaying old turns', async () => {
    const time = Date.now() - 1000
    const full = transcript(A).replace('transcript.jsonl', 'transcript_full.jsonl')
    writeTranscript(full, user(1, time, 'Question A'), response(2, time + 1))
    writeTranscript(transcript(B), user(1, time, 'Question B'), response(2, time + 1))
    const host = summaries()
    try {
      const save = host.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, title) VALUES (?, ?)')
      save.run(A, '')
      save.run(B, 'B title')
      await hook(A, 'Stop', 'Question A', { transcriptPath: full })
      const db = new DatabaseSync(path.join(ohmyc, 'timeline.db'), { readOnly: true })
      try {
        const row = (id: string) => db.prepare('SELECT * FROM sessions WHERE session_id = ?')
          .get('antigravity:' + id.toUpperCase())
        const usage = () => db.prepare('SELECT * FROM token_usage_events WHERE session_id = ?')
          .all('antigravity:' + A.toUpperCase())
        const a = row(A)
        const before = usage()
        expect(a).toMatchObject({ summary: 'Question A', summary_source: 'first_message' })
        expect(before).toHaveLength(1)
        save.run(A, 'Late title')
        await hook(B, 'Stop', 'Question B')
        expect(row(B)).toMatchObject({ summary: 'B title', summary_source: 'auto' })
        expect(row(A)).toEqual({ ...a, summary: 'Late title', summary_source: 'auto' })
        save.run(A, 'Renamed A')
        await hook(B, 'Stop', 'Question B')
        expect(row(A)).toEqual({ ...a, summary: 'Renamed A', summary_source: 'auto' })
        expect(usage()).toEqual(before)
        host.exec('DROP TABLE conversation_summaries')
        await hook(A, 'Stop', 'Question A', { transcriptPath: full })
        expect(row(A)).toMatchObject({ summary: 'Renamed A', summary_source: 'auto' })
      } finally {
        db.close()
      }
    } finally {
      host.close()
    }
  })

  it('never takes Desktop names for child conversations or CLI transcripts', async () => {
    const time = Date.now() - 1000
    const cli = transcript(B, 'antigravity-cli')
    writeTranscript(transcript(A), user(1, time, 'Child'))
    writeTranscript(cli, user(1, time, 'CLI'))
    const host = summaries()
    try {
      host.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, 1)').run(A, 'Child name', B)
      host.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(B, 'Desktop name')
    } finally {
      host.close()
    }
    await hook(B, 'Stop', 'CLI', { transcriptPath: cli })
    await hook(A, 'Stop', 'Child', { rootConversationId: B })
    const db = new DatabaseSync(path.join(ohmyc, 'timeline.db'), { readOnly: true })
    try {
      expect(db.prepare('SELECT summary FROM sessions ORDER BY session_id').all()).toEqual([
        { summary: 'Child' }, { summary: 'CLI' },
      ])
    } finally {
      db.close()
    }
  })

  it('does not refresh Desktop history on CLI or child Stops', async () => {
    const time = Date.now() - 1000
    const cli = transcript(B, 'antigravity-cli')
    writeTranscript(transcript(A), user(1, time, 'Root'))
    writeTranscript(cli, user(1, time, 'CLI'))
    writeTranscript(transcript(B), user(1, time, 'Child'))
    const host = summaries()
    try {
      host.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(A, 'Before')
      await hook(A, 'Stop', 'Root')
      host.exec("UPDATE conversation_summaries SET title = 'Later'")
      await hook(B, 'Stop', 'CLI', { transcriptPath: cli })
      await hook(B, 'Stop', 'Child', { rootConversationId: A })
      const db = new DatabaseSync(path.join(ohmyc, 'timeline.db'), { readOnly: true })
      try {
        expect(db.prepare('SELECT summary FROM sessions WHERE session_id = ?').get('antigravity:' + A.toUpperCase())?.summary)
          .toBe('Before')
      } finally {
        db.close()
      }
    } finally {
      host.close()
    }
  })

  it('sends matching v1 frames once per turn, while archiving historical token steps', async () => {
    await listen()
    const time = Date.now() - 1000
    const historical = user(7, time - 600_000, 'Old question')
    const olderResponse = response(8, time - 590_000)
    const a = user(20, time, 'Question A')
    const b = user(1, time + 1, 'Question B')
    writeTranscript(transcript(A), historical, olderResponse, a)
    writeTranscript(transcript(B), b)

    await hook(A, 'PreInvocation', 'Question A')
    await hook(A, 'PreInvocation', 'Question A')
    await hook(B, 'PreInvocation', 'Question B')
    await hook(A, 'PreInvocation', 'Question A', { invocationNum: 1 })
    writeTranscript(transcript(B), b, response(2, time + 2))
    await hook(B, 'Stop', 'Question B', { last_assistant_message: 'unverified', toolResult: 'private' })
    writeTranscript(transcript(A), historical, olderResponse, a, response(21, time + 3))
    await hook(A, 'Stop', 'Question A', { fullyIdle: false })
    await hook(A, 'Stop', 'Question A', { executionNum: 1, continuationActive: true })
    await hook(A, 'Stop', 'Question A')

    const expected = (id: string, type: string, started: number, turnId: string, outcome?: string) => ({
      v: 1, key: { agent: 'antigravity', sessionId: id }, type,
      eventId: `antigravity:${type}:${id}:${started}:${turnId}`,
      turnOrder: { hostStartedAtMs: started, turnId },
      occurredAtMs: outcome ? expect.any(Number) : started,
      ...(outcome ? { outcome } : {}),
    })
    expect(received).toEqual([
      expected(A, 'turnStarted', time, 'step:0000000000000020'),
      expected(B, 'turnStarted', time + 1, 'step:0000000000000001'),
      expected(B, 'turnFinished', time + 1, 'step:0000000000000001', 'replied'),
      expected(A, 'turnFinished', time, 'step:0000000000000020', 'replied'),
    ])
    const db = new DatabaseSync(path.join(ohmyc, 'timeline.db'), { readOnly: true })
    try {
      const rows = db.prepare('SELECT turns, tokens_input, tokens_output, tokens_cached FROM sessions ORDER BY turns').all()
      expect(rows).toEqual([
        { turns: 1, tokens_input: 12, tokens_output: 4, tokens_cached: 30 },
        { turns: 2, tokens_input: 24, tokens_output: 8, tokens_cached: 60 },
      ])
    } finally {
      db.close()
    }
  })

  it('identifies a managed start and sends only the final visible answer once', async () => {
    const identity = markInstallation(installed)
    const time = Date.now() - 1000
    const question = user(1, time, 'private prompt')
    writeTranscript(transcript(A), question)
    await listen()
    await hook(A, 'PreInvocation', 'private prompt')
    writeTranscript(transcript(A), question,
      { ...response(2, time + 1), content: 'private plan', tool_calls: [{ name: 'read' }] },
      { step_index: 3, type: 'TOOL_RESULT', status: 'DONE', content: 'private result' },
      { ...response(4, time + 2), thinking: 'private thoughts', tool_calls: [], content: '  已完成\n  ' + '🚀'.repeat(180) },
      { ...response(5, time + 3), type: 'CHECKPOINT', source: 'SYSTEM', content: 'private checkpoint' })
    await hook(A, 'Stop', 'private prompt', { fullyIdle: false })
    expect(received).toHaveLength(1)
    await hook(A, 'Stop', 'private prompt')
    await hook(A, 'Stop', 'private prompt')
    expect(received).toMatchObject([
      { v: 1, type: 'turnStarted', ...identity },
      { v: 1, type: 'turnFinished', outcome: 'replied', replyPreview: '已完成 ' + '🚀'.repeat(176) },
    ])
    expect(received[0]).not.toHaveProperty('replyPreview')
    expect(received[1]).not.toHaveProperty('buildId')
    expect(JSON.stringify(received)).not.toMatch(/private |ohmyc-timeline/)
    expect(readFileSync(path.join(ohmyc, 'assistant-antigravity', A + '.json'), 'utf8')).not.toContain('已完成')
  })

  it.each([
    { thinking: 'private thoughts' },
    { content: '  \n' },
    { content: 'private plan', tool_calls: [{ name: 'read' }] },
    { content: 'private result', type: 'TOOL_RESULT' },
    { content: 'private partial', status: 'RUNNING' },
    { content: 'private stale', step_index: 0 },
    null,
  ])('keeps the status without earlier text when the last step is ambiguous (%j)', async last => {
    const time = Date.now() - 1000
    const question = user(1, time, 'Question')
    writeTranscript(transcript(A), question)
    await listen()
    await hook(A, 'PreInvocation', 'Question')
    writeTranscript(transcript(A), question, { ...response(2, time + 1), content: 'earlier text' },
      last === null ? null : { ...response(3, time + 2), ...last })
    await hook(A, 'Stop', 'Question')
    expect(received).toMatchObject([{ type: 'turnStarted' }, { type: 'turnFinished', outcome: 'replied' }])
    expect(received[1]).not.toHaveProperty('replyPreview')
  })

  it('pairs a verified side question independently and reports it on its parent row', async () => {
    const time = Date.now() - 1000
    const main = user(1, time, 'Main')
    const side = user(1, time, 'Side')
    writeTranscript(transcript(A), main)
    writeTranscript(transcript(B), side)
    const host = summaries()
    try {
      host.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(A, 'Main')
      host.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(B, A)
    } finally {
      host.close()
    }
    await listen()
    const fields = { rootConversationId: A.toUpperCase() }
    await hook(A, 'PreInvocation', 'Main')
    await hook(B, 'PreInvocation', 'Side', fields)
    writeTranscript(transcript(B), side, { ...response(2, time + 1), content: 'Side reply' })
    await hook(B, 'Stop', 'Side', { ...fields, fullyIdle: false })
    await hook(B, 'Stop', 'Side', fields)
    await hook(B, 'Stop', 'Side', fields)
    writeTranscript(transcript(A), main, { ...response(2, time + 2), content: 'Main reply' })
    await hook(A, 'Stop', 'Main')
    const root = { key: { sessionId: A }, turnOrder: { turnId: 'step:0000000000000001' } }
    const btw = { key: { sessionId: A }, turnOrder: { turnId: `btw:${B}:step:0000000000000001` } }
    expect(received).toMatchObject([
      { ...root, type: 'turnStarted' },
      { ...btw, type: 'turnStarted' },
      { ...btw, type: 'turnFinished', outcome: 'replied', replyPreview: 'Side reply' },
      { ...root, type: 'turnFinished', outcome: 'replied', replyPreview: 'Main reply' },
    ])
  })

  it('rejects an unlinked subagent and keeps a verified side cancellation distinct from a reply', async () => {
    const time = Date.now() - 1000
    const fields = { rootConversationId: A }
    writeTranscript(transcript(B), user(1, time, 'Side'))
    const host = summaries()
    try {
      host.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, 1)').run(B, 'Agent', A)
      await listen()
      await hook(B, 'PreInvocation', 'Side', fields)
      expect(received).toEqual([])
      host.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(B, A)
      await hook(B, 'PreInvocation', 'Side', fields)
      await hook(B, 'Stop', 'Side', { ...fields, terminationReason: 'USER_CANCELED' })
      expect(received).toMatchObject([
        { key: { sessionId: A }, type: 'turnStarted' },
        { key: { sessionId: A }, type: 'turnFinished', outcome: 'interrupted' },
      ])
    } finally {
      host.close()
    }
  })

  it('keeps failures and interruptions paired and drops unmatched, stale and foreign hooks', async () => {
    const time = Date.now() - 1000
    const a = user(1, time, 'Native prompt')
    const old = user(1, time - 600_000, 'Old prompt')
    writeTranscript(transcript(A), a)
    writeTranscript(transcript(B), old)
    await listen()
    await hook(A, 'Stop', 'Native prompt', { terminationReason: 'ERROR', error: 'native failure' })
    await hook(A, 'PreInvocation', 'Native prompt', { rootConversationId: B })
    await hook(A, 'PreInvocation', 'Native prompt', { rootConversationId: undefined })
    const cliTranscript = transcript(A, 'antigravity-cli')
    writeTranscript(cliTranscript, a)
    await hook(A, 'PreInvocation', 'Native prompt', { transcriptPath: cliTranscript })
    await hook(B, 'PreInvocation', 'Old prompt')
    await hook(A, 'PreInvocation', 'Native prompt')
    await hook(A, 'Stop', 'Different prompt', { terminationReason: 'ERROR' })
    writeTranscript(transcript(A), a, { ...response(2, time + 1), content: 'Unfinished' })
    await hook(A, 'Stop', 'Native prompt', { terminationReason: 'ERROR', error: 'native failure' })
    const next = user(3, time + 1, 'Cancel this')
    writeTranscript(transcript(A), a, next)
    await hook(A, 'PreInvocation', 'Cancel this')
    writeTranscript(transcript(A), a, next, { ...response(4, time + 2), content: 'Unfinished' })
    await hook(A, 'Stop', 'Cancel this', { terminationReason: 'USER_CANCELED' })
    expect(JSON.stringify(received)).not.toContain('replyPreview')
    expect(received).toMatchObject([
      { type: 'turnStarted', key: { sessionId: A }, turnOrder: { hostStartedAtMs: time } },
      { type: 'turnFinished', key: { sessionId: A }, turnOrder: { hostStartedAtMs: time }, outcome: 'failed' },
      { type: 'turnStarted', key: { sessionId: A }, turnOrder: { hostStartedAtMs: time + 1 } },
      { type: 'turnFinished', key: { sessionId: A }, turnOrder: { hostStartedAtMs: time + 1 }, outcome: 'interrupted' },
    ])
  })

  it('keeps SQLite ingestion working with an absent socket and suppresses ambiguous Stop hooks', async () => {
    const time = Date.now() - 1000
    const a = user(1, time, 'Native prompt')
    writeTranscript(transcript(A), a)
    await hook(A, 'PreInvocation', 'Native prompt')
    writeTranscript(transcript(A), a, response(2, time + 1))
    await hook(A, 'Stop', 'Native prompt')
    await listen()
    await hook(A, 'Stop', 'Native prompt')
    await hook(A, 'PreInvocation', 'Native prompt')
    mkdirSync(path.join(workspace, '.agents'), { recursive: true })
    writeFileSync(path.join(workspace, '.agents', 'hooks.json'), JSON.stringify({
      'continue-after-stop': { Stop: [{ command: './continue' }] },
    }))
    const b = user(3, time + 2, 'Second prompt')
    writeTranscript(transcript(A), a, response(2, time + 1), b)
    await hook(A, 'PreInvocation', 'Second prompt')
    writeTranscript(transcript(A), a, response(2, time + 1), b, response(4, time + 3))
    await hook(A, 'Stop', 'Second prompt')
    expect(received).toEqual([])
    const db = new DatabaseSync(path.join(ohmyc, 'timeline.db'), { readOnly: true })
    try {
      expect(db.prepare('SELECT turns, tokens_input FROM sessions').get()).toEqual({ turns: 2, tokens_input: 24 })
    } finally {
      db.close()
    }
  })
})
