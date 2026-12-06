#!/usr/bin/env node
// Serves demo/ on http://127.0.0.1:5200 (or PORT) with no dependencies, for trying the static viewer locally.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEMO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'demo');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const port = Number(process.env.PORT) || 5200;
// The same response headers as on Vercel (demo/vercel.json), so the content-security policy is tested locally too.
const RULES = (JSON.parse(fs.readFileSync(path.join(DEMO, 'vercel.json'), 'utf8')).headers ?? [])
  .map((r) => ({ re: new RegExp(`^${r.source.replace(/\(\.\*\)/g, '.*')}$`), headers: r.headers }));
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const file = path.join(DEMO, path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '') || 'index.html');
  const target = fs.existsSync(file) && fs.statSync(file).isDirectory() ? path.join(file, 'index.html') : file;
  if (!target.startsWith(DEMO) || !fs.existsSync(target)) { res.writeHead(404); res.end('not found'); return; }
  const extra = Object.fromEntries(RULES.filter((r) => r.re.test(url.pathname)).flatMap((r) => r.headers.map((h) => [h.key, h.value])));
  res.writeHead(200, { ...extra, 'content-type': TYPES[path.extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(target).pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`demo: http://127.0.0.1:${port}`));
