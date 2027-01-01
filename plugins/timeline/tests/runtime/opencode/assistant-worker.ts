import { once } from 'node:events'
import { createServer } from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'

const plugin = (await import(path.join(process.cwd(), 'index.js'))).default
const location = { directory: '/workspace' }
const server = createServer().listen(path.join(process.env.OHMYC_HOME!, 'assistant-events.sock'))
await once(server, 'listening')
const connection = once(server, 'connection')
const ready = Promise.withResolvers<void>()
const dispose = await plugin.setup({
  location,
  storage: { get: async () => undefined, set: async () => {} },
  session: {
    hook: async () => {},
    get: async () => ({ id: 'A', location, time: { created: 1, updated: 2 } }),
    context: async () => [],
  },
  event: {
    async *subscribe() {
      await ready.promise
      let seq = 0
      for (const type of ['execution.started', 'step.started', 'text.ended', 'step.ended', 'execution.succeeded']) {
        yield { id: type, type: 'session.' + type, location, created: Date.now(), durable: { seq: ++seq },
          data: { sessionID: 'A', assistantMessageID: 'm', text: 'Final answer', finish: 'stop' } }
      }
    },
  },
})
const [input] = await connection
const frames = []
for await (const line of createInterface({ input })) {
  const frame = JSON.parse(line)
  frames.push(frame)
  if (frame.type === 'syncPendingApprovals') ready.resolve()
  if (frame.type === 'turnFinished') break
}
await dispose()
server.close()
console.log(JSON.stringify(frames))
