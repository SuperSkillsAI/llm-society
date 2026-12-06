// Headless GPU walkthrough of the running dev server: visits every world, records load time,
// fps, memory and what's resident, screenshots each one, then walks the whole road to check
// that worlds unload behind you.   usage: node tools/checks/walkthrough.mjs [outDir]
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const OUT = process.argv[2] || 'shots';
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 200)); });
const t0 = Date.now();
await page.goto('http://127.0.0.1:5190/?walk=1', { waitUntil: 'load' });
await page.waitForFunction(() => /ready/.test(document.getElementById('startLoad').textContent), null, { timeout: 60000 });
console.log(`start screen ready in ${Date.now() - t0} ms`);
await page.evaluate(() => { document.getElementById('start').style.display = 'none'; });

const probe = () => page.evaluate(async () => {
  const w = window.__world;
  const t = performance.now(); let n = 0;
  await new Promise((r) => { const f = () => { n++; performance.now() - t < 1500 ? requestAnimationFrame(f) : r(); }; requestAnimationFrame(f); });
  return {
    fps: Math.round(n / ((performance.now() - t) / 1000)),
    tris: w.renderer.info.render.triangles, draws: w.renderer.info.render.calls,
    geo: w.renderer.info.memory.geometries, tex: w.renderer.info.memory.textures,
    heapMB: Math.round(performance.memory.usedJSHeapSize / 1e6),
    resident: w.zones.resident.map((z) => z.id),
    y: +w.player.position.y.toFixed(2),
  };
});

const rows = [];
const zones = await page.evaluate(() => window.__world.zones.zones.map((z) => ({ key: z.key, id: z.id, name: z.name })));
for (const z of zones) {
  await page.evaluate((k) => window.__world.goto(k), z.key);
  const ts = Date.now();
  await page.waitForFunction((k) => window.__world.zones.zones.find((q) => q.key === k).state === 'ready', z.key, { timeout: 60000 });
  const loadMs = await page.evaluate((k) => window.__world.zones.zones.find((q) => q.key === k).loadMs, z.key);
  await page.waitForTimeout(1200);   // let the player settle onto the ground
  const p = await probe();
  rows.push({ world: z.name, loadMs, waitedMs: Date.now() - ts, ...p });
  await page.screenshot({ path: `${OUT}/${z.key}-${z.id}.jpg`, quality: 80 });
}
console.table(rows);

// walk the whole road west -> east at sprint pace (teleport in 20 m hops) and track residency
const walk = await page.evaluate(async () => {
  const w = window.__world, m = w.manifest; let maxResident = 0; const log = [];
  for (let x = m.road.x0; x <= m.road.x1; x += 20) {
    w.teleport(x, 0, -Math.PI / 2);
    for (let i = 0; i < 20; i++) { w.step(1 / 30); await new Promise((r) => setTimeout(r, 30)); }
    const r = w.zones.resident.map((z) => z.id);
    maxResident = Math.max(maxResident, r.length);
    log.push(`${x}: ${r.join(',')}`);
  }
  return { maxResident, heapMB: Math.round(performance.memory.usedJSHeapSize / 1e6), geo: w.renderer.info.memory.geometries, tex: w.renderer.info.memory.textures, log };
});
console.log('road walk: max worlds resident =', walk.maxResident, '| end heap', walk.heapMB, 'MB | geo', walk.geo, 'tex', walk.tex);
console.log(walk.log.filter((_, i) => i % 5 === 0).join('\n'));
fs.writeFileSync(`${OUT}/report.json`, JSON.stringify({ rows, walk }, null, 1));
await browser.close();
