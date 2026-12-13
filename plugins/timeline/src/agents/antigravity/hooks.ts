import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { eventKey } from '../../shared/collectors/identity'
import { skillFromReadPaths } from '../../shared/collectors/skill'
import type { CollectorEvent, Usage } from '../../shared/collectors/types'

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function isStepIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

type UsageEvent = NonNullable<Usage['details']>['events'][number]

function usageStep(step: Record<string, unknown>): UsageEvent | undefined {
  const occurredAt = Date.parse(text(step.created_at) ?? '')
  const { step_index: index, input_tokens: input, output_tokens: output, cache_read_tokens: cached } = step
  if (!Number.isFinite(occurredAt) || occurredAt < 0
    || !isStepIndex(index) || !isStepIndex(input) || !isStepIndex(output) || !isStepIndex(cached)) return undefined
  return {
    eventKey: `step:${index}`,
    occurredAt,
    tokensInput: input,
    tokensOutput: output,
    tokensCached: cached,
    model: text(step.model) ?? null,
  }
}

export function promptDetails(content: string): { prompt: string, skills?: string[] } {
  const request = /^<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/.exec(content)
  if (!request) return { prompt: content }
  const metadata = /^\r?\n<ADDITIONAL_METADATA>\r?\n([\s\S]*?)\r?\n<\/ADDITIONAL_METADATA>/.exec(content.slice(request[0].length))
  const skills = metadata ? [...metadata[1].matchAll(
    /^<SKILL>The user has explicitly invoked the \(([^()\r\n]+)\) skill\./gm,
  )].map(match => match[1]) : []
  return { prompt: request[1], ...(skills.length ? { skills } : {}) }
}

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
    const event = { ...base, ...facts }
    return { ...event, eventId: eventKey(event), observedAt }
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
  const transcriptPath = suppliedPath.startsWith('~/')
    ? path.join(os.homedir(), suppliedPath.slice(2))
    : suppliedPath
  if (!path.isAbsolute(transcriptPath)) return []
  const raw = await readFile(transcriptPath, 'utf8').catch(() => '')
  const events: CollectorEvent[] = []
  const usageEvents = new Map<string, UsageEvent>()
  let partial = false
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let step: Record<string, unknown> | undefined
    try { step = object(JSON.parse(line)) } catch {
      partial = true
      continue
    }
    if (step?.status !== 'DONE') continue
    if ((step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL')
      || (step.type === 'CHECKPOINT' && step.source === 'SYSTEM')) {
      const usage = usageStep(step)
      if (usage) usageEvents.set(usage.eventKey, usage)
      else partial = true
      continue
    }
    if (step.type !== 'USER_INPUT' || step.source !== 'USER_EXPLICIT') continue
    const content = text(step.content)
    if (!content || !isStepIndex(step.step_index)) continue
    const { prompt, skills } = promptDetails(content)
    if (!text(prompt)) continue
    const sourceAt = Date.parse(text(step.created_at) ?? '')
    events.push(makeEvent({
      turnId: String(step.step_index),
      prompt: prompt.slice(0, 140),
      ...(skills ? { skills } : {}),
      confirmsTurn: true,
      ...(Number.isFinite(sourceAt) && sourceAt >= 0 ? { sourceAt } : {}),
    }))
  }
  const last = events.at(-1)
  if (!last) return []
  const details = [...usageEvents.values()]
  const status = partial ? 'partial' : 'complete'
  const usage: Usage | undefined = details.length ? {
    input: details.reduce((sum, row) => sum + row.tokensInput, 0),
    output: details.reduce((sum, row) => sum + row.tokensOutput, 0),
    cached: details.reduce((sum, row) => sum + row.tokensCached, 0),
    status,
    details: { events: details, status },
  } : undefined
  events.push(makeEvent({
    turnId: last.turnId,
    confirmsTurn: true,
    ...(usage ? { usage } : {}),
    transcriptPath,
    fileSize: Buffer.byteLength(raw),
  }))
  return events
}
