// @bun
// src/opencode/tui.ts
import { execFile } from "child_process";
import path2 from "path";
import { promisify } from "util";

// src/opencode/assistant-wire.ts
import { createConnection } from "net";

// hooks/assistant/wire.mjs
import { homedir } from "os";
import path from "path";
function assistantSocketPath(home = process.env.OHMYC_HOME) {
  return path.join(home || path.join(homedir(), ".config", "ohmyc"), "assistant-events.sock");
}
function encodeAssistantFrame(event) {
  return JSON.stringify({ ...event, v: 1 }) + `
`;
}

// src/opencode/assistant-wire.ts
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

// src/opencode/tui.ts
var exec = promisify(execFile);
async function locateTmuxPane(env, pid) {
  const socketPath = /^(.+),\d+,\d+$/.exec(env.TMUX ?? "")?.[1];
  const pane = env.TMUX_PANE;
  if (!socketPath || !path2.isAbsolute(socketPath) || !pane || !/^%\d+$/.test(pane))
    return { kind: "none" };
  const command = (program, args) => exec(program, args, { timeout: 750 }).then((result) => result.stdout.trim());
  const tmux = (...args) => command("tmux", ["-S", socketPath, ...args]);
  try {
    const [paneInfo, ttyName] = await Promise.all([
      tmux("display-message", "-p", "-t", pane, "#{pane_id}\t#{pane_tty}\t#{session_id}"),
      command("ps", ["-o", "tty=", "-p", String(pid)])
    ]);
    const [paneId, paneTty, sessionId] = paneInfo.split("\t");
    const tty = ttyName.startsWith("/dev/") ? ttyName : `/dev/${ttyName}`;
    if (paneId !== pane || !paneTty || paneTty !== tty || !sessionId)
      return { kind: "none" };
    const clients = (await tmux("list-clients", "-t", sessionId, "-F", "#{client_tty}").catch(() => "")).split(`
`).filter((value) => value.startsWith("/dev/"));
    if (clients.length === 0)
      return { kind: "none" };
    return {
      kind: "tmuxPane",
      socketPath,
      paneId,
      clientPid: pid,
      ...clients.length === 1 ? { clientTty: clients[0] } : {},
      boundAtMs: Date.now()
    };
  } catch {
    return { kind: "none" };
  }
}
var tui_default = {
  id: "ohmyc.timeline.tui",
  setup(ctx) {
    const inTmux = Boolean(process.env.TMUX && process.env.TMUX_PANE);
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
        const locator = inTmux ? await locateTmuxPane(process.env, process.pid) : { kind: "attached" };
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
  locateTmuxPane,
  tui_default as default
};
