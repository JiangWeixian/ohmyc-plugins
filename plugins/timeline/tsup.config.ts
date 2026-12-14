import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    ingest: 'src/ingest.ts',
    'claude/assistant': 'src/agents/claude/assistant.ts',
    'codex/assistant': 'src/agents/codex/assistant.ts',
  },
  format: ['esm'],
  splitting: false,
  clean: false,
  bundle: true,
  platform: 'node',
  target: 'node22',
  outExtension: () => ({ js: '.mjs' }),
  external: ['node:sqlite'],
  noExternal: [/@[\w-]+\/[\w-]+/, 'cac'],
})
