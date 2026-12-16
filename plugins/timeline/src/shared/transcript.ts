import { createHash } from 'node:crypto'
import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import type { ParsedSessionData, SqliteDatabase } from '@ohmyc/timeline'
import { object } from './payload'

export const LARGE_TRANSCRIPT = 8 * 1024 * 1024
export const staleTranscript = new Error('Transcript changed during ingest')

function fingerprint(file: string, offset: number) {
  const block = Buffer.allocUnsafe(4096)
  const hash = createHash('sha256')
  const fd = openSync(file, 'r')
  try {
    for (const start of [0, offset - block.length]) {
      if (readSync(fd, block, 0, block.length, start) !== block.length) return
      hash.update(block)
    }
    if (block.at(-1) === 10) return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function reconciles(data: ParsedSessionData, resume?: ParsedSessionData) {
  if (data.usageDetails?.status !== 'complete') return false
  if (data.agentName !== 'codex' && !data.turns && data.summary === '(untitled session)' && data.summarySource === 'auto') return false
  let input = resume?.tokensInput ?? 0
  let output = resume?.tokensOutput ?? 0
  let cached = resume?.tokensCached ?? 0
  for (const event of data.usageDetails.events) {
    input += event.tokensInput + (data.agentName === 'codex' ? event.tokensCached : 0)
    output += event.tokensOutput
    cached += event.tokensCached
  }
  return input === data.tokensInput && output === data.tokensOutput && cached === data.tokensCached
}

export function discardCursor(db: SqliteDatabase, id: string) {
  db.prepare('DELETE FROM meta WHERE key = ?').run('jsonl:1:' + id)
}

export function transcriptCursor(db: SqliteDatabase, id: string, file: string, agent: string, preserveJq: boolean) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size < LARGE_TRANSCRIPT) return
  const key = 'jsonl:1:' + id
  const version = db.prepare('SELECT ingested_at FROM sessions WHERE session_id = ?')
  const current = () => object(version.get(id))?.ingested_at
  const original = current()
  const stamp = (data: ParsedSessionData, ingestedAt: number) => {
    const hash = fingerprint(file, data.fileSize)
    if (hash) return [stat.dev, stat.ino, Number(preserveJq), ingestedAt, data.fileSize,
      data.tokensInput, data.tokensOutput, data.tokensCached, hash].join(':') + ':'
  }
  const row = db.prepare(`
    SELECT s.session_id AS sessionId, project, agent_name AS agentName,
      started_at AS startedAt, ended_at AS endedAt, duration_ms AS durationMs,
      turns, tokens_input AS tokensInput, tokens_output AS tokensOutput, tokens_cached AS tokensCached,
      summary, summary_source AS summarySource, transcript_path AS transcriptPath, last_offset AS fileSize,
      model, meta.value AS cursor
    FROM sessions s JOIN meta ON meta.key = ?
    JOIN usage_event_coverage c ON c.session_id = s.session_id AND c.source = s.agent_name
    WHERE s.session_id = ? AND s.agent_name = ? AND transcript_path = ?
      AND c.status = 'complete' AND c.updated_at = s.ingested_at
      AND c.reconciled_total = s.tokens_input + s.tokens_output
        + CASE WHEN s.agent_name = 'codex' THEN 0 ELSE s.tokens_cached END
  `).get(key, id, agent, file) as (ParsedSessionData & { cursor: string }) | undefined
  let resume: ParsedSessionData | undefined
  if (row && typeof original === 'number' && row.fileSize >= LARGE_TRANSCRIPT && row.fileSize <= stat.size) {
    const expected = stamp(row, original)
    if (expected && (row.fileSize === stat.size ? row.cursor === expected + stat.mtimeMs : row.cursor.startsWith(expected))) {
      row.tools = db.prepare('SELECT tool_name AS toolName, call_count AS callCount FROM session_tools WHERE session_id = ?')
        .all(id) as ParsedSessionData['tools']
      row.skills = db.prepare('SELECT skill_name FROM session_skills WHERE session_id = ?')
        .all(id).map(entry => (entry as { skill_name: string }).skill_name)
      resume = row
    }
  }

  return {
    resume,
    writeOptions(data: ParsedSessionData, carried: ParsedSessionData | undefined) {
      const complete = reconciles(data, carried)
      return {
        carriedTokens: carried && carried.tokensInput + carried.tokensOutput + (agent === 'codex' ? 0 : carried.tokensCached),
        beforeWrite(ingestedAt: number) {
          const latest = lstatSync(file)
          if (current() !== original || stat.dev !== latest.dev || stat.ino !== latest.ino
            || stat.size !== latest.size || stat.mtimeMs !== latest.mtimeMs) throw staleTranscript
          const next = complete && stamp(data, ingestedAt)
          if (next) db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, next + stat.mtimeMs)
          else discardCursor(db, id)
        },
      }
    },
  }
}
