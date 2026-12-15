import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TitleReader } from '../../shared/collectors/titles'
import { object, text } from '../../shared/payload'

function directories(root: string) {
  try {
    return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
  } catch {
    return []
  }
}

export const cursorTitles: TitleReader = sessions => {
  const root = join(homedir(), '.cursor', 'chats')
  const paths = new Map<string, string>()
  for (const bucket of directories(root)) {
    const path = join(root, bucket.name)
    for (const { name: id } of directories(path)) {
      if (!sessions.has(id)) continue
      paths.set(id, paths.has(id) ? '' : join(path, id, 'meta.json'))
    }
  }

  const titles = new Map<string, string>()
  for (const [id, file] of paths) {
    if (!file) continue
    try {
      if (!lstatSync(file).isFile()) continue
      const meta = object(JSON.parse(readFileSync(file, 'utf8')))
      const title = text(meta?.title)?.trim()
      if (title && !meta?.isSubagent && meta?.hasConversation !== false) titles.set(id, title)
    } catch { continue }
  }
  return titles
}
