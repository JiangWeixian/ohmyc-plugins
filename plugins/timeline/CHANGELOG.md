# @ohmyc/timeline-plugin

## 2.3.0

### Minor Changes

- e866c30: Show the final visible Antigravity Desktop reply in the OhMyC assistant
  after a successful turn. Managed Codex, OpenCode v2, and Antigravity
  Desktop plugins report their build and installation IDs when a turn starts.
- 759f587: Bundle history sync, diagnostics, legacy registration and usage-ledger tools
  with the plugin. Build the Node and Bun runtimes from the same private
  Timeline workspace, preserving streaming imports and cached token accounting.

## 2.2.3

### Patch Changes

- Report Antigravity side questions to the OhMyC desktop panel so their replies appear on the parent session without interrupting other work. Forward verified Codex and Claude Code prompt submissions so OhMyC can acknowledge the preceding result in that conversation.
- 2d9c45b: Send optional live reply previews to the OhMyC desktop assistant for
  Codex, interactive Claude Code, and OpenCode v2.

## 2.2.2

### Patch Changes

- 50224ba: Keep Codex background prompt suggestions out of the assistant panel so
  they no longer appear as unread interrupted sessions.

## 2.2.1

### Patch Changes

- 5d32f26: Show Antigravity Desktop conversation titles in Timeline. Each archived
  Desktop turn also refreshes titles generated or edited after earlier turns.
- 4f14d4e: Use the Claude Code session's custom or AI-generated title in assistant
  notifications and tmux updates, falling back to its instance name.

  Archive Claude Code session titles in Timeline and pick up late titles
  and renames on subsequent Stops without re-ingesting historical usage.

- 9985419: Show Codex thread names in Timeline. When Codex finishes a turn, Timeline also
  refreshes names generated or edited after earlier threads finished.
- ef18fcb: Fix Codex session titles in the desktop assistant. The packaged hook now
  reads the thread name or title from Codex before falling back to the prompt.
- 6d03630: Show Cursor and ZCode conversation titles in Timeline and sync later
  renames when the host finishes another turn.
- 49cc746: Refresh Grok and Kimi Code titles when the host names or renames a session
  after the last turn. Keep the saved title while metadata is unavailable.
- f8e2d13: Keep OpenCode v1 and v2 session titles in sync after renames without changing
  archived usage or timestamps, even when the message history is incomplete.
- 2ce0642: Read only the appended records when archiving long Codex and Claude Code
  sessions again. Fall back to a full scan if the saved position is unsafe.
- 12c409e: Reduce memory use when archiving Claude Code and Codex transcripts.
  Large sessions can now skip a second parse during the Stop hook.

## 2.2.0

### Minor Changes

- 0f42408: Connect Codex, Claude Code, OpenCode v2, and Antigravity Desktop to the
  OhMyC desktop assistant. The plugin reports host-supported turn, approval,
  and session activity through the local assistant socket and continues to
  archive Timeline history when the assistant is offline.

## 2.1.0

### Minor Changes

- 7f9fa71: Add a native Google Antigravity plugin that records sessions, turns, tools, and invoked Skills in OhMyC Timeline.

### Patch Changes

- f06bbbd: Include Antigravity input, output, and cached tokens in Timeline totals using the timestamps from its local transcript.
- 901fba3: Record Skill invocations from Codex command completions, Cursor attachments, Grok Skill slash commands, and OpenCode v2 Skill tool calls.

## 2.0.0

### Major Changes

- f2231f8: Support OpenCode 2.0.32 and newer with native event subscriptions, persistent
  session checkpoints, and skill collection. Preserve collected history across
  compaction and restarts without overwriting statistics from incomplete history.

  OpenCode 1.x now requires 1.18.29 or newer for the shared package entrypoint.

### Minor Changes

- c1ca27c: Add native Kimi Code CLI and ZCode integrations for Timeline session, tool, and skill collection, with durable replay and session-resume deduplication. Read Kimi main-agent token usage from native wire records and preserve unavailable token status for ZCode hooks.

  Isolate Kimi/ZCode pending data from older plugin releases and migrate earlier records with validated recovery, preserving unsupported schemas and original state backups.

### Patch Changes

- c2cb0d4: Add a repository-root Kimi plugin entry and document explicit branch installation so Kimi Code App can install Timeline from GitHub without scoped-release tag or plugin-subdirectory resolution errors.

## 1.1.0

### Minor Changes

- ed59c70: Add native Cursor and Grok Build session collection with durable replay and token completeness.

### Patch Changes

- 9574cbd: Call the Grok collector with a path next to its hook file, so Grok can run the script after a hooks reload instead of failing with command not found.
- ed59c70: Record a Grok model and title before usage is flushed, attach child sessions that omit session kind, and take Claude, Codex, and OpenCode token totals from the same transcript parse as the usage ledger.

## 1.0.7

### Patch Changes

- 9661788: Move the plugin into `plugins/timeline/` so Codex can install it.

  Both marketplace manifests declared the plugin at the repository root
  (`"path": "./"`). Codex accepts a marketplace declared that way but enumerates
  no plugins from it, so `codex plugin add timeline@ohmyc` failed with
  "plugin `timeline` was not found in marketplace `ohmyc`" and nothing reported a
  problem upstream. The plugin now lives in a subdirectory that both manifests
  point at, which Claude Code accepts as well.

  The published package is unaffected: npm packs relative to `package.json`, which
  moved with the plugin, so the tarball keeps the same internal layout. The one
  exception is `.agents`, which is no longer part of the package — the marketplace
  manifests and the repo's own skills stay at the repository root.

## 1.0.6

### Patch Changes

- 69e72bb: Add Codex plugin icon and logo assets so the Timeline plugin appears with OhMyC branding in plugin marketplaces.
- 0ec961a: Align CI workflows with ohmyc changesets pattern
- 7e8dce5: Include built runtime files in the repository so Git-backed Codex installs have the packaged hook entrypoints available. Document installation paths for Claude Code, Codex, and OpenCode users, and move contributor setup into a dedicated guide.
- dbf0528: Make OpenCode session checkpoints idempotent across duplicate events, resumed sessions, generated titles, and child tool calls.
- d9a6d4e: Switch opencode plugin from node:sqlite to native bun:sqlite driver
