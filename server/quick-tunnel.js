// `serve --quick-tunnel`: a Cloudflare quick tunnel to this server, with no
// account or domain. cloudflared comes from npm, so nothing needs installing.
// The npm wrapper is pinned; the cloudflared it downloads on first use is the
// latest release.
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'

const PACKAGE = 'cloudflared@0.7.3'

// A quick tunnel's name is random hyphenated words, which keeps
// api.trycloudflare.com in an error message from matching.
const NAME = /https:\/\/([a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com)(?![\w.-])/

/**
 * Starts a tunnel to `origin`. `onName` gets the public hostname once
 * cloudflared announces it; `onExit` gets why cloudflared stopped, unless
 * `stop()` stopped it.
 */
export function startQuickTunnel(origin, { onName, onExit }) {
  // Run from the temp dir so a cloudflared in the caller's project is not the
  // one npx picks. npx and the wrapper pass SIGTERM on to cloudflared.
  const child = spawn('npx', ['--yes', PACKAGE, 'tunnel', '--no-autoupdate', '--url', origin],
    { cwd: tmpdir(), stdio: ['ignore', 'ignore', 'pipe'] })
  let named = false
  let stopped = false
  const log = []
  // Read to the end even once named, or cloudflared blocks when the pipe fills.
  createInterface({ input: child.stderr }).on('line', line => {
    if (named) return
    log.push(line)
    const name = line.match(NAME)?.[1]
    if (name) { named = true; onName(name) }
  })
  // 'close', not 'exit': by then every line of the log has been read.
  child.on('close', (code, signal) => {
    if (!stopped) onExit(`cloudflared exited (${code ?? signal})${named ? '' : `:\n${log.join('\n')}`}`)
  })
  return { stop() { stopped = true; child.kill() } }
}
