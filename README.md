# rex-web

A browser client for [Rex](https://superlogical.com)'s terminal server: sessions, tabs, split panes, undo and auto-reconnect,
in any browser. Built to run the Rex server in WSL and use it from a Windows browser, with no Tailscale.

Not affiliated with Superlogical. Tested against Rex 1.0.1 (API revision 31).

```
Windows browser ──ws://localhost:7681?token=…──▶ server.js (in WSL) ──Unix socket──▶ Rex server
```

## Requirements

- A running Rex server, with the `rex` CLI on `PATH` on the same machine (used to find its socket)
- Node.js 20 or newer

## Run (inside WSL)

```sh
git clone https://github.com/jcvillalta03/rex-web.git && cd rex-web
npm install
npm start          # prints: open http://localhost:7681/#token=…
```

Open the printed URL in a Windows browser. WSL2 forwards `localhost` to Windows by default (NAT mode with
`localhostForwarding`, or mirrored mode).

| Variable | Default |
| --- | --- |
| `PORT` | `7681` |
| `REX_SOCK` | Found with `rex whoami --json` |
| `REX_WEB_TOKEN` | Made once and kept in `~/.local/state/rex-web/token`, so the URL stays the same across restarts and you can bookmark it. Delete that file to get a new token. |

## Keyboard shortcuts

These follow Windows Terminal. Each one uses Ctrl+Shift or Alt, so keys such as Ctrl+W and Ctrl+R still reach
your shell.

| Keys | Action |
| --- | --- |
| Ctrl+Shift+T | New tab |
| Ctrl+Shift+N | New session |
| Ctrl+Shift+W | Close terminal |
| Alt+Shift+= | Split right |
| Alt+Shift+- | Split down |
| Ctrl+Tab / Ctrl+Shift+Tab | Next / previous tab, across sessions |
| Alt+arrow keys | Move to the pane on that side (with no pane there, the key goes to the terminal) |

In a browser tab, the browser keeps Ctrl+Shift+T, Ctrl+Shift+W, Ctrl+Shift+N and Ctrl+Tab for itself, so those
work only in the desktop app. The desktop app also turns off WebView2's own shortcuts, so F5 and Ctrl+R can't
reload it.

## Desktop app (Windows)

`Rex Web` is the same client in its own window, made with [Tauri](https://tauri.app) on Windows' built-in WebView2
(about 8 MB). There's nothing to start by hand: it runs its own copy of `server.js` inside WSL through `wsl.exe`,
on a free port with a new token each launch, and stops it when you close the window.

It needs Node.js and `rex` in your default WSL distro, on the `PATH` your login shell sets up. You don't need to
clone this repo inside WSL for the app.

**Get the installer:** on GitHub, open *Actions → Windows app → Run workflow*. When it finishes, download
`rex-web-windows` from the run's page. It's a per-user installer, so it doesn't need admin rights. It isn't
code-signed, so Windows SmartScreen warns the first time: choose *More info → Run anyway*.

**Build it yourself on Windows** (needs [Rust](https://rustup.rs) and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/)): `npm install`, then `npm run app:build`.
`npm run app` runs it in development. On macOS and Linux the same app runs `server.js` directly.


Anything on `localhost` can be reached by every program on the Windows machine, and Rex's own
TCP listener has no auth. So `server.js` only binds `127.0.0.1`, and every WebSocket must:

- carry the token (it lives in the URL fragment, which browsers never send in requests), and
- come from this page's origin, so other websites can't drive it.

Anyone holding the URL can run commands as your WSL user. Treat it like a password.

## Using it

- **Sidebar:** sessions and their tabs. `+` at the top makes a session; hover a session for `+` (new tab) and `×` (close).
  Double-click a session or tab, or press F2 on it, to rename.
- **Toolbar:** split the focused terminal right or down, or close it. Panes follow Rex's own layout, including
  floating and zoomed panes.
- **Undo:** closing a terminal, tab or session shows *Undo* in the status bar for about a minute.
- **Clipboard:** Ctrl+C copies when text is selected (otherwise it interrupts as usual); Ctrl+V pastes.
- **Reconnects:** if the proxy, WSL or the network drops, the page reconnects by itself and resumes each terminal
  where it left off. If Rex restarted and can't resume, the terminal is redrawn from its current screen.
- **Notifications:** when a program asks for a desktop notification (OSC 9 or OSC 777, as Claude Code and
  others send) or rings the bell, you get a system notification, and its tab gets a dot in the sidebar until you
  open it. This works for every session, including ones you haven't opened here. Nothing is shown for the pane
  you're looking at. A burst of bells makes one notification every 5 seconds at most. Click a notification to jump to
  its pane. In a browser, allow notifications when asked. In the desktop app on Windows, a click works while
  the notification is on screen, not once it has moved to the notification center.
- **Switching tabs** is instant after the first visit: terminals of tabs you've opened stay connected in the
  background until Rex closes them.

New tabs and splits don't change what other Rex apps (such as Rex.app on a Mac) are showing.

- **Tab names** follow Rex.app: a tab you renamed keeps its name; otherwise it shows the program running in it.
- **Icons:** tabs and panes show the running program's logo (Claude Code, Gemini, Copilot, Cursor, Node, Python,
  Vim, Neovim, Helix, Docker and others), or a prompt icon for anything else. The logos are in `public/icons.js`,
  from [Simple Icons](https://simpleicons.org) (CC0). Add a program by adding its logo there, or by pointing a
  name in `ALIASES` at an existing one.
- **Sizing:** a terminal takes its size from whichever app you last typed in. Clicking into a terminal here
  makes it fit this pane (and resizes it in Rex.app too, if that's also open).
- **Fonts** ship with the app: JetBrainsMono Nerd Font Mono (`public/fonts`, with its licenses), so prompt icons
  render without installing anything on Windows. Its icons are one cell wide, so nothing gets clipped.
  Terminals use xterm.js with Unicode 11 widths and its built-in renderer, which needs no GPU. (Its WebGL
  renderer drew blank terminals at 2× display scaling in testing, so it's left out.)
- **ghostty-web** (Ghostty's engine in WASM) was tried for exact parity with Rex.app, but version 0.4.0 corrupts
  its memory once a terminal is disposed. Worth retrying when a fixed version ships.

## Test

```sh
npm test                                         # stream parser tests
uv run --with playwright python e2e/e2e.py       # browser test against your real Rex server
```

The browser test needs Chromium for Playwright once: `uv run --with playwright playwright install chromium`.

The browser test creates a session named `rexweb-e2e`, works in it, and closes it.

## Not done yet

- Dragging pane borders to resize, or moving panes. Use Rex's own tools for that.
- The first screen of a terminal is redrawn from Rex's text dump, because Rex's binary snapshot format
  can't be read in the browser. A program that never pauses output can show a few bytes twice on open.

## License

MIT, see [LICENSE](LICENSE). Bundled third-party files keep their own licenses: JetBrains Mono (SIL OFL 1.1) and
Nerd Fonts (MIT) in `public/fonts`, and the program logos in `public/icons.js` from Simple Icons (CC0).
