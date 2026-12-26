import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  describe,
  expect,
  it,
} from 'vitest'

describe('Codex plugin manifest', () => {
  it('uses the validation-safe Codex manifest shape', () => {
    const manifestPath = path.resolve(import.meta.dirname, '../../.codex-plugin/plugin.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    const interfaceMeta = manifest.interface as Record<string, unknown>

    expect(manifest.name).toBe('timeline')
    expect(manifest.homepage).toBe('https://github.com/JiangWeixian/ohmyc-plugins')
    expect(manifest.repository).toBe('https://github.com/JiangWeixian/ohmyc-plugins')
    expect(manifest).not.toHaveProperty('hooks')
    expect(interfaceMeta.defaultPrompt).toEqual([
      'Show my recent Claude Code, OpenCode, and Codex session activity.',
    ])
  })
})

describe('npm package contents', () => {
  it('publishes agent plugin manifests with the runtime files', () => {
    const packageJson = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'),
    ) as { files: string[] }

    // `.agents` is deliberately absent: the marketplace manifests and the repo's
    // own skills live at the repo root, not inside the published plugin.
    expect(packageJson.files).toEqual(expect.arrayContaining([
      '.claude-plugin',
      '.codex-plugin',
      '.cursor-plugin',
      '.grok-plugin',
      '.kimi-plugin',
      '.zcode-plugin',
      'dist',
      'hooks',
    ]))
    expect(packageJson.files).not.toContain('.agents')
    for (const entry of ['maintenance.mjs', 'usage-ledger.mjs', 'ingest.mjs', 'index.js']) {
      const bundle = readFileSync(path.resolve(import.meta.dirname, '../../dist', entry), 'utf8')
      expect(bundle).not.toMatch(/(?:from |require\()['"]@ohmyc\/timeline/)
    }
  })
})

describe('Kimi plugin installation', () => {
  it('ships versioned native hooks that ingest from a plugin root with spaces', () => {
    const pluginRoot = path.resolve(import.meta.dirname, '../..')
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, '.kimi-plugin/plugin.json'), 'utf8'))
    const pkg = JSON.parse(readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'))
    expect(manifest.version).toBe(pkg.version)
    expect(manifest.name).toBe('timeline')
    expect(manifest.hooks.map((hook: { event: string }) => hook.event)).toEqual([
      'SessionStart', 'TurnStarted', 'PostToolUse', 'PostToolUseFailure',
      'Stop', 'StopFailure', 'Interrupt', 'SubagentStop', 'PostCompact', 'SessionEnd',
    ])
    const root = mkdtempSync(path.join(os.tmpdir(), 'kimi install '))
    const installRoot = path.join(root, 'plugin root')
    const env = { ...process.env, KIMI_PLUGIN_ROOT: installRoot, KIMI_CODE_HOME: path.join(root, 'kimi'), OHMYC_HOME: path.join(root, 'ohmyc') }
    try {
      for (const directory of ['hooks', 'dist']) cpSync(path.join(pluginRoot, directory), path.join(installRoot, directory), { recursive: true })
      for (const hook of manifest.hooks) {
        expect(hook.timeout).toBe(3)
        expect(execFileSync('sh', ['-c', hook.command], {
          cwd: installRoot, env,
          input: JSON.stringify({ client_type: 'kimi_code_cli', session_id: 'invalid' }),
          encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'],
        })).toBe('')
      }
      execFileSync('sh', ['-c', manifest.hooks.find((hook: { event: string }) => hook.event === 'TurnStarted').command], {
        cwd: installRoot, env,
        input: JSON.stringify({ client_type: 'kimi_code_cli', session_id: 'installed', hook_event_name: 'TurnStarted', turn_id: 0, origin_kind: 'user', prompt: 'installed hook' }),
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      const result = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e',
        'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); console.log(JSON.stringify(db.prepare("SELECT session_id, agent_name, turns FROM sessions").all())); db.close()',
        path.join(env.OHMYC_HOME, 'timeline.db'),
      ], { encoding: 'utf8' })
      expect(JSON.parse(result)).toEqual([{ session_id: 'kimi:installed', agent_name: 'kimi', turns: 1 }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('native Cursor and Grok plugin metadata', () => {
  const pluginRoot = path.resolve(import.meta.dirname, '../..')
  const repoRoot = path.resolve(pluginRoot, '../..')
  const packageVersion = (JSON.parse(
    readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'),
  ) as { version: string }).version

  it.each(['cursor', 'grok'])('ships native %s metadata and hook configuration', (host) => {
    const manifest = JSON.parse(readFileSync(
      path.join(pluginRoot, `.${host}-plugin/plugin.json`),
      'utf8',
    )) as { name: string; version: string; hooks: string }

    expect(manifest.name).toBe('timeline')
    expect(manifest.version).toBe(packageVersion)
    expect(manifest.hooks).toBe(`./hooks/${host}/hooks.json`)
    expect(existsSync(path.join(pluginRoot, `hooks/${host}/hooks.json`))).toBe(true)
  })

  it('uses the install root for every Cursor hook command', () => {
    const config = JSON.parse(readFileSync(
      path.join(pluginRoot, 'hooks/cursor/hooks.json'),
      'utf8',
    )) as { version: number; hooks: Record<string, Array<{ command: string; timeout: number }>> }

    expect(config.version).toBe(1)
    expect(Object.keys(config.hooks)).toEqual([
      'sessionStart',
      'beforeSubmitPrompt',
      'postToolUse',
      'postToolUseFailure',
      'afterAgentResponse',
      'stop',
      'sessionEnd',
    ])
    for (const registrations of Object.values(config.hooks)) {
      expect(registrations).toEqual([{
        command: '\"${CURSOR_PLUGIN_ROOT}/hooks/cursor/ingest.sh\"',
        timeout: 3,
      }])
    }
  })

  it('registers every Grok event understood by the collector', () => {
    const config = JSON.parse(readFileSync(
      path.join(pluginRoot, 'hooks/grok/hooks.json'),
      'utf8',
    )) as {
      hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }>>
    }

    expect(Object.keys(config.hooks)).toEqual([
      'SessionStart',
      'UserPromptSubmit',
      'PostToolUse',
      'PostToolUseFailure',
      'Stop',
      'StopFailure',
      'StopCancelled',
      'SubagentStart',
      'SubagentStop',
      'SessionEnd',
    ])
    for (const registrations of Object.values(config.hooks)) {
      expect(registrations).toEqual([{
        hooks: [{
          type: 'command',
          command: './ingest.sh',
          timeout: 3,
        }],
      }])
    }
  })

  it('publishes native marketplace entries from the plugin subdirectory', () => {
    const cursor = JSON.parse(readFileSync(
      path.join(repoRoot, '.cursor-plugin/marketplace.json'),
      'utf8',
    )) as { name: string; plugins: Array<{ name: string; source: string; version: string }> }
    const grok = JSON.parse(readFileSync(
      path.join(repoRoot, '.grok-plugin/marketplace.json'),
      'utf8',
    )) as {
      name: string
      plugins: Array<{ name: string; source: { type: string; path: string }; version: string }>
    }

    expect(cursor.name).toBe('ohmyc')
    expect(cursor.plugins[0]).toMatchObject({
      name: 'timeline',
      source: './plugins/timeline',
      version: packageVersion,
    })
    expect(grok.name).toBe('ohmyc')
    expect(grok.plugins[0]).toMatchObject({
      name: 'timeline',
      source: { type: 'local', path: './plugins/timeline' },
      version: packageVersion,
    })
  })
})

describe('Codex Git install contents', () => {
  it('keeps the node: prefix on SQLite in the bundled assistant hook', () => {
    const hook = readFileSync(new URL('../../dist/codex/assistant.mjs', import.meta.url), 'utf8')
    expect(hook).toMatch(/['"]node:sqlite['"]/)
  })

  it('keeps built runtime files available for Git-backed Codex installs', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..')
    const runtimeFiles = [
      'dist/ingest.mjs',
      'dist/index.js',
    ]

    for (const runtimeFile of runtimeFiles) {
      expect(existsSync(path.join(repoRoot, runtimeFile))).toBe(true)

      let isIgnored = false
      try {
        execFileSync('git', ['check-ignore', '-q', runtimeFile], {
          cwd: repoRoot,
          stdio: 'ignore',
        })
        isIgnored = true
      } catch {
        isIgnored = false
      }

      expect(isIgnored).toBe(false)
    }
  })
})

describe('manifest versions', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..')

  /** Drop semver build metadata: `1.0.6+codex.x` is the same release as `1.0.6`. */
  const core = (version: string) => version.split('+')[0]

  // changesets only bumps package.json. These three copies are hand-maintained,
  // and they silently fell a version behind — users installing through either
  // marketplace saw the stale number. `bun run sync:versions` fixes drift;
  // this fails the build if someone edits one by hand instead.
  it('keeps every agent manifest on the package version', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(repoRoot, 'plugins/timeline/package.json'), 'utf8'),
    ) as { version: string }

    const marketplace = JSON.parse(
      readFileSync(path.join(repoRoot, '.claude-plugin/marketplace.json'), 'utf8'),
    ) as { plugins: Array<{ name: string, version: string }> }
    const claudePlugin = JSON.parse(
      readFileSync(path.join(repoRoot, 'plugins/timeline/.claude-plugin/plugin.json'), 'utf8'),
    ) as { version: string }
    const codexPlugin = JSON.parse(
      readFileSync(path.join(repoRoot, 'plugins/timeline/.codex-plugin/plugin.json'), 'utf8'),
    ) as { version: string }

    const nativeVersions = [
      '.cursor-plugin/marketplace.json',
      '.grok-plugin/marketplace.json',
    ].map(file => {
      const doc = JSON.parse(readFileSync(path.join(repoRoot, file), 'utf8')) as {
        plugins: Array<{ name: string; version: string }>
      }
      return doc.plugins.find(plugin => plugin.name === 'timeline')!.version
    })
    nativeVersions.push(...[
      'plugins/timeline/.cursor-plugin/plugin.json',
      'plugins/timeline/.grok-plugin/plugin.json',
      '.kimi-plugin/plugin.json',
      'plugins/timeline/.kimi-plugin/plugin.json',
      'plugins/timeline/.zcode-plugin/plugin.json',
    ].map(file => {
      const doc = JSON.parse(readFileSync(path.join(repoRoot, file), 'utf8')) as { version: string }
      return doc.version
    }))

    const entry = marketplace.plugins.find(plugin => plugin.name === 'timeline')
    expect(core(entry!.version)).toBe(pkg.version)
    expect(core(claudePlugin.version)).toBe(pkg.version)
    expect(core(codexPlugin.version)).toBe(pkg.version)
    for (const version of nativeVersions) {
      expect(core(version)).toBe(pkg.version)
    }
  })
})

describe('Codex marketplace entry', () => {
  // Both marketplace manifests live at the repo root; the plugin is two levels
  // down in plugins/timeline.
  const repoRoot = path.resolve(import.meta.dirname, '../../../..')

  it('points the timeline plugin entry at the plugin subdirectory', () => {
    const marketplacePath = path.join(repoRoot, '.agents/plugins/marketplace.json')
    const marketplace = JSON.parse(readFileSync(marketplacePath, 'utf8')) as {
      name: string
      plugins: Array<{
        name: string
        source: { source: string; path: string }
        policy: { installation: string; authentication: string }
        category: string
      }>
    }

    const entry = marketplace.plugins.find(plugin => plugin.name === 'timeline')
    expect(marketplace.name).toBe('ohmyc')
    expect(entry).toEqual({
      name: 'timeline',
      source: {
        source: 'local',
        path: './plugins/timeline',
      },
      policy: {
        installation: 'AVAILABLE',
        authentication: 'ON_INSTALL',
      },
      category: 'Productivity',
    })
  })

  // Regression guard. `path: "./"` used to be the committed value: Codex accepts
  // the marketplace, then enumerates zero plugins from it, so
  // `codex plugin add timeline@ohmyc` fails with "not found in marketplace" and
  // nothing upstream reports a problem. Verified against codex by installing the
  // same tree from a subdirectory (works) and from the root (does not).
  it('never points either marketplace at the repository root', () => {
    const codex = JSON.parse(
      readFileSync(path.join(repoRoot, '.agents/plugins/marketplace.json'), 'utf8'),
    ) as { plugins: Array<{ name: string, source: { path: string } }> }
    const claude = JSON.parse(
      readFileSync(path.join(repoRoot, '.claude-plugin/marketplace.json'), 'utf8'),
    ) as { plugins: Array<{ name: string, source: string }> }

    const rootish = new Set(['./', '.', ''])
    for (const plugin of codex.plugins) {
      expect(rootish.has(plugin.source.path)).toBe(false)
    }
    for (const plugin of claude.plugins) {
      expect(rootish.has(plugin.source)).toBe(false)
    }
  })
})

describe('hook configuration compatibility', () => {
  it('routes the default plugin Stop hook through the shared dispatcher', () => {
    const hooksJson = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../../hooks/hooks.json'), 'utf8'),
    ) as { hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> } }

    const command = hooksJson.hooks.Stop[0].hooks[0].command
    expect(command).toContain('/hooks/shared/ingest-stop.sh')
    expect(command).toContain('PLUGIN_ROOT')
    expect(command).toContain('CLAUDE_PLUGIN_ROOT')
  })
})

describe('ingest CLI package boundaries', () => {
  it('uses @ohmyc/timeline public APIs and does not import the removed native sqlite driver', () => {
    const source = readFileSync(path.resolve(import.meta.dirname, '../../src/ingest.ts'), 'utf8')
    const removedNativeDriver = 'better' + '-sqlite3'

    expect(source).toContain('from \'@ohmyc/timeline\'')
    expect(source).toContain('from \'@ohmyc/timeline/ingest\'')
    expect(source).toContain('from \'@ohmyc/timeline/writer\'')
    expect(source).not.toContain('@ohmyc/timeline/migrate')
    expect(source).not.toContain('../../../packages/timeline/src')
    expect(source).not.toContain(removedNativeDriver)
    expect(source).not.toContain('node:' + '$' + '{\'sqlite\'}')
  })
})

describe('OpenCode bundle boundaries', () => {
  it('bundles the shared timeline runtime instead of relying on host resolution', () => {
    const packageJson = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'),
    ) as { scripts: { build: string } }

    expect(packageJson.scripts.build).toContain('--external @opencode-ai/plugin')
    expect(packageJson.scripts.build).toContain('--external @opencode/plugin')
    expect(packageJson.scripts.build).not.toContain('--external @ohmyc/timeline')
  })
})

describe('OpenCode lifecycle compatibility', () => {
  it('declares both supported host APIs without installing an unused host', () => {
    const packageJson = JSON.parse(
      readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8'),
    ) as { peerDependencies: Record<string, string>; peerDependenciesMeta: Record<string, { optional: boolean }>; devDependencies: Record<string, string> }

    expect(packageJson.peerDependencies['@opencode-ai/plugin']).toBe('^1.18.29')
    expect(packageJson.peerDependencies['@opencode/plugin']).toBe('^2.0.32')
    expect(packageJson.devDependencies['@opencode/plugin']).toBe('2.0.32')
    expect(packageJson.peerDependenciesMeta['@opencode/plugin'].optional).toBe(true)
    expect(packageJson.peerDependenciesMeta['@opencode-ai/plugin'].optional).toBe(true)
  })

  it('loads the standalone bundle with both v2 setup and v1 server entrypoints', () => {
    const bundle = path.resolve(import.meta.dirname, '../../dist/index.js')
    const output = execFileSync('bun', ['-e', `const p = (await import(${JSON.stringify(bundle)})).default; console.log(JSON.stringify({id: p.id, setup: typeof p.setup, server: typeof p.server}))`], { encoding: 'utf8' })
    expect(JSON.parse(output)).toEqual({ id: 'ohmyc.timeline', setup: 'function', server: 'function' })
  })
})


describe('ZCode plugin installation', () => {
  it('ships native process hooks and reuses the default Stop exactly once', () => {
    const root = path.resolve(import.meta.dirname, '../..')
    const manifest = JSON.parse(readFileSync(path.join(root, '.zcode-plugin/plugin.json'), 'utf8'))
    expect(manifest.version).toBe(JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version)
    expect(manifest.name).toBe('timeline')
    expect(manifest.hooks).toBe('./hooks/zcode/hooks.json')
    const hooks = JSON.parse(readFileSync(path.join(root, manifest.hooks), 'utf8')).hooks
    expect(Object.keys(hooks)).toEqual(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure'])
    const temp = mkdtempSync(path.join(os.tmpdir(), 'zcode install '))
    const install = path.join(temp, 'plugin root')
    try {
      for (const dir of ['hooks', 'dist']) cpSync(path.join(root, dir), path.join(install, dir), { recursive: true })
      const env = { ...process.env, ZCODE_SESSION_ID: 'installed', ZCODE_PLUGIN_ROOT: install, CLAUDE_PLUGIN_ROOT: install, OHMYC_HOME: path.join(temp, 'ohmyc') }
      for (const [event, facts] of [['SessionStart', { model: 'glm-test' }], ['UserPromptSubmit', { prompt: 'installed prompt', turnId: 't1' }], ['Stop', { turnId: 't1' }]] as const) {
        const payload = JSON.stringify({ sessionId: 'installed', session_id: 'installed', hookEventName: event, hook_event_name: event, timestamp: '2026-10-08T01:00:00Z', ...facts })
        if (event === 'Stop') {
          const command = JSON.parse(readFileSync(path.join(install, 'hooks/hooks.json'), 'utf8')).hooks.Stop[0].hooks[0].command
          execFileSync('sh', ['-c', command], { env, input: payload, stdio: ['pipe', 'pipe', 'ignore'] })
        } else {
          const processHook = hooks[event][0].hooks[0]
          expect(processHook.type).toBe('process')
          expect(processHook.timeoutMs).toBe(5000)
          const args = processHook.args.map((arg: string) => arg.replace('$' + '{ZCODE_PLUGIN_ROOT}', install))
          expect(execFileSync(processHook.command, args, { env, input: payload, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })).toBe('')
          expect(execFileSync(processHook.command, args, { env, input: 'invalid JSON', encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })).toBe('')
        }
      }
      const result = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e',
        'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); console.log(JSON.stringify(db.prepare("SELECT session_id, agent_name, turns, model, token_status FROM sessions").all())); db.close()', path.join(env.OHMYC_HOME, 'timeline.db')], { encoding: 'utf8' })
      expect(JSON.parse(result)).toEqual([{ session_id: 'zcode:installed', agent_name: 'zcode', turns: 1, model: 'glm-test', token_status: 'unavailable' }])
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
})

describe('Kimi App repository installation', () => {
  it('runs repository-root hooks from a copied Git archive layout', () => {
    const pluginRoot = path.resolve(import.meta.dirname, '../..')
    const repoRoot = path.resolve(pluginRoot, '../..')
    const manifest = JSON.parse(readFileSync(path.join(repoRoot, '.kimi-plugin/plugin.json'), 'utf8'))
    const nested = JSON.parse(readFileSync(path.join(pluginRoot, '.kimi-plugin/plugin.json'), 'utf8'))
    const pkg = JSON.parse(readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'))
    expect(manifest.name).toBe(nested.name)
    expect(manifest.version).toBe(pkg.version)
    expect(manifest.hooks.map((hook: { event: string }) => hook.event)).toEqual(nested.hooks.map((hook: { event: string }) => hook.event))
    const root = mkdtempSync(path.join(os.tmpdir(), 'kimi repository install '))
    const installRoot = path.join(root, 'managed root')
    const env = { ...process.env, OHMYC_HOME: path.join(root, 'ohmyc'), KIMI_CODE_HOME: path.join(root, 'kimi') }
    try {
      cpSync(path.join(repoRoot, '.kimi-plugin'), path.join(installRoot, '.kimi-plugin'), { recursive: true })
      for (const dir of ['dist', 'hooks']) cpSync(path.join(pluginRoot, dir), path.join(installRoot, 'plugins/timeline', dir), { recursive: true })
      for (const hook of manifest.hooks) expect(execFileSync('sh', ['-c', hook.command], { cwd: installRoot, env, input: 'invalid JSON', encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })).toBe('')
      const command = manifest.hooks.find((hook: { event: string }) => hook.event === 'TurnStarted').command
      execFileSync('sh', ['-c', command], { cwd: installRoot, env, input: JSON.stringify({ client_type: 'kimi_code_cli', session_id: 'app-install', hook_event_name: 'TurnStarted', turn_id: 0, origin_kind: 'user', prompt: 'repository installation' }) })
      const result = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e',
        'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); console.log(JSON.stringify(db.prepare("SELECT session_id,agent_name,turns FROM sessions").all())); db.close()', path.join(env.OHMYC_HOME, 'timeline.db')], { encoding: 'utf8' })
      expect(JSON.parse(result)).toEqual([{ session_id: 'kimi:app-install', agent_name: 'kimi', turns: 1 }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

it('packages the OpenCode v2 server and TUI as separate entrypoints', () => {
  const root = path.resolve(import.meta.dirname, '../..')
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  expect(pkg.main).toBe('dist/index.js')
  expect(pkg.exports).toEqual({ '.': './index.js', './tui': './tui.js' })
  expect(pkg.files).toEqual(expect.arrayContaining(['dist', 'index.js', 'tui.js']))
  for (const entry of ['index.js', 'tui.js', 'dist/index.js', 'dist/tui.js']) {
    expect(existsSync(path.join(root, entry))).toBe(true)
  }
})

it('runs the installed Claude and Codex assistant hooks without the source tree', () => {
  const plugin = path.resolve(import.meta.dirname, '../..')
  const root = mkdtempSync(path.join(os.tmpdir(), 'timeline hooks '))
  try {
    for (const folder of ['dist', 'hooks']) {
      cpSync(path.join(plugin, folder), path.join(root, folder), { recursive: true })
    }
    for (const agent of ['claude', 'codex']) {
      const file = agent === 'claude' ? 'hooks/claude/hooks.json' : 'hooks/hooks.json'
      const config = JSON.parse(readFileSync(path.join(root, file), 'utf8'))
      const command = config.hooks.SessionStart[0].hooks[0].command
      const entry = `dist/${agent}/assistant.mjs`
      expect(command).toContain(entry)
      expect(existsSync(path.join(root, entry))).toBe(true)
      const env = { PATH: process.env.PATH, HOME: root, OHMYC_HOME: root,
        [agent === 'claude' ? 'CLAUDE_PLUGIN_ROOT' : 'PLUGIN_ROOT']: root }
      const output = execFileSync('sh', ['-c', command], {
        cwd: root, env, input: '{}', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      })
      expect(output).toBe('')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('Antigravity plugin installation', () => {
  it('records native turns and invoked skills from installed hooks', () => {
    const pluginRoot = path.resolve(import.meta.dirname, '../..')
    const manifest = JSON.parse(readFileSync(path.join(pluginRoot, '.antigravity-plugin/plugin.json'), 'utf8'))
    const pkg = JSON.parse(readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'))
    expect(manifest.version).toBe(pkg.version)
    expect(pkg.files).toEqual(expect.arrayContaining(['.antigravity-plugin', 'hooks.json', 'dist']))
    const config = JSON.parse(readFileSync(path.join(pluginRoot, 'hooks.json'), 'utf8'))['ohmyc-timeline']
    const root = mkdtempSync(path.join(os.tmpdir(), 'antigravity install '))
    const installRoot = path.join(root, 'plugin root')
    const env = { ...process.env, OHMYC_HOME: path.join(root, 'ohmyc') }

    try {
      cpSync(path.join(pluginRoot, 'dist'), path.join(installRoot, 'dist'), { recursive: true })
      const transcriptPath = path.join(root, 'transcript.jsonl')
      const input = { conversationId: 'installed', workspacePaths: ['/tmp/project'], transcriptPath, modelName: 'gemini' }
      const hook = (command: string, payload: object) => {
        const stdout = execFileSync('sh', ['-c', command], {
          cwd: installRoot, env, input: JSON.stringify({ ...input, ...payload }), encoding: 'utf8',
        })
        expect(JSON.parse(stdout)).toEqual({})
      }
      const stop = config.Stop[0].command
      const tool = config.PostToolUse[0].hooks[0].command
      const writeTranscript = (...prompts: string[]) => writeFileSync(transcriptPath, prompts.map((content, step) =>
        JSON.stringify({
          type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content,
          step_index: step * 3, created_at: new Date(Date.UTC(2026, 10, 14, 12, step)).toISOString(),
        })).join('\n') + '\n')
      const stopPayload = { hookEventName: 'Stop', terminationReason: 'model_stop', fullyIdle: true }
      writeTranscript('First prompt')
      hook(stop, { ...stopPayload, terminationReason: 'ERROR' })
      expect(existsSync(path.join(env.OHMYC_HOME, 'timeline.db'))).toBe(false)
      hook(stop, stopPayload)
      const manualSkill = [
        '<USER_REQUEST>', '/attached', '</USER_REQUEST>', '<ADDITIONAL_METADATA>',
        '/attached is a [Slash Command]:',
        '<SKILL>The user has explicitly invoked the (attached) skill. Follow its instructions.</SKILL>',
        '</ADDITIONAL_METADATA>',
      ].join('\n')
      writeTranscript('First prompt', manualSkill, '<USER_REQUEST>\n/mentioned\n</USER_REQUEST>')
      const toolPayload = {
        hookEventName: 'PostToolUse', stepIdx: 4,
        toolCall: { name: 'view_file', args: { AbsolutePath: '/tmp/project/skills/demo/SKILL.md', IsSkillFile: true } },
      }
      hook(tool, toolPayload)
      hook(tool, toolPayload)
      hook(tool, {
        ...toolPayload, stepIdx: 5,
        toolCall: { name: 'read_file', args: { Path: '/tmp/project/skills/loaded/SKILL.md' } },
      })
      hook(tool, {
        ...toolPayload, stepIdx: 7, error: 'No such file',
        toolCall: { name: 'read_file', args: { Path: '/tmp/project/skills/missing/SKILL.md' } },
      })
      hook(stop, stopPayload)
      hook(stop, stopPayload)

      const result = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e',
        'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); console.log(JSON.stringify([db.prepare("SELECT session_id, agent_name, project, model, turns, summary, token_status FROM sessions").all(), db.prepare("SELECT tool_name, call_count FROM session_tools ORDER BY tool_name").all(), db.prepare("SELECT skill_name FROM session_skills ORDER BY skill_name").all()])); db.close()',
        path.join(env.OHMYC_HOME, 'timeline.db'),
      ], { encoding: 'utf8' })
      expect(JSON.parse(result)).toEqual([
        [{ session_id: 'antigravity:installed', agent_name: 'antigravity', project: '/tmp/project', model: 'gemini', turns: 3, summary: 'First prompt', token_status: 'unavailable' }],
        [{ tool_name: 'read_file', call_count: 2 }, { tool_name: 'view_file', call_count: 1 }],
        [{ skill_name: 'attached' }, { skill_name: 'demo' }, { skill_name: 'loaded' }],
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
