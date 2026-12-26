// ============================================================
// @ohmyc/timeline — Transcript Ingest
// Parses Claude Code JSONL transcript files and upserts
// session data (turns, tokens, tools, skills) into SQLite.
// ============================================================
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { collectClaudeUsage } from './claude-usage.js'
import { readRows } from './usage-events.js'
import { createWriter } from './writer.js'

import type { IngestResult, ParsedSessionData } from './schema.js'
import type { SqliteDatabase } from './writer.js'

export type { ParsedSessionData, IngestResult } from './schema.js'

/** Options accepted by transcript parsing and ingest entry points. */
export interface TranscriptParseOptions {
  /** Agent that produced the transcript. Defaults to `claude` for historical Claude JSONL ingestion. */
  agentName?: string | null
  onCodexRecord?: (row: unknown) => void
}

interface ParseOptions extends TranscriptParseOptions {
  /** Validated plugin cursor. Only the new ledger events are returned. */
  resume?: ParsedSessionData
}

// Bound reads to the original size so concurrent appends are counted on
// the next pass. Decode only whole lines, including across UTF-8 boundaries.
function* transcriptLines(file: string, size: number, offset = 0) {
  const fd = openSync(file, 'r')
  try {
    let buffer = Buffer.allocUnsafe(256 * 1024)
    let pending = 0
    while (offset < size) {
      const count = readSync(fd, buffer, pending, Math.min(size - offset, buffer.length - pending), offset)
      if (!count) throw new Error('Transcript truncated during read')
      offset += count
      const chunk = buffer.subarray(0, pending + count)
      let start = 0
      for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
        yield chunk.toString('utf8', start, end)
      }
      pending = chunk.length - start
      if (pending === buffer.length) buffer = Buffer.allocUnsafe(pending * 2)
      chunk.copy(buffer, 0, start)
    }
    if (pending) yield buffer.toString('utf8', 0, pending)
  } finally {
    closeSync(fd)
  }
}

// ---------------------------------------------------------------------------
// Parser — pure function, does not touch the database
// ---------------------------------------------------------------------------

/**
 * Pure-function parser: reads a Claude Code JSONL transcript and returns
 * structured session data without touching the database.
 * This is separated from the writer so it can be called independently
 * (e.g. from a shell pipeline via jq).
 *
 * @param sessionId - Unique session identifier (UUID).
 * @param transcriptPath - Absolute path to the JSONL transcript file.
 * @returns Structured session data ready to be written to the database.
 */
export function parseTranscript(
  sessionId: string,
  transcriptPath: string,
  options: ParseOptions = {},
): ParsedSessionData {
  const agentName = options.agentName ?? 'claude'
  if (agentName === 'codex') {
    return parseCodexTranscript(sessionId, transcriptPath, options)
  }

  const { resume } = options
  const fileSize = statSync(transcriptPath).size
  let firstTimestamp = resume?.startedAt ?? null
  let lastTimestamp = resume?.endedAt ?? null
  let turns = resume?.turns ?? 0
  let firstUserMessage = resume?.turns ? resume.summary : null
  const usageRecords: unknown[] = []
  const toolCounts = new Map(resume?.tools.map(tool => [tool.toolName, tool.callCount]))
  const skills = new Set(resume?.skills)
  let summary = resume?.summarySource === 'auto' && (turns || resume.summary !== '(untitled session)') ? resume.summary : null
  let summarySource: 'auto' | 'first_message' = summary === null ? 'first_message' : 'auto'
  let model = resume?.model ?? null

  const lines = transcriptLines(transcriptPath, fileSize, resume?.fileSize)
  const usageDetails = readRows(lines, agentName, resume, (parsed) => {
    const timestamp = parsed.timestamp
    if (typeof timestamp === 'string') {
      const ts = new Date(timestamp).getTime()
      if (!Number.isNaN(ts)) {
        if (firstTimestamp === null || ts < firstTimestamp) {
          firstTimestamp = ts
        }
        if (lastTimestamp === null || ts > lastTimestamp) {
          lastTimestamp = ts
        }
      }
    }

    const type = parsed.type
    if (type === 'user') {
      const message = parsed.message as Record<string, unknown> | undefined
      if (message?.role === 'user') {
        const content = message.content
        // Only count natural language input as a turn, exclude tool_result arrays
        if (typeof content === 'string') {
          turns++
          if (firstUserMessage === null) {
            firstUserMessage = content
          }
        }
      }
    }

    if (type === 'assistant') {
      const message = parsed.message as Record<string, unknown> | undefined
      if (message?.role === 'assistant') {
        if (typeof message.model === 'string') {
          model = message.model
        }
        if (message.usage) usageRecords.push({ type, message: { role: message.role, id: message.id, usage: message.usage } })

        const content = message.content as Array<Record<string, unknown>> | undefined
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_use' && typeof block.name === 'string') {
              const toolName = block.name
              toolCounts.set(toolName, (toolCounts.get(toolName) || 0) + 1)

              if (toolName === 'Skill') {
                const input = block.input as Record<string, unknown> | undefined
                if (typeof input?.skill === 'string') {
                  skills.add(input.skill)
                }
              }
            }
          }
        }
      }
    }

    if (type === 'system') {
      const subtype = parsed.subtype
      if (subtype === 'away_summary' && typeof parsed.content === 'string') {
        summary = parsed.content
        summarySource = 'auto'
      }
    }
  })

  if (summary === null && firstUserMessage !== null) {
    summary = truncateSummary(firstUserMessage)
  }

  if (summary === null) {
    summary = '(untitled session)'
  }

  const project = extractProjectFromPath(transcriptPath)
  const startedAt = firstTimestamp ?? Date.now()
  const endedAt = lastTimestamp ?? Date.now()
  const durationMs = endedAt - startedAt

  return {
    sessionId,
    project,
    agentName,
    startedAt,
    endedAt,
    durationMs,
    turns,
    ...collectClaudeUsage(usageRecords),
    usageDetails,
    summary,
    summarySource,
    transcriptPath,
    fileSize,
    tools: [...toolCounts.entries()].map(([toolName, callCount]) => ({ toolName, callCount })),
    skills: [...skills],
    model,
  }
}

function parseCodexTranscript(
  sessionId: string,
  transcriptPath: string,
  { resume, onCodexRecord }: ParseOptions,
): ParsedSessionData {
  const fileSize = statSync(transcriptPath).size
  let firstTimestamp = resume?.startedAt ?? null
  let lastTimestamp = resume?.endedAt ?? null
  let project = resume?.project ?? 'unknown'
  let model = resume?.model ?? null
  let firstUserMessage = resume?.turns ? resume.summary : null
  let turns = resume?.turns ?? 0
  let tokensInput = resume?.tokensInput ?? 0
  let tokensOutput = resume?.tokensOutput ?? 0
  let tokensCached = resume?.tokensCached ?? 0
  let hasCumulativeUsage = false
  const turnUsage = { input: tokensInput, output: tokensOutput, cached: tokensCached }
  const toolCounts = new Map(resume?.tools.map(tool => [tool.toolName, tool.callCount]))
  const skills = new Set(resume?.skills)

  const lines = transcriptLines(transcriptPath, fileSize, resume?.fileSize)
  const usageDetails = readRows(lines, 'codex', resume, (parsed) => {
    onCodexRecord?.(parsed)
    const timestamp = parsed.timestamp
    if (typeof timestamp === 'string') {
      const ts = new Date(timestamp).getTime()
      if (!Number.isNaN(ts)) {
        firstTimestamp = firstTimestamp === null ? ts : Math.min(firstTimestamp, ts)
        lastTimestamp = lastTimestamp === null ? ts : Math.max(lastTimestamp, ts)
      }
    }

    if (parsed.type === 'turn.completed') {
      const usage = extractCodexTokenUsage(parsed.usage)
      if (usage) {
        turnUsage.input += usage.input ?? 0
        turnUsage.output += usage.output ?? 0
        turnUsage.cached += usage.cached ?? 0
      }
    }

    const payload = parsed.payload as Record<string, unknown> | undefined
    if (!payload) {
      return
    }

    if (parsed.type === 'session_meta' && typeof payload.cwd === 'string') {
      project = payload.cwd
    }

    if (parsed.type === 'turn_context') {
      if (typeof payload.cwd === 'string') {
        project = payload.cwd
      }
      if (typeof payload.model === 'string') {
        model = payload.model
      }
    }

    if (parsed.type === 'event_msg' && payload.type === 'token_count') {
      const usage = extractCodexTokenUsage(payload.info)
      if (usage) {
        hasCumulativeUsage = true
        tokensInput = usage.input ?? tokensInput
        tokensOutput = usage.output ?? tokensOutput
        tokensCached = usage.cached ?? tokensCached
      }
    }

    if (parsed.type !== 'response_item') {
      return
    }

    if (payload.type === 'message' && payload.role === 'user') {
      const text = extractCodexMessageText(payload.content)
      if (text) {
        for (const skillName of extractCodexSkillNames(text)) {
          skills.add(skillName)
        }
        if (!isCodexSkillInjection(text)) {
          turns++
          firstUserMessage ??= text
        }
      }
    }

    if (payload.type === 'function_call' && typeof payload.name === 'string') {
      const toolName = payload.name
      toolCounts.set(toolName, (toolCounts.get(toolName) || 0) + 1)

      if (toolName === 'exec_command' || toolName === 'functions.exec_command') {
        const skillName = extractCodexSkillNameFromCommandArguments(payload.arguments)
        if (skillName) {
          skills.add(skillName)
        }
      }
    }
  })

  if (!hasCumulativeUsage) {
    tokensInput = turnUsage.input
    tokensOutput = turnUsage.output
    tokensCached = turnUsage.cached
  }

  const summary = firstUserMessage
    ? truncateSummary(firstUserMessage)
    : '(untitled session)'
  const startedAt = firstTimestamp ?? Date.now()
  const endedAt = lastTimestamp ?? Date.now()

  return {
    sessionId,
    project: displayProject(project),
    agentName: 'codex',
    usageDetails,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    turns,
    tokensInput,
    tokensOutput,
    tokensCached,
    summary,
    summarySource: firstUserMessage ? 'first_message' : 'auto',
    transcriptPath,
    fileSize,
    tools: [...toolCounts.entries()].map(([toolName, callCount]) => ({ toolName, callCount })),
    skills: [...skills],
    model,
  }
}

interface CodexTokenUsage {
  input?: number
  output?: number
  cached?: number
}

function extractCodexTokenUsage(value: unknown): CodexTokenUsage | null {
  if (!isRecord(value)) {
    return null
  }

  let candidate: Record<string, unknown> | null = null
  if (isRecord(value.total_token_usage)) {
    candidate = value.total_token_usage
  } else if (hasCodexTokenFields(value)) {
    candidate = value
  } else if (isRecord(value.last_token_usage)) {
    candidate = value.last_token_usage
  }

  if (!candidate) {
    return null
  }

  // Preserve Codex raw totals: input includes cache; readers must count cache once.
  const usage: CodexTokenUsage = {}
  const input = numberValue(candidate.input_tokens)
  const output = numberValue(candidate.output_tokens)
  const cached = numberValue(candidate.cached_input_tokens)

  if (input !== null) {
    usage.input = input
  }
  if (output !== null) {
    usage.output = output
  }
  if (cached !== null) {
    usage.cached = cached
  }

  return Object.keys(usage).length > 0 ? usage : null
}

function hasCodexTokenFields(value: Record<string, unknown>): boolean {
  return 'input_tokens' in value || 'output_tokens' in value || 'cached_input_tokens' in value
}

function numberValue(value: unknown): number | null {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function extractCodexMessageText(content: unknown): string | null {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return null
  }
  const text = content
    .map((part) => {
      if (!part || typeof part !== 'object') {
        return ''
      }
      const record = part as Record<string, unknown>
      if (typeof record.text === 'string') {
        return record.text
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
    .trim()
  return text || null
}

function extractCodexSkillNames(text: string): string[] {
  return [...text.matchAll(/<skill\b[^>]*>[\s\S]*?<name>([^<]+)<\/name>[\s\S]*?<\/skill>/g)]
    .map(match => match[1]?.trim())
    .filter(Boolean)
}

function isCodexSkillInjection(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('<skill>') && trimmed.endsWith('</skill>') && extractCodexSkillNames(trimmed).length > 0
}

function extractCodexSkillNameFromCommandArguments(argumentsValue: unknown): string | null {
  if (typeof argumentsValue !== 'string') {
    return null
  }
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(argumentsValue)
  } catch {
    return null
  }
  if (typeof parsed.cmd !== 'string') {
    return null
  }
  const match = parsed.cmd.match(/(?:^|[\s"'])\S*\/skills\/([^/\s"']+)\/SKILL\.md(?:[\s"']|$)/)
  return match?.[1] ?? null
}

function truncateSummary(value: string): string {
  return value.length > 140 ? value.slice(0, 140) : value
}

function displayProject(project: string): string {
  const homeDir = os.homedir()
  if (project.startsWith(homeDir)) {
    return `~${project.slice(homeDir.length)}`
  }
  return project
}

// ---------------------------------------------------------------------------
// Writer — receives parsed data and writes to the database
// ---------------------------------------------------------------------------

/**
 * Writes parsed session data into the database using INSERT OR REPLACE.
 * Deletes and re-inserts tool/skill rows for the session to stay in sync.
 * Returns a summary of whether the session was new or an update.
 *
 * @param db - Database handle conforming to {@link SqliteDatabase}.
 * @param _sessionId - Retained for compatibility. The writer uses data.sessionId.
 * @param data - Pre-parsed session data to write.
 * @returns Summary of the write operation.
 */
export function upsertSessionData(
  db: SqliteDatabase,
  _sessionId: string,
  data: ParsedSessionData,
): IngestResult {
  return createWriter(db).writeSession(data)
}

// ---------------------------------------------------------------------------
// History import — combines parse and write
// ---------------------------------------------------------------------------

/**
 * Convenience entry point that combines {@link parseTranscript} and
 * {@link upsertSessionData}. Used by the backfill process.
 *
 * @param db - Database handle conforming to {@link SqliteDatabase}.
 * @param sessionId - Unique session identifier (UUID).
 * @param transcriptPath - Absolute path to the JSONL transcript file.
 * @returns Summary of the write operation.
 */
export function ingestSession(
  db: SqliteDatabase,
  sessionId: string,
  transcriptPath: string,
  options?: TranscriptParseOptions,
): IngestResult {
  const data = parseTranscript(sessionId, transcriptPath, options)
  return upsertSessionData(db, sessionId, data)
}

// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

/**
 * Decodes a Claude Code project directory name back to its original path.
 * Claude encodes paths by replacing `/` with `-`; absolute paths are
 * prefixed with an extra `-` to distinguish them from relative paths.
 * For example `-Volumes-Users-foo-bar` decodes to `/Volumes/Users/foo/bar`.
 */
function decodeProjectName(encodedName: string): string {
  if (encodedName.startsWith('-')) {
    return `/${encodedName.slice(1).replaceAll('-', '/')}`
  }
  return encodedName.replaceAll('-', '/')
}

/** Extracts the project path from a transcript file path by finding the `projects` directory segment.
 *  Strips the home directory prefix for a display-friendly name.
 */
function extractProjectFromPath(transcriptPath: string): string {
  const parts = transcriptPath.split(path.sep)
  const projectsIndex = parts.indexOf('projects')
  if (projectsIndex !== -1 && projectsIndex + 1 < parts.length) {
    const encodedName = parts[projectsIndex + 1]
    const absolutePath = decodeProjectName(encodedName)
    const homeDir = os.homedir()
    if (absolutePath.startsWith(homeDir)) {
      return `~${absolutePath.slice(homeDir.length)}`
    }
    return absolutePath
  }
  return 'unknown'
}
