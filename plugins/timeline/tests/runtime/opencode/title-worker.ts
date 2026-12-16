import { Database } from 'bun:sqlite'
import path from 'node:path'
import {
  assistantMessageUpdatedEvent, messagePartUpdatedEvent, sessionCreatedEvent, sessionIdleEvent,
  sessionTitleUpdatedEvent, userMessageUpdatedEvent,
} from '../../fixtures/events'

const plugin = (await import(path.resolve(import.meta.dirname, '../../../dist/index.js'))).default
const location = { directory: '/workspace/project' }
const db = new Database(path.join(process.env.OHMYC_HOME!, 'timeline.db'))
const storage = new Map<string, unknown>()
const titles = new Map<string, string>()
const messages = [
  { type: 'user', id: 'msg_1', text: 'First prompt', time: { created: 10 } },
  { type: 'assistant', id: 'msg_2', time: { created: 20, completed: 30 }, model: { id: 'test' },
    tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } }, content: [] },
]

async function emit(sessionID: string, type: string, title?: string) {
  if (title !== undefined) titles.set(sessionID, title)
  const dispose = await plugin.setup({
    location,
    session: {
      hook: async () => {},
      get: async ({ sessionID: id }: { sessionID: string }) => ({
        id, title: titles.get(id), parentID: id === 'child' ? 'A' : undefined, location,
        time: { created: 1, updated: 30 },
      }),
      context: async () => sessionID === 'new' ? [] : messages,
    },
    storage: {
      get: async (key: string) => structuredClone(storage.get(key)),
      set: async (key: string, value: unknown) => storage.set(key, structuredClone(value)),
    },
    event: {
      async *subscribe() {
        yield { id: 'evt', created: 30, durable: { seq: 1 }, type, location, data: { sessionID, title } }
      },
    },
  })
  await dispose()
}

const snapshot = () => ({
  rows: db.query('SELECT * FROM sessions ORDER BY session_id').all(),
  usage: db.query('SELECT * FROM token_usage_events ORDER BY session_id').all(),
})
await emit('A', 'session.execution.succeeded')
await emit('B', 'session.execution.succeeded', 'B title')
await emit('C', 'session.execution.succeeded', 'Other agent')
db.exec("UPDATE sessions SET agent_name = 'codex' WHERE session_id = 'C'")
db.exec('UPDATE sessions SET ended_at = 30, duration_ms = 29, ingested_at = 31')
const initial = snapshot()
await emit('A', 'session.renamed', 'Generated title')
const generated = snapshot()
await emit('child', 'session.renamed', 'Child title')
await emit('A', 'session.renamed', 'Manual title')
await emit('new', 'session.renamed', 'No turns yet')
const renamed = snapshot()
titles.delete('A')
await emit('A', 'session.execution.succeeded')
const unavailable = snapshot()
await emit('A', 'session.execution.succeeded', sessionCreatedEvent.properties.info.title)
const missing = snapshot()
storage.clear()
await emit('B', 'session.renamed', 'After restart')
await emit('C', 'session.renamed', 'Wrong agent')
const restarted = snapshot()
await emit('B', 'session.execution.succeeded', 'Renamed while offline')
const resumed = snapshot()

const cfg = { directory: location.directory, project: { worktree: location.directory }, client: {} }
const v1 = await plugin.server(cfg)
for (const event of [sessionCreatedEvent, userMessageUpdatedEvent, messagePartUpdatedEvent,
  assistantMessageUpdatedEvent, sessionIdleEvent]) await v1.event({ event })
db.exec("UPDATE sessions SET ended_at = 30, duration_ms = 29, ingested_at = 31 WHERE session_id = 'test-session-001'")
const before = snapshot()
await v1.event({ event: sessionTitleUpdatedEvent })
await v1.dispose()
const after = snapshot()
const manual = structuredClone(sessionTitleUpdatedEvent)
manual.properties.info.title = 'Manual rename'
const v1Resumed = await plugin.server(cfg)
await v1Resumed.event({ event: manual })
await v1Resumed.dispose()
const cold = snapshot()
const v1Hydrated = await plugin.server({ ...cfg, client: { session: {
  get: async () => ({ data: manual.properties.info }),
  messages: async () => ({ data: [] }), children: async () => ({ data: [] }),
} } })
await v1Hydrated.event({ event: manual })
await v1Hydrated.dispose()
const hydrated = snapshot()
const v1Idle = await plugin.server({ ...cfg, client: { session: {
  get: async () => ({ data: { ...manual.properties.info, title: undefined } }),
  messages: async () => ({ data: [
    { info: userMessageUpdatedEvent.properties.info, parts: [messagePartUpdatedEvent.properties.part] },
    { info: assistantMessageUpdatedEvent.properties.info, parts: [] },
  ] }),
  children: async () => ({ data: [] }),
} } })
await v1Idle.event({ event: sessionIdleEvent })
await v1Idle.dispose()
console.log(JSON.stringify({ initial, generated, renamed, unavailable, missing, restarted, resumed,
  before, after, cold, hydrated, idle: snapshot() }))
db.close()
