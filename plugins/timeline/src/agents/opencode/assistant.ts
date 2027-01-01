import type { Plugin } from '@opencode/plugin'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { managedInstallation } from '../../shared/assistant/installation'
import { replyPreview, type TurnOrder } from '../../shared/assistant/wire'
import { connectAssistantSocket, opencodeKey, type AssistantEvent, type PendingApproval } from './assistant-wire'
import { renamedRootTitle } from './title'

const installation = managedInstallation(new URL('../', import.meta.url))

type Context = Pick<Plugin.Context, 'location' | 'session' | 'event' | 'permission' | 'storage'>
type Event = Plugin.Context['event'] extends { subscribe: (...args: never[]) => AsyncIterable<infer T> } ? T : never
type Session = Awaited<ReturnType<Context['session']['get']>>
type NativePermission = Awaited<ReturnType<Context['permission']['list']>>[number]
type KnownRequest = { sessionID: string; occurredAtMs: number }
type Turn = { order: TurnOrder; seq: number; finished: boolean }

const serverID = randomUUID()

function knownRequests(raw: unknown): Map<string, KnownRequest> {
  const known = new Map<string, KnownRequest>()
  if (!Array.isArray(raw)) return known
  for (const entry of raw) {
    if (!Array.isArray(entry)) continue
    const [id, request] = entry
    if (typeof id === 'string' && request && typeof request === 'object'
      && 'sessionID' in request && typeof request.sessionID === 'string'
      && 'occurredAtMs' in request && Number.isSafeInteger(request.occurredAtMs)) {
      known.set(id, { sessionID: request.sessionID, occurredAtMs: request.occurredAtMs })
    }
  }
  return known
}

function storedTurn(raw: unknown): Turn | undefined {
  if (!raw || typeof raw !== 'object' || !('order' in raw) || !('seq' in raw) || !('finished' in raw)
    || typeof raw.seq !== 'number' || typeof raw.finished !== 'boolean') return
  const order = raw.order
  if (!order || typeof order !== 'object' || !('turnId' in order) || !('hostStartedAtMs' in order)
    || typeof order.turnId !== 'string' || typeof order.hostStartedAtMs !== 'number') return
  return { order: { turnId: order.turnId, hostStartedAtMs: order.hostStartedAtMs }, seq: raw.seq, finished: raw.finished }
}

export function createOpenCodeAssistant(ctx: Context, options: {
  path?: string
  retryMs?: number
  log: (level: string, message: string, details?: Record<string, unknown>) => void
}) {
  const scope = createHash('sha256').update(JSON.stringify([ctx.location.directory, ctx.location.workspaceID])).digest('hex').slice(0, 24)
  const sourceId = `opencode:${serverID}:${scope}`
  const requestsKey = `assistant.requests.${scope}`
  const controller = new AbortController()
  const restore = ctx.storage.get(requestsKey).then(knownRequests, () => new Map<string, KnownRequest>())
  const roots = new Map<string, Session>()
  const turns = new Map<string, Turn>()
  // Only live executions can own text. The Turn saved to plugin storage contains no reply.
  const steps = new WeakMap<Turn, { seq: number; messageID?: string; text?: string; complete?: boolean }>()
  const renameSeq = new Map<string, number>()
  const remember = <T>(cache: Map<string, T>, key: string, value: T) => {
    cache.delete(key)
    cache.set(key, value)
    if (cache.size > 256) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }
  const report = (error: unknown) => options.log('debug', 'OpenCode assistant event unavailable', { error: String(error) })
  const store = (key: string, value: Parameters<Context['storage']['set']>[1]) => ctx.storage.set(key, value).catch(report)
  let requestWrites = Promise.resolve<unknown>(undefined)
  let watermark = 0

  function saveRequests(requests: Map<string, KnownRequest>) {
    const snapshot = [...requests]
    requestWrites = requestWrites.then(() => store(requestsKey, snapshot))
  }

  async function rootOf(sessionID: string): Promise<Session> {
    const cached = roots.get(sessionID)
    if (cached) return cached
    const seen = new Set<string>()
    let id = sessionID
    while (!seen.has(id) && seen.size < 32) {
      seen.add(id)
      const session = await ctx.session.get({ sessionID: id })
      if (!session.parentID) {
        remember(roots, sessionID, session)
        return session
      }
      id = session.parentID
    }
    throw Error('Cannot resolve OpenCode root session')
  }

  async function approval(request: NativePermission, occurredAtMs: number): Promise<PendingApproval> {
    const root = await rootOf(request.sessionID)
    return {
      key: opencodeKey(root.id),
      requestId: request.id,
      summary: request.action.slice(0, 140),
      ...(root.id !== request.sessionID ? { subagentSessionId: request.sessionID } : {}),
      occurredAtMs,
    }
  }

  async function snapshot(): Promise<AssistantEvent> {
    // Keep events created in the same millisecond as the query on the live side of the cut.
    const snapshotStartedAtMs = Date.now() - 1
    watermark = snapshotStartedAtMs
    const requests = await restore
    const before = new Map(requests)
    const ids = [...new Set([...before.values()].map(request => request.sessionID))]
    const pending = (await Promise.all(ids.map(sessionID => ctx.permission.list({ sessionID })))).flat()
    const activeRequests = await Promise.all(pending.map(
      request => approval(request, requests.get(request.id)?.occurredAtMs ?? snapshotStartedAtMs),
    ))
    const active = new Set(activeRequests.map(request => request.requestId))
    for (const [id, request] of before) {
      if (!active.has(id) && request.occurredAtMs <= snapshotStartedAtMs && requests.get(id) === request) requests.delete(id)
    }
    saveRequests(requests)
    return { type: 'syncPendingApprovals', agent: 'opencode', sourceId, snapshotStartedAtMs, activeRequests }
  }

  const wire = connectAssistantSocket({ ...options, snapshot })

  async function resolveInterrupted(sessionID: string, eventId: string, occurredAtMs: number) {
    const requests = await restore
    const candidates = [...requests].filter(([, request]) => request.sessionID === sessionID)
    if (!candidates.length) return
    const active = new Set((await ctx.permission.list({ sessionID })).map(request => request.id))
    const root = await rootOf(sessionID)
    for (const [requestId, request] of candidates) {
      if (active.has(requestId) || requests.get(requestId) !== request) continue
      requests.delete(requestId)
      wire.send({
        type: 'approvalResolved', eventId: `${eventId}:${requestId}`, key: opencodeKey(root.id), sourceId,
        requestId, outcome: 'cancelled', occurredAtMs,
      })
    }
    saveRequests(requests)
  }

  async function handle(event: Event) {
    if (event.location && (event.location.directory !== ctx.location.directory
      || ('workspaceID' in event.location && event.location.workspaceID !== ctx.location.workspaceID))) return
    const type = event.type
    if (type === 'session.renamed') {
      const { sessionID } = event.data
      const { seq } = event.durable
      if (!wire.connected() || seq <= (renameSeq.get(sessionID) ?? -1)) return
      const title = await renamedRootTitle(ctx, sessionID)
      if (title && wire.send({
        type: 'metadataUpdated', eventId: event.id, key: opencodeKey(sessionID), title, occurredAtMs: Math.trunc(event.created),
      })) remember(renameSeq, sessionID, seq)
      return
    }
    if (type === 'permission.asked' || type === 'permission.replied') {
      const requests = await restore
      if (!event.location) {
        const owner = await ctx.session.get({ sessionID: event.data.sessionID })
        if (owner.location.directory !== ctx.location.directory) return
      }
      if (type === 'permission.asked') {
        const request = event.data
        if (requests.has(request.id)) return
        let occurredAtMs = Math.trunc(event.created)
        if (occurredAtMs <= watermark) {
          // A delayed subscription event can predate a snapshot that never queried its session.
          const pending = await ctx.permission.list({ sessionID: request.sessionID })
          if (!pending.some(item => item.id === request.id)) return
          occurredAtMs = Math.max(Date.now(), watermark + 1)
        }
        requests.set(request.id, { sessionID: request.sessionID, occurredAtMs })
        saveRequests(requests)
        wire.send({ type: 'approvalRequested', eventId: event.id, sourceId, ...await approval(request, occurredAtMs) })
      } else {
        const { sessionID, requestID, reply } = event.data
        requests.delete(requestID)
        saveRequests(requests)
        const root = await rootOf(sessionID)
        wire.send({
          type: 'approvalResolved', eventId: event.id, key: opencodeKey(root.id), sourceId, requestId: requestID,
          outcome: reply === 'reject' ? 'denied' : 'approved', occurredAtMs: Math.trunc(event.created),
        })
      }
      return
    }
    if (type === 'session.step.started' || type === 'session.text.ended'
      || type === 'session.step.ended' || type === 'session.step.failed') {
      const turn = turns.get(event.data.sessionID)
      if (!turn || turn.finished) return
      const seq = event.durable.seq
      const step = steps.get(turn)
      if (seq <= (step?.seq ?? turn.seq)) return
      const messageID = event.data.assistantMessageID
      if (type === 'session.step.started') {
        steps.set(turn, { seq, messageID })
      } else if (!messageID || step?.messageID !== messageID || step.complete) {
        steps.set(turn, { seq })
      } else if (type === 'session.text.ended') {
        const text = replyPreview(event.data.text)
        step.seq = seq
        if (text) step.text = step.text ? replyPreview(step.text + ' ' + text) : text
      } else if (type === 'session.step.ended' && event.data.finish === 'stop') {
        steps.set(turn, { ...step, seq, complete: true })
      } else {
        steps.set(turn, { seq })
      }
      return
    }
    if (type !== 'session.execution.started' && type !== 'session.execution.succeeded'
      && type !== 'session.execution.failed' && type !== 'session.execution.interrupted') return

    const { sessionID } = event.data
    const root = await ctx.session.get({ sessionID })
    if (root.location.directory !== ctx.location.directory) return
    const occurredAtMs = Math.trunc(event.created)
    if (type === 'session.execution.interrupted') {
      await resolveInterrupted(sessionID, event.id, occurredAtMs).catch(report)
    }
    if (root.parentID) return
    const storageKey = `assistant.turn.${sessionID}`
    const previous = turns.get(sessionID) ?? storedTurn(await ctx.storage.get(storageKey).catch(() => undefined))
    const seq = event.durable.seq
    if (previous && seq <= previous.seq) return
    const base = { eventId: event.id, key: opencodeKey(sessionID), title: root.title,
      cwd: root.location.directory, project: path.basename(root.location.directory), occurredAtMs }
    if (type === 'session.execution.started') {
      const order = { hostStartedAtMs: occurredAtMs, turnId: `${String(seq).padStart(16, '0')}:${event.id}` }
      const turn = { order, seq, finished: false }
      remember(turns, sessionID, turn)
      wire.send({ ...base, ...installation, type: 'turnStarted', turnOrder: order })
      await store(storageKey, turn)
    } else if (previous && !previous.finished) {
      const turn = { ...previous, seq, finished: true }
      const step = steps.get(previous)
      const preview = type === 'session.execution.succeeded' && step?.complete && step.seq < seq ? step.text : undefined
      remember(turns, sessionID, turn)
      wire.send({ ...base, type: 'turnFinished', turnOrder: turn.order,
        ...(preview ? { replyPreview: preview } : {}),
        outcome: type === 'session.execution.succeeded' ? 'replied' : type === 'session.execution.failed' ? 'failed' : 'interrupted' })
      await store(storageKey, turn)
    }
  }

  const done = (async () => {
    for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      if (controller.signal.aborted) break
      await handle(event).catch(report)
    }
  })().catch(error => { if (!controller.signal.aborted) report(error) })

  return async () => {
    controller.abort()
    wire.close()
    await done
    await requestWrites
  }
}
