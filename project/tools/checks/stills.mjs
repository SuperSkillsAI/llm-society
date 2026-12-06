// Render reference stills from the combined world. usage: node tools/checks/stills.mjs <outDir>
import fs from 'node:fs';
import { chromium } from 'playwright-core';
const OUT = process.argv[2]; fs.mkdirSync(OUT, { recursive: true });
// [name, x, y, z, look x, y, z]  (Frontline tower office floor: slab y≈28.1, glass south & west)
const SHOTS = [
  ['office-a', 466, 29.3, -92.5, 452, 29.0, -101],
  ['office-b', 455, 29.3, -92.5, 468, 29.0, -102],
  ['office-c', 460, 29.3, -94, 451, 29.4, -96],
  ['office-d', 460, 29.3, -94, 460, 29.2, -104],
  ['office-e', 467, 29.6, -101.5, 453, 29.0, -93],
  ['office-f', 453.5, 29.6, -101.5, 467, 29.0, -93],
];
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto('http://127.0.0.1:5190/?walk=1', { waitUntil: 'load' });
await page.waitForFunction(() => /ready/.test(document.getElementById('startLoad').textContent), null, { timeout: 90000 });
await page.evaluate(() => { document.getElementById('start').style.display = 'none'; document.getElementById('hud').style.display = 'none'; const w = window.__world; w.renderer.setAnimationLoop(null); w.player.fly = true; w.camera.fov = 60; w.camera.updateProjectionMatrix(); });
for (const [name, x, y, z, lx, ly, lz] of SHOTS) {
  await page.evaluate(async ([x, y, z, lx, ly, lz]) => {
    const w = window.__world, dx = lx - x, dy = ly - y, dz = lz - z;
    w.player.position.set(x, y, z);
    w.setView(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)));
    for (let k = 0; k < 600; k++) { w.step(0); if (!w.zones.zones.some(q => q.state === 'loading')) break; await new Promise(r => setTimeout(r, 40)); }
    w.step(0); w.render();
  }, [x, y, z, lx, ly, lz]);
  await page.screenshot({ path: `${OUT}/${name}.jpg`, type: 'jpeg', quality: 95 });
}
await browser.close();
