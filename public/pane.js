// One terminal block: an xterm.js view plus its rex.data.terminal.v1 stream.
// A dropped stream resumes from the last byte received; if Rex can't resume it, the pane
// starts a fresh stream and redraws the screen.
// (ghostty-web 0.4 was tried for exact parity with Rex.app, but its WASM memory corrupts once a
// terminal is disposed, which this app does on every tab switch.)
import { Terminal } from '/xterm.mjs';
import { FitAddon } from '/addon-fit.mjs';
import { Unicode11Addon } from '/addon-unicode11.mjs';
import { createStreamParser } from '/stream.js';
import { DELAYS } from '/rex.js';
import { iconFor } from '/icons.js';

const SUBPROTOCOL = 'rex.data.terminal.v1';
// The font ships with the app, so icons render whatever is installed on the viewing machine.
const FONT = '"JetBrainsMono NFM", monospace';
const DEFAULT_BG = '#000000'; // xterm.js's default background
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
const hex = (c) => c && (c.startsWith('#') ? c : `#${c}`);
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

// xterm.js measures the cell size when a terminal opens, so terminals wait for the fonts.
// Connecting doesn't, so the 2 MB of fonts load while Rex is reached.
const fontsReady = Promise.all([document.fonts.load('14px "JetBrainsMono NFM"'), document.fonts.load('bold 14px "JetBrainsMono NFM"')]);

// Rex's server answers programs' terminal queries itself (cursor position, device attributes,
// focus reports), so xterm.js's automatic replies would arrive as duplicates. Only input that
// follows something the person did in this pane is forwarded.
const INPUT_EVENTS = ['keydown', 'keypress', 'beforeinput', 'input', 'compositionend', 'paste', 'mousedown', 'mouseup', 'wheel', 'focusin', 'focusout'];
const INPUT_WINDOW_MS = 100;

function themeFrom(m) {
  const theme = { foreground: hex(m.foreground), background: hex(m.background), cursor: hex(m.cursor) };
  const extended = [];
  for (const entry of m.palette ?? []) {
    const [i, color] = entry.split('=');
    const n = Number(i);
    if (n < 16) theme[ANSI[n]] = hex(color);
    else if (n < 256) extended[n - 16] = hex(color);
  }
  if (extended.length) theme.extendedAnsi = extended;
  return Object.fromEntries(Object.entries(theme).filter(([, v]) => v));
}

// Windows Terminal conventions: Ctrl+C copies when text is selected, Ctrl+V pastes.
// Returning false tells xterm.js to leave the key alone.
function clipboardKeys(e, term) {
  if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
  if (e.code === 'KeyC' && term.hasSelection()) {
    navigator.clipboard?.writeText(term.getSelection());
    term.clearSelection();
    return false;
  }
  if (e.code === 'KeyV') return false; // the browser fires a paste event, which xterm.js turns into input
  return true;
}

export class Pane {
  constructor({ rex, url, sessionId, blockId, label, program, ensureAttached, onFocus, onTitle, onClose }) {
    Object.assign(this, { rex, url, sessionId, blockId, ensureAttached, onTitle });
    this.title = label || 'Terminal';
    this.attempt = 0;
    this.gen = 0;
    this.inbuf = '';
    this.theme = {};

    this.el = document.createElement('section');
    this.el.className = 'pane';
    this.el.innerHTML = '<header class="pane-bar"><span class="pane-icon"></span><span class="pane-title"></span><span class="pane-state"></span>'
      + '<button class="icon" title="Close terminal" aria-label="Close terminal">×</button></header><div class="pane-body"></div>';
    this.body = this.el.querySelector('.pane-body');
    this.el.querySelector('button').onclick = () => onClose(this);
    this.el.querySelector('.pane-title').textContent = this.title;
    this.setProgram(program);
    this.el.addEventListener('mousedown', () => onFocus(this));
    this.body.addEventListener('focusin', () => { onFocus(this); this.claim(); });
    const mark = (e) => { if (e.type !== 'mousemove' || e.buttons) this.lastInput = performance.now(); };
    for (const type of INPUT_EVENTS) this.body.addEventListener(type, mark, true);
    // shortcut: plain mouse motion isn't counted (hovering while a program starts would let its
    // query replies through), so any-motion mouse tracking (mode 1003) only reports drags.
    this.body.addEventListener('mousemove', mark, true);
    this.setState('connecting');

    let timer;
    this.resizeObserver = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(() => this.sendSize(), 80); });
    this.resizeObserver.observe(this.body);
    this.start();
  }

  block(args) {
    return { session_id: this.sessionId, block_id: this.blockId, ...(args && { args }) };
  }

  createTerm() {
    // allowProposedApi is needed to switch to Unicode 11 widths, which match Ghostty far better
    // than xterm's default Unicode 6 tables for emoji and other wide characters.
    this.term = new Terminal({
      fontFamily: FONT, fontSize: 14, scrollback: 10000, cursorBlink: true, allowProposedApi: true, theme: this.theme,
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.term.open(this.body);
    const fromPerson = () => performance.now() - (this.lastInput ?? -Infinity) < INPUT_WINDOW_MS;
    this.term.onData((d) => fromPerson() && this.send(d));
    this.term.onBinary((d) => fromPerson() && this.send(d));
    this.term.onTitleChange((t) => this.setTitle(t));
    this.term.attachCustomKeyEventHandler((e) => clipboardKeys(e, this.term));
    if (this.size) this.term.resize(this.size.cols, this.size.rows);
    this.sendSize();
    if (this.wantsFocus) { this.wantsFocus = false; this.term.focus(); }
  }

  setTheme(theme) {
    this.theme = theme;
    if (this.term) this.term.options.theme = theme;
    this.el.style.setProperty('--pane-bg', theme.background ?? DEFAULT_BG);
  }

  // A fresh stream needs a ticket from the control connection.
  async start() {
    if (this.disposed) return;
    try {
      await this.ensureAttached(this.sessionId);
      // 'request' only takes a block nobody owns; claim() takes it once you type here.
      await this.rex.call('session.own_block', { session_id: this.sessionId, block_ids: [this.blockId], mode: 'request' }).catch(() => {});
      const { ticket } = await this.rex.call('data.connect', { ...this.block(), data_ref_id: 'terminal', subprotocol: SUBPROTOCOL });
      this.rex.call('com.superlogical.terminal.title', this.block({})).then((r) => r.title && this.setTitle(r.title), () => {});
      this.open(Uint8Array.of(0x01, ...b64url(ticket)), true);
      this.sendSize();
    } catch (e) {
      if (e.code === 'not_found' || e.code === 'session_not_found') return this.setState('closed');
      this.retry(() => this.start());
    }
  }

  open(hello, fresh) {
    const data = new WebSocket(this.url('/api/data'), SUBPROTOCOL);
    data.binaryType = 'arraybuffer';
    this.data = data;
    let welcomed = false;
    let rejected = null;

    data.onopen = () => data.send(hello);
    data.onmessage = (e) => {
      if (this.data !== data) return;
      const bytes = new Uint8Array(e.data);
      if (welcomed) {
        this.received += bytes.length;
        this.push(bytes);
        return;
      }
      if (bytes[0] !== 0x81) { rejected = bytes[1]; return; } // onclose decides what to do next
      welcomed = true;
      this.attempt = 0;
      this.resumeToken = bytes.slice(1, 17);
      this.setState('live');
      if (fresh) this.reset(new DataView(e.data).getBigUint64(24, true));
    };
    data.onclose = (e) => {
      if (this.data !== data || this.disposed) return;
      if (e.code === 4000) return this.setState('closed');
      this.setState('reconnecting');
      // The server never answered a resume (it may be restarting): keep trying while it holds the stream.
      if (!welcomed && !fresh && rejected === null) return this.retry(() => this.open(this.resumeMessage(), false));
      // Rex refused, ended, or can't resume the stream: start over with a new ticket.
      if (!welcomed || e.code === 1000 || e.code === 1013) return this.retry(() => this.start());
      this.retry(() => this.open(this.resumeMessage(), false));
    };
  }

  // After a fresh WELCOME. The binary snapshot is dropped by the parser; the first Rex message
  // follows it, with the theme (if any) right behind, so the paint waits a moment so the terminal
  // opens with the right colors instead of flashing the default ones.
  reset(nonce) {
    this.received = 0;
    this.queue = [];
    let first = true;
    let scheduled = false;
    const schedulePaint = () => {
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => { scheduled = false; this.paint(); }, 30);
    };
    this.push = createStreamParser(nonce, {
      output: (b) => (this.queue ? this.queue.push(b) : this.term.write(b)),
      message: (m) => {
        if (m.type === 'resize') {
          this.size = { cols: m.cols, rows: m.rows };
          this.term?.resize(m.cols, m.rows);
        } else if (m.type === 'theme') {
          this.setTheme(themeFrom(m));
        } else if (m.type === 'child_exited') {
          this.write(`\r\n\x1b[2m[process exited with code ${m.exit_code}]\x1b[0m\r\n`);
        }
        if (first) { first = false; schedulePaint(); }
      },
    });
  }

  // Draw the current screen from terminal.format, holding live output in the queue until it's drawn.
  async paint() {
    const gen = ++this.gen;
    let content = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      this.queue = []; // output that reached us before this request is already in the dump it returns
      try {
        ({ content } = await this.rex.call('com.superlogical.terminal.format', this.block({
          format: 'vt', extra_cursor: true, extra_modes: true, extra_style: true, extra_charsets: true,
          extra_scrolling_region: true, extra_tabstops: true, extra_keyboard: true,
        })));
      } catch { content = null; break; } // show what streams from now on
      if (gen !== this.gen || this.disposed) return;
      // Output that arrived mid-request may or may not be in the dump. If none did, the dump is
      // exact; otherwise the program is busy, so ask again in a moment.
      if (!this.queue.length) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await fontsReady;
    if (gen !== this.gen || this.disposed) return;
    if (this.term) this.term.reset();
    else this.createTerm();
    this.term.write(content ?? '\x1b[2m[earlier output unavailable]\x1b[0m\r\n');
    // shortcut: a program that never pauses for 5 tries (~250 ms) can still show a few bytes twice; exact painting needs Ghostty's snapshot decoder.
    for (const b of this.queue) this.term.write(b);
    this.queue = null;
  }

  write(text) {
    if (this.queue) this.queue.push(new TextEncoder().encode(text));
    else this.term?.write(text);
  }

  resumeMessage() {
    const msg = new Uint8Array(25);
    msg[0] = 0x02;
    msg.set(this.resumeToken, 1);
    new DataView(msg.buffer).setBigUint64(17, BigInt(this.received), true);
    return msg;
  }

  retry(fn) {
    if (!this.disposed) setTimeout(fn, DELAYS[Math.min(this.attempt++, DELAYS.length - 1)]);
  }

  // Block methods run concurrently on the server, so keep one write in flight to keep keys in order.
  async send(d) {
    this.inbuf += d;
    if (this.sending) return;
    this.sending = true;
    while (this.inbuf && !this.disposed) {
      const data = this.inbuf;
      this.inbuf = '';
      await this.rex.call('com.superlogical.terminal.write', this.block({ data })).catch(() => {});
    }
    this.sending = false;
  }

  // A terminal follows its owner's size. Taking it when you type here, as a desktop client does,
  // makes the terminal fit this pane instead of whichever app last used it.
  claim() {
    if (!this.rex.connected || this.disposed) return;
    this.rex.call('session.own_block', { session_id: this.sessionId, block_ids: [this.blockId], mode: 'take' })
      .then(() => this.sendSize(), () => {});
  }

  // Ask Rex for the size that fits; the terminal follows the resize message Rex sends back.
  sendSize() {
    if (!this.body.offsetWidth) return; // hidden (another tab is showing): it would measure as 2 columns
    const d = this.fit?.proposeDimensions();
    if (!d?.cols || !d?.rows || !this.rex.connected) return;
    this.rex.call('com.superlogical.terminal.resize', this.block({ columns: d.cols, rows: d.rows })).catch(() => {});
  }

  setTitle(title) {
    this.title = title;
    this.el.querySelector('.pane-title').textContent = title;
    this.onTitle(this);
  }

  setProgram(program) {
    if (program === this.program && this.el.querySelector('.pane-icon').firstChild) return;
    this.program = program;
    this.el.querySelector('.pane-icon').replaceChildren(iconFor(program));
  }

  setState(state) {
    this.el.dataset.state = state;
    this.el.querySelector('.pane-state').textContent = { live: '', connecting: 'connecting…', reconnecting: 'reconnecting…', closed: 'closed' }[state];
  }

  // The terminal only exists once the screen is drawn, so a focus asked for earlier waits for it.
  focus() {
    if (this.term) this.term.focus();
    else this.wantsFocus = true;
  }

  dispose() {
    this.disposed = true;
    this.data?.close(1000);
    this.resizeObserver.disconnect();
    this.term?.dispose();
    this.el.remove();
  }
}
