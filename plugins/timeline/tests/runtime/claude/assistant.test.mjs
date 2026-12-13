import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { pendingTool, promptTurn, stopProgress, toolDecision } from '../../../hooks/claude/transcript.mjs'

const at = '2026-12-13T10:10:05.254Z'
const prompt = { sessionId: 'a', type: 'user', promptId: 'p', timestamp: at, message: { content: 'test' } }
const system = (subtype, fields) => ({ sessionId: 'a', type: 'system', subtype, timestamp: at, ...fields })
const command = { command: 'printf test' }
const tool = id => ({ type: 'tool_use', name: 'Bash', input: command, id })
const answer = (id, content, is_error, fields) => ({
  ...prompt, ...fields, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
})

describe('Claude assistant bridge', () => {
  it('loads a Claude-only hook file alongside the shared Stop archive', () => {
    const plugin = JSON.parse(readFileSync(new URL('../../../.claude-plugin/plugin.json', import.meta.url)))
    expect(plugin.hooks).toBe('./hooks/claude/hooks.json')
    const extra = JSON.parse(readFileSync(new URL('../../../' + plugin.hooks, import.meta.url))).hooks
    expect(Object.keys(extra)).toEqual(['SessionStart', 'Stop', 'StopFailure', 'Interrupt', 'PermissionRequest'])
    const shared = JSON.parse(readFileSync(new URL('../../../hooks/hooks.json', import.meta.url))).hooks
    expect(shared.Stop[0].hooks[0].command).toContain('shared/ingest-stop.sh')
    expect(shared.PermissionRequest).toBeUndefined()
  })

  it('keeps one native turn order through continuation and only releases the final Stop', () => {
    const blocked = system('stop_hook_summary', { uuid: 'blocked' })
    const finished = system('stop_hook_summary', { uuid: 'final' })
    const duration = system('turn_duration', { parentUuid: 'final' })
    const feedback = { ...prompt, isMeta: true, timestamp: '2026-12-13T10:10:06.000Z', message: { content: 'Stop hook feedback:\nContinue' } }
    expect(promptTurn([prompt, feedback], 'a', 'p')).toEqual({ turnId: 'p', hostStartedAtMs: Date.parse(at) })
    expect(stopProgress([blocked, feedback], 'a', 'p')).toEqual({ kind: 'waiting', summary: 'blocked' })
    expect(stopProgress([finished, duration], 'a', 'p', 'blocked')).toEqual({ kind: 'superseded' })
    expect(stopProgress([finished, duration], 'a', 'p')).toEqual({ kind: 'finished', at: Date.parse(at) })
    expect(stopProgress([{ ...prompt, promptId: 'new' }, duration], 'a', 'p', 'final')).toEqual({ kind: 'superseded' })
  })

  it('uses only an unambiguous pending native tool ID from the current prompt', () => {
    const unrelated = { ...prompt, sessionId: 'b', type: 'assistant', message: { content: [tool('other')] } }
    const assistant = { ...prompt, type: 'assistant', message: { content: [tool('1'), tool('2')] } }
    expect(pendingTool([prompt, unrelated, assistant], 'a', 'p', 'Bash', command)).toBeUndefined()
    expect(pendingTool([prompt, unrelated, assistant, answer('1', 'done', false)], 'a', 'p', 'Bash', command)).toBe('2')
    expect(pendingTool([prompt, assistant], 'a', 'previous', 'Bash', command)).toBeUndefined()
  })

  it('only resolves from the result that carries the matching native tool ID', () => {
    const rows = [
      answer('allowed', 'execution failed', true, { permissionDecision: { decision: 'accept' } }),
      answer('denied', "The user doesn't want to proceed with this tool use.", true),
      answer('other', 'done', false, { sessionId: 'b' }),
    ]
    expect(toolDecision(rows, 'a', 'allowed')).toBe('approved')
    expect(toolDecision(rows, 'a', 'denied')).toBe('denied')
    expect(toolDecision(rows, 'a', 'other')).toBeUndefined()
  })
})
