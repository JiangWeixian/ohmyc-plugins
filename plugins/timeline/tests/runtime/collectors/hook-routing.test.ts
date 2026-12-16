import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '../../..')

describe('shared hook routing', () => {
  const temporary: string[] = []

  afterEach(() => {
    for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  function fixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'timeline route with spaces-'))
    temporary.push(root)
    mkdirSync(path.join(root, 'hooks/shared'), { recursive: true })
    mkdirSync(path.join(root, 'dist'), { recursive: true })
    copyFileSync(path.join(PLUGIN_ROOT, 'hooks/shared/ingest-stop.sh'), path.join(root, 'hooks/shared/ingest-stop.sh'))
    copyFileSync(path.join(PLUGIN_ROOT, 'dist/ingest.mjs'), path.join(root, 'dist/ingest.mjs'))

    for (const name of ['codex/ingest.sh', 'claude/ingest.sh']) {
      const target = path.join(root, 'hooks', name)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, '#!/bin/sh\nprintf "%s\\n" "$0" > "$ROUTE_LOG"\nprintf "%s\\n" "$@" >> "$ROUTE_LOG"\ncat >> "$ROUTE_LOG"\n')
      chmodSync(target, 0o755)
    }
    const event = path.join(root, 'hooks/shared/ingest-event.sh')
    writeFileSync(event, '#!/bin/sh\nprintf "event\\n" > "$ROUTE_LOG"\nprintf "%s\\n" "$@" >> "$ROUTE_LOG"\ncat >> "$ROUTE_LOG"\n')
    chmodSync(event, 0o755)
    return root
  }

  const routes = [
    { env: { ZCODE_SESSION_ID: 'z1', CLAUDE_PLUGIN_ROOT: 'self' }, payload: { sessionId: 'z1', session_id: 'z1', hookEventName: 'Stop', hook_event_name: 'Stop' }, expected: 'event' },
    { env: { CLAUDE_PLUGIN_ROOT: 'self' }, payload: { client_type: 'kimi_code_cli', session_id: 'k1', hook_event_name: 'Stop' }, expected: 'event' },
    { env: { PLUGIN_ROOT: 'self' }, payload: { session_id: 'x' }, expected: 'codex/ingest.sh' },
    { env: { CLAUDE_PLUGIN_ROOT: 'self', CLAUDE_SESSION_ID: 'claude-1' }, payload: {}, expected: 'claude/ingest.sh' },
    { env: { GROK_SESSION_ID: 'g1', CLAUDE_PLUGIN_ROOT: 'self' }, payload: { sessionId: 'g1', hookEventName: 'stop' }, expected: 'event' },
    { env: { CURSOR_VERSION: 'fixture', CLAUDE_PLUGIN_ROOT: 'self' }, payload: { conversation_id: 'c1', generation_id: 't1', hook_event_name: 'stop' }, expected: 'event' },
  ]

  for (const route of routes) {
    it(`routes ${route.expected} with stdin preserved`, () => {
      const root = fixture()
      const log = path.join(root, 'route.log')
      const payload = JSON.stringify(route.payload)
      const env = Object.fromEntries(Object.entries(route.env).map(([key, value]) => [
        key,
        value === 'self' ? root : value,
      ]))

      const stdout = execFileSync('/bin/sh', [path.join(root, 'hooks/shared/ingest-stop.sh')], {
        env: { PATH: process.env.PATH, ROUTE_LOG: log, ...env },
        input: payload,
        encoding: 'utf8',
      })
      const collected = readFileSync(log, 'utf8')

      expect(stdout).toBe('')
      expect(collected).toContain(route.expected)
      expect(collected).toContain(payload)
      if (route.expected === 'claude/ingest.sh') expect(collected).toContain('claude-1')
    })
  }

  it.each(['claude', 'codex'])('archives large %s Stops without a second parser', agent => {
    const root = fixture()
    const codex = agent === 'codex'
    const id = '018bcfe5-6800-7000-8000-000000000001'
    const transcript = path.join(root, (codex ? '.codex/sessions/rollout-' : '.claude/projects/-tmp-repo/') + id + '.jsonl')
    mkdirSync(path.dirname(transcript), { recursive: true })
    const at = '2026-06-13T01:00:03.987Z'
    const usage = { input_tokens: 12, output_tokens: 5 }
    const records = codex ? [
      { type: 'session_meta', payload: { id, cwd: '/tmp/repo' } },
      { type: 'turn_context', payload: { cwd: '/tmp/work' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '<skill><name>demo</name>\n</skill>\n' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'First' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '<skills_instructions>demo</skills_instructions>' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'a second prompt\n' }] } },
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage } } },
    ] : [
      { type: 'user', message: { role: 'user', content: 'First' } },
      { type: 'assistant', message: { role: 'assistant', usage, content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'demo' } }] } },
      { type: 'custom-title', sessionId: id, customTitle: 'Manual' },
    ]
    writeFileSync(transcript, records.map(row => JSON.stringify({ timestamp: at, ...row })).join('\n') + '\n')
    const log = path.join(root, 'route.log')
    const env = {
      HOME: root, PATH: process.env.PATH, OHMYC_HOME: root, ROUTE_LOG: log,
      ...(codex ? { PLUGIN_ROOT: root } : { CLAUDE_PLUGIN_ROOT: root, CLAUDE_SESSION_ID: id }),
    }
    const input = JSON.stringify({ hook_event_name: 'Stop', session_id: id, transcript_path: transcript })
    const stop = (extra = {}, payload = input) => execFileSync('/bin/sh', [path.join(root, 'hooks/shared/ingest-stop.sh')], {
      env: { ...env, ...extra }, input: payload, encoding: 'utf8',
    })
    const brokenJq = { PATH: root + path.delimiter + process.env.PATH }
    writeFileSync(path.join(root, 'jq'), '#!/bin/sh\n: > "$ROUTE_LOG.jq"\nexit 1\n', { mode: 0o755 })
    stop(brokenJq)
    expect(existsSync(log + '.jq')).toBe(false)
    expect(readFileSync(log, 'utf8')).toContain(agent + '/ingest.sh')
    rmSync(log)
    appendFileSync(transcript, JSON.stringify({ type: 'system', content: 'x'.repeat(8 * 1024 * 1024) }) + '\n')
    stop(codex ? { CLAUDE_PLUGIN_ROOT: root } : { AGENT_HOME: path.join(root, 'other') })
    expect(existsSync(log)).toBe(true)
    rmSync(log)
    stop({}, input.replace(id, 'wrong-id'))
    expect(existsSync(log)).toBe(true)
    rmSync(log)
    expect(execFileSync(process.execPath, [path.join(root, 'dist/ingest.mjs'), '--detect-host'], {
      env, input, encoding: 'utf8',
    })).toBe('legacy\n')
    expect(existsSync(path.join(root, 'timeline.db'))).toBe(false)
    stop(brokenJq)
    expect(existsSync(log + '.jq')).toBe(true)
    expect(readFileSync(log, 'utf8')).toContain(agent + '/ingest.sh')
    rmSync(log)
    expect(stop()).toBe('')
    expect(existsSync(log)).toBe(false)
    const db = new DatabaseSync(path.join(root, 'timeline.db'), { readOnly: true })
    try {
      expect(db.prepare('SELECT * FROM sessions').get()).toMatchObject({
        session_id: id, agent_name: agent, summary: codex ? 'First' : 'Manual', turns: codex ? 3 : 1,
        started_at: Date.parse(at) - (codex ? 0 : 987), tokens_input: 12, tokens_output: 5,
      })
      expect(db.prepare('SELECT skill_name FROM session_skills').get()?.skill_name).toBe('demo')
      expect(db.prepare('SELECT occurred_at FROM token_usage_events').get()?.occurred_at).toBe(Date.parse(at))
    } finally {
      db.close()
    }
    const unusual = codex
      ? { type: 'response_item', payload: { type: 'message', role: 'user', content: 'explain <skill><name>x</name></skill>' } }
      : { type: 'user', message: { role: 'user', content: '🌎'.repeat(150) } }
    writeFileSync(transcript, JSON.stringify(unusual) + '\n' + readFileSync(transcript, 'utf8'))
    stop()
    expect(existsSync(log)).toBe(true)
  })

  it('keeps the last Codex turn project when a session header follows it', () => {
    const root = fixture()
    for (const name of ['shared/transcript.sh', 'codex/ingest.sh']) {
      copyFileSync(path.join(PLUGIN_ROOT, 'hooks', name), path.join(root, 'hooks', name))
    }
    const session = '018bcfe5-6800-7000-8000-000000000001'
    const file = path.join(root, 'rollout-' + session + '.jsonl')
    writeFileSync(file, [
      { type: 'turn_context', payload: { cwd: '/work' } },
      { type: 'system', content: 'x'.repeat(8 * 1024 * 1024) },
      { type: 'session_meta', payload: { id: session, cwd: '/other' } },
    ].map(row => JSON.stringify({ timestamp: '2026-06-13T01:00:03.987Z', ...row })).join('\n'))
    execFileSync('/bin/sh', [path.join(root, 'hooks/shared/ingest-stop.sh')], {
      env: { PATH: process.env.PATH, HOME: root, OHMYC_HOME: root, PLUGIN_ROOT: root },
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: session, transcript_path: file }),
    })
    const db = new DatabaseSync(path.join(root, 'timeline.db'), { readOnly: true })
    try {
      expect(db.prepare('SELECT project FROM sessions').get()?.project).toBe('/work')
    } finally {
      db.close()
    }
  })

  it('keeps the original Claude and Codex script paths usable', () => {
    const root = fixture()
    const log = path.join(root, 'route.log')
    for (const agent of ['claude', 'codex']) {
      const wrapper = `hooks/ingest-${agent}.sh`
      copyFileSync(path.join(PLUGIN_ROOT, wrapper), path.join(root, wrapper))
      execFileSync('/bin/sh', [path.join(root, wrapper), 'session'], {
        env: { PATH: process.env.PATH, ROUTE_LOG: log },
        input: 'payload',
      })
      expect(readFileSync(log, 'utf8')).toContain(`/${agent}/ingest.sh\nsession\npayload`)
    }
  })

  it('agent wrappers forward stdin and arguments to the shared entrypoint', () => {
    const root = fixture()
    const log = path.join(root, 'route.log')
    for (const agent of ['cursor', 'grok']) {
      mkdirSync(path.join(root, 'hooks', agent), { recursive: true })
      copyFileSync(path.join(PLUGIN_ROOT, `hooks/${agent}/ingest.sh`), path.join(root, `hooks/${agent}/ingest.sh`))
      chmodSync(path.join(root, `hooks/${agent}/ingest.sh`), 0o755)
      execFileSync('/bin/sh', [path.join(root, `hooks/${agent}/ingest.sh`), agent], {
        env: { PATH: process.env.PATH, ROUTE_LOG: log },
        input: agent,
      })
      expect(readFileSync(log, 'utf8')).toBe(`event\n${agent}\n${agent}`)
    }
  })

  it('the native wrapper absorbs collector failures', () => {
    const result = spawnSync('/bin/sh', [path.join(PLUGIN_ROOT, 'hooks/shared/ingest-event.sh')], {
      input: 'invalid json',
      encoding: 'utf8',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('collection failed; inspect pending events')
  })
})
