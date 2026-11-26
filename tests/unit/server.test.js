// The server is the session, so a fault has nowhere to go: there is no second
// copy of pi and restarting means losing it. These are the paths where one
// viewer could take the rest down with it.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { WebSocket } from 'ws'
import { createTerminalServer } from '../../server/index.js'
import { Mirror } from '../../server/mirror.js'
import { until } from '../until.js'

// Short: a Unix socket path is capped at 104 bytes on macOS.
const sockets = await mkdtemp(pathJoin(tmpdir(), 'afield-'))
after(() => rm(sockets, { recursive: true, force: true }))
let served = 0

const cleanups = new WeakMap()
const defer = (t, fn) => {
  let stack = cleanups.get(t)
  if (!stack) {
    stack = []
    cleanups.set(t, stack)
    t.after(async () => { while (stack.length) await stack.pop()() })
  }
  stack.push(fn)
}

const start = async (t, command = 'tests/fixtures/fake-pi.js', args = [], options = {}) => {
  const socketPath = pathJoin(sockets, `${++served}.sock`)
  const server = createTerminalServer({ socketPath, command, args, ...options })
  defer(t, () => server.http.listening && server.close())
  await new Promise(r => server.http.on('listening', r))
  return { server, url: `ws+unix://${socketPath}:/ws` }
}

/** Connect, handshake, and report the first screen output. */
const join = (url, handshake = { columns: 50, rows: 20 }) => new Promise(resolve => {
  const ws = new WebSocket(url, ['tty'])
  let output = 0
  let settled = false
  let deadline
  const finish = result => {
    if (settled) return
    settled = true
    clearTimeout(deadline)
    resolve(result)
  }
  deadline = setTimeout(() => ws.terminate(), 3_000)
  // terminate() before the handshake completes emits an error; unhandled, it crashes the runner.
  ws.on('error', () => finish({ code: null, output }))
  ws.on('open', () => ws.send(JSON.stringify(handshake)))
  ws.on('message', d => {
    const buf = Buffer.from(d)
    if (buf[0] !== 0x30) return
    output += buf.length - 1
    ws.close()
    finish({ code: null, output })
  })
  ws.on('close', code => finish({ code, output }))
})

test('a failed admission costs one viewer, not every viewer after it', async t => {
  const { url } = await start(t)
  const real = Mirror.prototype.snapshot
  defer(t, () => { Mirror.prototype.snapshot = real })
  let fail = true
  Mirror.prototype.snapshot = function (...a) {
    if (!fail) return real.apply(this, a)
    fail = false
    throw new Error('rigged')
  }
  const broken = await join(url)
  assert.equal(broken.code, 1011, 'the viewer whose snapshot failed is closed')
  assert.equal(broken.output, 0)

  // Admissions are serialized through one promise, so a rejection left
  // unhandled would skip the body for every viewer that followed.
  const after = await join(url)
  assert.equal(after.code, null, 'the next viewer stays connected')
  assert.ok(after.output > 0, 'the next viewer gets a screen')
})

test('a nonsense handshake closes that socket and nothing else', async t => {
  const { url } = await start(t)
  const bad = await join(url, { columns: 'wide', rows: null })
  assert.equal(bad.code, 1002)

  const good = await join(url)
  assert.ok(good.output > 0, 'a later viewer is unaffected')
})

test('a viewer is told which conversation it landed on before the screen', async t => {
  const dir = await mkdtemp(pathJoin(tmpdir(), 'afield-identity-'))
  defer(t, () => rm(dir, { recursive: true, force: true }))
  const identityPath = pathJoin(dir, 'afield-1.identity')
  const cwd = pathJoin(dir, 'project')
  await writeFile(identityPath, JSON.stringify({ id: 'conversation', cwd, at: 7 }))
  const saved = { identity: process.env.AFIELD_IDENTITY, process: process.env.AFIELD_PROCESS_ID }
  defer(t, () => {
    if (saved.identity === undefined) delete process.env.AFIELD_IDENTITY
    else process.env.AFIELD_IDENTITY = saved.identity
    if (saved.process === undefined) delete process.env.AFIELD_PROCESS_ID
    else process.env.AFIELD_PROCESS_ID = saved.process
  })
  process.env.AFIELD_IDENTITY = identityPath
  process.env.AFIELD_PROCESS_ID = 'process-1'
  const { url } = await start(t)
  const frames = []
  const ws = new WebSocket(url, ['tty'])
  defer(t, () => ws.close())
  await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail) })
  ws.on('message', d => frames.push(Buffer.from(d)))
  ws.send(JSON.stringify({ columns: 50, rows: 20 }))
  await until(() => frames.some(f => [0x30, 0x33].includes(f[0])), 'the first screen frame')

  // The child is the only sender, and the place is the first frame that
  // draws: after it the screen is already being committed to a conversation.
  const drew = frames.filter(f => [0x30, 0x33, 0x35].includes(f[0]))
  assert.equal(drew[0]?.[0], 0x35)
  assert.deepEqual(JSON.parse(drew[0].subarray(1).toString()), {
    id: 'conversation', cwd, at: 7, processId: 'process-1', name: 'project', path: cwd,
  })
})

test('shutting down does not wait on a viewer that has stopped answering', async t => {
  const { server, url } = await start(t)
  const ws = new WebSocket(url, ['tty'])
  await new Promise(resolve => ws.on('open', resolve))
  ws.send(JSON.stringify({ columns: 50, rows: 20 }))
  await settle(300)

  // A phone asleep behind a dead tunnel: the socket is up and never answers.
  // A close frame would wait 30s for a reply that is not coming, and an
  // upgraded socket holds http.close() open until it goes — so Ctrl-C hangs.
  ws._socket.pause()

  const began = Date.now()
  await server.close()
  assert.ok(Date.now() - began < 5_000, `close() took ${Date.now() - began}ms`)
})

test('a resize arriving after the program exits does not take the server down', async () => {
  const { Session } = await import('../../server/session.js')
  const session = new Session({ command: 'sh', args: ['-c', 'exit 0'], cols: 80, rows: 24 })
  session.viewers.add({ size: { cols: 40, rows: 12 } })
  await new Promise(resolve => { session.onExit = resolve })
  await settle(150)

  // Viewers outlive the program by however long their sockets take to close, so
  // a coalesced resize can land on a closed PTY — which throws EBADF from a
  // timer, where nothing can catch it and the process is the session.
  assert.doesNotThrow(() => session.fit())
})

/** Connect, ask for a size, and collect every grid the server reports. */
const viewer = (t, url, columns, rows) => {
  const seen = []
  const ws = new WebSocket(url, ['tty'])
  defer(t, () => ws.close())
  ws.on('open', () => ws.send(JSON.stringify({ columns, rows })))
  ws.on('message', d => {
    const buf = Buffer.from(d)
    if (buf[0] === 0x33) seen.push(JSON.parse(buf.subarray(1)))
  })
  return { seen, close: () => ws.close() }
}

const settle = (ms = 500) => new Promise(resolve => setTimeout(resolve, ms))

test('attach avoids a second snapshot reset on a grid change', async t => {
  const { url } = await start(t, 'sh', ['-c', 'printf ready; sleep 30'])
  const output = []
  const sizes = []
  const attach = new WebSocket(url, ['tty'])
  defer(t, () => attach.close())
  attach.on('open', () => attach.send(JSON.stringify({
    client: 'attach', columns: 80, rows: 24,
  })))
  attach.on('message', d => {
    const buf = Buffer.from(d)
    if (buf[0] === 0x30) output.push(buf.subarray(1))
    if (buf[0] === 0x33) sizes.push(JSON.parse(buf.subarray(1)))
  })
  await settle()
  assert.ok(output[0]?.toString().startsWith('\x1bc\x1b[3J'),
    'attach gets the normal replacement snapshot on its initial admission')

  viewer(t, url, 40, 12)
  await settle()
  assert.deepEqual(sizes.at(-1), { columns: 40, rows: 12 })
  assert.equal(output.slice(1).some(bytes => bytes.includes(Buffer.from('\x1bc'))), false,
    'a grid change does not clear attach scrollback with RIS')
})

test('the narrowest viewer sets the grid, and leaving hands it back', async t => {
  const { url } = await start(t)
  const wide = viewer(t, url, 100, 30)
  await settle()
  assert.deepEqual(wide.seen.at(-1), { columns: 100, rows: 30 }, 'alone, a viewer gets what it asked for')

  const narrow = viewer(t, url, 40, 12)
  await settle()
  assert.deepEqual(narrow.seen.at(-1), { columns: 40, rows: 12 })
  assert.deepEqual(wide.seen.at(-1), { columns: 40, rows: 12 }, 'the wide viewer is told it lost')

  narrow.close()
  await settle()
  assert.deepEqual(wide.seen.at(-1), { columns: 100, rows: 30 }, 'and told again when it wins it back')
})

/** Render everything a viewer is sent, the way the phone's core would. */
const rendering = async (t, url) => {
  const { WasmBridge } = await import('@wterm/core')
  const core = await WasmBridge.load()
  core.init(80, 24)
  const ws = new WebSocket(url, ['tty'])
  defer(t, () => ws.close())
  ws.on('open', () => ws.send(JSON.stringify({ columns: 80, rows: 24 })))
  ws.on('message', d => {
    const buf = Buffer.from(d)
    if (buf[0] === 0x30) core.writeRaw(buf.subarray(1))
    if (buf[0] === 0x33) {
      const { columns, rows } = JSON.parse(buf.subarray(1))
      if (columns !== core.getCols() || rows !== core.getRows()) core.resize(columns, rows)
    }
  })
  // Oldest first: wterm numbers saved rows newest to oldest.
  const history = () => Array.from({ length: core.getScrollbackCount() }, (_, i) =>
    Array.from({ length: core.getCols() }, (_, x) =>
      String.fromCodePoint(core.getScrollbackCell(i, x).char || 32)).join('').trimEnd()).reverse()
  return { history, close: () => ws.close() }
}

test('a resize leaves every viewer with the same history, whenever it joined', async t => {
  // Print a page of history and go quiet, so nothing redraws over the evidence.
  const lines = Array.from({ length: 60 }, (_, n) => `L${String(n).padStart(3, '0')}:${'x'.repeat(70)}`)
  const { url } = await start(t, 'sh', ['-c', `printf '%s\\n' ${lines.join(' ')}; sleep 30`])

  const early = await rendering(t, url)
  await settle()

  // A narrower viewer takes the grid. A viewer left to reflow its own history
  // can diverge from one sent the mirror's screen.
  viewer(t, url, 50, 20)
  await settle()
  await settle()

  const late = await rendering(t, url)

  // Poll rather than sample: both viewers are being served through the same
  // serialized queue, so agreement is what matters, not the instant it arrives.
  await until(() => JSON.stringify(early.history()) === JSON.stringify(late.history()), 'agreement').catch(() => {})
  assert.deepEqual(early.history(), late.history(),
    'a viewer resized into the grid and one that arrived at it never agree')
})

test('a full history of dense colour on a wide grid still reaches a joining viewer', async t => {
  // The heaviest a snapshot gets: every line of the default history at full
  // width with a colour change every four cells, as a diff or highlighted code
  // has. It goes out as one chunk, so the backlog limit has to hold all of it.
  // The program waits for a key so it prints at the grid the viewer asked for.
  const program = `process.stdin.once('data', () => {
    let line = ''
    for (let c = 0; c < 196; c += 4) line += '\\x1b[38;5;' + (16 + c) + 'mabcd'
    for (let i = 0; i < 10100; i++) process.stdout.write(line + '\\x1b[0m\\r\\n')
    process.stdout.write('ALL-PRINTED')
  })
  setInterval(() => {}, 1000)`
  const { url } = await start(t, process.execPath, ['-e', program])
  const handshake = JSON.stringify({ columns: 200, rows: 50 })
  let columns = 0, tail = ''
  const first = new WebSocket(url, ['tty'])
  defer(t, () => first.close())
  first.on('open', () => first.send(handshake))
  first.on('message', d => {
    const buf = Buffer.from(d)
    if (buf[0] === 0x33) columns = JSON.parse(buf.subarray(1)).columns
    if (buf[0] === 0x30) tail = (tail + buf.subarray(1).toString('latin1')).slice(-64)
  })
  await until(() => columns === 200, 'the 200-column grid')
  first.send(Buffer.from('0\r'))
  await until(() => tail.includes('ALL-PRINTED'), 'the program to finish printing', 30_000)

  let snapshot = 0, closed = null
  const late = new WebSocket(url, ['tty'])
  defer(t, () => late.close())
  late.on('open', () => late.send(handshake))
  late.on('close', code => { closed = code })
  late.on('message', d => { if (Buffer.from(d)[0] === 0x30) snapshot = Math.max(snapshot, d.length) })
  await until(() => snapshot > 0 || closed !== null, 'the snapshot or a refusal')
  assert.equal(closed, null, 'the joining viewer was cut loose instead of sent the screen')
  // The size is part of the assertion: a fixture that stopped being heavy
  // would pass without testing anything.
  assert.ok(snapshot > 5 * 1024 * 1024, `the snapshot was only ${snapshot} bytes`)
})
