import { readFileSync } from 'node:fs'
import type { ParsedSessionData } from '@ohmyc/timeline/schema'
import { object } from '../../shared/payload'

function needsCodexJq(row: unknown) {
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

export function addCodexReadSkills(data: ParsedSessionData, preserveJq = false) {
  let raw: string
  try { raw = readFileSync(data.transcriptPath, 'utf8') } catch { return !preserveJq }
  const skills = new Set<string>()
  for (const line of raw.split('\n')) {
    if (!line.includes('"item_completed"') && !(preserveJq && line.includes('"user"'))) continue
    let row: ReturnType<typeof object>
    try { row = object(JSON.parse(line)) } catch { continue }
    if (preserveJq && needsCodexJq(row)) return false
    const payload = object(row?.payload)
    if (row?.type !== 'event_msg' || payload?.type !== 'item_completed') continue
    const item = object(payload.item)
    if (item?.type !== 'CommandExecution' || item.status !== 'completed' || item.exit_code !== 0
      || !Array.isArray(item.parsed_cmd)) continue
    for (const command of item.parsed_cmd) {
      const read = object(command)
      if (read?.type !== 'read' || typeof read.path !== 'string') continue
      const match = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/.exec(read.path)
      if (match) skills.add(match[1])
    }
  }
  if (skills.size) data.skills = [...new Set([...(data.skills ?? []), ...skills])]
  return true
}
