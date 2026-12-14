import { createEvent } from '../../shared/collectors/identity'
import { skillFromReadPaths } from '../../shared/collectors/skill'
import type { CollectorEvent } from '../../shared/collectors/types'
import { object, text } from '../../shared/payload'
import { reportAntigravityTurn } from './assistant'
import { isStepIndex, readTranscript } from './transcript'

export async function parseAntigravityHook(input: unknown, observedAt: number): Promise<CollectorEvent[]> {
  const hook = object(input)
  const nativeSessionId = text(hook?.conversationId)
  if (!hook || !nativeSessionId) return []
  const workspace = Array.isArray(hook.workspacePaths) ? hook.workspacePaths.find(text) : undefined
  const base = {
    version: 1 as const,
    agent: 'antigravity' as const,
    nativeSessionId,
    project: text(workspace) ?? text(hook.cwd),
    model: text(hook.modelName),
  }
  const makeEvent = (facts: Partial<CollectorEvent>): CollectorEvent => {
    return createEvent({ ...base, ...facts }, observedAt)
  }

  if (hook.hookEventName === 'PostToolUse') {
    const call = object(hook.toolCall)
    const name = text(call?.name)
    if (!name || !isStepIndex(hook.stepIdx)) return []
    const args = object(call?.args)
    const file = name === 'read_file' ? args?.Path
      : name === 'view_file' && args?.IsSkillFile === true ? args.AbsolutePath
      : undefined
    const skill = text(hook.error) ? undefined : skillFromReadPaths(file, file)
    return [makeEvent({ tool: { id: String(hook.stepIdx), name, skill } })]
  }

  if (hook.hookEventName !== 'Stop' || text(hook.terminationReason)?.toLowerCase() === 'error' || text(hook.error)) return []
  const suppliedPath = text(hook.transcriptPath)
  if (!suppliedPath) return []
  return readTranscript(suppliedPath, makeEvent)
}

export async function runAntigravityHook(
  input: unknown,
  home: string,
  archive: (events: CollectorEvent[]) => Promise<void>,
): Promise<void> {
  const observedAt = Date.now()
  const assistant = reportAntigravityTurn(input, home, observedAt).catch(() => undefined)
  const events = await parseAntigravityHook(input, observedAt)
  if (events.length) await archive(events)
  await assistant
  // Antigravity also expects a JSON response for hooks with nothing to archive.
  process.stdout.write('{}\n')
}
