// FPS/perf probe used for the before/after comparison in the character-controller task.
// Visits every zone by key, waits for it to be ready + settle, measures fps over ~3s,
// plus tris/draws/heapMB. Same viewport/flags for both runs so the numbers are comparable.
//   node tools/checks/perf-probe.mjs <outFile.json>
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const OUT = process.argv[2] || 'test-runs/reports/perf-before.json';
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('pageerror', (e) => console.log('pageerror', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 200)); });

await page.goto('http://127.0.0.1:5190/?walk=1', { waitUntil: 'load' });
await page.waitForFunction(() => /ready/.test(document.getElementById('startLoad').textContent), null, { timeout: 60000 });
await page.evaluate(() => { document.getElementById('start').style.display = 'none'; });

const probe = () => page.evaluate(async () => {
  const w = window.__world;
  const t = performance.now(); let n = 0;
  await new Promise((r) => { const f = () => { n++; performance.now() - t < 3000 ? requestAnimationFrame(f) : r(); }; requestAnimationFrame(f); });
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
  await page.waitForFunction((k) => window.__world.zones.zones.find((q) => q.key === k).state === 'ready', z.key, { timeout: 60000 });
  await page.waitForTimeout(1200);   // let the player settle onto the ground
  const p = await probe();
  rows.push({ key: z.key, id: z.id, world: z.name, ...p });
  console.log(z.key, z.id, p.fps, 'fps', p.tris, 'tris', p.draws, 'draws', p.heapMB, 'MB');
}
fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), rows }, null, 1));
console.table(rows.map(({ world, fps, tris, draws, heapMB, y }) => ({ world, fps, tris, draws, heapMB, y })));
await browser.close();
