import { object } from '../../shared/payload'

export function needsCodexJq(row: unknown) {
  const record = object(row)
  if (record?.type !== 'response_item') return false
  const payload = object(record.payload)
  if (payload?.type !== 'message' || payload.role !== 'user') return false
  let content = payload.content
  if (Array.isArray(content)) {
    const parts = content.map(part => object(part)?.text).filter(text => typeof text === 'string')
    const joined = parts.join('\n')
    if (joined !== joined.trim() || parts.includes('')) return true
    content = joined
  }
  if (typeof content !== 'string' || !content.includes('<skill')) return false
  const trimmed = content.trim()
  return !trimmed.startsWith('<skill>') || !trimmed.endsWith('</skill>') || trimmed.includes('<skill', 1)
    || /<name>\s|\s<\/name>/.test(trimmed)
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
