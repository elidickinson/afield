// One session's child process: server/registry.js forks this to serve one
// PTY on a Unix socket (server/index.js). Nothing outside the supervisor's own
// process tree is meant to run it.
import { createTerminalServer } from './index.js'

const [socketPath, cwd, scrollback, command, ...args] = process.argv.slice(2)

const server = createTerminalServer({
  socketPath,
  cwd,
  scrollback: Number(scrollback),
  command,
  args,
  // A session this holds ending — pi exiting on its own — is the session
  // ending, same as it always was; the supervisor learns of it when this
  // process exits and its socket stops answering.
  onExit: ({ exitCode }) => server.close().then(() => process.exit(exitCode ?? 0)),
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close().then(() => process.exit(0)))
}
// The registry spawns this over fork(), which wires up an IPC channel for
// nothing else but this: the channel closing is how a child notices the
// supervisor is gone even when it never got the chance to ask nicely first
// (a crash, or a signal aimed at the wrong pid) — the one case a plain
// SIGTERM/SIGINT handler cannot cover, since nothing sent one.
process.on('disconnect', () => server.close().then(() => process.exit(0)))
