export type Payload = Record<string, unknown>

export function object(value: unknown): Payload | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Payload
    : undefined
}

// Keep the original text for transcript matching and stable event IDs.
export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}
