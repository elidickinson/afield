// `afield serve`: start the supervisor, which holds every live session in the
// background until it is stopped, and print how to reach it.
import { ensureKey } from './auth.js'
import { startQuickTunnel } from './quick-tunnel.js'
import { createSupervisor } from './supervisor.js'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { renderUnicodeCompact } from 'uqr'

// Drawn light-on-dark, the colours renderUnicodeCompact assumes, and pinned
// there so the code still scans in a light terminal.
const qr = text => renderUnicodeCompact(text, { border: 2 }).split('\n')
  .map(line => `  \x1b[97;40m${line}\x1b[0m`).join('\n')

const urlHost = address => isIP(address) === 6 ? `[${address}]` : address

/** Options arrive checked: see afield. */
export async function serve({ port, bind, hostname, quickTunnel, cap, theme, scrollback, newDir, signIn, pi, shell }) {
  // Whoever reaches the port gets a shell, so every connection signs in unless
  // told not to.
  const key = signIn ? ensureKey() : undefined
  const wildcard = bind === '0.0.0.0' || bind === '::'
  // Only decides what to print: a loopback address is no use to a phone,
  // and a name in front of one is a proxy's, which serves https.
  const local = bind === 'localhost' || bind === '::1' || bind.startsWith('127.')

  const printLinks = (name, port) => {
    if (key) printPairing(name, port)
    console.log('\nCtrl+C to shutdown server')
  }
  // The name and port of the last pairing key's links, for the next one.
  let pairedAt
  const printPairing = (name, port) => {
    pairedAt = [name, port]
    const pairing = supervisor.pair()
    // A wildcard address is not one a phone can open, so name the real ones.
    const bases = name ? [local ? `https://${name}` : `http://${name}:${port}`]
      : wildcard
        ? Object.values(networkInterfaces()).flat()
          .filter(net => net?.family === 'IPv4' && !net.internal).map(net => `http://${net.address}:${port}`)
        : [`http://${urlHost(bind)}:${port}`]
    const links = bases.map(base => `${base}/login#${pairing}`)
    if (links.length > 0 && (name || !local)) console.log(`\n${qr(links[0])}\n`)
    for (const link of links) console.log(`  ${link}`)
    console.log(`pairing key: ${pairing} (signs in one browser)`)
  }

  let tunnel
  // The one way out, whatever the reason: the tunnel goes first, so nothing
  // public is left pointing at a port this no longer holds.
  const shutdown = exitCode => {
    tunnel?.stop()
    return supervisor.close().then(() => process.exit(exitCode))
  }

  const supervisor = createSupervisor({
    port,
    cap,
    bind,
    hostname,
    theme,
    scrollback,
    newDir,
    key,
    pi,
    shell,
    onListen: ({ port, address }) => {
      console.log(`listening on http://${urlHost(bind)}:${port}`)
      if (wildcard) console.error('Warning: Traffic is unencrypted on your network. Only use on networks you trust.')
      if (!quickTunnel) return printLinks(hostname, port)

      console.log('\n\nNOTICE: --quick-tunnel is meant for trying afield out. For better security and\n' +
        '        reliability, use Tailscale or a Cloudflare tunnel on your own domain;\n' +
        '        see Remote Access in README.md for more.\n\n')
      console.log('starting a Cloudflare quick tunnel...')
      tunnel = startQuickTunnel(`http://${urlHost(address)}:${port}`, {
        onName: name => {
          supervisor.setHostname(name)
          console.log(`tunnel: https://${name} (a new name can take a minute to start working)`)
          printLinks(name, port)
        },
        onExit: detail => {
          console.error(`quick tunnel: ${detail}`)
          shutdown(1)
        },
      })
    },
    onPaired: () => {
      console.log('\nA browser signed in. Next pairing key:')
      printPairing(...pairedAt)
    },
    onExit: ({ exitCode }) => shutdown(exitCode ?? 0),
  })

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => shutdown(0))
  }
  // A crash skips shutdown(), and would leave the tunnel up.
  process.on('exit', () => tunnel?.stop())
}
