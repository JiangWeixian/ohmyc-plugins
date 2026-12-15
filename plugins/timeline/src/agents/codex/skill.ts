import { object } from '../../shared/payload'

export function codexJqGuard(turns?: number) {
  let turnCwd: string | undefined | null = turns === undefined ? undefined : null
  let firstPrompt = !turns
  return (value: unknown) => {
    const row = object(value)
    const payload = object(row?.payload)
    if (row?.type === 'turn_context' && typeof payload?.cwd === 'string') turnCwd = payload.cwd
    if (row?.type === 'session_meta') {
      return turnCwd !== undefined && typeof payload?.cwd === 'string' && payload.cwd !== turnCwd
    }
    if (row?.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user') return false
    const parts = Array.isArray(payload.content)
      ? payload.content.map(part => object(part)?.text).filter(text => typeof text === 'string')
      : undefined
    const content = parts ? parts.join('\n') : payload.content
    if (typeof content !== 'string' || !content) return false
    const trimmed = content.trim()
    if (/<skill\b/.test(content)) {
      return !trimmed.startsWith('<skill>') || !trimmed.endsWith('</skill>')
        || /<skill\b/.test(trimmed.slice(7)) || !/<name>[^<]+<\/name>/.test(trimmed)
        || /<name>\s|\s<\/name>/.test(trimmed)
    }
    if (parts && (!trimmed || (firstPrompt && (content !== trimmed || parts.includes(''))))) return true
    firstPrompt = false
    return false
  }
}

export function collectCodexReadSkills(value: unknown, skills: Set<string>) {
  const row = object(value)
  const payload = object(row?.payload)
  if (row?.type !== 'event_msg' || payload?.type !== 'item_completed') return
  const item = object(payload.item)
  if (item?.type !== 'CommandExecution' || item.status !== 'completed' || item.exit_code !== 0
    || !Array.isArray(item.parsed_cmd)) return
  for (const command of item.parsed_cmd) {
    const read = object(command)
    if (read?.type !== 'read' || typeof read.path !== 'string') continue
    const match = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/.exec(read.path)
    if (match) skills.add(match[1])
  }
}
