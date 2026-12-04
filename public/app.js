import { createRex } from '/rex.js';
import { Pane } from '/pane.js';
import { iconFor } from '/icons.js';

const token = new URLSearchParams(location.hash.slice(1)).get('token');
const url = (path) => `ws://${location.host}${path}?token=${encodeURIComponent(token ?? '')}`;
const SHELL = { block: { flavor: 'com.superlogical.terminal.shell' } };
const $ = (sel) => document.querySelector(sel);
if (!token) {
  $('#conn-text').textContent = 'Missing token: open the full URL that server.js printed.';
  throw new Error('missing token');
}
let everConnected = false;

const state = {
  views: [],          // session.view results, in session order
  selected: null,     // { sessionId, windowId } shown in the main area
  focused: null,      // block ID of the focused pane
  pendingFocus: null, // block ID to focus once it appears
};
const panes = new Map(); // block ID -> Pane
const programs = new Map(); // block ID -> name of the program in the foreground
globalThis.rexWeb = { panes }; // lets e2e/e2e.py read terminal buffers, which the canvas renderer doesn't put in the DOM
const attached = new Map(); // session ID -> session.attach promise

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v != null && v !== false) el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((k) => k != null));
  return el;
}

// --- Connection ---
const rex = createRex({
  url,
  onState: (s) => {
    everConnected ||= s === 'connected';
    $('#conn').dataset.state = s;
    $('#conn-text').textContent = s === 'connected' ? 'Connected'
      : everConnected ? 'Reconnecting…'
      : s === 'reconnecting' ? "Can't connect. Check that server.js is running and this URL's token is current."
      : 'Connecting…';
  },
  onWelcome: async ({ resumed }) => {
    if (!resumed) attached.clear();
    try {
      await rex.call('session.attach_all', { event_scope: 'session' });
      await refresh();
    } catch (e) { flash(e.message); }
  },
  onEvent: (ev) => {
    if (ev.type === 'session_event' && ev.payload?.event?.type === 'block_event') return;
    if (ev.type.startsWith('session_')) { clearTimeout(onEventTimer); onEventTimer = setTimeout(refresh, 100); }
  },
});
let onEventTimer;

// data.connect, own_block and undoable closes need session.attach; attach_all isn't enough.
function ensureAttached(sessionId) {
  if (!attached.has(sessionId)) {
    const p = rex.call('session.attach', { session_id: sessionId });
    attached.set(sessionId, p);
    p.catch(() => attached.delete(sessionId));
  }
  return attached.get(sessionId);
}

// --- State ---
let refreshing = null;
let refreshAgain = false;
function refresh() {
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      const { sessions } = await rex.call('session.list');
      const views = await Promise.all(sessions.map((s) => rex.call('session.view', { session_id: s.session_id }).catch(() => null)));
      state.views = views.filter(Boolean);
      render();
      loadPrograms();
    } while (refreshAgain);
  })().catch((e) => flash(e.message)).finally(() => { refreshing = null; });
  return refreshing;
}

// Like Rex.app: a tab you named keeps its name; otherwise it's named after the program running in it.
// Rex's default label is "Window " plus the end of the window ID.
const isDefaultLabel = (win) => !win.label || win.label === `Window ${win.window_id.slice(-8)}`;
const focusedBlock = (win) => win.focused_block_id ?? win.layers[0]?.blocks?.[0]?.block_id;
const tabName = (win) => (isDefaultLabel(win) ? programs.get(focusedBlock(win)) ?? 'Terminal' : win.label);

function programName(proc) {
  const p = proc?.foreground ?? proc?.child;
  if (!p) return null;
  const raw = p.script || p.argv0 || p.name;
  return raw.split(/[\\/]/).pop().replace(/^-/, ''); // login shells report "-zsh"
}

// No event reports program changes, so poll each tab's focused terminal and every pane on screen.
async function loadPrograms() {
  if (!rex.connected) return;
  const targets = new Map(state.views.flatMap((v) => v.windows.map((w) => [focusedBlock(w), v.session_id])));
  for (const pane of panes.values()) targets.set(pane.blockId, pane.sessionId);
  targets.delete(undefined);
  let changed = false;
  await Promise.all([...targets].map(async ([blockId, sessionId]) => {
    const name = programName(await rex.call('com.superlogical.terminal.process', { session_id: sessionId, block_id: blockId, args: {} }).catch(() => null));
    if (name && programs.get(blockId) !== name) { programs.set(blockId, name); changed = true; }
  }));
  if (!changed) return;
  for (const pane of panes.values()) pane.setProgram(programs.get(pane.blockId));
  if (!document.querySelector('input.rename')) { renderSidebar(); renderToolbar(); }
}
setInterval(loadPrograms, 3000);

const viewOf = (sessionId) => state.views.find((v) => v.session_id === sessionId);
function current() {
  const view = state.selected && viewOf(state.selected.sessionId);
  return { view, win: view?.windows.find((w) => w.window_id === state.selected.windowId) };
}

function fixSelection() {
  if (current().win) return;
  const view = (state.selected && viewOf(state.selected.sessionId)) || state.views[0];
  const win = view && (view.windows.find((w) => w.window_id === view.active_window_id) || view.windows[0]);
  state.selected = win ? { sessionId: view.session_id, windowId: win.window_id } : null;
}

// Updates the sidebar in place: rebuilding it would swallow the second click of a double-click rename.
function select(sessionId, windowId) {
  if (state.selected?.windowId === windowId) return;
  state.selected = { sessionId, windowId };
  state.focused = null;
  for (const t of document.querySelectorAll('.tab')) t.toggleAttribute('aria-current', t.dataset.window === windowId);
  for (const t of document.querySelectorAll('.tab[aria-current]')) t.setAttribute('aria-current', 'page');
  renderLayout();
  renderToolbar();
  panes.get(state.focused)?.focus();
}

// --- Rendering ---
function render() {
  fixSelection();
  renderSidebar();
  renderLayout();
  renderToolbar();
}

function editLabel(el, value, save) {
  const input = h('input', { class: 'rename', value, 'aria-label': 'New name' });
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    if (commit && input.value.trim() !== value) act(() => save(input.value.trim()));
    else render();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  });
  input.addEventListener('blur', () => finish(true));
  el.replaceWith(input);
  input.select();
}

function renderSidebar() {
  const list = $('#sessions');
  list.replaceChildren(...state.views.map((view) => {
    const sid = view.session_id;
    const renameSession = (e) => editLabel(e.currentTarget, view.label,
      (label) => rex.call('session.set_label', { session_id: sid, label }).then(refresh));
    return h('li', { class: 'session' },
      h('div', { class: 'row session-row' },
        h('button', {
          class: 'session-label', title: 'Double-click or F2 to rename',
          onclick: () => { const w = view.windows.find((x) => x.window_id === view.active_window_id) || view.windows[0]; if (w) select(sid, w.window_id); },
          ondblclick: renameSession,
          onkeydown: (e) => e.key === 'F2' && renameSession(e),
        }, view.label || 'Session'),
        h('button', { class: 'icon', title: 'New tab', 'aria-label': `New tab in ${view.label}`, onclick: () => act(() => newTab(sid)) }, '+'),
        h('button', { class: 'icon', title: 'Close session', 'aria-label': `Close session ${view.label}`, onclick: () => act(() => closeSession(sid)) }, '×')),
      h('ul', { class: 'tabs' }, view.windows.map((win) => {
        const count = win.layers.reduce((n, l) => n + (l.blocks?.length ?? 0), 0);
        const isCurrent = state.selected?.windowId === win.window_id;
        const renameTab = (e) => editLabel(e.currentTarget, tabName(win),
          (label) => rex.call('session.set_window_label', { session_id: sid, window_id: win.window_id, label }).then(refresh));
        return h('li', { class: 'row tab-row' },
          h('button', {
            class: 'tab', 'data-window': win.window_id, 'aria-current': isCurrent ? 'page' : null, title: 'Double-click or F2 to rename',
            onclick: () => select(sid, win.window_id),
            ondblclick: renameTab,
            onkeydown: (e) => e.key === 'F2' && renameTab(e),
          }, iconFor(programs.get(focusedBlock(win))), h('span', { class: 'name' }, tabName(win)),
          count > 1 ? h('span', { class: 'count' }, String(count)) : null),
          h('button', { class: 'icon', title: 'Close tab', 'aria-label': `Close tab ${tabName(win)}`, onclick: () => act(() => closeTab(sid, win.window_id)) }, '×'));
      })));
  }));
}

function placements(win) {
  const out = [];
  const zoomed = win.zoomed_block_id || win.tiled_zoomed_block_id;
  win.layers.forEach((layer, i) => {
    if (layer.state === 'minimized') return;
    const labels = new Map((layer.blocks ?? []).map((b) => [b.block_id, b]));
    const walk = (node) => {
      if (!node) return;
      if (node.split) { walk(node.split.before); walk(node.split.after); return; }
      if (!node.block_id) return;
      const full = node.block_id === zoomed;
      out.push({
        blockId: node.block_id, info: labels.get(node.block_id) ?? {},
        rect: full ? [0, 0, 1, 1] : node.rect,
        z: full ? 100 : layer.kind === 'tiled' ? 1 : 10 + i,
        floating: layer.kind !== 'tiled' && !full,
      });
    };
    walk(layer.layout);
  });
  return out;
}

function renderLayout() {
  const layout = $('#layout');
  const { win } = current();
  const placed = win ? placements(win) : [];
  shown = new Set(placed.map((p) => p.blockId));
  // Panes of other tabs stay alive, hidden, so switching back is instant. A pane goes only when
  // Rex no longer has its block.
  const live = new Set(state.views.flatMap((v) => v.windows.flatMap((w) => w.layers.flatMap((l) => (l.blocks ?? []).map((b) => b.block_id)))));
  for (const [id, pane] of panes) {
    if (!live.has(id)) { pane.dispose(); panes.delete(id); } else pane.el.hidden = !shown.has(id);
  }

  $('#empty').hidden = Boolean(win);
  layout.dataset.count = String(placed.length);
  for (const p of placed) {
    let pane = panes.get(p.blockId);
    if (!pane) {
      if (p.info.creator_name && p.info.creator_name !== 'com.superlogical.terminal') continue;
      pane = new Pane({
        rex, url, ensureAttached, sessionId: state.selected.sessionId, blockId: p.blockId, label: p.info.label,
        program: programs.get(p.blockId),
        onFocus: (pn) => { if (state.focused !== pn.blockId) { state.focused = pn.blockId; markFocus(); renderToolbar(); } },
        onTitle: () => renderToolbar(),
        onClose: (pn) => act(() => closePane(pn)),
      });
      panes.set(p.blockId, pane);
      layout.append(pane.el);
    }
    const [x, y, w, hgt] = p.rect;
    Object.assign(pane.el.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${hgt * 100}%`, zIndex: p.z });
    pane.el.classList.toggle('floating', p.floating);
  }

  if (state.pendingFocus && shown.has(state.pendingFocus) && panes.has(state.pendingFocus)) {
    state.focused = state.pendingFocus;
    state.pendingFocus = null;
    panes.get(state.focused).focus();
  }
  if (!shown.has(state.focused)) state.focused = shown.has(win?.focused_block_id) ? win.focused_block_id : placed[0]?.blockId ?? null;
  markFocus();
}

let shown = new Set(); // block IDs of the panes on screen
function markFocus() {
  for (const [id, pane] of panes) pane.el.classList.toggle('focused', id === state.focused && shown.size > 1);
}

function renderToolbar() {
  const { view, win } = current();
  const pane = panes.get(state.focused);
  $('#crumb-session').textContent = view?.label ?? '';
  $('#crumb-tab').replaceChildren(...(win ? [iconFor(programs.get(focusedBlock(win))), tabName(win)] : []));
  $('#crumb-title').textContent = pane?.title ?? '';
  for (const b of document.querySelectorAll('[data-needs-pane]')) b.disabled = !pane;
  document.title = pane ? `${pane.title} · Rex` : 'Rex';
}

// --- Actions ---
let flashTimer;
function flash(text, undo) {
  clearTimeout(flashTimer);
  const msg = $('#message');
  msg.replaceChildren(text, undo ? h('button', { class: 'link', onclick: () => act(undoClose) }, 'Undo') : '');
  flashTimer = setTimeout(() => msg.replaceChildren(), undo ? 30000 : 8000);
}

function act(fn) {
  return Promise.resolve().then(fn).catch((e) => flash(e.message));
}

async function newSession() {
  const r = await rex.call('session.create', { initial_windows: [{ layout: SHELL }] });
  state.selected = { sessionId: r.session_id, windowId: r.initial_windows[0].window_id };
  state.pendingFocus = r.initial_windows[0].block_ids[0];
  await refresh();
}

async function newTab(sessionId) {
  // focus: false keeps other Rex apps on the tab they're showing.
  const r = await rex.call('session.new_window', { session_id: sessionId, layout: SHELL, focus: false });
  state.selected = { sessionId, windowId: r.window_id };
  state.pendingFocus = r.block_ids[0];
  await refresh();
}

async function split(direction) {
  const { sessionId } = state.selected;
  const r = await rex.call('session.new_split', { session_id: sessionId, anchor_id: state.focused, direction, side: 'after', layout: SHELL });
  state.pendingFocus = r.block_ids[0];
  await refresh();
}

async function closePane(pane = panes.get(state.focused)) {
  await ensureAttached(pane.sessionId);
  await rex.call('block.close', { session_id: pane.sessionId, block_id: pane.blockId, undoable: true });
  flash('Terminal closed.', true);
  await refresh();
}

async function closeTab(sessionId, windowId) {
  await ensureAttached(sessionId);
  await rex.call('session.close_window', { session_id: sessionId, window_id: windowId, undoable: true });
  flash('Tab closed.', true);
  await refresh();
}

async function closeSession(sessionId) {
  await ensureAttached(sessionId);
  await rex.call('session.destroy', { session_id: sessionId, undoable: true });
  flash('Session closed.', true);
  await refresh();
}

async function undoClose() {
  const r = await rex.call('client.undo_close');
  $('#message').replaceChildren();
  if (r.session_id && r.window_id) state.selected = { sessionId: r.session_id, windowId: r.window_id };
  state.pendingFocus = r.block_id ?? null;
  await refresh();
}

for (const b of document.querySelectorAll('[data-action="new-session"]')) b.onclick = () => act(newSession);
$('#split-right').onclick = () => act(() => split('horizontal'));
$('#split-down').onclick = () => act(() => split('vertical'));
$('#close-pane').onclick = () => act(() => closePane());
