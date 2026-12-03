// M3U Player server: serves the app and a built-in proxy, with no dependencies.
//
//   node server/server.js            (Node 18+)
//
// Environment:
//   PORT           port to listen on (default 8080)
//   HOST           address to bind (default 0.0.0.0; the installer uses 127.0.0.1 behind Caddy)
//   PROXY_KEY      if set, the proxy only works for requests carrying ?key=<PROXY_KEY>
//   ALLOW_PRIVATE  set to 1 to let the proxy reach private/LAN addresses (off by default)
//
// The proxy (GET /proxy?url=<link>) lets the app reach http:// IPTV servers and
// servers without CORS headers. HLS playlists are rewritten so their segments
// also go through it. GET /proxy without a url reports whether a key is needed.

import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { isIP } from 'node:net';
import { handleHls, handleDownload } from './transcode.js';
import { handleSync } from './sync.js';
import { handleGuide } from './guide.js';
import { handleCatalog } from './catalog.js';
import { handleTmdb } from './tmdb.js';
import { handleImg } from './img.js';
import { handleLogo } from './logos.js';
import { handleFixtures } from './fixtures.js';
import { handleAvatar } from './avatar.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.PORT) || 8080;
const hostAddr = process.env.HOST || '0.0.0.0';
const proxyKey = process.env.PROXY_KEY || '';
const allowPrivate = process.env.ALLOW_PRIVATE === '1';

// Only the app's own files are served, never server code, tests or git data.
const PUBLIC = /^\/(index\.html|manifest\.webmanifest|sw\.js|(css|js|vendor|icons)\/[\w.-]+)$/;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-expose-headers': '*',
};
// Response headers not passed through from upstream (hop-by-hop, or unsafe to forward).
const DROP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length', 'set-cookie',
  'content-security-policy', 'x-frame-options', 'strict-transport-security', 'alt-svc']);

export function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(h) === 6) return h === '::1' || h === '::' || /^(fc|fd|fe80)/.test(h) || h.startsWith('::ffff:');
  return false;
}

export function rewriteHls(text, base, wrap) {
  return text.split('\n').map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${wrap(new URL(uri, base).href)}"`);
    return wrap(new URL(t, base).href);
  }).join('\n');
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...CORS, ...headers });
  res.end(body);
}

async function handleProxy(req, res, url) {
  const target = url.searchParams.get('url');
  const key = url.searchParams.get('key') || '';
  if (!target) {
    return send(res, 200, JSON.stringify({ m3uProxy: true, keyRequired: !!proxyKey, keyValid: !proxyKey || key === proxyKey }),
      { 'content-type': 'application/json', 'cache-control': 'no-store' });
  }
  if (proxyKey && key !== proxyKey) return send(res, 403, 'Wrong or missing proxy key');
  let t;
  try { t = new URL(target); } catch { return send(res, 400, 'Bad url'); }
  if (!/^https?:$/.test(t.protocol)) return send(res, 400, 'Only http and https links');
  if (!allowPrivate && isPrivateHost(t.hostname)) return send(res, 403, 'Private addresses are blocked');

  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  const headers = { 'user-agent': req.headers['user-agent'] || 'Mozilla/5.0' };
  if (req.headers.range) headers.range = req.headers.range;

  let upstream, next = t;
  try {
    // Follow redirects by hand so every hop gets the same private-address check (a public link can't
    // bounce the proxy onto the server's own localhost services).
    for (let hop = 0; ; hop++) {
      upstream = await fetch(next, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, redirect: 'manual', signal: ctrl.signal });
      const loc = upstream.headers.get('location');
      if (!(upstream.status >= 300 && upstream.status < 400 && loc) || hop >= 5) break;
      next = new URL(loc, next);
      if (!/^https?:$/.test(next.protocol) || (!allowPrivate && isPrivateHost(next.hostname))) return send(res, 403, 'Redirect to a private address was blocked');
    }
  } catch (e) {
    if (!res.headersSent) send(res, 502, `Upstream error: ${e.cause?.code || e.message}`);
    return;
  }

  const out = { ...CORS };
  upstream.headers.forEach((v, k) => { if (!DROP.has(k)) out[k] = v; });
  const type = upstream.headers.get('content-type') || '';
  const finalUrl = upstream.url || next.href;
  const maybeHls = /mpegurl/i.test(type) || /\.m3u8$/i.test(new URL(finalUrl).pathname);

  if (maybeHls && req.method !== 'HEAD' && upstream.ok) {
    const text = await upstream.text();
    const wrap = u => `${url.pathname}?${proxyKey ? `key=${encodeURIComponent(key)}&` : ''}url=${encodeURIComponent(u)}`;
    const body = text.includes('#EXT-X-') ? rewriteHls(text, finalUrl, wrap) : text;
    res.writeHead(upstream.status, { ...out, 'content-length': Buffer.byteLength(body) });
    return res.end(body);
  }

  const len = upstream.headers.get('content-length');
  if (len && !upstream.headers.get('content-encoding')) out['content-length'] = len;
  res.writeHead(upstream.status, out);
  if (!upstream.body || req.method === 'HEAD') return res.end();
  Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
}

async function handleStatic(req, res, url) {
  let path = decodeURIComponent(url.pathname);
  if (path === '/' || path === '') path = '/index.html';
  if (!PUBLIC.test(path)) return send(res, 404, 'Not found');
  const file = normalize(join(root, path));
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return send(res, 404, 'Not found');
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    send(res, 404, 'Not found');
  }
}

// Errors the app hits on your devices (script errors, streams that won't play) land in run.log, so problems
// can be diagnosed without describing them. Key-gated, size-capped, rate-limited.
let logCount = 0, logWindow = 0;
function handleClientLog(req, res, url) {
  if (proxyKey && url.searchParams.get('key') !== proxyKey) return send(res, 403, 'Wrong or missing key');
  if (Date.now() - logWindow > 60_000) { logWindow = Date.now(); logCount = 0; }
  let body = '';
  req.on('data', d => { if (body.length < 4000) body += d; });
  req.on('end', () => {
    if (++logCount <= 30) {
      try {
        const j = JSON.parse(body);
        const ua = req.headers['user-agent'] || '';
        const dev = /iPhone|iPad/.test(ua) ? 'iPhone' : /Macintosh/.test(ua) ? (/Chrome/.test(ua) ? 'Mac Chrome' : 'Mac Safari') : 'other';
        console.log(`[client ${dev}] ${String(j.kind || 'error').slice(0, 20)}: ${String(j.message || '').slice(0, j.kind === 'perf' ? 1000 : 300).replace(/\s+/g, ' ')}${j.where ? ` @ ${String(j.where).slice(0, 120)}` : ''}`);
      } catch {}
    }
    send(res, 204, '');
  });
}

export function createAppServer() {
  return createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return send(res, 400, 'Bad request'); }   // e.g. '//' would crash the server
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (url.pathname === '/sync' && req.method === 'POST') console.log(`[sync] ${(req.headers['user-agent'] || '').replace(/^.*?\(([^;)]+).*$/, '$1')}`);
    if (url.pathname === '/sync' || url.pathname === '/sync/stream') return handleSync(req, res, url, send).catch(e => { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); });
    if (url.pathname === '/avatars' || url.pathname.startsWith('/avatar/')) return handleAvatar(req, res, url, send).catch(e => { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); });
    if (url.pathname === '/log' && req.method === 'POST') return handleClientLog(req, res, url);
    if (url.pathname.startsWith('/tmdb/')) return handleTmdb(req, res, url, send);
    if (url.pathname === '/download') return handleDownload(req, res, url, send, u => /^https?:$/.test(u.protocol) && (allowPrivate || !isPrivateHost(u.hostname)))
      .catch(e => { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); });
    if (url.pathname === '/img') return handleImg(req, res, url, send, u => allowPrivate || !isPrivateHost(u.hostname));
    if (url.pathname === '/logo') return handleLogo(req, res, url, send, u => allowPrivate || !isPrivateHost(u.hostname))
      .catch(e => { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); });
    if (url.pathname === '/vod') return handleCatalog(req, res, url, send, u => /^https?:$/.test(u.protocol) && (allowPrivate || !isPrivateHost(u.hostname)))
      .catch(e => { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); });
    if (url.pathname === '/guide') return handleGuide(req, res, url, send, u => /^https?:$/.test(u.protocol) && (allowPrivate || !isPrivateHost(u.hostname)))
      .catch(e => { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); });
    if (url.pathname === '/fixtures' || url.pathname === '/fixtures/channels') return handleFixtures(req, res, url, send, u => /^https?:$/.test(u.protocol) && (allowPrivate || !isPrivateHost(u.hostname)))
      .catch(e => { console.error(e); if (!res.headersSent) send(res, 500, 'Server error'); });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    const handler = url.pathname === '/proxy' ? handleProxy
      : (url.pathname === '/hls' || url.pathname.startsWith('/hls/')) ? handleHls
      : handleStatic;
    handler(req, res, url).catch(err => {
      if (!res.headersSent) send(res, 500, 'Server error');
      else res.destroy();
      console.error(err);
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  startWatchdog();
  createAppServer().listen(port, hostAddr, () => {
    console.log(`M3U Player on http://${hostAddr === '0.0.0.0' ? 'localhost' : hostAddr}:${port}${proxyKey ? ' (proxy key required)' : ''}`);
  });
}

process.on('uncaughtException', e => console.error('[uncaught]', e));   // one bad request must never take the app down


// Watchdog. In Dec 2026 the server twice got stuck for hours: still running, a full CPU core busy, answering nothing.
// A second thread watches a heartbeat from this one; if it stops for 60s (the longest normal busy spell, a guide index,
// is about 20s) it notes it in run.log and ends the process, and run.cmd starts a fresh one 2 seconds later.
function startWatchdog() {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  const tick = () => Atomics.store(beat, 0, Math.floor(Date.now() / 1000) & 0x7fffffff);
  tick(); setInterval(tick, 5000).unref();
  const log = join(fileURLToPath(new URL('..', import.meta.url)), 'run.log');
  new Worker(`
    const { workerData: { beat, log } } = require('node:worker_threads'); const fs = require('node:fs');
    setInterval(() => {
      const late = (Math.floor(Date.now() / 1000) & 0x7fffffff) - Atomics.load(beat, 0);
      if (late > 60) { try { fs.appendFileSync(log, '[watchdog] server stuck for ' + late + 's: restarting\\n'); } catch {} process.kill(process.pid); }
    }, 5000);
  `, { eval: true, workerData: { beat, log } }).unref();
}
