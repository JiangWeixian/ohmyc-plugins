import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CollectorEvent, Usage } from '../../shared/collectors/types'
import { object, text } from '../../shared/payload'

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

export async function readTranscript(
  suppliedPath: string,
  makeEvent: (facts: Partial<CollectorEvent>) => CollectorEvent,
): Promise<CollectorEvent[]> {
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
