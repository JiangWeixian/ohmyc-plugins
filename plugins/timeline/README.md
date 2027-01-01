# OhMyC Timeline Plugin

[![CI](https://img.shields.io/github/actions/workflow/status/JiangWeixian/ohmyc-plugins/ci.yml?branch=main&style=flat-square&label=ci)](https://github.com/JiangWeixian/ohmyc-plugins/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22-339933?style=flat-square&logo=nodedotjs)](package.json)
[![Bun](https://img.shields.io/badge/bun-1.3.12-000000?style=flat-square&logo=bun)](.github/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-green?style=flat-square)](package.json)

Collects local session data from **Claude Code**, **Codex**, **Cursor CLI**, **Grok Build**, **Kimi Code CLI**, **ZCode**, **OpenCode**, and **Antigravity** and ingests it into the OhMyC Timeline dashboard.

## Supported Agents

| Agent | Integration | Data Source |
|-------|-------------|-------------|
| Claude Code | Stop hook via `hooks/hooks.json` and `hooks/claude/ingest.sh` | Transcripts in `~/.claude/projects/` and user-defined titles in `~/.claude/sessions/<pid>.json` |
| Codex | Codex plugin manifest, default `hooks/hooks.json`, and `hooks/codex/ingest.sh` | JSONL sessions in `~/.codex/sessions/` and `~/.codex/archived_sessions/`, plus thread names in `~/.codex/state_<version>.sqlite` |
| Cursor CLI | Native Cursor plugin hooks | Hook events, the transcript when available, and titles in `~/.cursor/chats/<workspace>/<conversation_id>/meta.json` |
| Grok Build | Native Grok plugin hooks | Hook events and the matching session files under `$GROK_HOME/sessions/` |
| Kimi Code CLI | Native Kimi plugin hooks | Session index, metadata, and main-agent wire records under `$KIMI_CODE_HOME` |
| ZCode | Native ZCode plugin hooks | Turn and tool IDs, temporary transcripts when needed, and titles in `~/.zcode/cli/db/db.sqlite` |
| Antigravity | Native Antigravity plugin hooks | User turns from the transcript, completed tool callbacks, and Desktop titles in `~/.gemini/antigravity/conversation_summaries.db` |
| OpenCode | OpenCode plugin entry at `opencode.ts` | Real-time OpenCode lifecycle, message, and tool events |

Timeline reads local title metadata without modifying it. It matches the host
and exact session ID. A later archive from the same host can pick up delayed
titles and renames without changing historical usage. OpenCode refreshes
titles only when it receives events for that session.

Cursor CLI `2026.09.10-fd3934a` verified local custom-manifest hook loading,
and Grok Build `1.0.25` / `1.0.30` were tested with an additional native hook
registration. Plugin installation alone did not activate Grok hooks in these
builds. Grok installation support remains incomplete; see the
[verification report](../../docs/verification/cursor-grok-timeline.md). These
are tested versions, not claimed minimum versions.

## Requirements

- Node.js 22 or later for the Claude Code, Codex, Cursor, Grok, Kimi, ZCode, and Antigravity hook
  runtimes. If `node` is unavailable, native hooks fail open and cannot record
  the event.
- Bun 1.3.x when building from source or running the development test suite.
- `jq` is optional. Claude Code and Codex use Node when it is unavailable.
  For transcripts of 8 MiB or more, the shared Stop hook can skip the
  `jq` pass when it can verify the session and preserve the same output.
- One supported host: Claude Code, Codex, Cursor CLI, Grok Build, Kimi Code CLI, ZCode, OpenCode, or Antigravity.
- Cursor and ZCode record token status as unavailable; Grok records complete or partial
  usage only when its validated session usage file provides it. This integration
  preserves the existing OhMyC UI; numeric displays may show zero for unavailable
  usage. The stored token status distinguishes it from measured zero.

## Quick Start

Install the plugin in the agent you use, then run a session normally. The plugin writes Timeline data to:

```text
~/.config/ohmyc/timeline.db
```

Set `OHMYC_HOME` before starting the agent if you want the database somewhere else.

The desktop assistant can preview a successful reply from Codex, interactive
Claude Code, OpenCode v2, or Antigravity Desktop. Timeline sends up to 180
Unicode code points of final text over the local assistant socket when it can
match the reply to the current turn. It does not save previews or load past replies.

When OhMyC manages the plugin for Codex, OpenCode v2, or Antigravity Desktop,
Timeline includes the build ID and a hash identifying the installation in
the turn start event. OhMyC uses these IDs to confirm which copy ran.

## Installation

### Claude Code

Claude Code installs plugins from marketplaces. Add this repository's marketplace and install the `timeline` plugin:

```text
/plugin marketplace add JiangWeixian/ohmyc-plugins
/plugin install timeline@ohmyc
```

With the OhMyC desktop assistant enabled, the interactive Claude Code hooks
also report finished turns and tool permission prompts locally. Permission
decisions stay in Claude Code. Version 2.1.335 or later provides the native
`Interrupt` hook. To return to an exact session from the assistant, run Claude
Code in tmux with `set -g focus-events on`.

Official Claude Code plugin docs: <https://code.claude.com/docs/en/discover-plugins>

### Codex

Codex also discovers plugins through marketplaces. Add this repository as a marketplace:

```bash
codex plugin marketplace add JiangWeixian/ohmyc-plugins
```

Then open the plugin browser and install **OhMyC Timeline** from the `ohmyc` marketplace:

```text
codex
/plugins
```

Official Codex plugin docs: <https://developers.openai.com/codex/plugins>

### OpenCode

Requires OpenCode 2.0.32 or newer. Add to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@ohmyc/timeline-plugin"]
}
```

OpenCode 1.18.29 and newer 1.x releases can use the same package with the
`plugin` configuration key.

On OpenCode v2, the same configuration reports conversations open in the TUI
and sends live reply and approval events to the OhMyC desktop assistant.
For jump-back, run the TUI in tmux with `set -g focus-events on`. The server,
TUI and desktop app use the same `OHMYC_HOME`; assistant events use
`assistant-events.sock` in that directory.

V2 records checkpoints from session events and keeps collected history in
OpenCode's plugin storage across compaction and restarts. Child sessions are
merged into their root after the plugin observes their activity. It does not
backfill inactive historical children. Existing Timeline sessions without a V2
checkpoint, and sessions compacted before collection started, keep their existing
statistics. The plugin logs that their history is incomplete because V2's plugin
API exposes only the active context and cannot enumerate historical children.

### Cursor CLI

Cursor CLI `2026.09.10-fd3934a` can load the plugin directly from a checkout:

```bash
cursor-agent --plugin-dir "$(pwd)/plugins/timeline" --workspace /path/to/project
```

You can also add this repository to Cursor's marketplace index for discovery:

```bash
cursor-agent plugin marketplace add https://github.com/JiangWeixian/ohmyc-plugins.git
```

This Cursor CLI version exposes marketplace indexing but no CLI plugin install
command. Use `--plugin-dir` to run the plugin in verified local CLI sessions;
adding the marketplace alone does not install or execute it.

Cursor collection begins with events observed after installation. If Cursor
does not provide `transcript_path`, Timeline still records observable lifecycle
and tool activity, but it cannot reconstruct transcript-only details or exact
turn counts that lack stable native IDs. Cursor CLI does not expose a verified
transcript-disable control in this tested version.

### Grok Build

The following commands install and trust the plugin. On the tested Grok
Build 1.0.25 and 1.0.30 versions, this alone does not activate its hooks. A
one-time native hook registration worked in isolated tests, but its setup
workflow is not yet included; this integration is not ready for release.

```bash
grok plugin marketplace add JiangWeixian/ohmyc-plugins
grok plugin install timeline --trust
```

For local development, install the plugin directory directly:

```bash
grok plugin install "$(pwd)/plugins/timeline" --trust
```

Grok collection begins with events observed after installation. It enriches
them only from the exact matching local session directory. A stable
`summary.json` supplies the model and title even when `usage.json` is not
ready. Missing or partial usage stays queued for a later hook or manual replay.

### Kimi Code App and CLI

In Kimi Code App, open Settings → Plugins → Install custom plugin and paste:

```text
https://github.com/JiangWeixian/ohmyc-plugins/tree/main
```

The repository root includes a Kimi manifest that runs the Timeline hooks from
`plugins/timeline/`. The `/tree/main` URL selects the branch explicitly. Bare
repository URLs first select the latest GitHub release; Kimi Code App 1.0.4
truncates the scoped Changesets tag `@ohmyc/timeline-plugin@1.1.0` at `/`, causing
an HTTP 404. The app also treats everything after `/tree/` as a ref, so appending
`/plugins/timeline` does not select a plugin subdirectory.

From a built checkout, you can also run this inside Kimi CLI (replace the path
with your checkout):

```text
/plugins install /absolute/path/to/ohmyc-plugins/plugins/timeline
```

Approve the installation, then start a new session or run `/reload`. Kimi copies
local plugins into its managed directory; reinstall after rebuilding to update
that copy. Node.js 22 or later must be available to the hook process.

Local plugin installation was verified with Kimi Code CLI 2.0.2. Collection and
session resume were verified with 2.1.1 using a local test model endpoint and wire
protocol 1.5. These are tested versions, not claimed minimum versions.

The collector counts started user turns and completed tool attempts, and records
explicit Skill calls or successful `SKILL.md` reads. It sums `usage.record` entries
once, separating cached reads from other input. Missing or wholly invalid usage
stays unavailable; usable usage with malformed records, or sessions containing
subagents, is marked partial. This first
version reads main-agent usage only. Forked sessions exclude inherited activity
before their creation time. Historical sessions are enriched when a native hook
runs; this integration does not perform a bulk history import.

### ZCode (GLM)

From a built checkout, add the local marketplace and install the plugin:

```sh
zcode plugins marketplace add /absolute/path/to/ohmyc-plugins
zcode plugins install timeline@ohmyc
```

Enable hooks in `~/.zcode/cli/config.json` by setting `hooks.enabled` to `true`,
then start a new session. Reinstall or update the plugin after rebuilding the
checkout, because ZCode uses a managed copy. Node.js 22 or later must be available.

Installation, two consecutive turns, and session resume were verified with the
ZCode 0.16.9 CLI bundled in ZCode 3.14.4, using a local test model endpoint. These
are tested versions, not claimed minimum versions or a live GLM service test.

The collector records the host as `zcode` and preserves the native model value
(for example, a GLM model). It joins prompts with completed turns by native
`turnId`, deduplicates completed tool attempts by native tool-call ID, and records
explicit Skill calls or successful `SKILL.md` reads with matching returned paths.
Blocked prompts do not count as completed turns.

ZCode hooks provide no token usage; their temporary transcript contains only the
current prompt or response and disappears after the hook exits. The collector
normalizes the available facts before returning and stores them durably for
replay if the Timeline database is unavailable. Token status stays `unavailable`;
this adapter does not estimate usage or import historical sessions. Collection
begins after installation. The existing default Stop hook is reused once; the
ZCode-specific hook file registers only the other supported events.

Official [ZCode hooks documentation](https://zcode.z.ai/en/docs/hooks) and
[plugin documentation](https://zcode.z.ai/en/docs/plugin).

### Google Antigravity

With Node.js 22 or later on the host's PATH, install from a checkout of this
repository:

```bash
agy plugin install ./plugins/timeline
```

For manual installation in the App or IDE, copy the `plugins/timeline` folder
into `.agents/plugins/` in your workspace or `~/.gemini/config/plugins/` for
all workspaces. Start a new conversation after installing.

Timeline records Antigravity project, model, user turns, tool calls, and invoked
Skills. Skill collection uses explicit slash command metadata and successful
`SKILL.md` reads. Timeline also reads input, output, and cache read counts
from completed model and checkpoint steps in the transcript. Usage is assigned
to the time of each step.

On Antigravity Desktop 2.38 or later, Timeline sends live turn starts and
results to the OhMyC assistant through `$OHMYC_HOME/assistant-events.sock`.
The hook pairs each prompt with the final idle Stop in that conversation.
It tracks side questions separately. Only a successful Stop with visible
final text can include a preview. If another configured Stop hook can continue execution,
Timeline skips assistant notices for that conversation. Timeline keeps
archiving statistics when the assistant is offline. Antigravity's hooks do
not expose a paired approval request and resolution.

See the [Antigravity plugin docs](https://antigravity.google/docs/plugins) and
[hook docs](https://antigravity.google/docs/hooks).

## Configuration

| Option | Type | Default | Example | Description |
| --- | --- | --- | --- | --- |
| `OHMYC_HOME` | environment variable | `~/.config/ohmyc` | `/tmp/ohmyc` | Directory containing `timeline.db`. |
| `AGENT_HOME` | environment variable | `~/.claude` | `/tmp/.claude` | Claude transcript root used by `hooks/claude/ingest.sh`. |
| `CODEX_HOME` | environment variable | `~/.codex` | `/tmp/.codex` | Codex session root used by `hooks/codex/ingest.sh`. |
| `GROK_HOME` | environment variable | `~/.grok` | `/tmp/.grok` | Grok session root used for session enrichment. |
| `KIMI_CODE_HOME` | environment variable | `~/.kimi-code` | `/tmp/kimi-code` | Kimi session root used for session enrichment. |

## Timeline maintenance

Use Node 22.13+ in the installed plugin directory (`plugins/timeline` in
a checkout). These bundles run independently of the desktop repository.
They are new since 2.2.3. Keep the previous CLI until you have the bundles.

- `node dist/maintenance.mjs sync` imports existing Claude Code history and
  rescans growing files. Unchanged sessions retain their original write time.
  Marketplace installation alone does not perform this import.
- `node dist/maintenance.mjs doctor` checks the registration, plugin runtime,
  jq, SQLite integrity, session count and last sync. Opening the store can
  initialize or migrate it. A failed check, including missing jq, exits with code 1.
- `node dist/maintenance.mjs uninstall` removes only the old `ohmyc-timeline`
  registration, preserving the database and marketplace installations.
  Run it (or the old `ohmyc dashboard --uninstall`) before switching to
  `timeline@ohmyc`. Remove the old npm CLI after verifying the new setup.
- `node dist/maintenance.mjs install` is for legacy local installs only. It
  registers this directory and syncs only if no prior sync is recorded.
  Keep the directory in place. Manage marketplace installs through the host instead.

Use the same absolute `OHMYC_HOME` as the app. The default database is
`~/.config/ohmyc/timeline.db`. Registration and history use `AGENT_HOME`,
then `CLAUDE_CONFIG_DIR`, then `~/.claude`.

Run `node dist/usage-ledger.mjs status <timeline.db>` to inspect event
coverage. Use `backfill <timeline.db> [opencode.db]` to recover timestamped
usage for known sessions. This creates and verifies a SQLite backup with
Python 3 before migration. If a source is unavailable, the previous coverage
for that session is preserved. The `events` and `session` actions retain the
legacy mode preference. Current readers use event timestamps with a
session fallback regardless of that preference.

## Recover Pending Events

Hooks durably queue an event before attempting the Timeline database write. If
the final hook could not acquire the session lock or the database was busy,
replay queued events from the repository checkout:

```bash
node plugins/timeline/dist/ingest.mjs --replay-pending
```

The command uses `OHMYC_HOME` when set. Normal hooks run the bundled file
directly and do not install dependencies with `npx`.

Kimi and ZCode keep pending data in separate `collectors/kimi/` and
`collectors/zcode/` directories under `OHMYC_HOME`, so older releases that only
support Cursor/Grok cannot replay or quarantine those records. Cursor/Grok retain
their existing storage layout and all agents still write to the same database.

When processing a Kimi/ZCode session, hooks and manual replay migrate its earlier
flat-directory records under the existing session lock. Valid state is merged
without duplicating events, pending captures remain durable, and the original
state is retained in `collector-backups/`. A single valid Kimi/ZCode state file
mislabelled `.corrupt` by an older release is recovered during migration. Truly
invalid state or ambiguous backups stay preserved and require manual repair.
Unrecognized agents and schema versions are preserved instead of quarantined or
acknowledged. An older release cannot collect new activity for agents it does
not support; switching back to a supporting release resumes pending writes.

## Contributing

For local setup, agent testing from a checkout, build commands, tests, commit style, and pull request expectations, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Shared Output

All agents write to the same SQLite database:

```text
~/.config/ohmyc/timeline.db
```

The shared writer contract is `ParsedSessionData` from `@ohmyc/timeline`. Agent-specific collectors normalize their native event or transcript format into that contract before writing.
