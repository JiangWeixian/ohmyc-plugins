import { homedir } from 'node:os'
import { join } from 'node:path'
import { sqliteTitles, type TitleReader } from '../../shared/collectors/titles'
import type { CollectorEvent } from '../../shared/collectors/types'
import { object, text } from '../../shared/payload'

function desktopId(nativeId: string, transcript: string) {
  const id = nativeId.toLowerCase()
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return
  const logs = join(homedir(), '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs')
  if (transcript === join(logs, 'transcript.jsonl') || transcript === join(logs, 'transcript_full.jsonl')) return id
}

export function desktopStop(input: unknown, events: readonly CollectorEvent[]) {
  const root = text(object(input)?.rootConversationId)?.toLowerCase()
  return events.some(event => {
    if (!event.transcriptPath) return false
    const id = desktopId(event.nativeSessionId, event.transcriptPath)
    return id && (!root || id === root)
  })
}

export const antigravityTitles: TitleReader = sessions => sqliteTitles(
  sessions, join(homedir(), '.gemini', 'antigravity', 'conversation_summaries.db'),
  `SELECT title FROM conversation_summaries AS s
   WHERE conversation_id = ? AND parent_conversation_id = '' AND nesting_depth = 0
     AND NOT EXISTS (SELECT 1 FROM conversation_parents AS p WHERE p.conversation_id = s.conversation_id)`,
  desktopId,
)
