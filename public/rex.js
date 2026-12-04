// The control connection: one JSON WebSocket for every method call and event.
// It reconnects on its own and resumes the same Rex client while the server still holds it.
const CLIENT = { kind: 'app', platform: 'web', name: 'rex-web', version: '0.2.0' };
const DELAYS = [250, 500, 1000, 2000, 4000];

// Runs fn after the attempt's back-off delay. Hidden pages get their timers slowed to as little as
// once a minute, so it also runs the moment the page is shown again or the network comes back.
export function retryLater(fn, attempt) {
  const wake = () => document.visibilityState === 'visible' && run();
  const run = () => {
    clearTimeout(timer);
    removeEventListener('online', run);
    document.removeEventListener('visibilitychange', wake);
    fn();
  };
  const timer = setTimeout(run, DELAYS[Math.min(attempt, DELAYS.length - 1)]);
  addEventListener('online', run);
  document.addEventListener('visibilitychange', wake);
}

export function createRex({ url, onEvent, onState, onWelcome }) {
  let ws = null;
  let welcomed = false;
  let reconnectToken = null;
  let attempt = 0;
  let nextId = 1;
  const pending = new Map();

  function open() {
    onState(attempt ? 'reconnecting' : 'connecting');
    ws = new WebSocket(url('/api/control'), 'rex.control.v1');
    ws.onopen = () => ws.send(JSON.stringify({
      type: 'hello', api_revision: 31, client: CLIENT,
      ...(reconnectToken && { reconnect_token: reconnectToken }),
    }));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'welcome') {
        welcomed = true;
        attempt = 0;
        reconnectToken = m.client?.reconnect_token ?? null;
        onState('connected');
        onWelcome({ resumed: Boolean(m.client?.resumed) });
      } else if (m.type === 'response') {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p?.reject(Object.assign(new Error(m.error.message), { code: m.error.code }));
        else p?.resolve(m.payload);
      } else if (m.type === 'event') {
        onEvent(m.payload);
      }
    };
    ws.onclose = () => {
      welcomed = false;
      for (const p of pending.values()) p.reject(new Error('Connection to Rex lost'));
      pending.clear();
      onState('reconnecting');
      retryLater(open, attempt++);
    };
  }

  function call(method, payload = {}) {
    if (!welcomed) return Promise.reject(new Error('Not connected to Rex'));
    const id = String(nextId++);
    ws.send(JSON.stringify({ type: 'request', id, method, payload }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  }

  open();
  return { call, get connected() { return welcomed; } };
}
