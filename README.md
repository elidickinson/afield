# afield

Use the [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding agent from a browser on your phone or another machine. Pi runs on your computer; afield streams its real terminal, so the commands and extensions you use at the desk work the same way. Sessions keep running when you disconnect, as long as the server and computer stay up.

- Watch and type in one session from several devices at once.
- Attach from a normal terminal too: `afield attach NAME`.
- Open a plain terminal running your shell, beside pi or without it.
- Run several sessions on one server and switch between them from the menu.

<p>
  <img src="docs/screenshot-keyboard.png" width="300" alt="Terminal view with the iOS keyboard up: pi's transcript and own input box above the key bar and status strip">
    &nbsp;
  <img src="docs/screenshot-scrollback.png" width="300" alt="Scrolled back through a transcript, with a ↓ N new button counting new output">
</p>

## Requirements

- **Node 22+** on macOS or Linux.
- **Optional: pi.** Without it, run `serve --no-pi` to offer only shell terminals.
- **A trusted tunnel/VPN/network.** The sign-in key is sent over plain HTTP. Using Tailscale or a Cloudflare Tunnel are good solutions.

## Quick start

In the folder you want pi to work in, run:

```sh
npx afield --bind 0.0.0.0
```

Leave that terminal open. On a device on the same network, scan the QR code or visit the link. (On iPhone, **Add to Home Screen** gives you more rows and keeps the sign-in.)

Without `--bind 0.0.0.0` the server only listens on localhost, so open the printed link on this computer. `npm install -g afield` lets you type `afield` instead of `npx afield`.

## Remote access

There is no afield service or account. You run the server and choose how to reach it: your network, Tailscale, or an HTTPS tunnel. The sign-in key protects every connection. Tailscale and Cloudflare Access also control who can reach the server.

- **This computer:** run `afield` and open the link it prints.
- **Away from home:** install Tailscale on both devices, then `afield serve --bind <tailnet-IP>` using the address from `tailscale ip -4`. With MagicDNS add `--hostname <machine-name>`.
- **Public URL:** use an HTTPS tunnel or proxy, with `serve --hostname <public name>`.

### Tailscale

Install Tailscale on both devices. Bind the server to the tailnet address from `tailscale ip -4`, not to all interfaces:

```sh
afield serve --bind <tailnet-IP>
```

Scan the printed QR code. With MagicDNS add `--hostname <machine-name>`; the QR code then uses that name.

### Cloudflare tunnel

Any tunnel or proxy that serves HTTPS and forwards to the server works. For a Cloudflare tunnel you need `cloudflared` and a domain on Cloudflare. Once:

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

Using it with `--hostname`, the QR code and link use `https://` and that name. The sign-in key secures the connection, but I would recommend putting Cloudflare Access in front of the site anyway - it's free and works.

Behind a proxy, pass the public name with `--hostname` or `AFIELD_HOSTNAME`. IP addresses and `localhost` always work, but the terminal won't connect under any other name. Only browser WebSocket handshakes are checked.

### Connection problems

- **Phone can't load the page:** the QR code uses the first address the server found, which may belong to a Docker or VPN network. Use `--bind` with the computer's Wi-Fi address instead of `0.0.0.0`.
- **Page loads, terminal never connects:** check the server output, and pass `--hostname` when a proxy presents a public name.

## Sign-in and security

Each browser signs in once with a key. The key is created on first use and kept in `~/.config/afield/key`, or under `$XDG_CONFIG_HOME`. Run `afield set-key` to choose your own. Capitals, spaces and dashes don't count. `serve` prints the key with a QR code and sign-in links; CLI commands read it from the file. Signing in survives server restarts. Delete the file or set a new key and restart the server to sign every device out. `serve --no-sign-in` lets every connection in.

The key opens a shell on your computer:

- **Plain HTTP:** with `--bind 0.0.0.0` the key can be read off the network. Use it only on a trusted network.
- **Logs and history:** sign-in links carry the key in their address, so a proxy may log it and browser history may keep it. Type the key into the sign-in page to avoid this.
- **Guessing:** attempts are not limited, so a key you pick with `set-key` should be long.

## Using afield

```sh
afield serve              # start the server
afield sessions           # list running sessions and viewer counts
afield new                # start a fresh pi in this folder and attach
afield new --shell        # start a terminal running your $SHELL instead
afield attach NAME        # join a session in this terminal, Ctrl-] detaches
afield end NAME           # stop a session after confirmation
```

Bare `afield` starts the server, or lists running sessions if it is already up. `NAME` matches a session's label, folder, path or ID, ignoring case. Omit it to choose from a list, or give a number to select that row from `afield sessions`.

```sh
afield end --yes NAME               # skip confirmation
afield serve pi --model MODEL       # pass arguments to pi
afield serve --no-pi                # terminals only, for a machine without pi
afield serve --port 1234            # choose the port
```

### Sessions

- A browser reopens the last conversation it viewed, or a running session. On a first visit it opens the most recent pi conversation, which may be in another folder.
- Pick a saved conversation from the `≡` menu to start or join it. Leaving, detaching or disconnecting keeps a session running; switching sessions does not end the previous one.
- **New pi session** offers the folder where you ran `serve`, folders from saved conversations and **Navigate to folder…**. `--new-dir DIR` changes the default. **New terminal** offers the same folders and runs `$SHELL` as a login shell. A terminal has no transcript, so it is gone once it ends.
- **End** stops a session without deleting its transcript. Tap twice to confirm. Exiting pi or the shell does the same.
- Up to ten sessions run at once; `--cap N` changes the limit. At the limit you choose one to end before starting another.

The menu lists running conversations first, then saved ones, each newest first. Subagent runs and other forked conversations aren't listed separately. pi's `/new` and `/resume` switch conversations without disconnecting viewers; `/resume` into a transcript already open elsewhere is refused.

○ marks a running session. With pi 1.1.0+, ⏳️ marks one that is working and ● marks one that stopped while nobody was watching, either finished or waiting for you.

### Phone controls

- **Key bar:** `⌃`, `⇧` and `⌥` are sticky. Tap `⌃`, then `c` for Ctrl-C. Backspace and arrows repeat when held. `⌨` toggles the keyboard and `≡` opens the menu.
- **Scrolling:** drag to scroll. Tap **↓ N new** to jump to the bottom.
- **Menu:** sessions, Top/Bottom, Paste, terminal size, zoom, reconnect, Clear view, Reload app and diagnostics. ⚡ appears while connecting or disconnected.

Short disconnects keep the last screen visible and replay your keystrokes once reconnected.

### Configuration

`AFIELD_PORT`, `AFIELD_BIND`, `AFIELD_HOSTNAME`, `AFIELD_THEME` and `AFIELD_NEW_DIR` work like the matching flags. pi history is read from `~/.pi/agent/sessions`, or `PI_CODING_AGENT_SESSION_DIR` if set.

## Limitations

- **No full-screen apps** using the alternate screen, including vim and Claude Code.
- **Tested on iPhone Safari and desktop Chrome and Firefox.** Android seems to work but is not fully tested.
- **Scrollback is 10,000 lines** (`--scrollback N` to change), kept across reconnects. 100k or more will cause problems on mobile devices.
- **Viewers share one terminal size.** The narrowest viewer sets both rows and columns.
- **Stopping the server ends all sessions.** After a restart, an open page reopens the same conversation, minus any reply in progress.

## Optional pi extension

**Footer** shows the current model and thinking level on an iPhone home-screen app, where pi's own footer gets cut off. With `pi-subagents` installed it also counts background subagents as work in progress. It does not draw in a browser tab or an Android home-screen app, and does nothing outside afield.

```sh
pi install "$(npm root -g)/afield/pi-extensions/afield-footer.ts"
```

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
