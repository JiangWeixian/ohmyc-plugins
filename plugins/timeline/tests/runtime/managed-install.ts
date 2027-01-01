import { createHash } from 'node:crypto'
import { realpathSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export function markInstallation(root: string) {
  const buildId = '2.3.0+ohmyc.42'
  writeFileSync(path.join(root, '.ohmyc-build.json'), JSON.stringify({ buildId }))
  const { dev, ino } = statSync(root, { bigint: true })
  const installationId = createHash('sha256').update([realpathSync(root), dev, ino].join('\n')).digest('hex')
  return { buildId, installationId }
}
