import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'

const entry = join(import.meta.dirname, '../../../dist/ingest.mjs')
const id = '018bcfe5-6800-7000-8000-000000000001'
const padding = (JSON.stringify({ type: 'system', content: 'x'.repeat(64 * 1024) }) + '\n').repeat(128)
const start = '2026-06-13T01:00:03.987Z'
const end = '2026-06-13T01:00:05.321Z'
let home: string
let file: string
let rootKey: 'PLUGIN_ROOT' | 'CLAUDE_PLUGIN_ROOT'

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'timeline-append-'))
  file = join(home, 'rollout-' + id + '.jsonl')
  rootKey = 'PLUGIN_ROOT'
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function stop(output = home) {
  return execFileSync(process.execPath, [entry, '--stop'], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: id, transcript_path: file }),
    env: { PATH: process.env.PATH, HOME: home, OHMYC_HOME: output, [rootKey]: home },
    encoding: 'utf8', stdio: 'pipe',
  }).trim()
}

function archive(output = home) {
  expect(stop(output)).toBe('archived')
  const db = new DatabaseSync(join(output, 'timeline.db'), { readOnly: true })
  try {
    return {
      session: db.prepare(`SELECT project, started_at, ended_at, duration_ms, turns, tokens_input, tokens_output,
        tokens_cached, summary, summary_source, last_offset, model FROM sessions`).get(),
      tools: db.prepare('SELECT * FROM session_tools ORDER BY tool_name').all(),
      skills: db.prepare('SELECT * FROM session_skills ORDER BY skill_name').all(),
      events: db.prepare(`SELECT event_key, occurred_at, tokens_input, tokens_output, tokens_cached, model
        FROM token_usage_events ORDER BY occurred_at, event_key`).all(),
      coverage: db.prepare('SELECT status, reconciled_total FROM usage_event_coverage').get(),
      firstWrite: db.prepare('SELECT ingested_at FROM token_usage_events ORDER BY occurred_at, event_key LIMIT 1').get()?.ingested_at,
    }
  } finally {
    db.close()
  }
}

function codex(type: string, payload: object, timestamp = start) {
  return JSON.stringify({ type, payload, timestamp }) + '\n'
}

function count(input: number, timestamp = start) {
  return codex('event_msg', { type: 'token_count', info: { total_token_usage: {
    input_tokens: input, output_tokens: input / 2, cached_input_tokens: input / 4,
  } } }, timestamp)
}

const call = codex('response_item', { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"pwd"}' })
const prefix = codex('turn_context', { model: 'demo', cwd: '/work' })
  + codex('response_item', { type: 'message', role: 'user', content: '你好' })
  + codex('response_item', { type: 'message', role: 'user', content: '<skill><name>alpha</name></skill>' })
  + call + padding + count(8)

it('preserves prior Codex events and matches a fresh archive after an append and a retry', () => {
  writeFileSync(file, prefix)
  const before = archive()
  const next = codex('response_item', { type: 'message', role: 'user', content: '继续' }) + call
  appendFileSync(file, next + count(20, end))
  const after = archive()
  expect(after).toMatchObject({
    session: { turns: 2, summary: '你好', tokens_input: 20, tokens_output: 10, tokens_cached: 5 },
    tools: [{ tool_name: 'exec_command', call_count: 2 }],
    skills: [{ skill_name: 'alpha' }],
    events: [before.events[0], {
      event_key: 'line:' + Buffer.byteLength(prefix + next), tokens_input: 9, tokens_output: 6, tokens_cached: 3, model: 'demo',
    }],
    coverage: { status: 'complete', reconciled_total: 30 },
  })
  expect(after).toEqual({ ...archive(join(home, 'fresh')), firstWrite: before.firstWrite })
  expect(archive()).toEqual(after)
  appendFileSync(file, codex('session_meta', { cwd: '/other' }))
  expect(stop()).toBe('legacy')
})

it('ignores duplicate Codex turn summaries appended after a cumulative snapshot', () => {
  writeFileSync(file, prefix)
  const before = archive()
  appendFileSync(file, JSON.stringify({
    type: 'turn.completed', timestamp: end,
    usage: { input_tokens: 8, output_tokens: 4, cached_input_tokens: 2 },
  }) + '\n')
  expect(archive()).toMatchObject({
    session: { tokens_input: 8, tokens_output: 4, tokens_cached: 2 },
    events: before.events,
    coverage: { status: 'complete', reconciled_total: 12 },
  })
})

it('replays a rewritten Codex prefix and a split record, then detects a counter reset', () => {
  writeFileSync(file, prefix)
  archive()
  writeFileSync(file, prefix.replace('你好', '再见') + call)
  expect(archive()).toMatchObject({ session: { summary: '再见' }, coverage: { status: 'complete' } })
  const usage = count(20, end)
  appendFileSync(file, usage.slice(0, -5))
  expect(archive().coverage).toMatchObject({ status: 'partial' })
  appendFileSync(file, usage.slice(-5))
  const after = archive()
  expect(after).toEqual({ ...archive(join(home, 'fresh')), firstWrite: after.firstWrite })
  appendFileSync(file, count(4))
  expect(archive()).toMatchObject({ session: { tokens_input: 4 }, coverage: { status: 'partial' } })
})

it('replaces repeated Claude usage and picks up a late title without rewriting earlier events', () => {
  rootKey = 'CLAUDE_PLUGIN_ROOT'
  const project = join(home, '.claude/projects/-work')
  mkdirSync(project, { recursive: true })
  file = join(project, id + '.jsonl')
  const line = (row: object) => JSON.stringify(row) + '\n'
  const prompt = (content: string) => line({ type: 'user', message: { role: 'user', content } })
  const reply = (id: string, timestamp: string, usage: object, content: object[] = []) =>
    line({ type: 'assistant', timestamp, message: { role: 'assistant', id, model: 'demo', usage, content } })
  writeFileSync(file, padding + prompt('First')
    + reply('a', start, { input_tokens: 4, output_tokens: 1 }, [{ type: 'tool_use', name: 'Skill', input: { skill: 'demo' } }])
    + reply('b', start, { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 17 })
    + line({ type: 'system', subtype: 'away_summary', content: 'Away' }))
  const before = archive()
  appendFileSync(file, prompt('Next') + reply('b', end, { iterations: [
    { input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: 6 },
    { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 4 },
  ] }) + reply('c', end, { input_tokens: 1, output_tokens: 3 }))
  const after = archive()
  expect(after).toMatchObject({
    session: { turns: 2, summary: 'Away', tokens_input: 13, tokens_output: 7, tokens_cached: 10 },
    tools: [{ tool_name: 'Skill', call_count: 1 }],
    skills: [{ skill_name: 'demo' }],
    coverage: { status: 'complete', reconciled_total: 30 },
  })
  expect(after).toEqual({ ...archive(join(home, 'fresh')), firstWrite: before.firstWrite })
  appendFileSync(file, line({ type: 'custom-title', sessionId: id, customTitle: 'Manual' }))
  const renamed = archive()
  expect(renamed).toMatchObject({ session: { summary: 'Manual' }, events: after.events, firstWrite: before.firstWrite })
  expect(archive()).toEqual(renamed)
})
