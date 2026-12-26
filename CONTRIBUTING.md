# Contributing

## Prerequisites

- Node.js 22 or later. The hook runtime and CLI tests use `node:sqlite`.
- Bun 1.3.x. CI installs Bun 1.3.12.
- `jq` is optional for hook fast paths; tests cover the Node fallback.

## Setup

Install dependencies from the lockfile:

```bash
bun install --frozen-lockfile
```

Build the runtime outputs before testing packaging or local plugin installs:

```bash
cd plugins/timeline
bun run build
```

The build writes the Node hook entry `dist/ingest.mjs`, standalone
`dist/{claude,codex}/assistant.mjs` hooks, and the OpenCode server and TUI
entries `dist/index.js` and `dist/tui.js`.

## Local Agent Testing

Test local plugin installs from a checkout before changing manifests, hooks, or
package output.

### Claude Code

Run Claude Code from this repository and add the local marketplace:

```text
/plugin marketplace add .
/plugin install timeline@ohmyc
```

### Codex

Point Codex at this checkout as a local marketplace:

```bash
codex plugin marketplace add "$(pwd)"
```

Then open Codex and install **OhMyC Timeline** from the plugin browser:

```text
codex
/plugins
```

### OpenCode

Build the plugin and copy the OpenCode bundle into the project you want to test:

```bash
cd plugins/timeline
bun run build
mkdir -p .opencode/plugins
cp dist/index.js .opencode/plugins/timeline.js
```

OpenCode loads files from `.opencode/plugins/` at startup.

## Tests and Checks

Run the standard test suite with Vitest:

```bash
cd plugins/timeline
bun run test
```

Run the CI coverage command when changing runtime behavior:

```bash
bun run test:coverage
```

Do not use `bun test`. This project is configured for Vitest in Node, and direct Bun test execution can hit incompatible `node:sqlite` paths.

Before release or plugin packaging changes, inspect the package contents:

```bash
npm pack --dry-run --json
```

Validate the native Grok manifest from the same plugin directory:

```bash
grok plugin validate .
```

## Code Style

Use TypeScript ESM, two-space indentation, single quotes, and no semicolons.
Keep each host's implementation in `src/agents/<agent>/`, including its
`assistant.ts` when supported. Put code shared by multiple hosts in
`src/shared/`. Keep the Node CLI and dispatch in `src/ingest.ts`, the OpenCode
entry in `opencode.ts`, and host manifests and shell scripts in `hooks/`.

## Packaging Changes

The files in `dist/` run directly from Git and npm installs. If you change build output, plugin manifests, marketplaces, hooks, or package contents, update or add tests in `tests/config/plugin.test.ts`.

This repository uses Changesets. Add a `.changeset/*.md` file for meaningful user-facing package changes, including docs that affect installation or usage:

```bash
./node_modules/.bin/changeset status
```

## Commits and Pull Requests

Use the fast-commit style:

```text
<gitmoji_code> <type>(<scope>): <subject>
```

Examples:

```text
:wrench: build(plugin): include dist outputs
:memo: docs(readme): add agent setup guide
```

Keep the subject imperative and 50 characters or fewer. Include a body that explains why the change is needed.

Before opening a pull request:

1. Run `bun run test`.
2. Run `./node_modules/.bin/changeset status` when the package changes.
3. Update README or this guide when commands, install paths, or runtime behavior change.
4. Fill the project PR template with a summary and verified test results.

## Timeline storage and maintenance

The private Bun workspace `packages/timeline` owns the v5 schema, SQLite
migrations, parser, writer, usage ledger and history import. Both Bun and
Node bundle its source. Run `bun install --frozen-lockfile` and `bun run build`
at the repository root. Include updated plugin bundles in Git. From
`plugins/timeline`, use `npm pack --dry-run --json` to check package contents.

For registration, diagnostics, empty sync, replay and uninstall, run
`python3 scripts/verify-maintenance.py all` from the root with jq on PATH.
It creates a private temporary home and leaves evidence outside it. Only
the GitHub-hosted job runs `ci-transcript` and the core transcript fixtures.
The full plugin suite also creates synthetic transcripts. Skip it locally
when transcript writes are prohibited. Never set CI flags to bypass guards.
