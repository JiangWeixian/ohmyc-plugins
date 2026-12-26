import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { assistantSocketPath, encodeAssistantFrame, replyPreview, sendAssistantEvents, type TurnOutcome } from '../../shared/assistant/wire'
import { locateTmuxPane, tmuxPaneFromEnv, type TmuxPane } from '../../shared/assistant/tmux'
import { text, type Payload } from '../../shared/payload'
import { presence } from './registry'
import { paneTitle, pendingTool, promptTurn, stopProgress, toolDecision, transcriptAt } from './transcript'

const script = fileURLToPath(import.meta.url)
const endpoint = assistantSocketPath()
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Session = {
  key: { agent: 'claude'; sessionId: string }
  pid: number
  startedAt: number
  cwd?: string
  name?: string
  nameSource?: string
}
type Prompt = Session & { file: string; promptId: string }
type Stop = Prompt & { kind: 'stop'; offset: number; replyPreview?: string }
type Binding = Session & { kind: 'bind'; locator: TmuxPane; file?: string }
type Permission = Session & {
  kind: 'permission'
  file: string
  offset: number
  sourceId: string
  request: { key: Session['key']; requestId: string; summary: string; occurredAtMs: number }
}
type Observation = Stop | Binding | Permission | (Prompt & { kind: 'submit' }) | (Prompt & {
  kind: 'terminal'
  occurredAtMs: number
  outcome: TurnOutcome
})

function current(info: Session) {
  const host = presence(info.pid)
  if (host?.kind === 'interactive' && host.sessionId === info.key.sessionId && host.startedAt === info.startedAt) return host
}

function openAssistant(): Promise<Socket | undefined> {
  return new Promise(resolve => {
    const socket = createConnection(endpoint)
    const alarm = setTimeout(() => socket.destroy(), 400)
    socket.on('error', () => {})
    socket.once('connect', () => {
      clearTimeout(alarm)
      resolve(socket)
    })
    socket.once('close', () => {
      clearTimeout(alarm)
      resolve(undefined)
    })
  })
}

function write(socket: Socket, event: object): Promise<boolean> {
  return new Promise(resolve => {
    if (socket.destroyed || socket.writableLength > 64 * 1024) {
      socket.destroy()
      resolve(false)
      return
    }
    socket.write(encodeAssistantFrame(event), error => resolve(!error))
  })
}

async function waitForPrompt(info: Prompt) {
  const deadline = Date.now() + 1500
  do {
    const rows = transcriptAt(info.file)?.rows ?? []
    const order = promptTurn(rows, info.key.sessionId, info.promptId)
    if (order) return order
    await delay(125)
  } while (Date.now() < deadline)
}

async function finishHook(info: Prompt, outcome: TurnOutcome, occurredAtMs: number, preview?: string) {
  const title = paneTitle(info.key.sessionId, info.file)
  const order = await waitForPrompt(info)
  if (!order) return
  return sendAssistantEvents(endpoint, [{
    type: 'turnFinished',
    ...(outcome === 'replied' && preview ? { replyPreview: preview } : {}),
    eventId: `claude:finish:${info.key.sessionId}:${order.turnId}`,
    key: info.key, turnOrder: order, title: title(current(info) ?? info), cwd: info.cwd, outcome, occurredAtMs,
  }], 400)
}

async function observeStop(info: Stop) {
  let offset = info.offset
  let summary
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const chunk = transcriptAt(info.file, offset)
    if (!chunk) return
    offset = chunk.offset
    const progress = stopProgress(chunk.rows, info.key.sessionId, info.promptId, summary)
    if (progress.kind === 'superseded') return
    if (progress.kind === 'finished') return finishHook(info, 'replied', progress.at, info.replyPreview)
    summary = progress.summary
    if (!current(info)) return
    await delay(125)
  }
}

function sameRequest(host: Payload | undefined, info: Permission) {
  return host?.status === 'waiting' && host.waitingFor === 'permission prompt'
    && host.statusUpdatedAt === info.request.occurredAtMs
}

async function watchPermission(info: Permission) {
  let socket
  let announced = false
  let reconnectAt = 0
  try {
    await delay(150)
    while (sameRequest(current(info), info)) {
      if ((!socket || socket.destroyed) && Date.now() >= reconnectAt) {
        socket = await openAssistant()
        reconnectAt = Date.now() + 1000
        if (socket && sameRequest(current(info), info)) {
          announced = await write(socket, {
            type: 'syncPendingApprovals', agent: 'claude', sourceId: info.sourceId,
            activeRequests: [info.request], snapshotStartedAtMs: Date.now(),
          }) || announced
        }
      }
      await delay(200)
    }
    if (!announced) return
    let outcome
    for (let attempt = 0; attempt < 16 && !outcome; attempt++) {
      const chunk = transcriptAt(info.file, info.offset)
      outcome = toolDecision(chunk?.rows ?? [], info.key.sessionId, info.request.requestId)
      if (!outcome) await delay(125)
    }
    const now = Date.now()
    const resolved = outcome || !current(info)
      ? { type: 'approvalResolved', eventId: `claude:resolved:${info.request.requestId}`, key: info.key,
          requestId: info.request.requestId, sourceId: info.sourceId, outcome: outcome ?? 'cancelled', occurredAtMs: now }
      : { type: 'syncPendingApprovals', agent: 'claude', sourceId: info.sourceId, activeRequests: [], snapshotStartedAtMs: now }
    const deadline = now + 30_000
    do {
      if (!socket || socket.destroyed) socket = await openAssistant()
      if (socket && await write(socket, resolved)) return
      await delay(1000)
    } while (Date.now() < deadline)
  } finally {
    socket?.end()
  }
}

async function bindPane(info: Binding) {
  const title = paneTitle(info.key.sessionId, info.file)
  let socket
  let refresh = 0
  try {
    while (current(info)) {
      if (!socket || socket.destroyed) {
        socket = await openAssistant()
        refresh = 0
      }
      if (socket && Date.now() >= refresh) {
        const locator = (await locateTmuxPane(info.locator, info.pid))?.locator
        const host = current(info)
        if (!locator || !host) return
        await write(socket, { type: 'clientBound', eventId: `claude:bind:${info.pid}:${locator.boundAtMs}`,
          key: info.key, cwd: info.cwd, title: title(host), locator, occurredAtMs: locator.boundAtMs })
        refresh = Date.now() + 5000
      }
      await delay(1000)
    }
  } finally {
    socket?.end()
  }
}

function detach(info: Observation) {
  const child = spawn(process.execPath, [script, '--observe'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify(info))
  child.unref()
}

function hook(input: Payload) {
  const sessionId = input?.session_id
  if (typeof sessionId !== 'string' || !uuid.test(sessionId) || input.agent_id) return
  const pid = process.ppid
  const host = presence(pid)
  if (host?.kind !== 'interactive' || host.sessionId !== sessionId || host.pid !== pid
    || typeof host.startedAt !== 'number' || !Number.isSafeInteger(host.startedAt)) return
  const info: Session = {
    key: { agent: 'claude', sessionId }, pid, startedAt: host.startedAt,
    cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
    name: text(host.name), nameSource: text(host.nameSource),
  }
  const supplied = input.transcript_path
  const file = typeof supplied === 'string' && path.isAbsolute(supplied) && path.basename(supplied) === sessionId + '.jsonl'
    ? supplied : undefined
  if (input.hook_event_name === 'SessionStart') {
    if (typeof input.source !== 'string' || !['startup', 'resume', 'clear'].includes(input.source)) return
    const locator = tmuxPaneFromEnv(process.env)
    if (locator) detach({ ...info, kind: 'bind', locator, file })
    return
  }
  if (!file) return
  const promptId = input.prompt_id
  if (typeof promptId !== 'string' || !uuid.test(promptId)) return
  if (input.hook_event_name === 'UserPromptSubmit') {
    // Claude may append the user row only after the hook exits.
    if (text(input.prompt)) detach({ ...info, file, promptId, kind: 'submit' })
  } else if (input.hook_event_name === 'StopFailure' || input.hook_event_name === 'Interrupt') {
    detach({ ...info, file, promptId, kind: 'terminal', occurredAtMs: Date.now(),
      outcome: input.hook_event_name === 'Interrupt' ? 'interrupted' : 'failed' })
  } else if (input.hook_event_name === 'Stop') {
    detach({ ...info, kind: 'stop', file, promptId, offset: statSync(file).size,
      replyPreview: replyPreview(input.last_assistant_message) })
  } else if (input.hook_event_name === 'PermissionRequest' && host.status === 'waiting'
    && host.waitingFor === 'permission prompt' && typeof input.tool_name === 'string'
    && typeof host.statusUpdatedAt === 'number' && Number.isSafeInteger(host.statusUpdatedAt)) {
    const transcript = transcriptAt(file)
    if (!transcript) return
    const requestId = pendingTool(transcript.rows, sessionId, promptId, input.tool_name, input.tool_input)
    if (!requestId) return
    detach({
      ...info, kind: 'permission', file, offset: transcript.offset, sourceId: `claude:${sessionId}:${requestId}`,
      request: { key: info.key, requestId, summary: input.tool_name.slice(0, 140), occurredAtMs: host.statusUpdatedAt },
    })
  }
}

async function observe(payload: Observation) {
  switch (payload.kind) {
    case 'submit': {
      const turnOrder = await waitForPrompt(payload)
      if (!turnOrder) return
      return sendAssistantEvents(endpoint, [{
        type: 'promptSubmitted', key: payload.key, turnOrder,
      }], 400)
    }
    case 'stop': return observeStop(payload)
    case 'terminal': return finishHook(payload, payload.outcome, payload.occurredAtMs)
    case 'permission': return watchPermission(payload)
    case 'bind': return bindPane(payload)
  }
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (process.argv[2] === '--observe') await observe(input)
  else hook(input)
} catch {}
