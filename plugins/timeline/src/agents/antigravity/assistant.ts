import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { managedInstallation } from '../../shared/assistant/installation'
import { assistantSocketPath, replyPreview, sendAssistantEvents, type TurnOrder, type TurnOutcome } from '../../shared/assistant/wire'
import { object } from '../../shared/payload'
import { withSessionLock } from '../../shared/collectors/lock'
import { isStepIndex, promptDetails } from './transcript'

type State = TurnOrder & { phase: 'started' | 'finished' }

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const PROMPT_WINDOW_MS = 120_000
const TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024
const TIMELINE_HOOKS = fileURLToPath(new URL('../hooks.json', import.meta.url))
const TIMELINE_COMMAND = 'node --no-warnings ./dist/ingest.mjs --hook antigravity'

function stopOutcome(hook: Record<string, unknown>): TurnOutcome | undefined {
  if (hook.fullyIdle !== true || !isStepIndex(hook.executionNum)) return
  switch (hook.terminationReason) {
    case 'NO_TOOL_CALL': return hook.error === undefined || hook.error === '' ? 'replied' : undefined
    case 'ERROR':
    case 'MAX_INVOCATIONS':
    case 'MAX_FORCED_INVOCATIONS':
    case 'MAX_TOKEN_BUDGET_EXCEEDED': return 'failed'
    case 'USER_CANCELED': return 'interrupted'
  }
}

function finalReply(step: Record<string, unknown> | undefined, promptIndex: number) {
  if (step?.type !== 'PLANNER_RESPONSE' || step.source !== 'MODEL' || step.status !== 'DONE'
    || !isStepIndex(step.step_index) || step.step_index <= promptIndex) return
  if (step.tool_calls !== undefined && (!Array.isArray(step.tool_calls) || step.tool_calls.length)) return
  return replyPreview(step.content)
}

async function latestPrompt(transcript: string) {
  const file = await open(transcript, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile()) return
    const { size } = info
    const offset = Math.max(0, size - TRANSCRIPT_TAIL_BYTES)
    const bytes = Buffer.alloc(size - offset)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, offset)
    const lines = bytes.subarray(0, bytesRead).toString('utf8').split('\n')
    if (offset > 0) lines.shift()
    let hasResponse = false
    let lastStep: Record<string, unknown> | undefined
    for (const line of lines.reverse()) {
      if (!line.trim()) continue
      // An unknown trailing record rules out a preview, but still allow turn matching.
      const step = object(JSON.parse(line)) ?? {}
      if (step.type !== 'CHECKPOINT' || step.source !== 'SYSTEM') lastStep ??= step
      if (step.status !== 'DONE') continue
      if (step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL') hasResponse = true
      if (step.type !== 'USER_INPUT' || step.source !== 'USER_EXPLICIT') continue
      if (!isStepIndex(step.step_index) || typeof step.created_at !== 'string' || typeof step.content !== 'string') return
      const hostStartedAtMs = Date.parse(step.created_at)
      if (!isStepIndex(hostStartedAtMs)) return
      return {
        order: { hostStartedAtMs, turnId: `step:${String(step.step_index).padStart(16, '0')}` },
        prompt: promptDetails(step.content).prompt.trim(),
        hasResponse,
        preview: finalReply(lastStep, step.step_index),
      }
    }
  } finally {
    await file.close()
  }
}

async function readOptional(file: string) {
  return readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  })
}

async function hasOtherStop(hook: Record<string, unknown>): Promise<boolean> {
  const workspaces: unknown[] = Array.isArray(hook.workspacePaths) ? hook.workspacePaths : []
  const configRoots = new Set([
    path.join(os.homedir(), '.gemini', 'config'),
    ...[hook.cwd, ...workspaces].filter((cwd): cwd is string => typeof cwd === 'string' && path.isAbsolute(cwd))
      .map(cwd => path.join(cwd, '.agents')),
  ])
  const hookFiles = []
  for (const config of configRoots) {
    const plugins = path.join(config, 'plugins')
    const entries = await readdir(plugins).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      return []
    })
    hookFiles.push(path.join(config, 'hooks.json'), ...entries.map(name => path.join(plugins, name, 'hooks.json')))
  }
  // Stop handlers are asked before the host honors a continuation. The hook
  // payload does not include other handlers' decisions.
  for (const file of hookFiles) {
    const raw = await readOptional(file)
    if (raw === undefined) continue
    const groups = object(JSON.parse(raw))
    if (!groups) return true
    for (const [name, value] of Object.entries(groups)) {
      const group = object(value)
      if (!group || group.enabled === false || !Array.isArray(group.Stop) || !group.Stop.length) continue
      if (name === 'ohmyc-timeline' && group.Stop.length === 1
        && object(group.Stop[0])?.command === TIMELINE_COMMAND
        && await realpath(file) === await realpath(TIMELINE_HOOKS)) continue
      return true
    }
  }
  return false
}

async function loadState(file: string): Promise<State | undefined> {
  const raw = await readOptional(file)
  if (raw === undefined) return
  const value = object(JSON.parse(raw))
  if (!isStepIndex(value?.hostStartedAtMs) || typeof value.turnId !== 'string'
    || (value.phase !== 'started' && value.phase !== 'finished')) return
  return { hostStartedAtMs: value.hostStartedAtMs, turnId: value.turnId, phase: value.phase }
}

async function saveState(file: string, state: State): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}`
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

// Only Desktop's side questions belong on the parent row. Subagents can
// supply the same rootConversationId but aren't in conversation_parents.
function isSideQuestion(id: string, root: string): boolean {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db'), { readOnly: true })
  try {
    const parent = db.prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?')
    for (let depth = 0; depth < 15; depth++) {
      const next = parent.get(id)?.parent_id
      if (typeof next !== 'string' || !UUID.test(next)) return false
      if (next === root) return true
      id = next
    }
    return false
  } finally {
    db.close()
  }
}

export async function reportAntigravityTurn(input: unknown, home: string, observedAt: number): Promise<void> {
  const hook = object(input)
  if (!hook || typeof hook.conversationId !== 'string' || typeof hook.rootConversationId !== 'string') return
  const sessionId = hook.conversationId.toLowerCase()
  const root = hook.rootConversationId.toLowerCase()
  if (!UUID.test(sessionId) || !UUID.test(root)) return

  const starting = hook.hookEventName === 'PreInvocation' && hook.invocationNum === 0
  const outcome = hook.hookEventName === 'Stop' ? stopOutcome(hook) : undefined
  if (!starting && !outcome) return
  if (typeof hook.transcriptPath !== 'string' || typeof hook.lastUserInput !== 'string' || !hook.lastUserInput.trim()) return
  const prompt = promptDetails(hook.lastUserInput).prompt.trim()
  const transcript = hook.transcriptPath.startsWith('~/')
    ? path.join(os.homedir(), hook.transcriptPath.slice(2))
    : hook.transcriptPath
  const desktopTranscript = path.join(os.homedir(), '.gemini', 'antigravity', 'brain',
    sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  if (transcript !== desktopTranscript) return
  const socket = assistantSocketPath(home)
  if (!(await lstat(socket).catch(() => undefined))?.isSocket() || await hasOtherStop(hook)) return

  if (sessionId !== root && !isSideQuestion(sessionId, root)) return

  const file = path.join(home, 'assistant-antigravity', sessionId + '.json')
  await withSessionLock(home, `assistant:antigravity:${sessionId}`, async () => {
    const previous = await loadState(file)
    if (!starting && previous?.phase !== 'started') return
    let latest = await latestPrompt(transcript).catch(() => undefined)
    // The transcript can be flushed just after PreInvocation starts.
    if (starting && latest?.prompt !== prompt) {
      await delay(75)
      latest = await latestPrompt(transcript).catch(() => undefined)
    }
    if (!latest || latest.prompt !== prompt) return
    const turnOrder = sessionId === root ? latest.order
      : { ...latest.order, turnId: `btw:${sessionId}:${latest.order.turnId}` }
    const { hostStartedAtMs, turnId } = turnOrder
    const sameTurn = previous?.hostStartedAtMs === hostStartedAtMs && previous.turnId === turnId
    if (starting) {
      if (latest.hasResponse || hostStartedAtMs > observedAt || observedAt - hostStartedAtMs > PROMPT_WINDOW_MS) return
      if (previous && (sameTurn || previous.hostStartedAtMs > hostStartedAtMs
        || (previous.hostStartedAtMs === hostStartedAtMs && previous.turnId > turnId))) return
    } else if (!sameTurn || (outcome === 'replied' && !latest.hasResponse)) return

    const type = starting ? 'turnStarted' : 'turnFinished'
    await saveState(file, { ...turnOrder, phase: starting ? 'started' : 'finished' })
    await sendAssistantEvents(socket, [{
      type, eventId: `antigravity:${type}:${sessionId}:${hostStartedAtMs}:${turnId}`,
      key: { agent: 'antigravity', sessionId: root }, turnOrder,
      occurredAtMs: starting ? hostStartedAtMs : observedAt,
      ...(outcome ? { outcome } : managedInstallation(new URL('../', import.meta.url))),
      ...(outcome === 'replied' && latest.preview ? { replyPreview: latest.preview } : {}),
    }], 150)
  })
}
