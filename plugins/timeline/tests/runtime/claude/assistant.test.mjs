import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { paneTitle, pendingTool, promptTurn, stopProgress, toolDecision } from '../../../src/agents/claude/transcript'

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
    expect(Object.keys(extra)).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'Interrupt', 'PermissionRequest'])
    const shared = JSON.parse(readFileSync(new URL('../../../hooks/hooks.json', import.meta.url))).hooks
    expect(shared.Stop[0].hooks[0].command).toContain('shared/ingest-stop.sh')
    expect(shared.PermissionRequest).toBeUndefined()
  })

  it.each([
    { title: 'workspace-1', rows: [] },
    { title: 'Archived user name', large: 'cached', rows: [{ type: 'ai-title', aiTitle: 'New suggestion' }] },
    { title: 'Cold user name', large: 'cold', rows: [{ type: 'ai-title', aiTitle: 'New suggestion' }] },
    { title: 'Updated user name', large: 'stale', rows: [{ type: 'ai-title', aiTitle: 'New suggestion' }] },
    {
      title: 'User title',
      host: { name: 'User title', nameSource: 'user' },
      rows: [{ type: 'ai-title', aiTitle: 'AI title' }],
    },
    {
      title: 'Latest AI title',
      rows: [
        { type: 'ai-title', aiTitle: 'Earlier AI title' },
        { type: 'ai-title', aiTitle: 'Latest AI title' },
        { type: 'ai-title', aiTitle: ' ' },
        { type: 'custom-title', customTitle: 'Other session', sessionId: '018bcfe5-6800-7000-8000-000000000003' },
        { type: 'custom-title', customTitle: 'Child', isSidechain: true },
        { type: 'custom-title', customTitle: 'Agent', agentId: 'child' },
      ],
    },
    {
      title: 'Renamed session',
      rows: [
        { type: 'custom-title', customTitle: 'First name' },
        { type: 'custom-title', customTitle: 'Renamed session' },
        { type: 'ai-title', aiTitle: 'Later AI title' },
        { type: 'custom-title', customTitle: null },
      ],
    },
  ])('reports an interrupt with title $title from the built Claude hook', async ({ title, rows, host, large }) => {
    const root = path.resolve(import.meta.dirname, '../../..')
    const home = mkdtempSync('/tmp/claude-hook-')
    const sessionId = '018bcfe5-6800-7000-8000-000000000001'
    const promptId = '018bcfe5-6800-7000-8000-000000000002'
    const file = path.join(home, sessionId + '.jsonl')
    let received = ''
    const server = createServer(socket => socket.on('data', chunk => { received += chunk }))
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(path.join(home, 'assistant-events.sock'), resolve)
      })
      mkdirSync(path.join(home, 'sessions'))
      writeFileSync(path.join(home, 'sessions', process.pid + '.json'), JSON.stringify({
        kind: 'interactive', sessionId, pid: process.pid, startedAt: 1, name: 'workspace-1', nameSource: 'derived', ...host,
      }))
      const transcript = [{ ...prompt, sessionId, promptId }, ...rows.map(row => ({ sessionId, ...row }))]
      if (large) {
        const rename = customTitle => appendFileSync(file, JSON.stringify({ sessionId, type: 'custom-title', customTitle }) + '\n')
        if (large !== 'cold') {
          rename('Archived user name')
          execFileSync(process.execPath, [path.join(root, 'dist/ingest.mjs'), '--session-id', sessionId, '--transcript-path', file],
            { env: { HOME: home, OHMYC_HOME: home, CLAUDE_CONFIG_DIR: home } })
        }
        if (large !== 'cached') rename(title)
        appendFileSync(file, JSON.stringify({ sessionId, type: 'system', content: 'x'.repeat(8 * 1024 * 1024) }) + '\n')
      }
      appendFileSync(file, transcript.map(row => JSON.stringify(row)).join('\n') + '\n')
      const manifest = JSON.parse(readFileSync(path.join(root, 'hooks/claude/hooks.json'), 'utf8'))
      execFileSync('sh', ['-c', manifest.hooks.Interrupt[0].hooks[0].command], {
        cwd: home,
        env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: root, CLAUDE_CONFIG_DIR: home, OHMYC_HOME: home },
        input: JSON.stringify({ hook_event_name: 'Interrupt', session_id: sessionId, prompt_id: promptId, transcript_path: file }),
      })
      await vi.waitFor(() => expect(received).toMatch(/\n$/), { timeout: 3000 })
      expect.soft(JSON.parse(received)).toMatchObject({
        v: 1, type: 'turnFinished', outcome: 'interrupted', key: { agent: 'claude', sessionId }, title,
        turnOrder: { turnId: promptId, hostStartedAtMs: Date.parse(at) },
      })
      if (large) {
        vi.stubEnv('OHMYC_HOME', home)
        const binding = paneTitle(sessionId, file)
        const derived = { name: 'workspace-1', nameSource: 'derived' }
        expect.soft(binding(derived)).toBe(title)
        appendFileSync(file, JSON.stringify({ sessionId, type: 'custom-title', customTitle: 'New name' }) + '\n')
        expect(binding(derived)).toBe('New name')
        expect(binding(derived)).toBe('New name')
      }
    } finally {
      if (large) vi.unstubAllEnvs()
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('refreshes the pane title after startup and keeps it across transcript gaps', () => {
    const home = mkdtempSync('/tmp/claude-title-')
    try {
      const file = path.join(home, 'a.jsonl')
      const title = paneTitle('a', file)
      const host = { name: 'workspace-1', nameSource: 'derived' }
      const append = row => appendFileSync(file, JSON.stringify({ sessionId: 'a', ...row }) + '\n')
      expect(title(host)).toBe('workspace-1')
      append({ type: 'ai-title', aiTitle: 'AI title' })
      expect(title(host)).toBe('AI title')
      append({ type: 'custom-title', customTitle: 'Renamed' })
      append({ type: 'ai-title', aiTitle: 'Later title' })
      expect(title(host)).toBe('Renamed')
      rmSync(file)
      expect(title(host)).toBe('Renamed')
      expect(title({ name: 'New name', nameSource: 'user' })).toBe('New name')
      expect(title(host)).toBe('New name')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('previews only the confirmed Stop after a continuation in the built hook', async () => {
    const root = path.resolve(import.meta.dirname, '../../..')
    const home = mkdtempSync('/tmp/claude-preview-')
    const sessionId = '018bcfe5-6800-7000-8000-000000000001'
    const promptId = '018bcfe5-6800-7000-8000-000000000002'
    const file = path.join(home, sessionId + '.jsonl')
    const append = row => appendFileSync(file, JSON.stringify({ ...row, sessionId }) + '\n')
    let received = ''
    const server = createServer(socket => socket.on('data', chunk => { received += chunk }))
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(path.join(home, 'assistant-events.sock'), resolve)
      })
      mkdirSync(path.join(home, 'sessions'))
      writeFileSync(path.join(home, 'sessions', process.pid + '.json'), JSON.stringify({
        kind: 'interactive', sessionId, pid: process.pid, startedAt: 1, name: 'Same title',
      }))
      const stop = (last_assistant_message, hook_event_name = 'Stop', prompt_id = promptId) =>
        execFileSync(process.execPath, [path.join(root, 'dist/claude/assistant.mjs')], {
          env: { HOME: home, CLAUDE_CONFIG_DIR: home, OHMYC_HOME: home },
          input: JSON.stringify({ hook_event_name, session_id: sessionId, prompt_id,
            transcript_path: file, last_assistant_message }),
        })
      append({ ...prompt, promptId })
      stop('intermediate')
      append(system('stop_hook_summary', { uuid: 'continued' }))
      append({ ...prompt, promptId, isMeta: true })
      stop(' \n 本轮\t 完成  ')
      append(system('stop_hook_summary', { uuid: 'final' }))
      append(system('turn_duration', { parentUuid: 'final' }))
      await vi.waitFor(() => expect(received).toMatch(/\n$/), { timeout: 3000 })
      expect(JSON.parse(received)).toMatchObject({
        v: 1, type: 'turnFinished', outcome: 'replied', replyPreview: '本轮 完成',
        key: { sessionId, agent: 'claude' }, turnOrder: { turnId: promptId, hostStartedAtMs: Date.parse(at) },
        title: 'Same title',
      })
      const next = '018bcfe5-6801-7000-8000-000000000003'
      append({ ...prompt, promptId: next })
      stop('do not send', 'StopFailure', next)
      await vi.waitFor(() => expect(received).toContain('"failed"'), { timeout: 3000 })
      const frames = received.trim().split('\n').map(line => JSON.parse(line))
      expect(frames[1].turnOrder.turnId).toBe(next)
      expect(frames.map(frame => frame.replyPreview)).toEqual(['本轮 完成', undefined])

      const third = '018bcfe5-6802-7000-8000-000000000004'
      execFileSync(process.execPath, [path.join(root, 'dist/claude/assistant.mjs')], {
        env: { HOME: home, CLAUDE_CONFIG_DIR: home, OHMYC_HOME: home },
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sessionId,
          prompt_id: third, prompt: 'private follow-up', transcript_path: file }),
      })
      const timestamp = new Date(Date.parse(at) + 5000).toISOString()
      append({ ...prompt, promptId: third, timestamp })
      await vi.waitFor(() => expect(received).toContain('"promptSubmitted"'), { timeout: 3000 })
      expect(JSON.parse(received.trim().split('\n')[2])).toMatchObject({
        v: 1, type: 'promptSubmitted', key: { sessionId, agent: 'claude' },
        turnOrder: { turnId: third, hostStartedAtMs: Date.parse(timestamp) },
      })
      expect(received).not.toContain('private follow-up')
    } finally {
      server.close()
      rmSync(home, { recursive: true, force: true })
    }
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
