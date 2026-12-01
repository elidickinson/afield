// The keys stand in front of a shell, so the interesting questions are what
// they let through, what they hand out, and who can read them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Auth, ensureKey, keyHeaders, keyPath, loginPage, resetKey } from '../../server/auth.js'

const withCookie = value => ({ headers: { cookie: value } })

test('no key lets everything through', () => {
  const auth = new Auth(undefined)
  assert.equal(auth.required, false)
  assert.ok(auth.admits({ headers: {} }))
})

test('the cookie it hands out is admitted and nothing else is', () => {
  const auth = new Auth('k3y')
  const cookie = auth.cookie({ secure: false }).split(';')[0]

  assert.ok(auth.admits(withCookie(cookie)))
  assert.ok(auth.admits(withCookie(`other=1; ${cookie}; more=2`)), 'among other cookies')
  assert.ok(!auth.admits({ headers: {} }))
  assert.ok(!auth.admits(withCookie('afield=guessed')))
})

test('a pairing key works once, typed loosely, and a new one voids the last', () => {
  const auth = new Auth('k3y')
  assert.ok(!auth.redeem('guessed'), 'before any pairing key')
  const pairing = auth.pair()
  assert.match(pairing, /^[2-9a-z]{4}-[2-9a-z]{4}-[2-9a-z]{2}$/)
  assert.ok(!auth.redeem('guessed'))
  assert.ok(auth.redeem(pairing.replaceAll('-', ' ').toUpperCase()))
  assert.ok(!auth.redeem(pairing), 'used twice')

  const replaced = auth.pair()
  auth.pair()
  assert.ok(!auth.redeem(replaced))
})

test('the cookie is scoped so no other site can cause it to be sent', () => {
  const auth = new Auth('k3y')
  const cookie = auth.cookie({ secure: true })
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Strict/)
  assert.match(cookie, /Secure/)
  assert.doesNotMatch(auth.cookie({ secure: false }), /Secure/, 'plain http would refuse it')
})

test('the key is made once, readable only by this user, and is what the CLI sends', async () => {
  const saved = process.env.XDG_CONFIG_HOME
  const root = await mkdtemp(join(tmpdir(), 'afield-key-'))
  process.env.XDG_CONFIG_HOME = root
  try {
    assert.equal(keyHeaders(), undefined)
    const key = ensureKey()
    assert.match(key, /^[\w-]{43}$/, '256 bits, nothing a cookie cannot carry')
    assert.equal(ensureKey(), key, 'a second serve reuses it')
    assert.equal((await stat(keyPath())).mode & 0o777, 0o600)
    assert.ok(new Auth(key).admits({ headers: keyHeaders() }))
    const cookie = keyHeaders()
    assert.notEqual(resetKey(), key)
    assert.ok(!new Auth(ensureKey()).admits({ headers: cookie }), 'reset signs the old cookie out')
    await writeFile(keyPath(), ' \n')
    assert.throws(() => ensureKey(), /no key in it/)
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved
    await rm(root, { recursive: true, force: true })
  }
})

test('the sign-in page carries no client bundle', () => {
  assert.doesNotMatch(loginPage(), /name="build"/)
  assert.match(loginPage(), /<form method="post" action="\/login">/, 'a typed key stays out of the address')
  assert.match(loginPage('Nope.'), /<p class="refused">Nope.<\/p>/)
})
