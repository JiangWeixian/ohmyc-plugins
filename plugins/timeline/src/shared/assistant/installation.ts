import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'

export type Installation = { buildId: string; installationId: string }

export function managedInstallation(root: URL): Installation | undefined {
  try {
    const marker = new URL('.ohmyc-build.json', root)
    const file = lstatSync(marker, { throwIfNoEntry: false })
    if (!file?.isFile() || file.size > 1024) return
    const buildId: unknown = JSON.parse(readFileSync(marker, 'utf8'))?.buildId
    if (typeof buildId !== 'string' || !/^[A-Za-z0-9._:+-]{1,128}$/.test(buildId)) return
    const directory = realpathSync(root)
    const { dev, ino } = statSync(directory, { bigint: true })
    const installationId = createHash('sha256').update(`${directory}\n${dev}\n${ino}`).digest('hex')
    return { buildId, installationId }
  } catch {
    return undefined
  }
}
