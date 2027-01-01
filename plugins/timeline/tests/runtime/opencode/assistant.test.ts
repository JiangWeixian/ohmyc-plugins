import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOpenCodeAssistant } from '../../../src/agents/opencode/assistant'
import type { AssistantEvent } from '../../../src/agents/opencode/assistant-wire'
import { markInstallation } from '../managed-install'

type Frame = AssistantEvent & { v: number }
const dirs: string[] = []
const servers: Server[] = []
const sockets = new Set<Socket>()
const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(disposers.splice(0).map(dispose => dispose()))
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function fixture(socketPath?: string, saved = new Map<string, unknown>()) {
  const directory = '/workspace'
  const dir = await mkdtemp(path.join(tmpdir(), 'as-'))
  dirs.push(dir)
  const address = socketPath ?? path.join(dir, 'sock')
  const frames: Frame[] = []
  let connections = 0
  let peer: Socket | undefined
  async function listen() {
    const server = createServer(socket => {
      peer = socket
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      connections++
      let pending = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        pending += chunk
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) frames.push(JSON.parse(line))
      })
    }).listen(address)
    servers.push(server)
    await once(server, 'listening')
  }
  const pending = new Map<string, { sessionID: string; id: string; action: string; resources: string[] }>()
  const emitted: object[] = []
  let wake: (() => void) | undefined
  const list = vi.fn(async ({ sessionID }: { sessionID: string }) =>
    [...pending.values()].filter(request => request.sessionID === sessionID))
  const sessions = new Map<string, { id?: string; title?: string; location?: { directory: string } }>()
  const context = {
    location: { directory },
    session: { get: async ({ sessionID }: { sessionID: string }) => ({
      id: sessionID, parentID: sessionID === 'child' ? 'parent' : undefined, title: sessionID, location: { directory },
      ...sessions.get(sessionID),
    }) },
    permission: { list },
    storage: {
      get: async (k: string) => saved.get(k),
      set: async (k: string, value: unknown) => { saved.set(k, structuredClone(value)) },
    },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        const abort = () => wake?.()
        signal.addEventListener('abort', abort)
        try {
          while (!signal.aborted) {
            const next = emitted.shift()
            if (next) yield next
            else await new Promise<void>(resolve => { wake = resolve })
          }
        } finally {
          signal.removeEventListener('abort', abort)
        }
      },
    },
  }
  let index = 0
  function emit(type: string, data: object, more: object = {}) {
    const id = `event-${++index}`
    emitted.push({ id, type, data, created: Date.now(), location: { directory }, ...more })
    wake?.()
    return id
  }
  function ask(id: string, sessionID = 'child', created = Date.now()) {
    const request = { id, sessionID, action: 'shell', resources: ['/workspace'] }
    pending.set(id, request)
    emit('permission.asked', request, { created })
  }
  function reply(requestID: string, sessionID = 'child', created = Date.now()) {
    pending.delete(requestID)
    emit('permission.replied', { requestID, sessionID, reply: 'once' }, { created })
  }
  function start() {
    const dispose = createOpenCodeAssistant(context as unknown as Parameters<typeof createOpenCodeAssistant>[0], {
      path: address, retryMs: 15, log: vi.fn(),
    })
    disposers.push(dispose)
    return dispose
  }
  return { listen, frames, start, ask, reply, emit, list, pending, saved, sessions,
    disconnect: () => peer?.destroy(), connectionCount: () => connections }
}

describe('OpenCode assistant transport and projection', () => {
  it('identifies the managed Bun runtime only on a live start and retains the final preview', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'oc-'))
    dirs.push(home)
    const root = path.join(home, 'plugin directory')
    for (const file of ['index.js', 'dist/index.js']) {
      await cp(path.resolve(import.meta.dirname, '../../..', file), path.join(root, file))
    }
    const identity = markInstallation(root)
    const frames = JSON.parse(execFileSync('bun', [path.join(import.meta.dirname, 'assistant-worker.ts')], {
      cwd: root, encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: home, OHMYC_HOME: home },
    }))
    expect(frames).toMatchObject([
      { type: 'syncPendingApprovals' },
      { type: 'turnStarted', ...identity },
      { type: 'turnFinished', outcome: 'replied', replyPreview: 'Final answer' },
    ])
    for (const frame of [frames[0], frames[2]]) expect(frame).not.toHaveProperty('buildId')
  })

  it('pairs only live final-step text with the same root execution without saving it', async () => {
    const f = await fixture()
    await f.listen()
    f.start()
    await vi.waitFor(() => expect(f.frames).toHaveLength(1))
    let seq = 0
    const send = (sessionID: string, type: string, assistantMessageID = '', fields: object = {}) =>
      f.emit('session.' + type, { sessionID, assistantMessageID, ...fields }, { durable: { seq: ++seq } })
    const text = { ordinal: 0, text: '  final\n   answer 🚀 ' }
    send('A', 'execution.started')
    send('A', 'step.started', 'a')
    send('A', 'text.ended', 'a', { text: 'intermediate' })
    send('B', 'execution.started')
    send('B', 'step.started', 'b')
    send('B', 'reasoning.ended', 'b', { text: 'hidden' })
    send('B', 'text.ended', 'b', { ordinal: 0, text: '  final' })
    send('B', 'text.ended', 'b', { ordinal: 1, text: 'answer 🚀 ' })
    send('B', 'step.ended', 'b', { finish: 'stop' })
    send('B', 'execution.succeeded')
    send('A', 'step.ended', 'a', { finish: 'tool-calls' })
    send('A', 'step.started', 'next')
    send('A', 'text.ended', 'a', { text: 'wrong message' })
    send('A', 'step.ended', 'next', { finish: 'stop' })
    send('A', 'execution.succeeded')
    send('B', 'execution.started')
    send('B', 'execution.succeeded')
    send('C', 'execution.started')
    send('C', 'step.started', 'c')
    send('C', 'text.ended', 'c', text)
    send('C', 'step.ended', 'c', { finish: 'stop' })
    send('C', 'execution.interrupted')
    send('D', 'execution.started')
    send('D', 'step.started', 'd')
    send('D', 'text.ended', 'd', text)
    send('D', 'step.ended', 'd', { finish: 'length' })
    send('D', 'execution.succeeded')
    await vi.waitFor(() => expect(f.frames.filter(frame => frame.type === 'turnFinished')).toHaveLength(5))
    expect(f.frames.filter(frame => 'replyPreview' in frame)).toEqual([
      expect.objectContaining({ type: 'turnFinished', outcome: 'replied',
        key: { agent: 'opencode', sessionId: 'B' }, replyPreview: 'final answer 🚀' }),
    ])
    expect(JSON.stringify([...f.saved.values()])).not.toMatch(/final|hidden|intermediate|wrong message/)
  })

  it('does not recover a preview from partial events after a restart', async () => {
    const f = await fixture()
    await f.listen()
    f.start()
    await vi.waitFor(() => expect(f.frames).toHaveLength(1))
    const turn = { order: { hostStartedAtMs: 1, turnId: 'prior' }, seq: 1, finished: false }
    f.saved.set('assistant.turn.A', turn)
    const data = { sessionID: 'A', assistantMessageID: 'm' }
    f.emit('session.step.started', data, { durable: { seq: 2 } })
    f.emit('session.text.ended', { ...data, text: 'old' }, { durable: { seq: 3 } })
    f.emit('session.step.ended', { ...data, finish: 'stop' }, { durable: { seq: 4 } })
    f.emit('session.execution.succeeded', { sessionID: 'A' }, { durable: { seq: 5 } })
    await vi.waitFor(() => expect(f.frames[1]).toMatchObject({ type: 'turnFinished', outcome: 'replied' }))
    expect(f.frames[1]).not.toHaveProperty('replyPreview')
  })

  it('updates only the renamed background root without replaying a turn', async () => {
    const f = await fixture()
    await f.listen()
    f.start()
    await vi.waitFor(() => expect(f.frames[0]?.type).toBe('syncPendingApprovals'))
    f.emit('session.execution.started', { sessionID: 'A' }, { durable: { seq: 1 } })
    f.emit('session.execution.succeeded', { sessionID: 'A' }, { durable: { seq: 2 } })
    f.emit('session.execution.started', { sessionID: 'B' }, { durable: { seq: 1 } })
    await vi.waitFor(() => expect(f.frames).toHaveLength(4))

    const created = Date.now()
    const rename = (sessionID: string, seq = 4) => f.emit('session.renamed',
      { sessionID, title: 'Stale title' }, { id: `rename-${sessionID}-${seq}`, created, durable: { seq } })
    f.sessions.set('A', { title: 'Renamed A' })
    f.sessions.set('wrong', { id: 'A' })
    f.sessions.set('outside', { location: { directory: '/elsewhere' } })
    f.sessions.set('untitled', { title: 'New session - 2026-12-15T11:00:00.000Z' })
    f.sessions.set('blank', { title: '   ' })
    for (const id of ['child', 'wrong', 'outside', 'untitled', 'blank', 'A', 'A']) rename(id)
    rename('A', 3)
    f.emit('session.execution.succeeded', { sessionID: 'B' }, { durable: { seq: 2 } })
    await vi.waitFor(() => expect(f.frames.at(-1)?.type).toBe('turnFinished'))
    expect(f.frames.slice(4)).toEqual([
      { v: 1, type: 'metadataUpdated', key: { agent: 'opencode', sessionId: 'A' },
        eventId: 'rename-A-4', occurredAtMs: created, title: 'Renamed A' },
      expect.objectContaining({ type: 'turnFinished', key: { agent: 'opencode', sessionId: 'B' } }),
    ])
  })

  it('finishes B in the shared workspace while A is still pending approval', async () => {
    const f = await fixture()
    await f.listen()
    f.start()
    await vi.waitFor(() => expect(f.frames[0]?.type).toBe('syncPendingApprovals'))
    f.emit('session.execution.started', { sessionID: 'A' }, { durable: { seq: 1 } })
    f.ask('only-a', 'A')
    f.emit('session.execution.started', { sessionID: 'B' }, { durable: { seq: 1 } })
    f.emit('session.execution.succeeded', { sessionID: 'B' }, { durable: { seq: 2 } })
    await vi.waitFor(() => expect(f.frames.some(frame => frame.type === 'turnFinished')).toBe(true))
    expect(f.frames.slice(1).map(frame => [frame.type, 'key' in frame && frame.key.sessionId])).toEqual([
      ['turnStarted', 'A'], ['approvalRequested', 'A'], ['turnStarted', 'B'], ['turnFinished', 'B'],
    ])
    expect(f.frames[4]).toMatchObject({ outcome: 'replied' })
    expect(f.pending.has('only-a')).toBe(true)

    f.reply('only-a', 'A')
    f.emit('session.execution.succeeded', { sessionID: 'A' }, { durable: { seq: 2 } })
    await vi.waitFor(() => expect(f.frames).toHaveLength(7))
    expect(f.frames.slice(5)).toMatchObject([
      { type: 'approvalResolved', key: { sessionId: 'A' }, requestId: 'only-a' },
      { type: 'turnFinished', key: { sessionId: 'A' }, outcome: 'replied' },
    ])
  })

  it('uses stable native turn order and rejects duplicate or out-of-order execution events', async () => {
    const f = await fixture()
    await f.listen()
    f.start()
    await vi.waitFor(() => expect(f.frames).toHaveLength(1))
    const at = Date.now()
    const exec = (suffix: string, seq: number, id: string, sessionID = 'parent') => f.emit(
      `session.execution.${suffix}`, { sessionID }, { id, created: at, durable: { seq } },
    )
    exec('started', 1, 'start-1')
    exec('started', 1, 'start-1')
    exec('started', 2, 'child-start', 'child')
    exec('succeeded', 3, 'finish-1')
    exec('started', 4, 'start-2')
    exec('succeeded', 3, 'finish-1')
    exec('failed', 5, 'finish-2')
    await vi.waitFor(() => expect(f.frames.filter(frame => frame.type === 'turnFinished')).toHaveLength(2))
    expect(f.frames[0]).toMatchObject({ v: 1, type: 'syncPendingApprovals', agent: 'opencode', activeRequests: [] })
    const turns = f.frames.filter(frame => frame.type === 'turnStarted' || frame.type === 'turnFinished')
    expect(turns.map(turn => [turn.eventId, turn.key.sessionId])).toEqual([
      ['start-1', 'parent'], ['finish-1', 'parent'], ['start-2', 'parent'], ['finish-2', 'parent'],
    ])
    expect(turns[1]).toMatchObject({ outcome: 'replied', turnOrder: turns[0].turnOrder })
    expect(turns[3]).toMatchObject({ outcome: 'failed', turnOrder: turns[2].turnOrder })
    expect(turns[2].turnOrder.turnId > turns[0].turnOrder.turnId).toBe(true)
    expect(turns[2].turnOrder.hostStartedAtMs).toBe(at)
  })

  it('queries offline requests on first connection and streams changes after the reconnect snapshot', async () => {
    const f = await fixture()
    f.start()
    const before = Date.now() - 100
    f.ask('original', 'child', before)
    await vi.waitFor(() => expect([...f.saved.values()]).toEqual([[['original', { sessionID: 'child', occurredAtMs: before }]]]))
    await f.listen()
    await vi.waitFor(() => expect(f.frames).toHaveLength(1))
    const first = f.frames[0]
    expect(first).toMatchObject({
      v: 1, type: 'syncPendingApprovals', activeRequests: [{
        key: { agent: 'opencode', sessionId: 'parent' }, requestId: 'original', subagentSessionId: 'child', occurredAtMs: before,
      }],
    })
    if (first.type !== 'syncPendingApprovals') throw Error('missing snapshot')

    let release: (() => void) | undefined
    f.list.mockImplementationOnce(async () => {
      const snapshot = [...f.pending.values()]
      await new Promise<void>(resolve => { release = resolve })
      return snapshot
    })
    f.disconnect()
    await vi.waitFor(() => expect(release).toBeDefined())
    const during = Date.now()
    f.reply('original', 'child', during)
    f.ask('later', 'child', during)
    await vi.waitFor(() => expect([...f.saved.values()]).toEqual([[['later', { sessionID: 'child', occurredAtMs: during }]]]))
    release?.()
    await vi.waitFor(() => expect(f.frames).toHaveLength(4))
    expect(f.connectionCount()).toBe(2)
    const [, refreshed, resolved, asked] = f.frames
    expect(refreshed).toMatchObject({
      type: 'syncPendingApprovals', sourceId: first.sourceId, activeRequests: [{ requestId: 'original' }],
    })
    expect(resolved).toMatchObject({ type: 'approvalResolved', sourceId: first.sourceId, requestId: 'original', outcome: 'approved' })
    expect(asked).toMatchObject({ type: 'approvalRequested', sourceId: first.sourceId, requestId: 'later', occurredAtMs: during })
    if (refreshed.type !== 'syncPendingApprovals') throw Error('missing reconnect snapshot')
    expect(during).toBeGreaterThan(refreshed.snapshotStartedAtMs)
  })

  it('checks a delayed approval against the host before putting it past the snapshot watermark', async () => {
    const f = await fixture()
    await f.listen()
    f.start()
    await vi.waitFor(() => expect(f.frames).toHaveLength(1))
    const first = f.frames[0]
    if (first.type !== 'syncPendingApprovals') throw Error('missing snapshot')

    const created = first.snapshotStartedAtMs - 100
    f.emit('permission.asked', { id: 'already-closed', sessionID: 'child', action: 'shell' }, { created })
    f.ask('still-pending', 'child', created)
    await vi.waitFor(() => expect(f.frames).toHaveLength(2))
    const [, live] = f.frames
    expect(live).toMatchObject({ type: 'approvalRequested', requestId: 'still-pending', sourceId: first.sourceId })
    if (live.type !== 'approvalRequested') throw Error('missing approval')
    expect(live.occurredAtMs).toBeGreaterThan(first.snapshotStartedAtMs)
  })

  it('clears only cancelled requests when OpenCode interrupts a child execution without replying', async () => {
    const f = await fixture()
    await f.listen()
    f.start()
    await vi.waitFor(() => expect(f.frames).toHaveLength(1))
    f.ask('cancelled')
    f.ask('still-pending')
    await vi.waitFor(() => expect(f.frames).toHaveLength(3))
    f.pending.delete('cancelled')
    f.emit('session.execution.interrupted', { sessionID: 'child' }, { durable: { seq: 5 } })
    await vi.waitFor(() => expect(f.frames).toHaveLength(4))
    expect(f.frames[3]).toMatchObject({
      type: 'approvalResolved', requestId: 'cancelled', key: { sessionId: 'parent' }, outcome: 'cancelled',
    })
    expect([...f.saved.values()]).toEqual([[['still-pending', { sessionID: 'child', occurredAtMs: expect.any(Number) }]]])
  })
})
