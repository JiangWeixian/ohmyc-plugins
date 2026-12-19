import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'

export type TurnOrder = { hostStartedAtMs: number; turnId: string }
export type TurnOutcome = 'replied' | 'failed' | 'interrupted'

export function replyPreview(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const line = value.trim().replace(/\s+/gu, ' ')
  const preview = line.match(/^.{1,180}/u)?.[0].trimEnd()
  if (preview && !/[\uD800-\uDFFF]/u.test(preview)) return preview
}

export function assistantSocketPath(home = process.env.OHMYC_HOME) {
  return path.join(home || path.join(homedir(), '.config', 'ohmyc'), 'assistant-events.sock')
}

export function encodeAssistantFrame(event: object): string {
  return JSON.stringify({ ...event, v: 1 }) + '\n'
}

// Short-lived hooks have a fixed budget and never queue events for later.
export function sendAssistantEvents(socketPath: string, events: readonly object[], timeoutMs: number): Promise<void> {
  const lines = events.map(encodeAssistantFrame).join('')
  return new Promise(resolve => {
    const socket = createConnection(socketPath)
    const timeout = setTimeout(() => socket.destroy(), timeoutMs)
    socket.once('connect', () => socket.end(lines))
    socket.once('error', () => socket.destroy())
    socket.once('close', () => {
      clearTimeout(timeout)
      resolve()
    })
  })
}
