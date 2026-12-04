// Serves the rex-web page on localhost and passes its WebSockets through to the Rex server's
// Unix socket. Rex's own TCP listener has no auth, so this proxy is the access check: every
// WebSocket must carry the token printed at startup and come from this page's origin.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const HOST = '127.0.0.1';
// --app: started by the desktop app, which reads the URL from stdout. It takes any free port, a new
// token each time, and exits when the app closes its stdin.
const APP = process.argv.includes('--app');
const PORT = APP ? 0 : Number(process.env.PORT) || 7681;
const TOKEN = process.env.REX_WEB_TOKEN || (APP ? crypto.randomBytes(24).toString('base64url') : savedToken());
const SOCK = process.env.REX_SOCK || findSocket();

// The token is kept across restarts so an open page reconnects by itself and the URL can be
// bookmarked. Delete the file to get a new one.
function savedToken() {
  const file = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'rex-web', 'token');
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    if (token.length >= 32) return token;
  } catch { /* first run */ }
  const token = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

function findSocket() {
  // Rex puts `rex` on PATH only inside its own terminals, so an app opened from Finder has to look
  // where Rex installs it on macOS too.
  const commands = ['rex', path.join(os.homedir(), 'Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex')];
  const rex = commands.find((cmd) => { try { execFileSync(cmd, ['version'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!rex) {
    console.error("Couldn't find the rex command. Install Rex's command-line tool so `rex` is on your PATH, or set REX_SOCK to the Rex server's socket.");
    process.exit(1);
  }
  const { endpoint } = JSON.parse(execFileSync(rex, ['whoami', '--json'], { encoding: 'utf8' }));
  if (!endpoint?.startsWith('unix://')) throw new Error(`Rex endpoint is not a Unix socket: ${endpoint}; set REX_SOCK`);
  return decodeURIComponent(new URL(endpoint).pathname);
}

const dir = new URL('./', import.meta.url);
const FILES = {
  '/': ['public/index.html', 'text/html'],
  '/styles.css': ['public/styles.css', 'text/css'],
  '/app.js': ['public/app.js', 'text/javascript'],
  '/rex.js': ['public/rex.js', 'text/javascript'],
  '/pane.js': ['public/pane.js', 'text/javascript'],
  '/icons.js': ['public/icons.js', 'text/javascript'],
  '/stream.js': ['public/stream.js', 'text/javascript'],
  '/xterm.mjs': ['node_modules/@xterm/xterm/lib/xterm.mjs', 'text/javascript'],
  '/xterm.css': ['node_modules/@xterm/xterm/css/xterm.css', 'text/css'],
  '/addon-fit.mjs': ['node_modules/@xterm/addon-fit/lib/addon-fit.mjs', 'text/javascript'],
  '/addon-unicode11.mjs': ['node_modules/@xterm/addon-unicode11/lib/addon-unicode11.mjs', 'text/javascript'],
  '/fonts/JetBrainsMonoNerdFontMono-Regular.woff2': ['public/fonts/JetBrainsMonoNerdFontMono-Regular.woff2', 'font/woff2'],
  '/fonts/JetBrainsMonoNerdFontMono-Bold.woff2': ['public/fonts/JetBrainsMonoNerdFontMono-Bold.woff2', 'font/woff2'],
};
const UPSTREAM = new Set(['/api/control', '/api/data']);
let ORIGINS = new Set(); // filled in once listening, when the port is known

function tokenOk(given) {
  const a = Buffer.from(given || '');
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  // The page itself holds no secrets; the token lives in the URL fragment, which browsers never send.
  const file = req.method === 'GET' && FILES[new URL(req.url, 'http://x').pathname];
  if (!file) return res.writeHead(404).end('not found');
  // Fonts are 1 MB each and never change; everything else is always fetched fresh.
  const cache = file[1].startsWith('font/') ? 'max-age=604800' : 'no-store';
  res.writeHead(200, { 'Content-Type': file[1], 'Cache-Control': cache, 'X-Frame-Options': 'DENY' });
  fs.createReadStream(new URL(file[0], dir)).pipe(res);
});

server.on('upgrade', (req, client, head) => {
  const url = new URL(req.url, 'http://x');
  if (!UPSTREAM.has(url.pathname) || !ORIGINS.has(req.headers.origin) || !tokenOk(url.searchParams.get('token'))) {
    client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  const upstream = net.connect(SOCK, () => {
    // Replay the browser's handshake without the token, origin, or cookies; Rex sees a local peer.
    // Compression is dropped too: Rex asks that hellos carrying a reconnect token never be compressed,
    // and browsers can't exempt one message.
    let raw = `GET ${url.pathname} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (!/^(origin|cookie|sec-websocket-extensions)$/i.test(req.rawHeaders[i])) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    upstream.write(raw + '\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  upstream.on('error', (err) => { console.error(`rex socket: ${err.message}`); client.destroy(); });
  client.on('error', () => upstream.destroy());
});

server.listen(PORT, HOST, () => {
  const { port } = server.address();
  ORIGINS = new Set([`http://localhost:${port}`, `http://${HOST}:${port}`]);
  console.log(`rex-web proxying ${SOCK}`);
  console.log(`open http://localhost:${port}/#token=${TOKEN}`);
});
if (APP) process.stdin.on('end', () => process.exit()).resume();
