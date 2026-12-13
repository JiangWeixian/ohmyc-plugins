import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

const TAIL_BYTES = 8 * 1024 * 1024

export function transcriptAt(file, offset) {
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
    const rows = lines.flatMap(line => {
      try {
        const value = JSON.parse(line)
        return value && typeof value === 'object' ? [value] : []
      } catch {
        return []
      }
    })
    return { rows, offset: start + lastNewline + 1 }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function mainRow(row, sessionId) {
  return row.sessionId === sessionId && !row.isSidechain
}

export function promptTurn(rows, sessionId, promptId) {
  if (typeof promptId !== 'string' || !promptId) return
  const started = rows.find(row => mainRow(row, sessionId) && row.type === 'user'
    && row.promptId === promptId && !row.isMeta && !row.rowSource
    && (typeof row.message?.content === 'string'
      || row.message?.content?.some?.(part => part?.type === 'text')))
  const hostStartedAtMs = Date.parse(started?.timestamp)
  if (Number.isFinite(hostStartedAtMs)) return { turnId: promptId, hostStartedAtMs }
}

export function pendingTool(rows, sessionId, promptId, toolName, toolInput) {
  const pending = new Set()
  let inPrompt = false
  for (const row of rows) {
    if (!mainRow(row, sessionId)) continue
    if (row.type === 'user' && row.promptId) inPrompt = row.promptId === promptId
    if (!inPrompt || !Array.isArray(row.message?.content)) continue
    for (const part of row.message.content) {
      if (row.type === 'assistant' && part?.type === 'tool_use' && part.name === toolName
        && typeof part.id === 'string' && isDeepStrictEqual(part.input, toolInput)) pending.add(part.id)
      if (row.type === 'user' && part?.type === 'tool_result') pending.delete(part.tool_use_id)
    }
  }
  if (pending.size === 1) return pending.values().next().value
}

export function toolDecision(rows, sessionId, requestId) {
  for (const row of rows) {
    if (!mainRow(row, sessionId) || row.type !== 'user' || !Array.isArray(row.message?.content)) continue
    const result = row.message.content.find(part => part?.type === 'tool_result' && part.tool_use_id === requestId)
    if (!result) continue
    if (row.permissionDecision?.decision === 'accept' || result.is_error === false) return 'approved'
    if (row.toolDenialKind === 'user-rejected'
      || (typeof result.content === 'string' && result.content.startsWith("The user doesn't want to proceed"))) return 'denied'
  }
}

export function stopProgress(rows, sessionId, promptId, summary) {
  for (const row of rows) {
    if (!mainRow(row, sessionId)) continue
    if (row.type === 'user' && row.promptId && row.promptId !== promptId) return { kind: 'superseded' }
    if (row.subtype === 'stop_hook_summary' && row.type === 'system' && typeof row.uuid === 'string') {
      if (summary) return { kind: 'superseded' }
      summary = row.uuid
    }
    if (summary && row.subtype === 'turn_duration' && row.type === 'system' && row.parentUuid === summary) {
      const at = Date.parse(row.timestamp)
      if (Number.isFinite(at)) return { kind: 'finished', at }
    }
  }
  return { kind: 'waiting', summary }
}
