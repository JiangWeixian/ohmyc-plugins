// @bun
// src/shared/assistant/tmux.ts
import { execFile } from "child_process";
import path from "path";
import { promisify } from "util";
var exec = promisify(execFile);
function tmuxPaneFromEnv(env) {
  const socketPath = /^(.+),\d+,\d+$/.exec(env.TMUX ?? "")?.[1];
  const paneId = env.TMUX_PANE;
  if (!socketPath || !path.isAbsolute(socketPath) || !paneId || !/^%\d+$/.test(paneId))
    return;
  return { socketPath, paneId };
}
async function locateTmuxPane(pane, pid) {
  const command = (program, args) => exec(program, args, { timeout: 750 }).then((result) => result.stdout.trim());
  const tmux = (...args) => command("tmux", ["-S", pane.socketPath, ...args]);
  try {
    const [info, tty] = await Promise.all([
      tmux("display-message", "-p", "-t", pane.paneId, "#{pane_id}\t#{pane_tty}\t#{session_id}"),
      command("/bin/ps", ["-p", String(pid), "-o", "tty="])
    ]);
    const [paneId, paneTty, sessionId] = info.split("\t");
    if (paneId !== pane.paneId || !sessionId || !paneTty || !tty)
      return;
    if (paneTty !== (tty.startsWith("/dev/") ? tty : "/dev/" + tty))
      return;
    const clients = (await tmux("list-clients", "-t", sessionId, "-F", "#{client_tty}").catch(() => "")).split(`
`).filter((value) => value.startsWith("/dev/"));
    const locator = {
      kind: "tmuxPane",
      ...pane,
      clientPid: pid,
      boundAtMs: Date.now(),
      ...clients.length === 1 ? { clientTty: clients[0] } : {}
    };
    return { locator, attached: clients.length > 0 };
  } catch {
    return;
  }
}

// src/agents/opencode/assistant-wire.ts
import { createConnection } from "net";

// src/shared/assistant/wire.ts
import { homedir } from "os";
import path2 from "path";
function assistantSocketPath(home = process.env.OHMYC_HOME) {
  return path2.join(home || path2.join(homedir(), ".config", "ohmyc"), "assistant-events.sock");
}
function encodeAssistantFrame(event) {
  return JSON.stringify({ ...event, v: 1 }) + `
`;
}

// src/agents/opencode/assistant-wire.ts
var opencodeKey = (sessionId) => ({ agent: "opencode", sessionId });
var maxFrameBytes = 1 << 20;
function connectAssistantSocket(options = {}) {
  let socket;
  let retry;
  let closed = false;
  let ready = false;
  let backlog = [];
  let backlogBytes = 0;
  function write(stream, line) {
    if (stream.writableLength + Buffer.byteLength(line) >= maxFrameBytes) {
      stream.destroy();
      return;
    }
    stream.write(line);
  }
  function connect() {
    if (closed)
      return;
    ready = false;
    const stream = createConnection(options.path ?? assistantSocketPath());
    socket = stream;
    stream.unref();
    const handshake = setTimeout(() => stream.destroy(), 5000);
    handshake.unref();
    stream.on("error", () => {});
    stream.once("close", () => {
      clearTimeout(handshake);
      socket = undefined;
      ready = false;
      backlog = [];
      backlogBytes = 0;
      if (!closed) {
        retry = setTimeout(connect, options.retryMs ?? 1500);
        retry.unref();
      }
    });
    stream.once("connect", async () => {
      try {
        const first = await options.snapshot?.();
        if (stream.destroyed)
          return;
        if (first)
          write(stream, encodeAssistantFrame(first));
        for (const line of backlog) {
          if (stream.destroyed)
            return;
          write(stream, line);
        }
        backlog = [];
        backlogBytes = 0;
        clearTimeout(handshake);
        if (stream.destroyed)
          return;
        ready = true;
        options.onReady?.();
      } catch {
        stream.destroy();
      }
    });
  }
  connect();
  return {
    connected: () => Boolean(socket && !socket.connecting && !socket.destroyed),
    send(event) {
      const stream = socket;
      if (!stream || stream.connecting || stream.destroyed)
        return false;
      const line = encodeAssistantFrame(event);
      const bytes = Buffer.byteLength(line);
      if (bytes >= maxFrameBytes)
        return false;
      if (ready) {
        write(stream, line);
        return !stream.destroyed;
      }
      if (backlogBytes + bytes >= maxFrameBytes) {
        stream.destroy();
        return false;
      }
      backlog.push(line);
      backlogBytes += bytes;
      return true;
    },
    close() {
      closed = true;
      clearTimeout(retry);
      socket?.destroy();
    }
  };
}

// src/agents/opencode/tui.ts
async function clientLocator() {
  if (!process.env.TMUX || !process.env.TMUX_PANE)
    return { kind: "attached" };
  const pane = tmuxPaneFromEnv(process.env);
  const binding = pane && await locateTmuxPane(pane, process.pid);
  return binding?.attached ? binding.locator : { kind: "none" };
}
var tui_default = {
  id: "ohmyc.timeline.tui",
  setup(ctx) {
    let bound;
    let checked;
    let checkedAt = 0;
    let sampling = false;
    let disposed = false;
    const current = () => {
      const route = ctx.ui.router.current();
      return route.type === "session" ? ctx.data.session.root(route.sessionID) : undefined;
    };
    const wire = connectAssistantSocket({ onReady: () => {
      checked = undefined;
      sample();
    } });
    function unbind() {
      if (!bound)
        return;
      const now = Date.now();
      if (wire.send({
        type: "clientBound",
        eventId: `tui:${process.pid}:${now}:close`,
        key: opencodeKey(bound),
        locator: { kind: "none" },
        occurredAtMs: now
      }))
        bound = undefined;
    }
    async function sample() {
      if (disposed || sampling || !wire.connected())
        return;
      sampling = true;
      try {
        const sessionId = current();
        if (sessionId !== bound)
          unbind();
        if (!sessionId) {
          checked = undefined;
          return;
        }
        const now = Date.now();
        if (sessionId === checked && now - checkedAt < 8000)
          return;
        checked = sessionId;
        checkedAt = now;
        const locator = await clientLocator();
        if (disposed || current() !== sessionId)
          return;
        if (locator.kind === "none") {
          unbind();
          return;
        }
        const session = ctx.data.session.get(sessionId);
        const occurredAtMs = Date.now();
        if (wire.send({
          type: "clientBound",
          eventId: `tui:${process.pid}:${occurredAtMs}:${sessionId}`,
          key: opencodeKey(sessionId),
          locator,
          title: session?.title,
          cwd: session?.location.directory ?? ctx.location?.directory,
          occurredAtMs
        }))
          bound = sessionId;
      } catch {
        return;
      } finally {
        sampling = false;
      }
    }
    const tick = setInterval(() => {
      sample();
    }, 200);
    tick.unref();
    return () => {
      disposed = true;
      clearInterval(tick);
      wire.close();
    };
  }
};
export {
  tui_default as default
};
