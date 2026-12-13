import { execFile as run, spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { pendingTool, promptTurn, stopProgress, toolDecision, transcriptAt } from './transcript.mjs'

const execFile = promisify(run)
const script = fileURLToPath(import.meta.url)
const registry = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'sessions')
const endpoint = path.join(process.env.OHMYC_HOME || path.join(homedir(), '.config', 'ohmyc'), 'assistant-events.sock')
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function presence(pid) {
  try {
    process.kill(pid, 0)
    return JSON.parse(readFileSync(path.join(registry, `${pid}.json`), 'utf8'))
  } catch {
    return undefined
  }
}

function current(info) {
  const host = presence(info.pid)
  if (host?.kind === 'interactive' && host.sessionId === info.key.sessionId && host.startedAt === info.startedAt) return host
}

function openAssistant() {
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

function line(event) {
  return JSON.stringify({ v: 1, ...event }) + '\n'
}

function write(socket, event) {
  return new Promise(resolve => {
    if (socket.destroyed || socket.writableLength > 64 * 1024) {
      socket.destroy()
      resolve(false)
      return
    }
    socket.write(line(event), error => resolve(!error))
  })
}

async function finish(info, outcome, occurredAtMs) {
  const socket = await openAssistant()
  if (!socket) return
  await write(socket, {
    type: 'turnFinished',
    eventId: `claude:finish:${info.key.sessionId}:${info.order.turnId}`,
    key: info.key, turnOrder: info.order, title: info.title, cwd: info.cwd, outcome, occurredAtMs,
  })
  socket.end()
}

function turnOrder(info) {
  return promptTurn(transcriptAt(info.file)?.rows ?? [], info.key.sessionId, info.promptId)
}

async function finishHook(info) {
  const deadline = Date.now() + 1500
  do {
    const order = turnOrder(info)
    if (order) return finish({ ...info, order }, info.outcome, info.occurredAtMs)
    await delay(125)
  } while (Date.now() < deadline)
}

async function observeStop(info) {
  let offset = info.offset
  let summary
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const chunk = transcriptAt(info.file, offset)
    if (!chunk) return
    offset = chunk.offset
    const progress = stopProgress(chunk.rows, info.key.sessionId, info.promptId, summary)
    if (progress.kind === 'superseded') return
    if (progress.kind === 'finished') return finishHook({ ...info, outcome: 'replied', occurredAtMs: progress.at })
    summary = progress.summary
    if (!current(info)) return
    await delay(125)
  }
}

function sameRequest(host, info) {
  return host?.status === 'waiting' && host.waitingFor === 'permission prompt'
    && host.statusUpdatedAt === info.request.occurredAtMs
}

async function watchPermission(info) {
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

async function tmuxLocator(info) {
  const { socketPath, paneId } = info.locator
  const tmux = (...args) => execFile('tmux', ['-S', socketPath, ...args], { timeout: 750 }).then(result => result.stdout.trim())
  try {
    const [pane, tty] = await Promise.all([
      tmux('display-message', '-p', '-t', paneId, '#{pane_id}\t#{pane_tty}\t#{session_id}'),
      execFile('/bin/ps', ['-p', String(info.pid), '-o', 'tty='], { timeout: 750 }).then(result => result.stdout.trim()),
    ])
    const [actualPane, paneTty, session] = pane.split('\t')
    if (!session || actualPane !== paneId || paneTty !== (tty.startsWith('/dev/') ? tty : '/dev/' + tty)) return
    const clients = (await tmux('list-clients', '-t', session, '-F', '#{client_tty}').catch(() => ''))
      .split('\n').filter(value => value.startsWith('/dev/'))
    return { kind: 'tmuxPane', socketPath, paneId, clientPid: info.pid, boundAtMs: Date.now(),
      ...(clients.length === 1 ? { clientTty: clients[0] } : {}) }
  } catch {
    return undefined
  }
}

async function bindPane(info) {
  let socket
  let refresh = 0
  try {
    for (let host = current(info); host; host = current(info)) {
      if (!socket || socket.destroyed) {
        socket = await openAssistant()
        refresh = 0
      }
      if (socket && Date.now() >= refresh) {
        const locator = await tmuxLocator(info)
        if (!locator || !current(info)) return
        await write(socket, { type: 'clientBound', eventId: `claude:bind:${info.pid}:${locator.boundAtMs}`,
          key: info.key, cwd: info.cwd, title: host.name, locator, occurredAtMs: locator.boundAtMs })
        refresh = Date.now() + 5000
      }
      await delay(1000)
    }
  } finally {
    socket?.end()
  }
}

function detach(info) {
  const child = spawn(process.execPath, [script, '--observe'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify(info))
  child.unref()
}

function hook(input) {
  const sessionId = input?.session_id
  if (typeof sessionId !== 'string' || !uuid.test(sessionId) || input.agent_id) return
  const pid = process.ppid
  const host = presence(pid)
  if (host?.kind !== 'interactive' || host.sessionId !== sessionId || host.pid !== pid
    || !Number.isSafeInteger(host.startedAt)) return
  const info = {
    key: { agent: 'claude', sessionId }, pid, startedAt: host.startedAt,
    cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
    title: typeof host.name === 'string' ? host.name : undefined,
  }
  if (input.hook_event_name === 'SessionStart') {
    if (!['startup', 'resume', 'clear'].includes(input.source)) return
    const socketPath = /^(.+),\d+,\d+$/.exec(process.env.TMUX ?? '')?.[1]
    const paneId = process.env.TMUX_PANE
    if (socketPath && path.isAbsolute(socketPath) && /^%\d+$/.test(paneId ?? '')) {
      detach({ ...info, kind: 'bind', locator: { socketPath, paneId } })
    }
    return
  }
  const file = input.transcript_path
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.basename(file) !== sessionId + '.jsonl') return
  const promptId = input.prompt_id
  if (typeof promptId !== 'string' || !uuid.test(promptId)) return
  if (input.hook_event_name === 'StopFailure' || input.hook_event_name === 'Interrupt') {
    detach({ ...info, file, promptId, kind: 'terminal', occurredAtMs: Date.now(),
      outcome: input.hook_event_name === 'Interrupt' ? 'interrupted' : 'failed' })
  } else if (input.hook_event_name === 'Stop') {
    detach({ ...info, kind: 'stop', file, promptId, offset: statSync(file).size })
  } else if (input.hook_event_name === 'PermissionRequest' && host.status === 'waiting'
    && host.waitingFor === 'permission prompt' && Number.isSafeInteger(host.statusUpdatedAt)) {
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

try {
  const payload = JSON.parse(readFileSync(0, 'utf8'))
  if (process.argv[2] !== '--observe') hook(payload)
  else if (payload.kind === 'stop') await observeStop(payload)
  else if (payload.kind === 'terminal') await finishHook(payload)
  else if (payload.kind === 'permission') await watchPermission(payload)
  else if (payload.kind === 'bind') await bindPane(payload)
} catch {}
