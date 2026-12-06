// Bake the code-built worlds to static GLBs in sources/ by running each one headless in Chrome.
// The source projects are only served and read, never written.
// usage: node tools/city-assets/bake-web.mjs meridian meshcity neon frontline
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright-core';

const HOME = os.homedir();
const WORLDS = {
  meridian: { dir: `${HOME}/llm-society-sim/3D Worlds/5 - Source projects/meridian-city`, page: '/', min: 300 },
  meshcity: { dir: `${HOME}/llm-society-sim/mesh-city-preview/public`, page: '/', min: 200 },
  neon: { dir: `${HOME}/llm-society-sim/3D Worlds/2 - Neon Hollow (little city at night)`, page: '/Neon-Hollow%20LATEST.html', min: 200 },
  frontline: { vite: `${HOME}/llm-society-sim/3D Worlds/1 - Frontline Zero Hour (urban combat)/photorealistic-urban-combat-environment`, page: '/', min: 200 },
};
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.glb': 'model/gltf-binary', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.hdr': 'application/octet-stream', '.css': 'text/css', '.map': 'application/json' };

function serve(dir, port) {
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(dir, p);
    if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((ok) => srv.listen(port, '127.0.0.1', () => ok(srv)));
}

const bundle = (await esbuild.build({ entryPoints: ['tools/city-assets/exporter-entry.js'], bundle: true, format: 'iife', write: false, minify: true })).outputFiles[0].text;
fs.mkdirSync('sources', { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });

for (const [i, id] of process.argv.slice(2).entries()) {
  const w = WORLDS[id];
  const port = 8111 + i;
  let srv = null, vite = null;
  if (w.vite) {
    vite = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: w.vite, stdio: 'ignore' });
    for (let k = 0; k < 60; k++) { try { await fetch(`http://127.0.0.1:${port}/`); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }
  } else srv = await serve(w.dir, port);

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${id}] pageerror`, e.message.slice(0, 160)));
  await page.addInitScript(() => {
    window.__scenes = [];
    const t = new EventTarget();
    t.addEventListener('observe', (e) => { if (e.detail && e.detail.isScene) window.__scenes.push(e.detail); });
    window.__THREE_DEVTOOLS__ = t;
  });
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}${w.page}`, { waitUntil: 'load', timeout: 180000 });
  await page.addScriptTag({ content: bundle });

  // wait for the scene to finish building: mesh count above the floor and unchanged for 4 polls
  let last = -1, stable = 0;
  while (Date.now() - t0 < 180000) {
    const n = await page.evaluate(() => window.__sceneMeshes());
    stable = n === last && n >= w.min ? stable + 1 : 0;
    last = n;
    if (stable >= 4) break;
    await page.waitForTimeout(1000);
  }
  console.log(`[${id}] scene ready: ${last} meshes after ${((Date.now() - t0) / 1000).toFixed(0)}s`);

  const rep = await page.evaluate((skip) => window.__exportGLB(skip), w.skip || null);
  const parts = [];
  for (let c = 0; c < rep.chunks; c++) parts.push(Buffer.from(await page.evaluate((k) => window.__glbChunks[k], c), 'base64'));
  const out = `sources/${id}.glb`;
  fs.writeFileSync(out, Buffer.concat(parts));
  console.log(`[${id}] exported ${out}`, JSON.stringify(rep));

  await ctx.close();
  if (srv) srv.close();
  if (vite) vite.kill('SIGTERM');
}
await browser.close();
