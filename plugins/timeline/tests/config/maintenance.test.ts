import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import {
  getInstalledPluginsPath,
  getPluginSourceDir,
  readInstalledPlugins,
  runInstall,
  runUninstall,
  writeInstalledPlugins,
} from '../../src/maintenance'

vi.mock('@ohmyc/timeline', () => ({
  backfillAll: vi.fn(() => ({ indexed: 0, skipped: 0, errors: 0 })),
  closeDatabase: vi.fn(),
  getStatus: vi.fn(() => ({ lastSyncAt: 1, sessionCount: 7 })),
  openDatabase: vi.fn(() => ({ prepare: vi.fn() })),
}))

const originalAgentHome = process.env.AGENT_HOME

describe('dashboard plugin registry helpers', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'ohmyc-cli-dashboard-'))
    process.env.AGENT_HOME = path.join(tmpDir, '.claude')
  })

  afterEach(() => {
    if (originalAgentHome === undefined) {
      delete process.env.AGENT_HOME
    } else {
      process.env.AGENT_HOME = originalAgentHome
    }
    rmSync(tmpDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('reads an empty installed plugin registry when the file is absent', () => {
    expect(getInstalledPluginsPath()).toBe(path.join(tmpDir, '.claude', 'plugins', 'installed_plugins.json'))
    expect(readInstalledPlugins()).toEqual({ version: 1, plugins: {} })
  })

  it.each(['{"plugins":', '{}', '{"plugins":[]}', '{"plugins":null}'])('leaves unreadable registry %s untouched', async (raw) => {
    const file = getInstalledPluginsPath()
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, raw)
    await expect(runInstall()).rejects.toThrow('Invalid plugin registry')
    expect(readFileSync(file, 'utf8')).toBe(raw)
  })

  it('preserves other installations and metadata when the registry has a BOM', async () => {
    const file = getInstalledPluginsPath()
    mkdirSync(path.dirname(file), { recursive: true })
    const registry = { version: 2, plugins: { other: [{ scope: 'user' }] }, extra: true }
    writeFileSync(file, `\uFEFF${JSON.stringify(registry)}`)
    await runInstall()
    expect(readInstalledPlugins()).toMatchObject(registry)
    expect(readInstalledPlugins().plugins['ohmyc-timeline']).toHaveLength(1)
  })

  it('writes the installed plugin registry under AGENT_HOME', () => {
    writeInstalledPlugins({
      version: 1,
      plugins: {
        'ohmyc-timeline': [{
          version: '1.0.0',
          installedAt: '2026-06-15T00:00:00.000Z',
          lastUpdated: '2026-06-15T00:00:00.000Z',
          installPath: '/tmp/plugin',
          isLocal: true,
          scope: 'user',
        }],
      },
    })

    const raw = readFileSync(getInstalledPluginsPath(), 'utf8')
    expect(JSON.parse(raw).plugins['ohmyc-timeline'][0].installPath).toBe('/tmp/plugin')
  })

  it('avoids duplicate installs and leaves marketplace ownership intact', async () => {
    const marketplace = [{ scope: 'user', installPath: getPluginSourceDir() }]
    const file = getInstalledPluginsPath()
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 2, plugins: {
      'timeline@ohmyc': marketplace,
      'ohmyc-timeline': [{ installPath: '/old/cli' }],
    } }))
    await expect(runInstall()).rejects.toThrow('marketplace')
    await runUninstall()
    await runUninstall()
    expect(readInstalledPlugins()).toEqual({ version: 2, plugins: { 'timeline@ohmyc': marketplace } })
  })

  it('registers the resolved local plugin package path during install', async () => {
    mkdirSync(path.dirname(getInstalledPluginsPath()), { recursive: true })
    writeFileSync(getInstalledPluginsPath(), JSON.stringify({ version: 1, plugins: {} }), 'utf8')

    await runInstall()

    const registry = JSON.parse(readFileSync(getInstalledPluginsPath(), 'utf8'))
    const install = registry.plugins['ohmyc-timeline'][0]
    expect(install.installPath).toBe(getPluginSourceDir())
    expect(install.isLocal).toBe(true)
    expect(install.scope).toBe('user')
  })
})
