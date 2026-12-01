// The supervisor: what used to be "switching" is now "which of several
// sessions, kept running in the background, is this viewer looking at" — so
// these are the tests for background persistence and concurrent sessions that
// used to live in server.test.js's switching section.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { createSupervisor } from '../../server/supervisor.js'
import { until } from '../until.js'

const fakePi = fileURLToPath(new URL('../fixtures/fake-pi.js', import.meta.url))
const fakeShell = fileURLToPath(new URL('../fixtures/fake-shell.sh', import.meta.url))

// LIFO per-test cleanup so viewers close before the supervisor, and the
// supervisor closes before temp directories are deleted.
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

/** A store like pi's, one session file per (folder, id) pair. */
const storeFor = async (t, entries) => {
  const root = await realpath(await mkdtemp(pathJoin(tmpdir(), 'afield-sup-')))
  defer(t, () => rm(root, { recursive: true, force: true }))
  const sessionDir = pathJoin(root, 'sessions')
  await mkdir(sessionDir)
  for (const { name, id, parent } of entries) {
    const cwd = pathJoin(root, name)
    await mkdir(cwd, { recursive: true })
    const dir = pathJoin(sessionDir, `-${cwd.replaceAll('/', '-')}-`)
    await mkdir(dir, { recursive: true })
    const header = { type: 'session', version: 3, id, cwd }
    if (parent) header.parentSession = pathJoin(dir, `${parent}.jsonl`)
    await writeFile(pathJoin(dir, `${id}.jsonl`), `${JSON.stringify(header)}\n`)
  }
  return {
    root, sessionDir, at: name => pathJoin(root, name),
    file: (name, id) => pathJoin(sessionDir, `-${pathJoin(root, name).replaceAll('/', '-')}-`, `${id}.jsonl`),
  }
}

const start = async (t, { sessionDir, cap, command = fakePi, args = [], shell, noPi, pingMs, childReadyMs, cli, key, theme, onPaired }) => {
  const supervisor = createSupervisor({
    port: 0, bind: '127.0.0.1', pi: noPi ? undefined : { command, args }, shell, sessionMain: cli, sessionDir, cap, pingMs, childReadyMs, key, theme, onPaired,
  })
  defer(t, () => supervisor.http.listening && supervisor.close())
  await new Promise(r => supervisor.http.on('listening', r))
  const { port } = supervisor.http.address()
  const page = `http://127.0.0.1:${port}`
  const places = (query = '') => fetch(`${page}/places${query}`).then(r => r.json())
  const postStart = body => fetch(`${page}/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { supervisor, base: `ws://127.0.0.1:${port}/ws`, page, places, postStart }
}

/** Join a session, collecting its screen output as text. */
const join = (t, base, id, { columns = 50, rows = 20, cwd, processId } = {}) => {
  const query = [processId && `process=${processId}`, id && `session=${id}`, cwd && `cwd=${encodeURIComponent(cwd)}`].filter(Boolean).join('&')
  const ws = new WebSocket(`${base}?${query}`, ['tty'])
  defer(t, () => ws.close())
  let output = ''
  const opened = new Promise(resolve => ws.on('open', () => {
    ws.send(JSON.stringify({ columns, rows }))
    resolve()
  }))
  const closeDetails = new Promise(resolve => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })))
  const closed = closeDetails.then(({ code }) => code)
  ws.on('message', d => { if (Buffer.from(d)[0] === 0x30) output += Buffer.from(d).subarray(1).toString() })
  return {
    opened, closed, closeDetails, ws,
    get output() { return output },
    send: text => ws.send(Buffer.concat([Buffer.from([0x30]), Buffer.from(text)])),
    close: () => ws.close(),
  }
}

const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms))

/** How many children the supervisor's registry is holding. */
const registryRunning = supervisor => supervisor.registry.running().length

test('joining a known session spawns it and serves its screen', async t => {
  const store = await storeFor(t, [{ name: 'target-project', id: 'a' }])
  const { base } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'a')
  await viewer.opened
  // fake-pi draws its own cwd, so the screen says where the program landed.
  await until(() => viewer.output.includes('target-project'), 'the session\'s own folder')
})

test('joining an id the server never listed is refused', async t => {
  const store = await storeFor(t, [{ name: 'known', id: 'a' }])
  const { base } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'not-a-real-id')
  assert.equal(await viewer.closed, 4004)
})

test('a session that cannot be reached is refused with its own code', async t => {
  const store = await storeFor(t, [{ name: 'known', id: 'a' }])
  // A child that is running but never listens: the join waits, gives up,
  // and says so distinctly from a conversation that does not exist.
  const cli = pathJoin(store.root, 'silent-cli.js')
  await writeFile(cli, 'setInterval(() => {}, 1_000)\n')
  const { supervisor, base } = await start(t, { sessionDir: store.sessionDir, cli, childReadyMs: 300 })
  const viewer = join(t, base, 'a')
  const { code, reason } = await viewer.closeDetails
  // The server stamps a leave when its side of the close lands, which can be
  // after the client has seen its own.
  await settle()
  const [child] = supervisor.registry.running()
  assert.equal(code, 4005)
  assert.match(reason, /could not reach/)
  // A join that never attached leaves what it did not see unread.
  assert.equal(child.seenAt, child.joinedAt)
})

test('two sessions run at once, each its own screen', async t => {
  const store = await storeFor(t, [{ name: 'alpha', id: 'a' }, { name: 'beta', id: 'b' }])
  const { base } = await start(t, { sessionDir: store.sessionDir })
  const a = join(t, base, 'a')
  const b = join(t, base, 'b')
  await Promise.all([a.opened, b.opened])
  await until(() => a.output.includes('alpha'), 'the first session\'s folder')
  await until(() => b.output.includes('beta'), 'the second session\'s folder')
  assert.equal(a.output.includes('beta'), false, 'one session\'s screen does not leak into the other\'s')
  assert.equal(b.output.includes('alpha'), false)
})

test('GET /places?running=1 orders quietest first, watched or not', async t => {
  const store = await storeFor(t, [{ name: 'one', id: 'a' }, { name: 'two', id: 'b' }, { name: 'three', id: 'c' }])
  const { supervisor, base, places } = await start(t, { sessionDir: store.sessionDir })
  const watched = join(t, base, 'a')
  await watched.opened
  for (const [id, name] of [['b', 'two'], ['c', 'three']]) {
    const viewer = join(t, base, id)
    await viewer.opened
    await until(() => viewer.output.includes(name), `session ${name} to be running`)
    viewer.close()
    await viewer.closed
  }
  const children = Object.fromEntries(supervisor.registry.running().map(child => [child.sessionId, child]))
  const future = Date.now() + 60_000
  children.a.lastOutputAt = future + 10
  children.b.lastOutputAt = future + 30
  children.c.lastOutputAt = future + 20
  const { sessions } = await places('?running=1')
  assert.equal(typeof sessions[0].startedAt, 'number')
  assert.deepEqual(sessions.map(s => s.id), ['a', 'c', 'b'])
  assert.deepEqual(sessions.map(s => s.active), [future + 10, future + 20, future + 30])
  assert.equal(sessions[0].viewers, 1, 'the watched session is not held back')
})

test('GET /places lists every session and which ones are running', async t => {
  const store = await storeFor(t, [{ name: 'alpha', id: 'a' }, { name: 'beta', id: 'b' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir })
  const a = join(t, base, 'a')
  await a.opened
  await until(() => a.output.length > 0, 'the joined session to be up')

  const { sessions } = await places()
  // beta holds the newer transcript, so only a running-first list puts the
  // joined alpha on top.
  assert.equal(sessions[0].id, 'a', 'the running session is listed first')
  const byId = Object.fromEntries(sessions.map(s => [s.id, s]))
  assert.equal(byId.a.running, true, 'the session that was joined is running')
  assert.equal(byId.a.viewers, 1, 'the open join is counted')
  assert.equal(byId.b.running, false, 'the one nobody joined is not')
  assert.equal(byId.b.viewers, 0, 'an unjoined session has no viewers')

  // The exact-id answer of a running listed session reads the same way.
  const named = await places('?id=a')
  assert.equal(named.sessions[0].running, true)
  assert.equal(named.sessions[0].viewers, 1)
})

test('a rebound name cannot read the session list or browse folders', async t => {
  const store = await storeFor(t, [{ name: 'alpha', id: 'a' }])
  const { page } = await start(t, { sessionDir: store.sessionDir })
  // Both headers say evil.example: what DNS rebinding produces, and
  // same-origin to the browser, so only the Host clause of the gate stops it.
  // fetch() drops a custom Host, so this asks over raw http.
  const rebound = { origin: 'http://evil.example', host: 'evil.example' }
  const status = path => new Promise(resolve =>
    http.get(`${page}${path}`, { headers: rebound }, res => { res.resume(); resolve(res.statusCode) }))
  assert.equal(await status('/places'), 403)
  assert.equal(await status(`/subfolders?cwd=${encodeURIComponent(store.root)}`), 403)
  assert.equal((await fetch(`${page}/places`)).status, 200, 'a caller without Origin still lists')
})

test('a turn that ends while unwatched is working, then unread in both listings', async t => {
  const store = await storeFor(t, [{ name: 'live', id: 'a' }, { name: 'saved', id: 'b' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'a')
  const running = async () => (await places('?running=1')).sessions[0]
  await viewer.opened
  await until(() => viewer.output.length > 0, 'the session to be running')
  viewer.send('/turn 1000\r')
  await until(async () => (await running()).working, 'the turn to start')
  viewer.close()
  await viewer.closed
  assert.equal((await running()).unread, false, 'not unread while still working')

  await until(async () => !(await running()).working, 'the turn to end')
  assert.equal((await running()).unread, true)
  const byId = Object.fromEntries((await places()).sessions.map(s => [s.id, s]))
  assert.equal(byId.a.unread, true)
  assert.equal('unread' in byId.b, false)
})

test('a turn that ends while watched stays read after leaving', async t => {
  const store = await storeFor(t, [{ name: 'work', id: 'a' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'a')
  const running = async () => (await places('?running=1')).sessions[0]
  await viewer.opened
  await until(() => viewer.output.length > 0, 'the session to be running')
  viewer.send('/turn 200\r')
  await until(async () => (await running()).working, 'the turn to start')
  await until(async () => !(await running()).working, 'the turn to end')
  viewer.close()
  await viewer.closed
  assert.equal((await running()).unread, false)
})

test('blocking on a dialog while unwatched is unread', async t => {
  const store = await storeFor(t, [{ name: 'work', id: 'a' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'a')
  const running = async () => (await places('?running=1')).sessions[0]
  await viewer.opened
  await until(() => viewer.output.length > 0, 'the session to be running')
  viewer.send('/block 2000\r')
  await until(async () => (await running()).working, 'the run to start')
  viewer.close()
  await viewer.closed

  await until(async () => (await running()).unread, 'the dialog to count as stopped')
  assert.equal((await running()).working, false)
  await until(async () => (await running()).working, 'the run to go on after the dialog')
  assert.equal((await running()).unread, false)
})

test('a dialog opening on an idle pi while unwatched is unread', async t => {
  const store = await storeFor(t, [{ name: 'work', id: 'a' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'a')
  const running = async () => (await places('?running=1')).sessions[0]
  await viewer.opened
  await until(() => viewer.output.length > 0, 'the session to be running')
  viewer.send('/ask 500\r')
  viewer.close()
  await viewer.closed

  await until(async () => (await running()).unread, 'the dialog to count as stopped')
  assert.equal((await running()).working, false)
})

test('/places hides forks from the list but answers them by exact id', async t => {
  const store = await storeFor(t, [{ name: 'main', id: 'a' }, { name: 'main', id: 'b', parent: 'a' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir })
  const { sessions } = await places()
  assert.deepEqual(sessions.map(s => s.id), ['a'], 'the fork is not a row of the list')

  const exact = await places('?id=b')
  assert.deepEqual(exact.sessions.map(s => s.id), ['b'], 'the fork is answered by id')
  assert.equal(exact.sessions[0].cwd, store.at('main'))
  assert.equal(exact.more, false)

  const missing = await places('?id=zzz')
  assert.deepEqual(missing.sessions, [], 'an unknown id is an empty answer, not an error')
  const junk = await places('?id=..%2Fescape')
  assert.deepEqual(junk.sessions, [], 'an id outside the id shape is an empty answer, not an error')

  // Joined, the fork reads like any row: running, and watched.
  const viewer = join(t, base, 'b', { cwd: store.at('main') })
  await viewer.opened
  await until(() => viewer.output.includes('main'), 'the forked session to be served')
  const running = await places('?id=b')
  assert.equal(running.sessions[0].running, true)
  assert.equal(running.sessions[0].viewers, 1)
})

test('same conversation id in two folders keeps viewers and PTYs separate', async t => {
  const store = await storeFor(t, [{ name: 'one', id: 'a' }, { name: 'two', id: 'a' }])
  const { supervisor, base, places } = await start(t, { sessionDir: store.sessionDir })
  const second = join(t, base, 'a', { cwd: store.at('two') })
  await second.opened
  await until(() => second.output.includes('two'), 'the selected folder to be served')

  let { sessions } = await places()
  let byCwd = Object.fromEntries(sessions.map(s => [s.cwd, s]))
  assert.equal(byCwd[store.at('one')].viewers, 0)
  assert.equal(byCwd[store.at('two')].viewers, 1)

  const first = join(t, base, 'a', { cwd: store.at('one') })
  await first.opened
  await until(() => first.output.includes('one') && second.output.includes('two'), 'each folder to serve its own screen')
  ;({ sessions } = await places())
  byCwd = Object.fromEntries(sessions.map(s => [s.cwd, s]))
  assert.equal(byCwd[store.at('one')].viewers, 1)
  assert.equal(byCwd[store.at('two')].viewers, 1)
  assert.equal(new Set(sessions.map(s => s.processId)).size, 2)
  assert.equal(registryRunning(supervisor), 2)
})

test('/places pages rows and still shows an unpaged caller every running session', async t => {
  // `afield end` reads this with no window and must never be looking at a
  // list that omits a running one, so the window is the phone's alone.
  const store = await storeFor(t, [{ name: 'one', id: 'a' }, { name: 'two', id: 'b' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'b', { cwd: store.at('two') })
  await viewer.opened
  await until(() => viewer.output.includes('two'), 'the session to be running')

  const first = await places('?limit=1')
  assert.equal(first.more, true, 'one row held back from the first page')
  const second = await places(`?offset=${first.offset}&limit=1`)
  assert.equal(second.more, false)
  assert.deepEqual([...first.sessions, ...second.sessions].map(s => s.cwd).sort(),
    [store.at('one'), store.at('two')], 'the two pages hold the two rows')

  const everything = await places()
  assert.equal(everything.more, false, 'no window means nothing is held back')
  assert.deepEqual(everything.sessions.filter(s => s.running).map(s => s.cwd), [store.at('two')])
})

test('a conversation past the newest fifty is still joined by id', async t => {
  // A join names one conversation; which window of the list it fell in is not
  // a question it should have to answer.
  const store = await storeFor(t, [{ name: 'work', id: 'old' }])
  const { base } = await start(t, { sessionDir: store.sessionDir })
  const dir = pathJoin(store.sessionDir, `-${store.at('work').replaceAll('/', '-')}-`)
  const old = Date.UTC(2020, 0, 1)
  await utimes(pathJoin(dir, 'old.jsonl'), old, old)
  for (let i = 0; i < 52; i++) {
    await writeFile(pathJoin(dir, `noise-${i}.jsonl`),
      `${JSON.stringify({ type: 'session', version: 3, id: `noise-${i}`, cwd: store.at('work') })}\n`)
  }
  const viewer = join(t, base, 'old', { cwd: store.at('work') })
  await viewer.opened
  await until(() => viewer.output.includes('work'), 'the old conversation to serve its screen')
})

test('DELETE ends one running session and closes its viewer', async t => {
  const store = await storeFor(t, [{ name: 'work', id: 'a' }])
  const { supervisor, base, page, places } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'a')
  await viewer.opened
  await until(() => viewer.output.length > 0, 'the joined session to be up')
  await until(async () => (await places()).sessions.find(s => s.id === 'a')?.viewers === 1,
    'the viewer to appear in the list')

  const { sessions } = await places()
  const processId = sessions.find(s => s.id === 'a').processId
  const refused = await fetch(`${page}/terminal?process=${processId}`, {
    method: 'DELETE', headers: { origin: 'https://attacker.example' },
  })
  assert.equal(refused.status, 403)
  assert.equal(registryRunning(supervisor), 1)

  const ended = await fetch(`${page}/terminal?process=${processId}`, { method: 'DELETE' })
  assert.equal(ended.status, 200)
  assert.deepEqual(await ended.json(), { ended: processId })
  await until(() => registryRunning(supervisor) === 0, 'the child to exit')
  assert.equal(await viewer.closed, 1001, 'the connected viewer sees the session end')
  assert.equal((await viewer.closeDetails).reason, 'ended by a terminal')

  assert.equal((await fetch(`${page}/terminal?process=${processId}`, { method: 'DELETE' })).status, 404)
  assert.equal((await fetch(`${page}/terminal`, { method: 'DELETE' })).status, 404)
  // A phone that slept through the end, asking for it and its conversation.
  assert.equal(await join(t, base, 'a', { processId, cwd: store.at('work') }).closed, 4004)
})

test('after a restart, a process from the last run reopens its conversation', async t => {
  const store = await storeFor(t, [{ name: 'work', id: 'a' }])
  const first = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, first.base, 'a')
  await until(() => registryRunning(first.supervisor) === 1, 'the first run\'s session')
  const [old] = first.supervisor.registry.running()
  await first.supervisor.close()
  await viewer.closed

  const second = await start(t, { sessionDir: store.sessionDir })
  // Without the conversation there is nothing to reopen.
  assert.equal(await join(t, second.base, null, { processId: old.processId }).closed, 4004)
  const back = join(t, second.base, 'a', { processId: old.processId, cwd: store.at('work') })
  await until(() => back.output.includes('work'), 'the conversation reopened')
  const [now] = second.supervisor.registry.running()
  assert.notEqual(now.processId, old.processId)
  assert.equal(second.supervisor.registry.current(now).id, 'a')
})

test('pi exiting on its own reports a neutral close reason', async t => {
  const store = await storeFor(t, [{ name: 'work', id: 'a' }])
  const { base } = await start(t, { sessionDir: store.sessionDir })
  const viewer = join(t, base, 'a')
  await viewer.opened
  await until(() => viewer.output.includes('work'), 'the session to be up')
  viewer.send('/quit\r')
  const closed = await viewer.closeDetails
  assert.equal(closed.code, 1001)
  assert.equal(closed.reason, 'pi exited')
})

test('a full pool refuses a join rather than ending a watched session', async t => {
  // Cap one, one session up and still on somebody's screen: the join that
  // would need the room is refused instead, and the viewer keeps what it has.
  const store = await storeFor(t, [{ name: 'one', id: 'a' }, { name: 'two', id: 'b' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir, cap: 1 })
  const a = join(t, base, 'a')
  await a.opened
  await until(() => a.output.includes('one'), 'the first session up')

  const b = join(t, base, 'b')
  const { code, reason } = await b.closeDetails
  assert.equal(code, 4006, 'the join is refused rather than anything being ended')
  assert.equal(reason, '1 sessions are running (the limit); end one first')
  const { sessions } = await places()
  assert.equal(sessions.find(s => s.id === 'a').running, true, 'the watched session is untouched')
  a.send('hello\r')
  await until(() => a.output.includes('ok: 5 chars'), 'the viewer still has its terminal')
})

test('/start begins a session in any directory that exists', async t => {
  const store = await storeFor(t, [{ name: 'listed', id: 'a' }])
  const { supervisor, base, postStart } = await start(t, { sessionDir: store.sessionDir })
  const fresh = await mkdtemp(pathJoin(tmpdir(), 'afield-new-'))
  defer(t, () => rm(fresh, { recursive: true, force: true }))
  // A folder that does not exist is refused, spawning nothing.
  const refused = await postStart({ cwd: pathJoin(store.root, 'elsewhere') })
  assert.equal(refused.status, 422)
  assert.equal(registryRunning(supervisor), 0)

  // A folder that was never a place and is not this server's own still
  // spawns: `afield new` runs it in any project folder the user is in.
  const ok = await postStart({ cwd: fresh })
  assert.equal(ok.status, 200)
  const { id, cwd, processId } = await ok.json()
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.equal(cwd, await realpath(fresh))
  const viewer = join(t, base, id, { processId })
  await viewer.opened
  await until(() => viewer.output.length > 0, 'the started session serves its screen')

  // A folder the listing offers still works as it always did.
  const listed = await postStart({ cwd: store.at('listed') })
  assert.equal(listed.status, 200)
})

test('/start runs a login shell when asked, and only a kind this server offers', async t => {
  const store = await storeFor(t, [{ name: 'listed', id: 'a' }])
  const { supervisor, base, places, postStart } = await start(t, { sessionDir: store.sessionDir, shell: fakeShell })
  const refused = await postStart({ cwd: store.at('listed'), kind: 'htop' })
  assert.equal(refused.status, 422)
  assert.equal(registryRunning(supervisor), 0)

  const ok = await postStart({ cwd: store.at('listed'), kind: 'shell' })
  assert.equal(ok.status, 200)
  const { id, processId } = await ok.json()
  const viewer = join(t, base, id, { processId })
  await viewer.opened
  // The shell says what it was given: -l, and none of pi's flags.
  await until(() => /fake-shell ready: -l\x1b/.test(viewer.output), 'the shell having run')

  // The list says what can be started, and which running row is a terminal.
  const listed = await places()
  assert.deepEqual(listed.kinds, ['pi', 'shell'])
  const row = listed.sessions.find(s => s.processId === processId)
  assert.equal(row.kind, 'shell')
  assert.match(row.label, /^(fake-shell\.sh|sleep) · listed$/)
})

test('a shell session is labeled by its foreground program when one is running', async t => {
  const store = await storeFor(t, [{ name: 'listed', id: 'a' }])
  const { supervisor, base, places, postStart } = await start(t, { sessionDir: store.sessionDir, shell: fakeShell })
  const ok = await postStart({ cwd: store.at('listed'), kind: 'shell' })
  assert.equal(ok.status, 200)
  const { id, processId } = await ok.json()
  const viewer = join(t, base, id, { processId })
  await viewer.opened
  await until(() => viewer.output.includes('fake-shell ready'), 'the shell having run')

  // fake-shell.sh execs sleep, so the worker's foreground poll reports `sleep`.
  await until(async () => (await places('?running=1')).sessions[0]?.label === 'sleep · listed',
    'the foreground program to replace the shell name')
  const listed = await places()
  assert.equal(listed.sessions.find(s => s.processId === processId).label, 'sleep · listed')

  // Switching back to another foreground program updates the label too.
  supervisor.registry.child(processId).proc.emit('message', { afield: 'foreground', name: 'zsh' })
  assert.equal((await places('?running=1')).sessions[0].label, 'zsh · listed')
})

test('a server with no pi lists no conversations and starts only terminals', async t => {
  const store = await storeFor(t, [{ name: 'saved', id: 'a' }])
  const { supervisor, base, places, postStart } = await start(t, { sessionDir: store.sessionDir, shell: fakeShell, noPi: true })
  const listed = await places()
  assert.deepEqual(listed.kinds, ['shell'])
  assert.deepEqual(listed.sessions, [])
  assert.equal((await postStart({ cwd: store.at('saved') })).status, 422)
  assert.equal(await join(t, base, 'a').closed, 4004)
  assert.equal(registryRunning(supervisor), 0)

  const ok = await postStart({ cwd: store.at('saved'), kind: 'shell' })
  assert.equal(ok.status, 200)
  const viewer = join(t, base, null, { processId: (await ok.json()).processId })
  await until(() => viewer.output.includes('fake-shell ready'), 'the shell having run')
})

test('a /start body that is not JSON is refused, and the server stays up', async t => {
  const store = await storeFor(t, [{ name: 'listed', id: 'a' }])
  const { page } = await start(t, { sessionDir: store.sessionDir })
  for (const body of ['not json', JSON.stringify({ cwd: 5 })]) {
    const res = await fetch(`${page}/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    assert.equal(res.status, 422)
  }
  assert.equal((await fetch(`${page}/places`)).status, 200)
})

test('/start answers 503 when the server cannot spawn at all', async t => {
  // spawn() refusing outright is the machine failing, not the request: it says
  // so as a 503 to retry later, where a bare 500 would blame the request. A
  // command line longer than the OS will exec makes the fork itself fail,
  // which is the same path as running out of file descriptors.
  const store = await storeFor(t, [{ name: 'listed', id: 'a' }])
  const { supervisor, postStart } = await start(t, { sessionDir: store.sessionDir, cli: pathJoin(tmpdir(), 'x'.repeat(2 * 1024 * 1024)) })
  const res = await postStart({ cwd: store.at('listed') })
  assert.equal(res.status, 503)
  assert.match(await res.text(), /cannot start a terminal/)
  assert.equal(registryRunning(supervisor), 0)
})

test('/subfolders lists the folders inside one and refuses one that is gone', async t => {
  const store = await storeFor(t, [{ name: 'listed', id: 'a' }])
  const { page } = await start(t, { sessionDir: store.sessionDir })
  const deep = pathJoin(store.at('listed'), 'deep')
  await mkdir(deep)
  const found = await fetch(`${page}/subfolders?cwd=${encodeURIComponent(store.at('listed'))}`).then(r => r.json())
  assert.equal(found.cwd, store.at('listed'))
  assert.deepEqual(found.dirs, [deep])
  assert.equal(found.parent, store.root)

  const missing = await fetch(`${page}/subfolders?cwd=${encodeURIComponent(pathJoin(store.root, 'gone'))}`)
  assert.equal(missing.status, 404)
})

test('rejoining a still-running session at a full cap keeps it running', async t => {
  const store = await storeFor(t, [{ name: 'one', id: 'a' }, { name: 'two', id: 'b' }])
  const { base, places } = await start(t, { sessionDir: store.sessionDir, cap: 2 })
  const a = join(t, base, 'a')
  await a.opened
  await until(() => a.output.includes('one'), 'the first session up')
  a.send('hello\r')
  await until(() => a.output.includes('ok: 5 chars'), 'the line landing')
  a.close()
  await a.closed

  const b = join(t, base, 'b')
  await b.opened
  await until(() => b.output.includes('two'), 'the second session up')
  b.close()
  await b.closed

  // Rejoining serves the process already running -- its in-memory history is
  // the proof -- without ending anything.
  const again = join(t, base, 'a')
  await again.opened
  await until(() => again.output.includes('ok: 5 chars'), 'the earlier line, still there')
  const { sessions } = await places()
  const running = Object.fromEntries(sessions.map(s => [s.id, s.running]))
  assert.deepEqual(running, { a: true, b: true })
})

test('a viewer that stops answering pings is dropped, not counted forever', async t => {
  const store = await storeFor(t, [{ name: 'work', id: 'a' }])
  // Ping every 200ms: the round that notices the dead socket is fast enough
  // to wait for in a test.
  const { base, places } = await start(t, { sessionDir: store.sessionDir, pingMs: 200 })
  const web = join(t, base, 'a', { columns: 100, rows: 30 })
  await web.opened
  await until(() => web.output.includes('100x30'), 'the wide grid')
  const cli = join(t, base, 'a', { columns: 40, rows: 12 })
  await cli.opened
  await until(() => cli.output.includes('40x12'), 'the narrow viewer to resize the session')

  // The web viewer is killed mid-tunnel: the TCP socket stays up and nothing
  // ever answers the pings. The ping loop must notice or /places counts it
  // forever.
  web.ws._socket.pause()
  defer(t, () => web.ws.terminate())
  await until(async () => (await places()).sessions.find(s => s.id === 'a')?.viewers === 1,
    'the dead viewer to stop counting')
})

test('the home-screen icon answers without a login', async t => {
  const store = await storeFor(t, [])
  const { page } = await start(t, { sessionDir: store.sessionDir, key: 'k3y' })
  // iOS fetches the icon with no cookie when the page is added to the Home
  // screen, so sign-in must not stand in front of it.
  const res = await fetch(`${page}/apple-touch-icon.png`)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/png')
  const served = Buffer.from(await res.arrayBuffer())
  const icon = await readFile(fileURLToPath(new URL('../../src/apple-touch-icon.png', import.meta.url)))
  assert.equal(served.equals(icon), true)
})

test('the document validates against its build id, so an unchanged client costs a 304', async t => {
  const store = await storeFor(t, [])
  const { page } = await start(t, { sessionDir: store.sessionDir })
  const first = await fetch(page)
  const etag = first.headers.get('etag')
  assert.equal(first.status, 200)
  assert.ok(etag, 'the document carries a validator')
  // One value does both jobs: what the cache validates against is what the
  // client compares itself to.
  assert.match(await first.text(), new RegExp(`<meta name="build" content="${etag.slice(1, -1)}">`))

  const again = await fetch(page, { headers: { 'if-none-match': etag } })
  assert.equal(again.status, 304)
})

test('--theme light serves a light page with its own ETag, so no theme leaks across the cache', async t => {
  const store = await storeFor(t, [])
  const light = await start(t, { sessionDir: store.sessionDir, theme: 'light' })
  const dark = await start(t, { sessionDir: store.sessionDir })
  const lightRes = await fetch(light.page)
  const lightBody = await lightRes.text()
  assert.match(lightBody, /<html lang="en" class="theme-light">/)
  assert.match(lightBody, /name="theme-color" content="#fafafa"/)

  const darkRes = await fetch(dark.page)
  assert.match(await darkRes.text(), /<html lang="en" class="theme-dark">/)
  // The two themes share the same source, so without them in the hash their
  // docs would get one ETag between them — and the cache would serve a
  // light page for a dark request. The hash has to know the theme.
  const lightEtag = lightRes.headers.get('etag')
  const darkEtag = darkRes.headers.get('etag')
  assert.ok(lightEtag && darkEtag, 'both themes carry a validator')
  assert.notEqual(lightEtag, darkEtag)
})

/** Just the handshake: was this socket let up at all? */
const handshake = (url, options) => new Promise(resolve => {
  const ws = new WebSocket(url, ['tty'], options)
  ws.on('open', () => { ws.close(); resolve('opened') })
  ws.on('error', () => resolve('refused'))
})

test('a socket from another origin never reaches a session', async t => {
  const store = await storeFor(t, [])
  const { base } = await start(t, { sessionDir: store.sessionDir })
  assert.equal(await handshake(base, { origin: 'http://evil.example' }), 'refused',
    'a hostile page got a terminal')
})

test('a key puts sign-in in front of the page, API, and socket, and a pairing key gets past it once', async t => {
  const store = await storeFor(t, [])
  let paired = 0
  const { supervisor, base, page } = await start(t, { sessionDir: store.sessionDir, key: 'k3y', onPaired: () => paired++ })
  const signIn = code => fetch(`${page}/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ code }) })
  assert.doesNotMatch(await (await fetch(page)).text(), /name="build"/,
    'the terminal was served to someone who has not signed in')
  assert.equal(await handshake(base), 'refused')
  const api = [
    ['/places'],
    ['/terminal?process=nobody', { method: 'DELETE' }],
    ['/start', { method: 'POST' }],
    [`/subfolders?cwd=${encodeURIComponent(store.root)}`],
  ]
  for (const [path, init] of api) assert.equal((await fetch(`${page}${path}`, init)).status, 401, path)

  const keyInAddress = await fetch(`${page}/login?key=k3y`, { redirect: 'manual' })
  assert.equal(keyInAddress.status, 200, 'the sign-in page, nothing more')
  assert.deepEqual(keyInAddress.headers.getSetCookie(), [], 'the server key signs nothing in')
  assert.equal((await signIn('k3y')).status, 401)

  const pairing = supervisor.pair()
  const granted = await signIn(pairing)
  assert.equal(granted.status, 303)
  assert.equal(paired, 1)
  const cookie = granted.headers.getSetCookie()[0].split(';')[0]
  assert.match(await (await fetch(page, { headers: { cookie } })).text(), /name="build"/)
  assert.equal(await handshake(base, { headers: { cookie } }), 'opened')
  assert.match(await (await fetch(`${page}/login`, { headers: { cookie } })).text(), /name="code"/,
    'a signed-in browser opening a link still gets the page that spends it')

  const again = await signIn(pairing)
  assert.equal(again.status, 401)
  assert.match(await again.text(), /wrong or was already used/)
  assert.equal(paired, 1)
})

test('/login is a 404 when there is no key, and must not reach the compare', async t => {
  const store = await storeFor(t, [])
  const { page } = await start(t, { sessionDir: store.sessionDir })
  assert.equal((await fetch(`${page}/login`)).status, 404)
})
