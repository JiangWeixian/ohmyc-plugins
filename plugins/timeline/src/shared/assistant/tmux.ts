import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export type TmuxPane = { socketPath: string; paneId: string }
export type TmuxLocator = TmuxPane & {
  kind: 'tmuxPane'
  clientPid: number
  clientTty?: string
  boundAtMs: number
}

export function tmuxPaneFromEnv(env: NodeJS.ProcessEnv): TmuxPane | undefined {
  const socketPath = /^(.+),\d+,\d+$/.exec(env.TMUX ?? '')?.[1]
  const paneId = env.TMUX_PANE
  if (!socketPath || !path.isAbsolute(socketPath) || !paneId || !/^%\d+$/.test(paneId)) return
  return { socketPath, paneId }
}

export async function locateTmuxPane(pane: TmuxPane, pid: number) {
  const command = (program: string, args: string[]) =>
    exec(program, args, { timeout: 750 }).then(result => result.stdout.trim())
  const tmux = (...args: string[]) => command('tmux', ['-S', pane.socketPath, ...args])
  try {
    const [info, tty] = await Promise.all([
      tmux('display-message', '-p', '-t', pane.paneId, '#{pane_id}\t#{pane_tty}\t#{session_id}'),
      command('/bin/ps', ['-p', String(pid), '-o', 'tty=']),
    ])
    const [paneId, paneTty, sessionId] = info.split('\t')
    if (paneId !== pane.paneId || !sessionId || !paneTty || !tty) return
    if (paneTty !== (tty.startsWith('/dev/') ? tty : '/dev/' + tty)) return

    const clients = (await tmux('list-clients', '-t', sessionId, '-F', '#{client_tty}').catch(() => ''))
      .split('\n').filter(value => value.startsWith('/dev/'))
    const locator: TmuxLocator = {
      kind: 'tmuxPane', ...pane, clientPid: pid, boundAtMs: Date.now(),
      ...(clients.length === 1 ? { clientTty: clients[0] } : {}),
    }
    return { locator, attached: clients.length > 0 }
  } catch {
    return undefined
  }
}
