import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest'

import { frames, turnOrder } from '../../../src/agents/codex/assistant'
import { markInstallation } from '../managed-install'

const script = 'dist/codex/assistant.mjs'
const TURN = '018bcfe5-6800-7000-8000-000000000002'
const SESSION = '018bcfe5-6800-7000-8000-000000000001'
const base = { session_id: SESSION, cwd: '/work/ohmyc', transcript_path: null, model: 'gpt' }

describe('Codex assistant hook frames', () => {
  it('reads the turn start time out of the UUIDv7 turn id', () => {
    expect(turnOrder(TURN)).toEqual({ hostStartedAtMs: 1_700_000_000_000, turnId: TURN })
    expect(turnOrder('not-a-uuid')).toBeUndefined()
    expect(turnOrder('018bcfe5-6800-4000-8000-000000000002')).toBeUndefined()
  })

  it('gives the start and finish of one turn the same order', () => {
    const started = frames({ ...base, hook_event_name: 'PreModelRequest', turn_id: TURN }, 100, 'Title')
    const again = frames({ ...base, hook_event_name: 'PreModelRequest', turn_id: TURN }, 500, 'Title')
    expect(again[1].eventId).toBe(started[1].eventId)
    // A submitted prompt may still be blocked: acknowledge the previous turn without starting work.
    expect(frames({ ...base, hook_event_name: 'UserPromptSubmit', turn_id: TURN, prompt: 'hi' }, 90)).toMatchObject([
      { type: 'sessionReported', open: true },
      { type: 'promptSubmitted', turnOrder: turnOrder(TURN) },
    ])
    const finished = frames({ ...base, hook_event_name: 'Stop', turn_id: TURN }, 900)
    expect(started.map((f: { type: string }) => f.type)).toEqual(['sessionReported', 'turnStarted'])
    expect(finished.map((f: { type: string }) => f.type)).toEqual(['sessionReported', 'turnFinished'])
    expect(started[1]).toMatchObject({ turnOrder: turnOrder(TURN) })
    expect(finished[1]).toMatchObject({ turnOrder: turnOrder(TURN), outcome: 'replied' })
    expect(started[1]).toMatchObject({
      v: 1, key: { agent: 'codex', sessionId: SESSION }, title: 'Title', cwd: '/work/ohmyc', occurredAtMs: 100,
    })
    expect(started[1].eventId).not.toBe(finished[1].eventId)
  })

  it('ignores unverified submissions for read receipts', () => {
    const payload = { ...base, hook_event_name: 'UserPromptSubmit', turn_id: TURN, prompt: 'hello' }
    for (const fields of [{ agent_id: 'child' }, { thread_id: 'other' }, { prompt: '  ' }, { turn_id: 'x' }]) {
      expect(frames({ ...payload, ...fields }, 1).some(f => f.type === 'promptSubmitted')).toBe(false)
    }
  })

  it('maps session start, interrupt, and session end', () => {
    expect(frames({ ...base, hook_event_name: 'SessionStart', source: 'startup' }, 1)).toMatchObject([
      { type: 'sessionReported', open: true },
    ])
    expect(frames({ ...base, hook_event_name: 'Interrupt', turn_id: TURN }, 1)[1]).toMatchObject({
      type: 'turnFinished', outcome: 'interrupted',
    })
    expect(frames({ ...base, hook_event_name: 'SessionEnd', reason: 'other' }, 1)).toMatchObject([
      { type: 'sessionReported', open: false },
    ])
  })

  it('reports nothing for subagents, other hooks, or unusable payloads', () => {
    expect(frames({ ...base, hook_event_name: 'Stop', turn_id: TURN, agent_id: 'sub' }, 1)).toEqual([])
    expect(frames({ ...base, hook_event_name: 'PreToolUse', turn_id: TURN }, 1)).toEqual([])
    expect(frames({ hook_event_name: 'Stop' }, 1)).toEqual([])
    expect(frames(null, 1)).toEqual([])
    // A turn id that is not UUIDv7 still keeps the session listed.
    expect(frames({ ...base, hook_event_name: 'Stop', turn_id: 'x' }, 1)).toMatchObject([{ type: 'sessionReported' }])
  })
})

describe('Codex assistant hook process', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function run(home: string, input: string) {
    return new Promise<{ code: number | null, stdout: string }>((resolve) => {
      const child = spawn(process.execPath, ['--no-warnings', path.join(home, 'plugin', script)], {
        env: { PATH: process.env.PATH, HOME: home, OHMYC_HOME: home, CODEX_HOME: path.join(home, 'codex') },
      })
      let stdout = ''
      child.stdout.on('data', chunk => (stdout += chunk))
      child.on('close', code => resolve({ code, stdout }))
      child.stdin.end(input)
    })
  }

  const prompt = JSON.stringify({ ...base, hook_event_name: 'UserPromptSubmit', turn_id: TURN, prompt: 'Fix the panel\nplease' })

  function tempHome() {
    // Short path: Unix socket paths are limited to about 100 bytes.
    const home = realpathSync(mkdtempSync('/tmp/ohmyc-hook-'))
    dirs.push(home)
    cpSync(path.resolve(import.meta.dirname, '../../..', script), path.join(home, 'plugin', script))
    return home
  }

  async function receive(home: string, ...inputs: string[]) {
    let data = ''
    const server = createServer(socket => {
      socket.setEncoding('utf8').on('data', chunk => { data += chunk })
    })
    server.listen(path.join(home, 'assistant-events.sock'))
    await once(server, 'listening')
    try {
      for (const input of inputs) expect(await run(home, input)).toEqual({ code: 0, stdout: '' })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    return data.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }

  const fork = JSON.stringify({ ...base, hook_event_name: 'SessionStart', source: 'fork' })
  const suggestion = 'This is an app-generated request for a suggested [fixture]'
  const submit = { ...base, hook_event_name: 'UserPromptSubmit', turn_id: TURN, prompt: suggestion }
  const event = (hook: string, turn = TURN) => JSON.stringify({ ...base, hook_event_name: hook, turn_id: turn })
  const end = JSON.stringify({ ...base, hook_event_name: 'SessionEnd' })

  it('reports the managed package identity on the start only and ignores invalid markers', async () => {
    const home = tempHome()
    const root = path.join(home, 'plugin')
    const identity = markInstallation(root)
    const events = await receive(home, event('PreModelRequest'), event('Stop'))
    expect(events.filter(frame => 'buildId' in frame || 'installationId' in frame)).toEqual([
      expect.objectContaining({ type: 'turnStarted', ...identity }),
    ])
    writeFileSync(path.join(root, '.ohmyc-build.json'), JSON.stringify({ buildId: root }))
    const unmarked = await receive(home, event('PreModelRequest'))
    expect(unmarked[1]).toMatchObject({ type: 'turnStarted' })
    expect(unmarked[1]).not.toHaveProperty('buildId')
    expect(unmarked[1]).not.toHaveProperty('installationId')
  })

  it('sends the bounded final text on the matching Stop frame only', async () => {
    const next = '018bcfe5-6801-7000-8000-000000000003'
    const stop = { ...base, hook_event_name: 'Stop', turn_id: TURN,
      last_assistant_message: '  Done\n\t' + '🚀'.repeat(176), prompt: 'private prompt',
      reasoning: 'private reasoning', tool_result: 'private tool result' }
    const events = await receive(tempHome(),
      JSON.stringify({ ...stop, hook_event_name: 'PreModelRequest' }),
      JSON.stringify(stop),
      JSON.stringify({ ...stop, turn_id: next, last_assistant_message: ' \n ' }),
      JSON.stringify({ ...stop, hook_event_name: 'Interrupt', turn_id: '018bcfe5-6802-7000-8000-000000000004' }))
    expect(events.filter(frame => 'replyPreview' in frame)).toEqual([
      expect.objectContaining({ v: 1, type: 'turnFinished', outcome: 'replied', key: { agent: 'codex', sessionId: SESSION },
        turnOrder: turnOrder(TURN), replyPreview: 'Done ' + '🚀'.repeat(175) }),
    ])
    expect(JSON.stringify(events)).not.toContain('private')
    expect(events.some(frame => 'title' in frame)).toBe(false)
    expect(events.filter(frame => frame.type === 'turnFinished').map(frame => frame.outcome))
      .toEqual(['replied', 'replied', 'interrupted'])
  })

  it('never guesses reply text or uses an unpaired or child response', () => {
    const stop = { ...base, hook_event_name: 'Stop', turn_id: TURN, last_assistant_message: 'result' }
    for (const change of [
      { last_assistant_message: undefined, prompt: 'question' },
      { last_assistant_message: [{ type: 'tool_result', text: 'secret' }] },
      { last_assistant_message: 'incomplete \ud800' },
      { agent_id: 'child' }, { turn_id: '' }, { session_id: '' }, { session_id: 'invalid' }, { thread_id: 'other' },
    ]) {
      expect(frames({ ...stop, ...change }, 1, 'Existing title').some(f => 'replyPreview' in f)).toBe(false)
    }
  })

  it('keeps a suggestion fork off the socket across hook processes until SessionEnd', async () => {
    const home = tempHome()
    const events = await receive(home, fork, JSON.stringify(submit), event('PreModelRequest'),
      event('Interrupt'), event('Stop'), end)
    expect(events).toEqual([])
    expect(await receive(home, event('Interrupt'))).toMatchObject([
      { open: true }, { type: 'turnFinished', outcome: 'interrupted' },
    ])
  })

  it('isolates the sample from other sessions and later real turns in the same session', async () => {
    const next = '018bcfe5-6801-7000-8000-000000000003'
    const other = '018bcfe5-6800-7000-8000-000000000004'
    const events = await receive(tempHome(), fork,
      JSON.stringify({ ...submit, session_id: other }), JSON.stringify(submit),
      JSON.stringify({ ...submit, turn_id: next, prompt: 'Accept suggestion' }),
      event('Interrupt'), event('PreModelRequest', next), event('Stop', next), end)
    expect(events).toMatchObject([
      { key: { sessionId: other }, title: suggestion },
      { type: 'promptSubmitted', key: { sessionId: other } },
      { key: { sessionId: SESSION }, title: 'Accept suggestion' },
      { type: 'promptSubmitted', turnOrder: { turnId: next } },
      { open: true }, { type: 'turnStarted', turnOrder: { turnId: next } },
      { open: true }, { type: 'turnFinished', outcome: 'replied', turnOrder: { turnId: next } },
      { open: false },
    ])
  })

  it.each([
    ['a quote', { prompt: `Explain this quote: ${suggestion}` }],
    ['leading whitespace', { prompt: ` ${suggestion}` }],
    ['no transcript field', { transcript_path: undefined }],
  ])('keeps temporary forks and real interrupts when the first prompt has %s', async (_, fields) => {
    const events = await receive(tempHome(), fork, JSON.stringify({ ...submit, ...fields }), event('Interrupt'))
    expect(events).toMatchObject([
      { open: true }, { type: 'promptSubmitted' }, { open: true }, { type: 'turnFinished', outcome: 'interrupted' },
    ])
  })

  it.each([
    ['startup', null],
    ['fork', '/work/rollout.jsonl'],
    ['fork', undefined],
  ])('keeps the same prompt with source %s and transcript %s', async (source, transcript_path) => {
    const start = JSON.stringify({ ...base, hook_event_name: 'SessionStart', source, transcript_path })
    expect(await receive(tempHome(), start, JSON.stringify({ ...submit, transcript_path }))).toMatchObject([
      { open: true }, { open: true, title: suggestion }, { type: 'promptSubmitted' },
    ])
  })

  it.each([
    { hook: 'UserPromptSubmit', name: 'Renamed thread', expected: 'Renamed thread' },
    { hook: 'PreModelRequest', name: 'Renamed thread', expected: 'Renamed thread' },
    { hook: 'Stop', name: 'Renamed thread', expected: 'Renamed thread' },
    { hook: 'PreModelRequest', name: null, expected: 'Original title' },
    { hook: 'Stop', name: '', expected: 'Original title' },
    { hook: 'UserPromptSubmit', name: 'Other thread', id: 'other', expected: 'Latest prompt' },
  ])('reports $expected on $hook with stored name $name', async ({ hook, name, id, expected }) => {
    const home = tempHome()
    const codex = path.join(home, 'codex')
    mkdirSync(codex)
    const db = new DatabaseSync(path.join(codex, 'state_5.sqlite'))
    try {
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT)')
      db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(id ?? SESSION, name, 'Original title')
    } finally {
      db.close()
    }

    const events = await receive(home, JSON.stringify({
      ...base, hook_event_name: hook, turn_id: TURN,
      ...(hook === 'UserPromptSubmit' ? { prompt: 'Latest prompt\nmore' } : {}),
    }))
    const types = ['sessionReported']
    if (hook === 'UserPromptSubmit') types.push('promptSubmitted')
    if (hook === 'PreModelRequest') types.push('turnStarted')
    if (hook === 'Stop') types.push('turnFinished')
    expect(events.map(event => event.type)).toEqual(types)
    expect(events.map(event => event.title)).toEqual(types.map(type => type === 'promptSubmitted' ? undefined : expected))
  })

  it('writes frames to the OhMyC socket, titled from the prompt when Codex has no name yet', async () => {
    const lines = await receive(tempHome(), prompt)
    expect(lines.map(line => line.type)).toEqual(['sessionReported', 'promptSubmitted'])
    expect(JSON.stringify(lines[1])).not.toContain('Fix the panel')
    expect(lines[0]).toMatchObject({ v: 1, title: 'Fix the panel', key: { agent: 'codex', sessionId: SESSION } })
  })

  it('exits quietly when OhMyC is not listening or the payload is not JSON', async () => {
    const home = tempHome()
    expect(await run(home, prompt)).toEqual({ code: 0, stdout: '' })
    expect(await run(home, 'not json')).toEqual({ code: 0, stdout: '' })
  })
})
