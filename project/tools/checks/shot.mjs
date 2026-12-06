// Screenshot the running dev server from given camera spots (fly mode, no gravity).
// usage: node tools/checks/shot.mjs out.jpg x y z yaw pitch [x y z yaw pitch ...]  (writes out-1.jpg, out-2.jpg... when several)
import { chromium } from 'playwright-core';
const [out, ...nums] = process.argv.slice(2);
const views = []; for (let i = 0; i + 4 < nums.length + 0; i += 5) views.push(nums.slice(i, i + 5).map(Number));
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto('http://127.0.0.1:5190/?walk=1', { waitUntil: 'load' });
await page.waitForFunction(() => /ready/.test(document.getElementById('startLoad').textContent), null, { timeout: 60000 });
await page.evaluate(() => { document.getElementById('start').style.display = 'none'; window.__world.player.fly = true; });
for (const [i, [x, y, z, yaw, pitch]] of views.entries()) {
  await page.evaluate(([x, y, z, yaw, pitch]) => { const w = window.__world; w.player.position.set(x, y, z); w.setView(yaw, pitch); }, [x, y, z, yaw, pitch]);
  await page.waitForTimeout(600);
  await page.waitForFunction(() => !window.__world.zones.zones.some((q) => q.state === 'loading'), null, { timeout: 60000 });
  await page.waitForTimeout(900);
  const f = views.length > 1 ? out.replace(/\.jpg$/, `-${i + 1}.jpg`) : out;
  await page.screenshot({ path: f, quality: 80 });
  console.log(f, await page.evaluate(() => window.__world.zones.resident.map((z) => z.id).join(',')));
}
await browser.close();
