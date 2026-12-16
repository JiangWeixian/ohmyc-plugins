import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { object, text } from '../../shared/payload'

const registry = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions')

export function presence(pid: number) {
  try {
    process.kill(pid, 0)
    return object(JSON.parse(readFileSync(join(registry, `${pid}.json`), 'utf8')))
  } catch {
    return undefined
  }
}

// Archive hooks run through a shell, so their parent PID isn't Claude's.
export function userNames() {
  const names = new Map<string, string>()
  let files
  try {
    files = readdirSync(registry)
  } catch {
    return names
  }
  for (const file of files) {
    if (!/^[1-9]\d*\.json$/.test(file)) continue
    const pid = Number.parseInt(file, 10)
    const host = presence(pid)
    if (host?.kind !== 'interactive' || host.pid !== pid || host.nameSource !== 'user') continue
    const name = text(host.name)?.trim()
    if (name && typeof host.sessionId === 'string') names.set(host.sessionId, name)
  }
  return names
}
