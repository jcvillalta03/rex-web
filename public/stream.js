// Splits a rex.data.terminal.v1 stream into terminal output and Rex messages.
// Rex messages are `ESC _ rex1;<nonce>;<json> ESC \`. Everything before the first one is
// Ghostty's binary snapshot, which xterm.js can't read, so it is dropped.
const enc = new TextEncoder();
const dec = new TextDecoder();
const ST = [0x1b, 0x5c]; // ESC \

function indexOf(buf, pat, from = 0) {
  outer: for (let i = from; i <= buf.length - pat.length; i++) {
    for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) continue outer;
    return i;
  }
  return -1;
}

// Length of the longest tail of buf that is a prefix of pat (a marker split across chunks).
function partialTail(buf, pat) {
  for (let n = Math.min(pat.length - 1, buf.length); n > 0; n--) {
    if (indexOf(buf.subarray(buf.length - n), pat.subarray(0, n)) === 0) return n;
  }
  return 0;
}

export function createStreamParser(nonce, { output, message }) {
  const marker = enc.encode(`\x1b_rex1;${nonce};`);
  let pending = new Uint8Array(0);
  let ready = false; // true once the snapshot has been skipped

  return function push(chunk) {
    let buf = pending.length ? concat(pending, chunk) : chunk;
    for (;;) {
      const start = indexOf(buf, marker);
      if (start < 0) {
        const keep = partialTail(buf, marker);
        if (ready && buf.length > keep) output(buf.subarray(0, buf.length - keep));
        pending = buf.slice(buf.length - keep);
        return;
      }
      const end = indexOf(buf, ST, start + marker.length);
      if (end < 0) { // message not complete yet
        if (ready && start > 0) output(buf.subarray(0, start));
        pending = buf.slice(start);
        return;
      }
      if (ready && start > 0) output(buf.subarray(0, start));
      ready = true;
      let msg;
      try { msg = JSON.parse(dec.decode(buf.subarray(start + marker.length, end))); } catch { msg = null; }
      if (msg) message(msg);
      buf = buf.subarray(end + ST.length);
    }
  };
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
