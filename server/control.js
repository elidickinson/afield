// `afield sessions` and `afield end`: read the supervisor's list and
// act on it, signed in with the same key the phone and attach use. A server that is
// not answering is an answer, not an error: say how to start one and leave.

import { keyHeaders } from './auth.js'
import { ask, baseUrl, deleteTerminal, endOne, fetchPlaces, pickTarget, placeRow } from './picker.js'

/** The listed sessions and request headers, or null when the server cannot be read. */
const reach = async (url, prefix = '') => {
  const headers = keyHeaders()
  const data = await fetchPlaces(url, { headers, prefix, onNoServer: () => noServer(url) })
  return data && { data, headers }
}

/** `afield sessions` — the sessions actually running, with ● and a count.
 *  Transcript history is the picker's business; this is what is live now. */
export async function sessions(url) {
  const result = await reach(url)
  if (!result) return
  const live = result.data.sessions.filter(s => s.running)
  if (live.length === 0) return console.error('nothing is running')
  live.forEach((s, i) => console.log(placeRow(s, i + 1)))
}

/** `afield new [--shell]` — start a fresh session in the caller's folder,
 *  pi unless `kind` is `shell`. Returns the started session and the ws url to attach to, or nothing after saying why
 *  not. `attach` joins what exists; this starts one — in any directory the
 *  supervisor can see, since a joined session is a full bash prompt either way. */
export async function start(url, { cwd, kind, confirm = ask }) {
  const result = await reach(url, 'new: ')
  if (!result) return
  const post = () => fetch(new URL('/start', baseUrl(url)), {
    method: 'POST',
    headers: { ...result.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ cwd, kind }),
  }).catch(() => null)
  let res = await post()
  if (!res) return noServer(url)
  if (res.status === 409) {
    if (!await endOne(url, result.headers, confirm)) return
    res = await post()
    if (!res) return noServer(url)
    if (res.status === 409) return console.error(`new: ${await res.text()}`)
  }
  // A 422 is the server naming what it refused: the folder, or the kind.
  if (!res.ok) return console.error(res.status === 422
    ? `new: ${await res.text()}`
    : `new: could not start a session (HTTP ${res.status})`)
  const { processId } = await res.json()
  return { processId, wsUrl: new URL('/ws', baseUrl(url)).toString() }
}

/** `afield end [fragment|n]` — end a running session for good, confirmed once. */
export async function end(url, { match, yes = false }) {
  const result = await reach(url)
  if (!result) return
  const running = result.data.sessions.filter(s => s.running)
  if (running.length === 0) return console.error('nothing is running')

  const target = await pickTarget(running, match)
  if (!target) return
  await deleteTerminal(url, target, { headers: result.headers, yes })
}

const noServer = url => console.error(`server not started; run afield serve (connects to ${url})`)
