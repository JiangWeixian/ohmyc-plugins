#!/usr/bin/env node
// Timeline plugin ingest entry - Claude Code Stop-hook hot path.
// Replaces `ohmyc dashboard --ingest` and `--ingest-raw`.

import { closeDatabase, openDatabase, type SqliteDatabase } from '@ohmyc/timeline'
import { parseTranscript } from '@ohmyc/timeline/ingest'
import { createWriter } from '@ohmyc/timeline/writer'
import { cac } from 'cac'
import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { ParsedSessionData } from '@ohmyc/timeline/schema'
import { applyClaudeTitles, carryClaudeUsage } from './agents/claude/archive'
import { codexJqGuard, collectCodexReadSkills } from './agents/codex/skill'
import { applyCodexNames } from './agents/codex/threads'
import { parseCursorHook } from './agents/cursor/hooks'
import { cursorTitles } from './agents/cursor/titles'
import { hydrateCursor } from './agents/cursor/transcript'
import { parseGrokHook } from './agents/grok/hooks'
import { grokTitles, hydrateGrok } from './agents/grok/session'
import { parseZcodeHook } from './agents/zcode/hooks'
import { zcodeTitles } from './agents/zcode/titles'
import { parseKimiHook } from './agents/kimi/hooks'
import { hydrateKimi, kimiTitles } from './agents/kimi/session'
import { runAntigravityHook } from './agents/antigravity/hooks'
import { antigravityTitles, desktopStop } from './agents/antigravity/titles'
import { object, text } from './shared/payload'
import { discardCursor, LARGE_TRANSCRIPT, staleTranscript, transcriptCursor } from './shared/transcript'
import { detectHost, sessionKey } from './shared/collectors/identity'
import { ingestEvents, replayPending } from './shared/collectors/ingest-event'
import { applyCollectorTitles, type TitleReader } from './shared/collectors/titles'
import type { CollectorEvent, Host } from './shared/collectors/types'

const transcriptUsageAgents = new Set(['claude', 'claude-cli', 'codex'])
const cli = cac('ohmyc-timeline-ingest')

cli
  .command('', 'Ingest a single session into the timeline DB')
  .option('--session-id <id>', 'Session UUID (disk-path mode)')
  .option('--transcript-path <path>', 'Path to JSONL transcript (disk-path mode)')
  .option('--agent-name <name>', 'Agent name for disk-path mode', { default: 'claude' })
  .option('--raw', 'Read pre-parsed ParsedSessionData JSON from stdin')
  .option('--hook <host>', 'Read native cursor, grok, kimi, zcode, antigravity, or auto hook JSON from stdin')
  .option('--replay-pending', 'Replay durable collector events')
  .option('--detect-host', 'Print cursor, grok, kimi, zcode, or legacy for hook JSON on stdin')
  .option('--stop', 'Archive a large Stop transcript or print the fallback hook route')
  .action(async (options: {
    sessionId?: string
    transcriptPath?: string
    agentName?: string
    raw?: boolean
    hook?: string
    replayPending?: boolean
    detectHost?: boolean
    stop?: boolean
  }) => {
    if (options.detectHost || options.stop) {
      const mode = options.detectHost ? '--detect-host' : '--stop'
      if ((options.detectHost && options.stop) || options.raw || options.hook || options.replayPending || options.sessionId || options.transcriptPath) {
        fail(`${mode} cannot be combined with a write mode`)
      }
      const input = await readJsonStdin(mode)
      const host = detectHost(input, process.env)
      const archived = !host && options.stop && await archiveLargeStop(input)
      process.stdout.write(`${archived ? 'archived' : host ?? 'legacy'}\n`)
      return
    }
    const diskMode = options.sessionId !== undefined || options.transcriptPath !== undefined
    const writeModes = [options.raw, options.hook !== undefined, options.replayPending, diskMode]
      .filter(Boolean).length
    if (writeModes > 1) {
      fail('--hook, --raw, --replay-pending, and disk mode are mutually exclusive')
    }
    if (options.raw) {
      await runRawMode()
      return
    }
    if (options.hook !== undefined) {
      await runHookMode(options.hook)
      return
    }
    if (options.replayPending) {
      await runReplayMode()
      return
    }
    if (!options.sessionId || !options.transcriptPath) {
      console.error('error: --session-id and --transcript-path are required when --raw is not set')
      process.exit(1)
    }
    await runDiskMode(options.sessionId, options.transcriptPath, options.agentName ?? 'claude')
  })

cli.help()
cli.parse()

async function archiveLargeStop(input: unknown) {
  const hook = object(input)
  if (hook?.hook_event_name !== 'Stop' || hook.conversation_id || hook.sessionId || hook.client_type) return false
  const id = text(hook.session_id)
  const file = text(hook.transcript_path)
  if (!id || !file || !path.isAbsolute(file)) return false
  const { PLUGIN_ROOT, CLAUDE_PLUGIN_ROOT, CLAUDE_SESSION_ID, AGENT_HOME } = process.env
  if (Boolean(PLUGIN_ROOT) === Boolean(CLAUDE_PLUGIN_ROOT)) return false
  if (PLUGIN_ROOT) {
    const name = path.basename(file)
    if (!name.startsWith('rollout-') || !name.endsWith(`-${id}.jsonl`)) return false
  } else {
    if (CLAUDE_SESSION_ID && CLAUDE_SESSION_ID !== id) return false
    const projects = path.join(AGENT_HOME || path.join(os.homedir(), '.claude'), 'projects')
    if (path.dirname(path.dirname(file)) !== projects || path.basename(file) !== id + '.jsonl') return false
  }
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size < LARGE_TRANSCRIPT) return false
  if (spawnSync('jq', ['-n', 'empty'], { stdio: 'ignore' }).status !== 0) return false
  return runDiskMode(id, file, PLUGIN_ROOT ? 'codex' : 'claude', true)
}

function readSession(sessionId: string, transcriptPath: string, agentName: string,
  options: { raw?: ParsedSessionData; preserveJq?: boolean; resume?: ParsedSessionData } = {}) {
  const skills = new Set<string>()
  const needsCodexJq = options.preserveJq && codexJqGuard(options.resume?.turns)
  let requiresJq = false
  let hasTurnUsage = false
  const parsed = parseTranscript(sessionId, transcriptPath, {
    agentName,
    resume: options.resume,
    onCodexRecord(row) {
      if (object(row)?.type === 'turn.completed') hasTurnUsage = true
      if (needsCodexJq) requiresJq ||= needsCodexJq(row)
      collectCodexReadSkills(row, skills)
    },
  })
  const target = options.raw ?? parsed
  if (skills.size) target.skills = [...new Set([...(target.skills ?? []), ...skills])]
  return { parsed, requiresJq, hasTurnUsage }
}

async function runDiskMode(sessionId: string, transcriptPath: string, agentName: string, preserveJq = false, retry = true): Promise<boolean> {
  const db = openDatabase()
  try {
    let cursor = transcriptUsageAgents.has(agentName)
      ? transcriptCursor(db, sessionId, transcriptPath, agentName, preserveJq) : undefined
    let session = readSession(sessionId, transcriptPath, agentName, { preserveJq, resume: cursor?.resume })
    // A cursor holds totals, but cannot distinguish SDK turns from cumulative
    // native counts. Mixed streams need the full prefix to select one source.
    if (cursor && session.hasTurnUsage) {
      if (cursor.resume) session = readSession(sessionId, transcriptPath, agentName, { preserveJq })
      cursor = undefined
    }
    let { parsed, requiresJq } = session
    if (requiresJq) return false
    if (preserveJq && parsed.summarySource === 'first_message' && parsed.summary.length === 140
      && /[\uD800-\uDBFF]/.test(parsed.summary)) return false
    if (preserveJq && agentName === 'claude') {
      if (parsed.usageDetails?.status === 'partial') return false
      parsed.startedAt = Math.floor(parsed.startedAt / 1000) * 1000
      parsed.endedAt = Math.floor(parsed.endedAt / 1000) * 1000
      parsed.durationMs = parsed.endedAt - parsed.startedAt
      if (!parsed.turns) parsed.summarySource = 'auto'
    }
    if (cursor?.resume && agentName !== 'codex' && parsed.usageDetails?.status !== 'complete') {
      cursor = undefined
      parsed = readSession(sessionId, transcriptPath, agentName).parsed
    }
    await archiveSession(db, parsed, cursor)
    return true
  } catch (error) {
    if (!retry || error !== staleTranscript) throw error
  } finally {
    closeDatabase(db)
  }
  return runDiskMode(sessionId, transcriptPath, agentName, preserveJq, false)
}

function applyTranscriptUsage(data: ParsedSessionData): void {
  const agentName = data.agentName ?? ''
  if (!transcriptUsageAgents.has(agentName)) return
  try {
    const { parsed } = readSession(data.sessionId, data.transcriptPath, agentName, { raw: data })
    data.tokensInput = parsed.tokensInput
    data.tokensOutput = parsed.tokensOutput
    data.tokensCached = parsed.tokensCached
    data.usageDetails = parsed.usageDetails
  } catch {
    data.usageDetails = { events: [], status: 'unavailable' }
  }
}

async function runRawMode(): Promise<void> {
  const data = await readJsonStdin('--raw') as ParsedSessionData
  applyTranscriptUsage(data)
  const db = openDatabase()
  try {
    await archiveSession(db, data)
  } finally {
    closeDatabase(db)
  }
}

async function archiveSession(db: SqliteDatabase, data: ParsedSessionData, cursor?: ReturnType<typeof transcriptCursor>) {
  if (data.agentName === 'codex') await applyCodexNames(db, data)
  let carried = cursor?.resume
  if (data.agentName === 'claude' || data.agentName === 'claude-cli') {
    if (carried) carried = carryClaudeUsage(db, data, carried)
    applyClaudeTitles(db, data)
  }
  createWriter(db).writeSession(data, cursor?.writeOptions(data, carried) ?? {
    beforeWrite() {
      if (transcriptUsageAgents.has(data.agentName ?? '')) discardCursor(db, data.sessionId)
    },
  })
}

function fail(message: string): never {
  console.error(`error: ${message}`)
  process.exit(1)
}

async function readJsonStdin(mode: string): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) fail(`${mode} expects JSON on stdin`)
  try {
    return JSON.parse(raw)
  } catch (parseError) {
    fail(`invalid JSON on stdin: ${parseError instanceof Error ? parseError.message : String(parseError)}`)
  }
}

function collectorHome(): string {
  return process.env.OHMYC_HOME ?? path.join(os.homedir(), '.config', 'ohmyc')
}

function hydrate(events: readonly CollectorEvent[]): Promise<readonly CollectorEvent[]> {
  const agent = events[0]?.agent
  if (agent === 'cursor') return hydrateCursor(events)
  if (agent === 'grok') return hydrateGrok(events)
  if (agent === 'kimi') return hydrateKimi(events)
  return Promise.resolve([])
}

const hookParsers = {
  cursor: parseCursorHook,
  grok: parseGrokHook,
  kimi: parseKimiHook,
  zcode: parseZcodeHook,
}

const titleReaders: Record<string, TitleReader> = {
  cursor: cursorTitles,
  zcode: zcodeTitles,
  grok: grokTitles,
  kimi: kimiTitles,
  antigravity: antigravityTitles,
}

async function withCollectorWriter(
  action: (write: ReturnType<typeof createWriter>['writeSession']) => Promise<void>,
  source?: CollectorEvent,
  refresh = false,
  hookTitle?: string,
): Promise<void> {
  let db: ReturnType<typeof openDatabase> | undefined
  let writer: ReturnType<typeof createWriter> | undefined
  try {
    await action(data => {
      db ??= openDatabase({ busyTimeoutMs: 100 })
      writer ??= createWriter(db)
      if (data.agentName) {
        const current = source && sessionKey(source.agent, source.nativeSessionId) === data.sessionId
        const sync = Boolean(current && refresh)
        const fallback = current ? hookTitle : undefined
        const read = sync || !source || fallback ? titleReaders[data.agentName] : undefined
        applyCollectorTitles(db, data, read, sync, fallback)
      }
      // The collector reduces events under a session lock. File size does not order its snapshots.
      return writer.writeSession(data, { mode: 'snapshot' })
    })
  } finally {
    if (db) closeDatabase(db)
  }
}

async function runHookMode(requestedHost: string): Promise<void> {
  if (!['cursor', 'grok', 'kimi', 'zcode', 'antigravity', 'auto'].includes(requestedHost)) {
    fail('--hook must be cursor, grok, kimi, zcode, antigravity, or auto')
  }
  const input = await readJsonStdin('--hook')
  const host = requestedHost === 'auto'
    ? detectHost(input, process.env)
    : requestedHost as Host
  if (!host) fail('unable to detect native hook host')
  const home = collectorHome()
  const archive = (events: CollectorEvent[]) => {
    const refresh = host === 'antigravity' ? desktopStop(input, events)
      : host === 'zcode' ? object(input)?.hookEventName === 'Stop'
      : events.some(event => event.needsHydration && !event.unresolvedParent)
    return withCollectorWriter(async write => {
      await ingestEvents(events, { home, hydrate, write })
    }, events[0], refresh, host === 'kimi' ? text(object(input)?.session_title) : undefined)
  }
  if (host === 'antigravity') return runAntigravityHook(input, home, archive)
  const events = await hookParsers[host](input, Date.now())
  if (!events.length) fail(`invalid ${host} hook payload`)
  await archive(events)
}

async function runReplayMode(): Promise<void> {
  await withCollectorWriter(async write => {
    await replayPending({ home: collectorHome(), hydrate, write })
  })
}
