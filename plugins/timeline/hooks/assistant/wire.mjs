import { homedir } from 'node:os'
import path from 'node:path'

export function assistantSocketPath(home = process.env.OHMYC_HOME) {
  return path.join(home || path.join(homedir(), '.config', 'ohmyc'), 'assistant-events.sock')
}

export function encodeAssistantFrame(event) {
  return JSON.stringify({ ...event, v: 1 }) + '\n'
}
