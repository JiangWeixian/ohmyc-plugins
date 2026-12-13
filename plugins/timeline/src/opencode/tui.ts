import type { Plugin } from '@opencode/plugin/tui'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { connectAssistantSocket, opencodeKey, type Locator } from './assistant-wire'

const exec = promisify(execFile)

export async function locateTmuxPane(env: NodeJS.ProcessEnv, pid: number): Promise<Locator> {
  const socketPath = /^(.+),\d+,\d+$/.exec(env.TMUX ?? '')?.[1]
  const pane = env.TMUX_PANE
  if (!socketPath || !path.isAbsolute(socketPath) || !pane || !/^%\d+$/.test(pane)) return { kind: 'none' }

  const command = (program: string, args: string[]) => exec(program, args, { timeout: 750 }).then(result => result.stdout.trim())
  const tmux = (...args: string[]) => command('tmux', ['-S', socketPath, ...args])
  try {
    const [paneInfo, ttyName] = await Promise.all([
      tmux('display-message', '-p', '-t', pane, '#{pane_id}\t#{pane_tty}\t#{session_id}'),
      command('ps', ['-o', 'tty=', '-p', String(pid)]),
    ])
    const [paneId, paneTty, sessionId] = paneInfo.split('\t')
    const tty = ttyName.startsWith('/dev/') ? ttyName : `/dev/${ttyName}`
    if (paneId !== pane || !paneTty || paneTty !== tty || !sessionId) return { kind: 'none' }

    const clients = (await tmux('list-clients', '-t', sessionId, '-F', '#{client_tty}').catch(() => ''))
      .split('\n').filter(value => value.startsWith('/dev/'))
    if (clients.length === 0) return { kind: 'none' }
    return {
      kind: 'tmuxPane', socketPath, paneId, clientPid: pid,
      ...(clients.length === 1 ? { clientTty: clients[0] } : {}),
      boundAtMs: Date.now(),
    }
  } catch {
    return { kind: 'none' }
  }
}

export default {
  id: 'ohmyc.timeline.tui',
  setup(ctx) {
    const inTmux = Boolean(process.env.TMUX && process.env.TMUX_PANE)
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

        const locator: Locator = inTmux ? await locateTmuxPane(process.env, process.pid) : { kind: 'attached' }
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
