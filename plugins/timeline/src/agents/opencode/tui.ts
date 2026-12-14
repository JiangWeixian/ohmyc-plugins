import type { Plugin } from '@opencode/plugin/tui'
import { locateTmuxPane, tmuxPaneFromEnv } from '../../shared/assistant/tmux'
import { connectAssistantSocket, opencodeKey, type Locator } from './assistant-wire'

async function clientLocator(): Promise<Locator> {
  if (!process.env.TMUX || !process.env.TMUX_PANE) return { kind: 'attached' }
  const pane = tmuxPaneFromEnv(process.env)
  const binding = pane && await locateTmuxPane(pane, process.pid)
  return binding?.attached ? binding.locator : { kind: 'none' }
}

export default {
  id: 'ohmyc.timeline.tui',
  setup(ctx) {
    let bound: string | undefined
    let checked: string | undefined
    let checkedAt = 0
    let sampling = false
    let disposed = false
    const current = () => {
      const route = ctx.ui.router.current()
      return route.type === 'session' ? ctx.data.session.root(route.sessionID) : undefined
    }
    const wire = connectAssistantSocket({ onReady: () => { checked = undefined; void sample() } })

    function unbind() {
      if (!bound) return
      const now = Date.now()
      if (wire.send({
        type: 'clientBound', eventId: `tui:${process.pid}:${now}:close`,
        key: opencodeKey(bound), locator: { kind: 'none' }, occurredAtMs: now,
      })) bound = undefined
    }

    async function sample() {
      if (disposed || sampling || !wire.connected()) return
      sampling = true
      try {
        const sessionId = current()
        if (sessionId !== bound) unbind()
        if (!sessionId) {
          checked = undefined
          return
        }
        const now = Date.now()
        if (sessionId === checked && now - checkedAt < 8000) return
        checked = sessionId
        checkedAt = now

        const locator = await clientLocator()
        if (disposed || current() !== sessionId) return
        if (locator.kind === 'none') {
          unbind()
          return
        }
        const session = ctx.data.session.get(sessionId)
        const occurredAtMs = Date.now()
        if (wire.send({
          type: 'clientBound', eventId: `tui:${process.pid}:${occurredAtMs}:${sessionId}`,
          key: opencodeKey(sessionId), locator, title: session?.title,
          cwd: session?.location.directory ?? ctx.location?.directory, occurredAtMs,
        })) bound = sessionId
      } catch {
        return
      } finally {
        sampling = false
      }
    }

    const tick = setInterval(() => { void sample() }, 200)
    tick.unref()
    return () => {
      disposed = true
      clearInterval(tick)
      wire.close()
    }
  },
} satisfies Plugin.Definition
