import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'

import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest'

// @ts-expect-error plain ESM hook script without type declarations
import { frames, turnOrder } from '../../../hooks/codex/assistant.mjs'

const script = path.resolve(import.meta.dirname, '../../../hooks/codex/assistant.mjs')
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
    // A submitted prompt may still be blocked: it lists the session, nothing more.
    expect(frames({ ...base, hook_event_name: 'UserPromptSubmit', turn_id: TURN, prompt: 'hi' }, 90)).toMatchObject([
      { type: 'sessionReported', open: true },
    ])
    const finished = frames({ ...base, hook_event_name: 'Stop', turn_id: TURN }, 900)
    expect(started.map((f: { type: string }) => f.type)).toEqual(['sessionReported', 'turnStarted'])
    expect(finished.map((f: { type: string }) => f.type)).toEqual(['sessionReported', 'turnFinished'])
    expect(finished[1].turnOrder).toEqual(started[1].turnOrder)
    expect(finished[1].outcome).toBe('replied')
    expect(started[1]).toMatchObject({
      v: 1, key: { agent: 'codex', sessionId: SESSION }, title: 'Title', cwd: '/work/ohmyc', occurredAtMs: 100,
    })
    expect(started[1].eventId).not.toBe(finished[1].eventId)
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
      const child = spawn(process.execPath, ['--no-warnings', script], {
        env: { PATH: process.env.PATH, HOME: home, OHMYC_HOME: home, CODEX_HOME: path.join(home, 'codex') },
      })
      let stdout = ''
      child.stdout.on('data', chunk => (stdout += chunk))
      child.on('close', code => resolve({ code, stdout }))
      child.stdin.end(input)
    })
  }

  const prompt = JSON.stringify({ ...base, hook_event_name: 'UserPromptSubmit', turn_id: TURN, prompt: 'Fix the panel\nplease' })

  it('writes frames to the OhMyC socket, titled from the prompt when Codex has no name yet', async () => {
    // Short path: Unix socket paths are limited to about 100 bytes.
    const home = mkdtempSync('/tmp/ohmyc-hook-')
    dirs.push(home)
    const received = new Promise<string>((resolve) => {
      const server = createServer((socket) => {
        let data = ''
        socket.on('data', chunk => (data += chunk))
        socket.on('end', () => {
          server.close()
          resolve(data)
        })
      })
      server.listen(path.join(home, 'assistant-events.sock'))
    })
    const result = await run(home, prompt)
    expect(result).toEqual({ code: 0, stdout: '' })
    const lines = (await received).trim().split('\n').map(line => JSON.parse(line))
    expect(lines.map(line => line.type)).toEqual(['sessionReported'])
    expect(lines[0]).toMatchObject({ v: 1, title: 'Fix the panel', key: { agent: 'codex', sessionId: SESSION } })
  })

  it('exits quietly when OhMyC is not listening or the payload is not JSON', async () => {
    const home = mkdtempSync('/tmp/ohmyc-hook-')
    dirs.push(home)
    expect(await run(home, prompt)).toEqual({ code: 0, stdout: '' })
    expect(await run(home, 'not json')).toEqual({ code: 0, stdout: '' })
  })
})
