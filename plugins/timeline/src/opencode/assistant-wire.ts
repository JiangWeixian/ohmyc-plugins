import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'

export type SessionKey = { agent: 'opencode'; sessionId: string }
export type TurnOrder = { hostStartedAtMs: number; turnId: string }
export type PendingApproval = {
  key: SessionKey
  requestId: string
  summary: string
  subagentSessionId?: string
  occurredAtMs: number
}

type SessionEvent = { eventId: string; key: SessionKey; occurredAtMs: number }
type TurnEvent = SessionEvent & { turnOrder: TurnOrder; title?: string; cwd: string; project: string }

export type Locator = { kind: 'none' | 'attached' } | {
  kind: 'tmuxPane'
  socketPath: string
  paneId: string
  clientPid: number
  clientTty?: string
  boundAtMs: number
}

export type AssistantEvent =
  | ({ type: 'turnStarted' } & TurnEvent)
  | ({ type: 'turnFinished'; outcome: 'replied' | 'failed' | 'interrupted' } & TurnEvent)
  | ({ type: 'approvalRequested'; eventId: string; sourceId: string } & PendingApproval)
  | ({ type: 'approvalResolved'; sourceId: string; requestId: string; outcome: 'approved' | 'denied' | 'cancelled' } & SessionEvent)
  | { type: 'syncPendingApprovals'; agent: 'opencode'; sourceId: string; snapshotStartedAtMs: number; activeRequests: PendingApproval[] }
  | ({ type: 'clientBound'; locator: Locator; title?: string; cwd?: string } & SessionEvent)

export const opencodeKey = (sessionId: string): SessionKey => ({ agent: 'opencode', sessionId })

const maxFrameBytes = 1 << 20
const socketPath = () => path.join(process.env.OHMYC_HOME ?? path.join(homedir(), '.config', 'ohmyc'), 'assistant-events.sock')

export function connectAssistantSocket(options: {
  path?: string
  retryMs?: number
  snapshot?: () => Promise<AssistantEvent>
  onReady?: () => void
} = {}) {
  let socket: Socket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let ready = false
  let backlog: string[] = []
  let backlogBytes = 0

  function write(stream: Socket, line: string): void {
    if (stream.writableLength + Buffer.byteLength(line) >= maxFrameBytes) {
      stream.destroy()
      return
    }
    stream.write(line)
  }

  function connect() {
    if (closed) return
    ready = false
    const stream = createConnection(options.path ?? socketPath())
    socket = stream
    stream.unref()
    const handshake = setTimeout(() => stream.destroy(), 5000)
    handshake.unref()
    stream.on('error', () => {})
    stream.once('close', () => {
      clearTimeout(handshake)
      socket = undefined
      ready = false
      backlog = []
      backlogBytes = 0
      if (!closed) {
        retry = setTimeout(connect, options.retryMs ?? 1500)
        retry.unref()
      }
    })
    stream.once('connect', async () => {
      try {
        const first = await options.snapshot?.()
        if (stream.destroyed) return
        if (first) write(stream, JSON.stringify({ v: 1, ...first }) + '\n')
        for (const line of backlog) {
          if (stream.destroyed) return
          write(stream, line)
        }
        backlog = []
        backlogBytes = 0
        clearTimeout(handshake)
        if (stream.destroyed) return
        ready = true
        options.onReady?.()
      } catch {
        stream.destroy()
      }
    })
  }

  connect()
  return {
    connected: () => Boolean(socket && !socket.connecting && !socket.destroyed),
    send(event: AssistantEvent): boolean {
      const stream = socket
      if (!stream || stream.connecting || stream.destroyed) return false
      const line = JSON.stringify({ v: 1, ...event }) + '\n'
      const bytes = Buffer.byteLength(line)
      if (bytes >= maxFrameBytes) return false
      if (ready) {
        write(stream, line)
        return !stream.destroyed
      }
      if (backlogBytes + bytes >= maxFrameBytes) {
        stream.destroy()
        return false
      }
      backlog.push(line)
      backlogBytes += bytes
      return true
    },
    close() {
      closed = true
      clearTimeout(retry)
      socket?.destroy()
    },
  }
}
