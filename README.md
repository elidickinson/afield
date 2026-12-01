# afield

Use the [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding agent from your phone or another computer. You run a small server and `afield` streams the **real terminal** to other devices. Your custom pi extensions, commands, etc. should all work.

- You get the full TUI app in the browser, not a new HTML/CSS interface to pi.
- Multiplayer: several devices can watch and type into a pi session at the same time.
- Connect from a browser/PWA or run `afield attach` on your computer to access the pi session in the terminal.
- Sessions can keep running while you're not connected, as long as the server stays up.
- Optional tabs for switching between multiple running pi sessions.
- Can also run a plain terminal or many other apps besides pi.


<p>
  <img src="docs/screenshot-keyboard.png" width="300" alt="Terminal view with the iOS keyboard up: pi's transcript and own input box above the key bar">
    &nbsp;
  <img src="docs/screenshot-scrollback.png" width="300" alt="Scrolled back through a transcript, with a ↓ latest button offering the way back">
</p>

## Requirements

- **Node 22+** on macOS or Linux.
- **Trusted tunnel/VPN/network** App does not have E2E encryption. Plan to use Tailscale, Cloudflare Tunnel, etc. in production.
- **pi** is not strictly required. Run `serve --no-pi` to offer only shell terminals to clients.

## Getting started

In the folder you want pi to start in, run one of:
```sh
# To test just on your local computer
npx afield

# To share with your network (not encrypted - trusted networks only!)
npx afield --bind 0.0.0.0

# To run through a disposable Cloudflare Tunnel
npx afield --quick-tunnel
```

Leave that terminal open. Use the URL or QR code to access pi in a browser.

In another terminal run `npx afield attach` to access the pi session from the command line.

## Remote access & security

Afield requires a sign-in key by default, but the app does not provide end-to-end encryption nor a public relay service. You should use it with Tailscale, Cloudflare Tunnel, VPN, or similar to secure access.

- **Just trying it out:** `afield serve --quick-tunnel` gives a temporary public URL, no account needed. The address will change with each restart.
- **Public URL:** the app checks the Origin of client requests so the server needs to know the address of the HTTPS tunnel or proxy, `serve --hostname afield.example.com`

### Remote access option: Tailscale

Install Tailscale on both devices. Bind the server to the tailnet address from `tailscale ip -4`, not to all interfaces:

```sh
afield serve --bind <tailnet-IP>
```

Scan the printed QR code. With MagicDNS add `--hostname <machine-name>`; the QR code then uses that name.

### Remote access option: Cloudflare tunnel

For a Cloudflare tunnel you need `cloudflared` and a zone (domain) set up on Cloudflare. Once:

```sh
cloudflared tunnel login
cloudflared tunnel create afield
cloudflared tunnel route dns afield pi.example.com
```

Then, in two terminals:

```sh
cloudflared tunnel run --url http://127.0.0.1:7681 afield
afield serve --hostname pi.example.com
```

The sign-in key protects the connection, but I strongly recommend adding **Cloudflare Access** on top - it's free and makes the entire server inaccessible if you aren't authorized.

Behind a proxy, pass the public DNS name you will use with `--hostname` or set it with `AFIELD_HOSTNAME`. Browser connections require this name to match. (`afield attach` and non-browser clients don't care about the hostname, and IP addresses or `localhost` should work from anywhere.)


### The sign-in key

Each browser signs in once with a key. The key is created on first use and kept in `~/.config/afield/key`, or under `$XDG_CONFIG_HOME`. Run `afield set-key` to choose your own. Keys are NOT case sensitive and spaces/dashes are ignored. Signing in survives server restarts. Delete the file or set a new key and restart the server to sign every device out. `serve --no-sign-in` lets every connection in.

Be careful:

- **Plain HTTP:** with something like `--bind 0.0.0.0` the key can be read by anyone who can see your network traffic.
- **Logs and history:** sign-in links can carry the key in their address, so a proxy may log it and browser history may keep it. Type the key into the sign-in page to avoid this.
- **Guessing:** attempts are not limited, so a key you pick with `set-key` should be long.

## Using afield

Run `afield --help` for every command and option. The core commands:

```sh
afield                    # start the server
afield sessions           # list running sessions and viewer counts
afield new                # start a fresh pi in this folder and attach
afield new --shell        # start a terminal running your $SHELL instead
afield attach NAME        # join a session in this terminal, Ctrl-] detaches
afield end NAME           # stop a session after confirmation
```

Bare `afield` starts the server, the same as `afield serve`. `NAME` matches a session's label, folder, path or ID, ignoring case. Omit it to choose from a list, or give a number to select that row from `afield sessions`.

### Sessions

- In the browser, use `≡` to start, join, switch, or end sessions.
- Sessions keep running when you leave, switch, or disconnect.
- New sessions default to the folder where you ran `serve`; `--new-dir DIR` changes this.
- Terminals are not saved after they exit.
- The default limit is 10 running sessions; `--cap N` changes it.

### Phone controls

| Control | Action |
|---|---|
| `⌃`, `⇧`, `⌥` | Sticky modifiers. Tap `⌃`, then `c` for Ctrl-C |
| `⌨` | Toggle the keyboard |
| `≡` | Menu: Sessions, display options, and diagnostics |
| **↓ latest** | Jump to the newest output |

Drag to scroll. Hold Backspace or an arrow to repeat. `⚡` means connecting or disconnected; short disconnects preserve the screen and replay your keystrokes after reconnecting.

### Configuration

`AFIELD_PORT`, `AFIELD_BIND`, `AFIELD_HOSTNAME`, `AFIELD_THEME` and `AFIELD_NEW_DIR` work like the matching flags. pi history is read from `~/.pi/agent/sessions`, or `PI_CODING_AGENT_SESSION_DIR` if set.

## Limitations

- **No alternate screen app support** including vim and Claude Code.
- **Primarily tested on iPhone Safari and desktop Chrome/Firefox.** Android seems to work OK though.
- **Scrollback defaults to 10,000 lines** (`--scrollback N` to change), kept across reconnects. Exceeding 100k is likely to cause problems on mobile.
- **Viewers share one terminal size.** The narrowest connected viewer sets the width for everyone watching.
- **Stopping the server ends all sessions.** After a restart, an open page reopens the same conversation, minus any reply in progress.

## Known issues

- **iPhone home-screen app: keyboard occassionally covers the terminal instead of shrinking it.** This is appears to be [a Safari bug](https://bugs.webkit.org/show_bug.cgi?id=218983). Rotate the phone again to fix it.

## Optional pi footer extension

**Elastic footer** replaces pi's footer with one that fits a phone-width terminal. As the screen narrows it drops the cache token counts first, then the token counts, etc. It applies wherever pi runs, not just in afield. If you have installed afield with npm, you can add the extension like `pi install "$(npm root -g)/afield/pi-extensions/elastic-footer.ts"`

(The other extension, `afield-session.ts`, does not need to be installed. It is loaded automatically to help afield track what session a pi instance has open.)

## Development

```sh
git clone https://github.com/elidickinson/afield && cd afield
npm install
./afield serve
```

There is no build step. Client edits need a page reload. Server edits need a restart, which ends running sessions. Install extensions from `./pi-extensions/`.

```sh
npm test                # unit tests and snapshot round-trips
npm run typecheck       # vendored TypeScript renderer
npm run test:e2e        # WebKit with fake pi
npm run test:integrity  # verify viewers receive no gaps
npm run test:smoke      # real pi, no prompts or token costs
npm run test:real-pi    # real pi, resized mid-draw
```

See [design and architecture](docs/design.md) for how it works and why.
