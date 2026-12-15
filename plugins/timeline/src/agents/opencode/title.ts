// Mirrors OpenCode session/session.ts isDefaultTitle() for generated root/child titles.
const defaultTitlePattern = /^(?:New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export function isDefaultSessionTitle(title: string | null | undefined): boolean {
  return !title?.trim() || defaultTitlePattern.test(title)
}
