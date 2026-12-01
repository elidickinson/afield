// Sign-in, for every connection unless `serve --no-sign-in`.
//
// There is one server key per user, kept in the config folder, so `serve` and
// the CLI commands both read it. It is made the first time it is needed and
// never printed. A browser signs in once with a pairing key that `serve`
// prints, typed or opened from the link in its QR code, and is handed the
// server key itself as its cookie: the key does nothing else, so a cookie
// made from it would be worth exactly as much. A restart changes nothing;
// `afield reset-key` makes a new server key, which signs every device out.
//
// It has to be a cookie. Basic auth cannot work here whatever the server does:
// Safari puts no Authorization header on a WebSocket handshake and the page has
// no way to add one, so the terminal would never connect. A cookie is the one
// credential a browser carries onto a handshake.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const COOKIE = 'afield'
// The longest a browser keeps a cookie (Chrome's cap).
const MAX_AGE = 60 * 60 * 24 * 400

// Short enough to type on a phone, with no 0/o or 1/l/i to mix up, in groups
// of four as printed. A pairing key's 10 of these 30 characters is 49 bits,
// far past guessing over the network.
const ALPHABET = '23456789abcdefghjkmnpqrstvwxyz'
const typeable = length => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)])
  .join('').match(/.{1,4}/g).join('-')

const digest = value => createHash('sha256').update(value).digest()
// Capitals, spaces and dashes don't count, so a key can be typed as printed
// on a phone keyboard.
const normalize = value => value.toLowerCase().replace(/[\s-]/g, '')

// Read on each call rather than once at import, so tests can point it elsewhere.
export const keyPath = () =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'afield', 'key')

/** This user's server key, or undefined before any `serve` has needed one. */
export function readKey() {
  try {
    return readFileSync(keyPath(), 'utf8').trim()
  } catch (err) {
    if (err.code === 'ENOENT') return undefined
    throw err
  }
}

const writeKey = flag => {
  const key = randomBytes(32).toString('base64url')
  mkdirSync(dirname(keyPath()), { recursive: true, mode: 0o700 })
  writeFileSync(keyPath(), `${key}\n`, { mode: 0o600, flag })
  return key
}

/** The server key, made on first use and readable only by this user. */
export function ensureKey() {
  const existing = readKey()
  if (existing === undefined) return writeKey('wx')
  if (!existing) throw new Error(`${keyPath()} has no key in it; delete it or run: afield reset-key`)
  return existing
}

/** A new server key in place of the old, for `afield reset-key`. */
export const resetKey = () => writeKey('w')

/** Request headers that sign in as this user, for the CLI commands. */
export function keyHeaders() {
  const key = readKey()
  return key ? { cookie: `${COOKIE}=${key}` } : undefined
}

export class Auth {
  #key
  // The current pairing key. Kept in memory, so a restart voids it.
  #pairing

  /** No key means no sign-in. */
  constructor(key) {
    this.#key = key
  }

  get required() {
    return this.#key !== undefined
  }

  admits(req) {
    if (!this.required) return true
    const value = req.headers.cookie?.split(';')
      .map(part => part.trim())
      .find(part => part.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1)
    return Boolean(value) && timingSafeEqual(digest(value), digest(this.#key))
  }

  /** A new pairing key, voiding the last. It signs in one browser, so what a
   *  log or history keeps is a key already spent. */
  pair() {
    this.#pairing = typeable(10)
    return this.#pairing
  }

  // Hashed before comparing so both sides are the same length, which is what
  // timingSafeEqual needs and what keeps the length of the real one quiet.
  redeem(attempt) {
    if (this.#pairing === undefined || !timingSafeEqual(digest(normalize(attempt)), digest(normalize(this.#pairing)))) return false
    this.#pairing = undefined
    return true
  }

  // Strict: this cookie exists to open a shell, and no other site has any
  // business causing a request that carries it. Opening the QR link from the
  // camera, or submitting the form, is not another site's request, so the
  // cookie set there still rides the redirect to the page.
  cookie({ secure }) {
    return `${COOKIE}=${this.#key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${MAX_AGE}` +
      (secure ? '; Secure' : '')
  }
}

export const loginPage = (refused = '') => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>afield</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#0b0b0d">
<style>
  html { color-scheme: dark }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center;
         background: #0b0b0d; color: #e8e8ea;
         font: 16px/1.4 ui-sans-serif, system-ui, sans-serif }
  form { display: grid; gap: 12px; width: min(20rem, 82vw) }
  input, button { font: inherit; padding: 12px; border-radius: 10px; border: 1px solid #303036 }
  input { background: #17171b; color: inherit }
  button { background: #2b6cb0; color: #fff; border-color: transparent }
  p { margin: 0; font-size: 14px; color: #9a9aa2 }
  .refused { color: #ff6b6b }
</style>
</head>
<body>
<form method="post" action="/login">
  ${refused ? `<p class="refused">${refused}</p>` : ''}
  <input name="code" placeholder="pairing key" aria-label="pairing key"
         autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" autofocus>
  <button type="submit">Sign in</button>
  <p>afield serve prints a pairing key, and a QR code that signs in with it.</p>
</form>
<script>
  // A link carries its pairing key after the #, which a browser never sends to
  // a server or proxy, so the page posts it. A link opened in a tab already on
  // this page only changes the #, so that counts too.
  const post = () => {
    const code = location.hash.slice(1)
    if (!code) return
    history.replaceState(null, '', location.pathname)
    const form = document.querySelector('form')
    form.elements.code.value = code
    form.submit()
  }
  post()
  addEventListener('hashchange', post)
</script>
</body>
</html>
`
