// The quick tunnel against a stand-in npx: which line names the tunnel, and
// what is said when cloudflared gives up.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startQuickTunnel } from '../../server/quick-tunnel.js'

/** What a tunnel reports when its `npx` prints `lines` on stderr and exits. */
const tunnelWith = async lines => {
  const dir = await mkdtemp(join(tmpdir(), 'afield-npx-'))
  const path = process.env.PATH
  await writeFile(join(dir, 'npx'), `#!/bin/sh\ncat >&2 <<'EOF'\n${lines}\nEOF\nexit 1\n`)
  await chmod(join(dir, 'npx'), 0o755)
  process.env.PATH = `${dir}:${path}`
  try {
    let name
    const detail = await new Promise(resolve =>
      startQuickTunnel('http://127.0.0.1:1', { onName: found => { name = found }, onExit: resolve }))
    return { name, detail }
  } finally {
    process.env.PATH = path
    await rm(dir, { recursive: true, force: true })
  }
}

test('the announced name is the one taken, not lookalikes in the log', async () => {
  const { name, detail } = await tunnelWith([
    'ERR failed: Post "https://api.trycloudflare.com/tunnel"',
    'INF see https://not-this.trycloudflare.com.example.net',
    'INF |  https://bright-river-moon.trycloudflare.com  |',
  ].join('\n'))
  assert.equal(name, 'bright-river-moon.trycloudflare.com')
  assert.equal(detail, 'cloudflared exited (1)')
})

test('a tunnel that gives up before it has a name says why', async () => {
  const { name, detail } = await tunnelWith('ERR 429 Too Many Requests')
  assert.equal(name, undefined)
  assert.equal(detail, 'cloudflared exited (1):\nERR 429 Too Many Requests')
})
