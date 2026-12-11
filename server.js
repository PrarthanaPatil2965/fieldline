'use strict';

/*
 * Fieldline response desk server. Zero dependencies: `node server.js`.
 * Serves the PWA and a small JSON API backed by a JSON file in ./data.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { ReportStore, HttpError } = require('./server/store');

const ROOT = __dirname;
const MAX_BODY_BYTES = 32 * 1024;
const STATIC_FILES = new Set(['index.html', 'app.js', 'shared.js', 'styles.css', 'sw.js', 'manifest.json', 'fieldline.svg']);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { reject(new HttpError(413, 'too_large', 'Request body is too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (_) { reject(new HttpError(400, 'bad_json', 'Body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const name = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!STATIC_FILES.has(name)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
  fs.readFile(path.join(ROOT, name), (err, data) => {
    if (err) { res.writeHead(500); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(name)] || 'application/octet-stream', 'Cache-Control': name === 'sw.js' ? 'no-cache' : 'public, max-age=0' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

function createServer({ store = new ReportStore({ file: path.join(ROOT, 'data', 'reports.json') }), allowReset = true } = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (!pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
        serveStatic(req, res, pathname);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/health') return sendJson(res, 200, { ok: true, now: Date.now() });
      if (req.method === 'GET' && pathname === '/api/reports') {
        const stale = Number(url.searchParams.get('staleMinutes'));
        return sendJson(res, 200, store.list(stale > 0 && stale <= 24 * 60 ? { staleMinutes: stale } : {}));
      }
      if (req.method === 'POST' && pathname === '/api/reports') {
        const out = await store.ingest(await readJson(req));
        return sendJson(res, out.result === 'created' ? 201 : 200, out);
      }
      const match = pathname.match(/^\/api\/reports\/([A-Za-z0-9-]{1,64})$/);
      if (req.method === 'PATCH' && match) return sendJson(res, 200, store.update(match[1], await readJson(req)));
      if (req.method === 'POST' && pathname === '/api/demo/reset' && allowReset) { store.reset(); return sendJson(res, 200, { ok: true }); }
      throw new HttpError(404, 'not_found', 'Unknown endpoint');
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, Object.assign({ error: err.code, message: err.message }, err.extra));
      console.error(err);
      return sendJson(res, 500, { error: 'internal', message: 'Unexpected server error' });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 4173;
  createServer({ allowReset: process.env.FIELDLINE_ALLOW_RESET !== '0' }).listen(port, () => {
    console.log('Fieldline response desk running at http://localhost:' + port);
  });
}

module.exports = { createServer };
