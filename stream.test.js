import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStreamParser } from './public/stream.js';

const enc = (s) => new TextEncoder().encode(s);
const NONCE = '123456789';
const msg = (obj, nonce = NONCE) => `\x1b_rex1;${nonce};${JSON.stringify(obj)}\x1b\\`;

function run(chunks) {
  const out = [];
  const msgs = [];
  const push = createStreamParser(NONCE, {
    output: (b) => out.push(new TextDecoder().decode(b)),
    message: (m) => msgs.push(m),
  });
  for (const c of chunks) push(typeof c === 'string' ? enc(c) : c);
  return { out: out.join(''), msgs };
}

test('drops the snapshot, then passes output and messages through', () => {
  const r = run([`GHOSTSNP\x00\x01binary\x1b_junk${msg({ type: 'resize', cols: 80, rows: 24 })}hello`]);
  assert.equal(r.out, 'hello');
  assert.deepEqual(r.msgs, [{ type: 'resize', cols: 80, rows: 24 }]);
});

test('handles a message split across every possible chunk boundary', () => {
  const whole = `snap${msg({ type: 'resize', cols: 1, rows: 2 })}ab${msg({ type: 'child_exited', exit_code: 0 })}cd`;
  for (let i = 0; i <= whole.length; i++) {
    const r = run([whole.slice(0, i), whole.slice(i)]);
    assert.equal(r.out, 'abcd', `split at ${i}`);
    assert.equal(r.msgs.length, 2, `split at ${i}`);
  }
});

test('passes through look-alike messages with the wrong nonce', () => {
  const fake = msg({ type: 'resize', cols: 9, rows: 9 }, '999');
  const r = run([`snap${msg({ type: 'resize', cols: 1, rows: 1 })}x${fake}y`]);
  assert.equal(r.out, `x${fake}y`);
  assert.equal(r.msgs.length, 1);
});

test('does not hold back plain output after the snapshot', () => {
  const r = run([`snap${msg({ type: 'resize', cols: 1, rows: 1 })}`, 'k']);
  assert.equal(r.out, 'k');
});
