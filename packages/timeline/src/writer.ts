import { storeUsageDetails } from './usage-storage.js'

// ============================================================
// @ohmyc/timeline — Session Writer
// Prepares parameterized SQL statements upfront and provides a
// transactional write method for upserting session data.
// ============================================================
import type { IngestResult, ParsedSessionData } from './schema.js'

export type { IngestResult } from './schema.js'

/**
 * Minimal SQLite-like interface that works with both node:sqlite and bun:sqlite.
 * Abstracting over the driver lets the same writer logic run in Node and Bun
 * without changes.
 */
export interface SqliteDatabase {
  /** Compiles a SQL string into a reusable prepared statement. */
  prepare: (sql: string) => SqliteStatement
  /** Executes raw SQL (no prepared statement, no return value). */
  exec: (sql: string) => void
  /** Wraps a function in a database transaction. */
  transaction: (fn: () => void) => () => void
}

/** Prepared statement handle produced by {@link SqliteDatabase.prepare}. */
export interface SqliteStatement {
  /** Runs the statement with the given parameters (write operations). */
  run: (...params: any[]) => void
  /** Returns the first matching row, or `undefined`. */
  get: (...params: any[]) => unknown
  /** Returns all matching rows as an array. */
  all: (...params: any[]) => unknown[]
}

export interface WriteOptions {
  /** Snapshots may shrink. By default a shorter parse of the same file is stale. */
  mode?: 'append-only' | 'snapshot'
  /** Previously reconciled usage retained when appending events. */
  carriedTokens?: number
  /** Cursor validation and updates run in the same transaction as the session. */
  beforeWrite?: (ingestedAt: number) => void
}

export interface Writer {
  /** Upserts a complete session record and its associated tools/skills. */
  writeSession: (data: ParsedSessionData, options?: WriteOptions) => IngestResult
}

/**
 * Creates a {@link Writer} bound to the given database.
 * All SQL statements are prepared once at creation time for reuse across calls.
 *
 * @param db - Database handle conforming to {@link SqliteDatabase}.
 * @returns A {@link Writer} instance.
 */
export function createWriter(db: SqliteDatabase): Writer {
  const checkExisting = db.prepare('SELECT transcript_path, last_offset FROM sessions WHERE session_id = ?')
  const upsertSession = db.prepare(`
    INSERT INTO sessions (
      session_id, project, agent_name, started_at, ended_at, duration_ms,
      turns, tokens_input, tokens_output, tokens_cached,
      summary, summary_source, transcript_path, last_offset, ingested_at, model, token_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      project=excluded.project, agent_name=excluded.agent_name,
      started_at=excluded.started_at, ended_at=excluded.ended_at,
      duration_ms=excluded.duration_ms, turns=excluded.turns,
      tokens_input=excluded.tokens_input, tokens_output=excluded.tokens_output,
      tokens_cached=excluded.tokens_cached, summary=excluded.summary,
      summary_source=excluded.summary_source, transcript_path=excluded.transcript_path,
      last_offset=excluded.last_offset, ingested_at=excluded.ingested_at,
      model=excluded.model, token_status=excluded.token_status
  `)
  const deleteTools = db.prepare('DELETE FROM session_tools WHERE session_id = ?')
  const insertTool = db.prepare('INSERT OR REPLACE INTO session_tools (session_id, tool_name, call_count) VALUES (?, ?, ?)')
  const deleteSkills = db.prepare('DELETE FROM session_skills WHERE session_id = ?')
  const insertSkill = db.prepare('INSERT OR REPLACE INTO session_skills (session_id, skill_name) VALUES (?, ?)')

  return {
    writeSession(data, options): IngestResult {
      let sessionsInserted = 0
      let sessionsUpdated = 0

      // NOTE: Delete-then-reinsert tools/skills rather than diffing — simpler and
      // correct because the row count is small and we own the entire session record.
      const transaction = db.transaction(() => {
        // The read and all dependent writes share the transaction. A delayed
        // parse of an append-only transcript must never replace a longer one.
        const previous = checkExisting.get(data.sessionId) as { transcript_path: string; last_offset: number } | undefined
        if (options?.mode !== 'snapshot'
          && previous?.transcript_path === data.transcriptPath && previous.last_offset > data.fileSize) {
          return
        }
        sessionsInserted = previous ? 0 : 1
        sessionsUpdated = previous ? 1 : 0
        const ingestedAt = Date.now()
        options?.beforeWrite?.(ingestedAt)
        upsertSession.run(
          data.sessionId,
          data.project,
          data.agentName,
          data.startedAt,
          data.endedAt,
          data.durationMs,
          data.turns,
          data.tokensInput,
          data.tokensOutput,
          data.tokensCached,
          data.summary,
          data.summarySource,
          data.transcriptPath,
          data.fileSize,
          ingestedAt,
          data.model,
          data.tokenStatus ?? 'legacy',
        )

        if (data.usageDetails) {
          storeUsageDetails(db, {
            session_id: data.sessionId,
            agent_name: data.agentName,
            tokens_input: data.tokensInput,
            tokens_output: data.tokensOutput,
            tokens_cached: data.tokensCached,
          }, data.usageDetails, ingestedAt, options?.carriedTokens)
        }

        deleteTools.run(data.sessionId)
        for (const tool of data.tools) {
          insertTool.run(data.sessionId, tool.toolName, tool.callCount)
        }

        deleteSkills.run(data.sessionId)
        for (const skillName of data.skills) {
          insertSkill.run(data.sessionId, skillName)
        }
      })

      transaction()

      return {
        sessionId: data.sessionId,
        project: data.project,
        sessionsInserted,
        sessionsUpdated,
      }
    },
  }
}
