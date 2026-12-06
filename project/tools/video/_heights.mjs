// one-off: sample a top-surface height grid for every zone from its collision BVH, for camera path clearance checks
import fs from 'node:fs';
import { chromium } from 'playwright-core';
const OUT = process.argv[2];
const CELL = 2;
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 320, height: 180 } });
await page.goto('http://127.0.0.1:5190/?walk=1', { waitUntil: 'load' });
await page.waitForFunction(() => /ready/.test(document.getElementById('startLoad').textContent), null, { timeout: 60000 });
await page.evaluate(() => { document.getElementById('start').style.display = 'none'; window.__world.player.fly = true; });
const res = {};
for (const id of ['meridian', 'frontline', 'elderbloom', 'octree', 'neon', 'meshcity', 'fortnite-city', 'fortnite-og']) {
  await page.evaluate((id) => { const w = window.__world, z = w.zones.zones.find(q => q.id === id); w.player.position.set((z.rect[0] + z.rect[2]) / 2, 300, (z.rect[1] + z.rect[3]) / 2); }, id);
  await page.waitForFunction((id) => window.__world.zones.zones.find(q => q.id === id).state === 'ready', id, { timeout: 90000 });
  res[id] = await page.evaluate(({ id, CELL }) => {
    const w = window.__world, T = w.THREE, z = w.zones.zones.find(q => q.id === id);
    const bvh = z.collider.geometry.boundsTree;
    const [x0, z0, x1, z1] = z.rect, nx = Math.ceil((x1 - x0) / CELL), nz = Math.ceil((z1 - z0) / CELL);
    const h = new Array(nx * nz), ray = new T.Ray(new T.Vector3(), new T.Vector3(0, -1, 0));
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      ray.origin.set(x0 + (i + 0.5) * CELL, 400, z0 + (j + 0.5) * CELL);
      const hit = bvh.raycastFirst(ray, T.DoubleSide);
      h[j * nx + i] = hit ? +hit.point.y.toFixed(1) : null;
    }
    return { x0, z0, cell: CELL, nx, nz, h };
  }, { id, CELL });
  const vals = res[id].h.filter(v => v != null);
  console.log(id, res[id].nx, 'x', res[id].nz, 'max', vals.reduce((a, b) => Math.max(a, b), -1e9).toFixed(1));
}
fs.writeFileSync(OUT, JSON.stringify(res));
await browser.close();
