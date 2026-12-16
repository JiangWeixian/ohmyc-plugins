import type { Plugin } from '@opencode/plugin'

// Mirrors OpenCode session/session.ts isDefaultTitle() for generated root/child titles.
const defaultTitlePattern = /^(?:New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export function isDefaultSessionTitle(title: string | null | undefined): boolean {
  return !title?.trim() || defaultTitlePattern.test(title)
}

export async function renamedRootTitle(ctx: Pick<Plugin.Context, 'location' | 'session'>, sessionID: string) {
  const info = await ctx.session.get({ sessionID })
  if (info.id !== sessionID || info.parentID || info.location.directory !== ctx.location.directory) return
  const title = info.title?.trim()
  if (!isDefaultSessionTitle(title)) return title
}
