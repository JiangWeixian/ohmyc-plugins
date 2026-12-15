import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assistantSocketPath, type TurnOrder } from '../../shared/assistant/wire'
import { object, text, type Payload } from '../../shared/payload'

const TAIL_BYTES = 8 * 1024 * 1024

export function transcriptAt(file: string, offset?: number) {
  let fd
  try {
    fd = openSync(file, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile()) return
    const start = offset ?? Math.max(0, stat.size - TAIL_BYTES)
    const size = stat.size - start
    if (size < 0 || size > TAIL_BYTES) return
    const buffer = Buffer.alloc(size)
    const bytes = readSync(fd, buffer, 0, size, start)
    const lastNewline = buffer.lastIndexOf(10, bytes - 1)
    if (bytes === 0 || lastNewline < 0) return { rows: [], offset: start }
    const lines = buffer.subarray(0, lastNewline).toString('utf8').split('\n')
    if (offset === undefined && start !== 0) lines.shift()
    const rows: Payload[] = []
    for (const line of lines) {
      try {
        const row = object(JSON.parse(line))
        if (row) rows.push(row)
      } catch {
        continue
      }
    }
    return { rows, offset: start + lastNewline + 1 }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function mainRow(row: Payload, sessionId: string) {
  return row.sessionId === sessionId && !row.isSidechain
}

export function sessionTitle(
  rows: Payload[],
  sessionId: string,
  host: Payload,
  known: { custom?: string; ai?: string } = {},
) {
  for (const row of rows) {
    if (!mainRow(row, sessionId) || row.agentId || row.agent_id) continue
    if (row.type === 'custom-title') known.custom = text(row.customTitle)?.trim() ?? known.custom
    if (row.type === 'ai-title') known.ai = text(row.aiTitle)?.trim() ?? known.ai
  }
  const name = text(host.name)?.trim()
  if (host.nameSource === 'user' && name) known.custom = name
  return known.custom ?? known.ai ?? name
}

export function titleBeforeTail(sessionId: string, file?: string) {
  let db
  try {
    if (!file || statSync(file).size <= TAIL_BYTES) return {}
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    db = new DatabaseSync(join(dirname(assistantSocketPath()), 'timeline.db'), { readOnly: true })
    const row = db.prepare(`
      SELECT value FROM meta JOIN sessions ON key = agent_name || ':title:' || session_id
      WHERE session_id = ? AND transcript_path = ? AND agent_name IN ('claude', 'claude-cli')
    `).get(sessionId, file)
    if (typeof row?.value !== 'string') return {}
    const state = object(JSON.parse(row.value))
    return { custom: text(state?.custom), ai: text(state?.ai) }
  } catch {
    return {}
  } finally {
    db?.close()
  }
}

export function paneTitle(sessionId: string, file?: string) {
  const known = titleBeforeTail(sessionId, file)
  let offset: number | undefined
  return (host: Payload) => {
    const chunk = file ? transcriptAt(file, offset) : undefined
    offset = chunk?.offset
    return sessionTitle(chunk?.rows ?? [], sessionId, host, known)
  }
}

export function promptTurn(rows: Payload[], sessionId: string, promptId: string): TurnOrder | undefined {
  if (!promptId) return
  const started = rows.find(row => {
    if (!mainRow(row, sessionId) || row.type !== 'user' || row.promptId !== promptId || row.isMeta || row.rowSource) return false
    const content = object(row.message)?.content
    return typeof content === 'string' || (Array.isArray(content) && content.some(part => part?.type === 'text'))
  })
  if (typeof started?.timestamp !== 'string') return
  const hostStartedAtMs = Date.parse(started.timestamp)
  if (Number.isFinite(hostStartedAtMs)) return { turnId: promptId, hostStartedAtMs }
}

export function pendingTool(rows: Payload[], sessionId: string, promptId: string, toolName: string, toolInput: unknown) {
  const pending = new Set<string>()
  let inPrompt = false
  for (const row of rows) {
    if (!mainRow(row, sessionId)) continue
    if (row.type === 'user' && row.promptId) inPrompt = row.promptId === promptId
    const content = object(row.message)?.content
    if (!inPrompt || !Array.isArray(content)) continue
    for (const part of content) {
      if (row.type === 'assistant' && part?.type === 'tool_use' && part.name === toolName
        && typeof part.id === 'string' && isDeepStrictEqual(part.input, toolInput)) pending.add(part.id)
      if (row.type === 'user' && part?.type === 'tool_result') pending.delete(part.tool_use_id)
    }
  }
  if (pending.size === 1) return pending.values().next().value
}

export function toolDecision(rows: Payload[], sessionId: string, requestId: string) {
  for (const row of rows) {
    if (!mainRow(row, sessionId) || row.type !== 'user') continue
    const content = object(row.message)?.content
    if (!Array.isArray(content)) continue
    const result = content.find(part => part?.type === 'tool_result' && part.tool_use_id === requestId)
    if (!result) continue
    if (object(row.permissionDecision)?.decision === 'accept' || result.is_error === false) return 'approved'
    if (row.toolDenialKind === 'user-rejected'
      || (typeof result.content === 'string' && result.content.startsWith("The user doesn't want to proceed"))) return 'denied'
  }
}

type StopProgress =
  | { kind: 'superseded' }
  | { kind: 'finished'; at: number }
  | { kind: 'waiting'; summary?: string }

export function stopProgress(rows: Payload[], sessionId: string, promptId: string, summary?: string): StopProgress {
  for (const row of rows) {
    if (!mainRow(row, sessionId)) continue
    if (row.type === 'user' && row.promptId && row.promptId !== promptId) return { kind: 'superseded' }
    if (row.subtype === 'stop_hook_summary' && row.type === 'system' && typeof row.uuid === 'string') {
      if (summary) return { kind: 'superseded' }
      summary = row.uuid
    }
    if (summary && row.subtype === 'turn_duration' && row.type === 'system' && row.parentUuid === summary) {
      const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
      if (Number.isFinite(at)) return { kind: 'finished', at }
    }
  }
  return { kind: 'waiting', summary }
}
