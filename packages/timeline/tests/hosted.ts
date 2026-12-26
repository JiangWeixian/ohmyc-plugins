import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe } from 'vitest'

const hosted = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
export const transcriptSuite = describe.skipIf(!hosted)

let folder: string | undefined
export function fixture(name: string) {
  if (!hosted) throw new Error('Transcript fixtures require a GitHub-hosted runner')
  folder ??= mkdtempSync(join(tmpdir(), 'timeline-fixtures-'))
  const rows: unknown[] = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', name + '.json'), 'utf8'))
  const file = join(folder, name + '.jsonl')
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  return file
}

afterAll(() => {
  if (folder) rmSync(folder, { recursive: true, force: true })
})
