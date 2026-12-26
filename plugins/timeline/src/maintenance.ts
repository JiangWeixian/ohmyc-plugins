// Compatibility for local installations previously managed by @ohmyc/cli.
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  backfillAll,
  closeDatabase,
  getStatus,
  openDatabase,
} from '@ohmyc/timeline'

import type { NodeSqliteDatabase } from '@ohmyc/timeline/node-sqlite'

interface PluginInstall {
  scope: string
  installPath: string
  version: string
  installedAt: string
  lastUpdated: string
  isLocal: boolean
}

export function getPluginSourceDir(): string {
  return fileURLToPath(new URL('../', import.meta.url))
}

/** Returns the Claude Code plugins directory (respects AGENT_HOME env var). */
export function getPluginsDir(): string {
  const base = process.env.AGENT_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME ?? '~', '.claude')
  return path.join(base, 'plugins')
}

/** Path to the `installed_plugins.json` registry file. */
export function getInstalledPluginsPath(): string {
  return path.join(getPluginsDir(), 'installed_plugins.json')
}

interface PluginRegistry {
  version?: number
  plugins: Record<string, PluginInstall[]>
}

export function readInstalledPlugins(): PluginRegistry {
  const file = getInstalledPluginsPath()
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 1, plugins: {} }
    }
    throw error
  }

  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!data?.plugins || typeof data.plugins !== 'object' || Array.isArray(data.plugins)) {
      throw new Error('Expected a plugins object')
    }
    return data
  } catch (error) {
    throw new Error(`Invalid plugin registry at ${file}. Repair it before retrying.`, { cause: error })
  }
}

export function writeInstalledPlugins(data: PluginRegistry): void {
  mkdirSync(getPluginsDir(), { recursive: true })
  const file = getInstalledPluginsPath()
  const target = lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(file) : file
  const mode = statSync(target, { throwIfNoEntry: false })?.mode ?? 0o600
  const dir = mkdtempSync(path.join(path.dirname(target), '.ohmyc-'))
  try {
    const staged = path.join(dir, 'registry.json')
    writeFileSync(staged, JSON.stringify(data, null, 2), { mode })
    renameSync(staged, target)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Checks whether `jq` is available on PATH (used for some plugin operations). */
export function hasJq(): boolean {
  try {
    execFileSync('jq', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Formats a Unix timestamp into a human-readable string, or "never" when undefined/invalid. */
function formatDate(ts: number | undefined): string {
  if (ts === undefined || Number.isNaN(ts)) {
    return 'never'
  }
  return new Date(ts).toLocaleString()
}

/** Registers the timeline plugin and runs an initial backfill if the database is empty. */
export async function runInstall(): Promise<void> {
  const pluginSourceDir = getPluginSourceDir()
  if (!existsSync(path.join(pluginSourceDir, 'dist/ingest.mjs'))) {
    throw new Error('Missing plugin runtime. Build the plugin before installing.')
  }

  if (!hasJq()) {
    console.warn('jq is not installed. Some plugin operations may be limited.')
  }

  // Read / create registry
  const registry = readInstalledPlugins()

  if (registry.plugins['timeline@ohmyc']?.length) {
    throw new Error('Timeline is already managed by the marketplace. Use sync to import history.')
  }
  const now = new Date().toISOString()
  const installRecord: PluginInstall = {
    version: JSON.parse(readFileSync(path.join(pluginSourceDir, 'package.json'), 'utf8')).version,
    installedAt: now,
    lastUpdated: now,
    installPath: pluginSourceDir,
    isLocal: true,
    scope: 'user',
  }

  registry.plugins['ohmyc-timeline'] = [installRecord]
  writeInstalledPlugins(registry)
  console.log('Plugin ohmyc-timeline registered.')

  // Open database and optionally backfill
  const db = openDatabase()
  try {
    const status = getStatus(db)
    if (status.lastSyncAt === undefined) {
      console.log('Database empty. Running initial backfill...')
      const result = backfillAll(db, {
        onProgress: (done, total) => {
          console.log(`Backfill: ${done}/${total}`)
        },
      })
      console.log(`Backfill complete: ${result.indexed} indexed, ${result.skipped} skipped, ${result.errors} errors`)
    } else {
      console.log(`Database already has ${status.sessionCount} sessions (last sync: ${formatDate(status.lastSyncAt)})`)
    }
  } finally {
    closeDatabase(db)
  }

  console.log(`Install complete. Plugin source: ${pluginSourceDir}`)
}

/** Removes the timeline plugin from the registry without deleting the database. */
export async function runUninstall(): Promise<void> {
  const registry = readInstalledPlugins()
  if (registry.plugins['ohmyc-timeline']) {
    delete registry.plugins['ohmyc-timeline']
    writeInstalledPlugins(registry)
  }
  console.log('Legacy registration absent. Database preserved.')
}

/** Scans all transcript files and imports new or extended sessions into the timeline database. */
export async function runSync(): Promise<void> {
  const db = openDatabase()
  try {
    console.log('Running sync...')
    const result = backfillAll(db, {
      onProgress: (done, total) => {
        console.log(`Sync: ${done}/${total}`)
      },
    })
    console.log(`Sync complete: ${result.indexed} indexed, ${result.skipped} skipped, ${result.errors} errors`)
  } finally {
    closeDatabase(db)
  }
}

/** Runs diagnostic checks on the plugin installation, jq availability, and database integrity. */
export async function runDoctor(): Promise<void> {
  const issues: string[] = []

  // 1. Check plugin installed
  const registry = readInstalledPlugins()
  const installs = ['ohmyc-timeline', 'timeline@ohmyc'].flatMap(id => registry.plugins[id] ?? [])
  const pluginInstalled = installs.some(entry => entry?.installPath
    && existsSync(path.join(entry.installPath, 'dist', 'ingest.mjs')))
  if (!pluginInstalled) {
    issues.push('Plugin ohmyc-timeline is not installed.')
  }

  // 2. Check jq available
  const jqAvailable = hasJq()
  if (!jqAvailable) {
    issues.push('jq is not available on PATH.')
  }

  // 3. Check DB exists and integrity
  let db: NodeSqliteDatabase | null = null
  try {
    db = openDatabase()
    const integrityResult = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
    const integrityOk = integrityResult.length > 0 && integrityResult[0].integrity_check === 'ok'
    if (!integrityOk) {
      issues.push(`Database integrity check failed: ${JSON.stringify(integrityResult)}`)
    }

    const status = getStatus(db)
    console.log(`Sessions: ${status.sessionCount}`)
    console.log(`Last sync: ${formatDate(status.lastSyncAt)}`)
  } catch (error) {
    issues.push(`Database error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    if (db) {
      closeDatabase(db)
    }
  }

  if (issues.length > 0) {
    const summary = issues.join('\n  - ')
    throw new Error(`Issues found:\n  - ${summary}`)
  }

  console.log('All checks passed.')
}
