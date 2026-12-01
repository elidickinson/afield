// The real bin script: option parsing, the checks serve makes before starting,
// and the commands it runs. Bounded runs -- each fails, refuses, or is stopped
// once its output matches -- so they need no pty.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'

const bin = fileURLToPath(new URL('../../afield', import.meta.url))
// Where serve keeps its key in these runs, rather than the real config folder.
const config = await mkdtemp(join(tmpdir(), 'afield-bin-config-'))
after(() => rm(config, { recursive: true, force: true }))

// Port 1 on loopback refuses fast: nothing listens there, which is the
// no-server case the client commands are meant to answer plainly.
// Stopped once the output matches `waitFor`; otherwise left to exit on its own.
const run = (args, { cwd, port = '1', env = {}, input, waitFor } = {}) => new Promise(resolve => {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: { ...process.env, AFIELD_PORT: port, XDG_CONFIG_HOME: config, ...env },
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  child.stdin?.end(input)
  let output = ''
  const read = d => { output += d; if (waitFor?.test(output)) child.kill() }
  child.stdout.on('data', read)
  child.stderr.on('data', read)
  child.on('close', code => resolve({ code, output }))
})

const scratchDir = async () => realpath(await mkdtemp(join(tmpdir(), 'afield-bin-')))

test('an unknown command is reported, and a misplaced one is pointed out', async () => {
  for (const args of [['unknown'], ['--port', '1', 'unknown']]) {
    assert.deepEqual(await run(args), { code: 2, output: 'afield: unknown command: unknown\n' })
  }
  assert.deepEqual(await run(['--port', '1', 'sessions']),
    { code: 2, output: 'afield: the command goes first: afield sessions ...\n' })
})

test('commands refuse arguments and options that are not theirs', async () => {
  assert.deepEqual(await run(['sessions', 'extra']), { code: 2, output: 'afield: sessions takes no arguments\n' })
  assert.deepEqual(await run(['attach', '-', 'extra']), { code: 2, output: 'afield: attach takes at most one name\n' })
  assert.deepEqual(await run(['new', '--', 'pi']), { code: 2, output: 'afield: only serve runs a program (after --)\n' })
  const { code, output } = await run(['new', '--no-pi'])
  assert.equal(code, 2)
  assert.match(output, /--no-pi/)
})

test('attach, by name or as -, needs a terminal', async () => {
  for (const args of [['attach'], ['attach', 'project'], ['attach', '-']]) {
    const { code, output } = await run(args, { env: { HOME: config } })
    assert.match(output, /attach: (not a terminal|no previous session)/)
    assert.notEqual(code, 0)
  }
})

test('new refuses with how to start the server when none answers', async () => {
  const { code, output } = await run(['new'])
  assert.equal(code, 0)
  assert.match(output, /server not started; run afield serve/)
})

test('new starts a session in the folder it was run in and attaches to it', async () => {
  const scratch = await scratchDir()
  let startedIn, kind
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/places') return res.end(JSON.stringify({ sessions: [] }))
    assert.equal(req.url, '/start')
    let body = ''
    for await (const chunk of req) body += chunk
    ;({ cwd: startedIn, kind } = JSON.parse(body))
    res.end(JSON.stringify({ id: 'fresh-id' }))
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { code, output } = await run(['new', '--shell'], { cwd: scratch, port: String(server.address().port) })
    assert.equal(startedIn, scratch)
    assert.equal(kind, 'shell')
    assert.equal(code, 2)
    assert.match(output, /attach: not a terminal/)
  } finally {
    server.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

test('bare afield serves; the program\'s own flags after -- are not ours', async () => {
  const { code, output } = await run(['--port', '0', '--', 'sleep', '30', '--cap', '0'], { waitFor: /listening/ })
  assert.match(output, /listening/)
  assert.equal(code, 0)
})

test('serving on a port in use points at afield sessions', async () => {
  const server = createServer()
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { code, output } = await run(['--no-sign-in', '--', 'true'], { port: String(server.address().port) })
    assert.equal(code, 1)
    assert.match(output, /already in use\n.*afield sessions --port/)
  } finally {
    server.close()
  }
})

test('serve makes a server key it never prints, and prints a pairing key with its link', async () => {
  const { output } = await run(['serve', '--port', '0', '--', 'true'], { waitFor: /pairing key: .*\n/ })
  const key = (await readFile(join(config, 'afield', 'key'), 'utf8')).trim()
  assert.ok(!output.includes(key), 'the server key was printed')
  const [, pairing] = output.match(/pairing key: (\S+)/)
  assert.match(output, new RegExp(`http://127\\.0\\.0\\.1:\\d+/login#${pairing}\n`))
})

test('--no-sign-in makes no key', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'afield-bin-'))
  try {
    const { output } = await run(['--port', '0', '--no-sign-in', '--', 'true'],
      { waitFor: /listening/, env: { XDG_CONFIG_HOME: empty } })
    assert.match(output, /listening/)
    assert.ok(!existsSync(join(empty, 'afield', 'key')))
  } finally {
    await rm(empty, { recursive: true, force: true })
  }
})

test('serve checks a program given as a path, from the folder it was run in', async () => {
  const scratch = await scratchDir()
  try {
    assert.deepEqual(await run(['serve', '--', './missing'], { cwd: scratch }),
      { code: 1, output: `afield: ${scratch}/missing is not an executable file\n` })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

test('serve says how to install pi when it is not on PATH', async () => {
  const { code, output } = await run(['serve'], { env: { PATH: '/nonexistent' } })
  assert.equal(code, 1)
  assert.match(output, /pi is not on PATH -- install it/)
})

test('--no-pi serves terminals alone, needs a $SHELL, and takes no program', async () => {
  assert.match((await run(['--port', '0', '--no-pi'], { waitFor: /listening/, env: { SHELL: '/bin/sh' } })).output, /listening/)
  assert.deepEqual(await run(['--no-pi'], { env: { SHELL: '' } }),
    { code: 2, output: 'afield: --no-pi leaves only terminals, and there is no $SHELL for them to run\n' })
  assert.deepEqual(await run(['--no-pi', '--', 'pi']), { code: 2, output: 'afield: --no-pi takes no program\n' })
})

test('numbers that are not whole, and options missing their value, are refused', async () => {
  for (const [args, flag] of [[['--scrollback', 'lots'], /--scrollback/], [['--cap', '--', 'true'], /--cap/], [['sessions', '--port', 'x'], /--port/]]) {
    const { code, output } = await run(args)
    assert.equal(code, 2)
    assert.match(output, flag)
  }
})

test('--quick-tunnel refuses what would conflict with it or leave it unsafe', async () => {
  for (const [args, env, said] of [
    [['--hostname', 'pi.example.com'], {}, /drop --hostname/],
    [[], { AFIELD_HOSTNAME: 'pi.example.com' }, /drop --hostname/],
    [['--no-sign-in'], {}, /needs sign-in/],
    [['--bind', '0.0.0.0'], {}, /loopback --bind/],
  ]) {
    const { code, output } = await run(['--quick-tunnel', ...args, '--', 'true'], { env })
    assert.equal(code, 2)
    assert.match(output, said)
  }
})

test('reset-key replaces the server key, readable only by this user', async () => {
  const keys = await mkdtemp(join(tmpdir(), 'afield-bin-'))
  try {
    const key = join(keys, 'afield', 'key')
    await mkdir(join(keys, 'afield'))
    await writeFile(key, 'old\n', { mode: 0o600 })
    const { code, output } = await run(['reset-key'], { env: { XDG_CONFIG_HOME: keys } })
    assert.equal(code, 0)
    assert.match(output, /signs every device out/)
    assert.notEqual(await readFile(key, 'utf8'), 'old\n')
    assert.equal((await stat(key)).mode & 0o777, 0o600)
  } finally {
    await rm(keys, { recursive: true, force: true })
  }
})
