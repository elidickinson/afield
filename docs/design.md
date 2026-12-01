# Design

Architecture and rationale for the current implementation. For setup and user-facing behavior, see the [README](../README.md).

## Server and sessions

One supervisor routes clients to isolated per-terminal workers:

```mermaid
flowchart TD
  C["Browser or afield attach"]
  S["Supervisor<br/>server/supervisor.js"]
  W["Terminal worker<br/>server/index.js"]
  P["pi or shell"]
  M["Headless mirror<br/>server/mirror.js"]

  C <-->|"HTTP / WebSocket"| S
  S <-->|"Private Unix socket"| W
  W <-->|"node-pty"| P
  W -->|"PTY output"| M
  M -->|"Snapshot on join"| W
```

- **Workers:** Each worker owns one PTY and serves any number of viewers. Workers survive viewer disconnects, but not supervisor restarts. The default limit is 10 (`--cap`).
- **Identity:** Process IDs identify live terminals; pi IDs and working directories identify saved conversations. Reconnects name the process and conversation so a new supervisor can reopen the conversation. `/new` and `/resume` switch conversations without replacing the process or its viewers.
- **Snapshots:** The mirror tracks the screen and up to 10,000 lines of scrollback (`--scrollback`) so joining or reconnecting does not require a pi redraw. The browser uses the same limit.
- **Client delivery:** `server/client.js` builds a single HTML document on request, inlining the client, styles, and VT WASM.

## Browser terminal and input

- **Renderer:** `src/app.js` uses the vendored `@wterm/dom` and pinned `@wterm/core` WASM engine for native scrolling, selection, and find. It avoids the alternate screen to preserve browser history, so apps that require it, including vim and Claude Code, are unsupported.
- **Input:** Pi's input box stays visible for autocomplete, at the cost of five or six rows. The renderer sends hidden keyboard field edits as text changes, supporting iOS dictation, QuickPath, and held Backspace. Follow-output avoids jumping to the bottom during a swipe.
- **Viewport:** `src/viewport.js` keeps the PTY grid fixed while the keyboard opens, letting the keyboard cover the grid instead of forcing pi to reflow. Orientation changes and grid presets can resize it; zoom scales only the display.
- **Shared size:** The server chooses the narrowest requested grid for all viewers and coalesces resizes. `attach` cannot resize the PTY independently.
- **Terminal queries:** The renderer forwards only cursor-position replies and drops other responses. This keeps pi in legacy key mode and makes query responses independent of viewer attachment.

## Status and reconnects

- **Footer:** The optional `elastic-footer.ts` adapts pi's built-in footer to narrow terminals. It runs entirely inside pi and uses no afield protocol.
- **Status:** Pi 1.1.0 and later reports program state through OSC 7501. A blocked pi counts as stopped. Unread means the session stopped after its last viewer left.
- **Reconnects:** The server retains the screen without viewers. The client keeps the last screen visible and queues input, but not resizes, until reconnect.

## Access

- **Sign-in:** A browser signs in with a one-time pairing key that `serve` prints (typed, or posted by the page from a link's `#`), and gets the per-user server key as its cookie. A cookie supports WebSockets, where the page cannot set an Authorization header and Safari does not send one. Sign-ins survive restarts; `afield reset-key` revokes them. `--no-sign-in` disables authentication.
- **Origin checks:** Checking browser WebSocket origins prevents other sites from opening a local terminal. A public proxy hostname must be set with `--hostname` or `$AFIELD_HOSTNAME`. Requests without an Origin are allowed for non-browser clients such as `attach`.
