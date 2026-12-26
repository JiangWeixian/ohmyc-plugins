import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    maintenance: 'src/manage.ts',
    'usage-ledger': 'src/usage-ledger.mjs',
    ingest: 'src/ingest.ts',
    'claude/assistant': 'src/agents/claude/assistant.ts',
    'codex/assistant': 'src/agents/codex/assistant.ts',
  },
  format: ['esm'],
  splitting: false,
  clean: false,
  bundle: true,
  platform: 'node',
  // SQLite is a built-in only under its node:sqlite specifier.
  removeNodeProtocol: false,
  target: 'node22',
  outExtension: () => ({ js: '.mjs' }),
  external: ['node:sqlite'],
  noExternal: [/@[\w-]+\/[\w-]+/, 'cac'],
})
