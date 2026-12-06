// Browser walk tests: replays the audit's test cases (tools/checks/colaudit.mjs report) with the REAL player
// (window.__world: same controller, same streamed zone colliders, same update loop) in system Chrome.
//   node tools/checks/_wallcheck.mjs <report.json> [zoneId ...] [--shots] [--sprint]
// Needs the dev server on 127.0.0.1:5190. Per zone it teleports the player onto each case's ground point
// (settles it), holds W (or Shift+W with --sprint) for dist+2 m of walking, and checks:
//   wallTests  - walking INTO a real wall: the capsule centre must end up on the near side of the visual wall plane
//   openTests  - walking through a gap between walls: must get >= 5 m through
//   leaks      - confirmed audit leaks: reports whether the browser agrees (it should walk through)
//   phantoms   - audit phantoms: reports whether the browser really stops short
// --shots writes small JPGs (before / after walking) for the first wall / opening / leak / phantom case per zone
// to test-runs/reports/shots-physics/.
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const report = JSON.parse(fs.readFileSync(args[0], 'utf8'));
const only = args.slice(1).filter((a) => !a.startsWith('--'));
const SHOTS = args.includes('--shots'), SPRINT = args.includes('--sprint');
const SHOT_DIR = new URL('../../test-runs/reports/shots-physics/', import.meta.url).pathname.replace(/%20/g, ' ');
if (SHOTS) fs.mkdirSync(SHOT_DIR, { recursive: true });

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto('http://127.0.0.1:5190/?walk=1', { waitUntil: 'load' });
await page.waitForFunction(() => /ready/.test(document.getElementById('startLoad').textContent), null, { timeout: 60000 });
await page.evaluate(() => { document.getElementById('start').style.display = 'none'; });

// teleport onto (x, groundY, z), settle, walk (dx,dz) for `secs`, report. All synchronous so the page's
// own rAF loop can't interleave. `plane` (optional) = visual wall plane for the crossing measure.
const runCase = (c, sprint) => page.evaluate(({ c, sprint }) => {
  const w = window.__world, H = 1.75, DT = 1 / 60;
  const key = (type, code) => window.dispatchEvent(new KeyboardEvent(type, { code }));
  w.player.fly = false;
  w.player.position.set(c.x, c.y + H + 0.03, c.z); w.player.velocity.set(0, 0, 0); w.player.onGround = false;
  const yaw = Math.atan2(-c.dir[0], -c.dir[1]);
  w.setView(yaw, -0.05);
  for (let i = 0; i < 20; i++) w.step(DT);
  const sx = w.player.position.x, sz = w.player.position.z, sy = w.player.position.y;
  const settled = Math.hypot(sx - c.x, sz - c.z) < 0.3 && w.player.onGround;
  const here = w.zones.zones.filter((z) => z.collider).map((z) => z.id);
  key('keydown', 'KeyW'); if (sprint) key('keydown', 'ShiftLeft');
  const n = Math.ceil(c.secs / DT);
  for (let i = 0; i < n; i++) w.step(DT);
  key('keyup', 'KeyW'); key('keyup', 'ShiftLeft');
  const p = w.player.position;
  const prog = (p.x - sx) * c.dir[0] + (p.z - sz) * c.dir[1];
  const cross = c.plane ? (p.x - c.plane.px) * -c.plane.nx + (p.z - c.plane.pz) * -c.plane.nz : null;
  return { settled, prog, cross, loaded: here, end: [p.x, p.y - H, p.z], start: [sx, sy - H, sz], dy: p.y - sy };
}, { c, sprint });

const shot = async (name) => {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOT_DIR}${name}.jpg`, type: 'jpeg', quality: 55, clip: { x: 0, y: 0, width: 960, height: 540 } });
};
// place + look only (for the "before" picture), restoring nothing: the next case teleports again
const place = (c) => page.evaluate((c) => {
  const w = window.__world;
  w.player.position.set(c.x, c.y + 1.78, c.z); w.player.velocity.set(0, 0, 0);
  w.setView(Math.atan2(-c.dir[0], -c.dir[1]), -0.05);
  for (let i = 0; i < 20; i++) w.step(1 / 60);
}, c);

const SHOTS_PER = { wall: 3, open: 2, leak: 1, phantom: 1 };
const summary = [];
for (const z of report) {
  if (only.length && !only.includes(z.id)) continue;
  const key = await page.evaluate((id) => window.__world.zones.zones.find((q) => q.id === id).key, z.id);
  await page.evaluate((k) => window.__world.goto(k), key);
  // teleport to the zone's first test point so it streams in, then wait for it
  const first = z.wallTests[0] || z.openTests[0] || z.leaks[0] || z.phantoms[0];
  if (!first) { console.log(z.id, 'no test cases'); continue; }
  await page.evaluate((c) => { const w = window.__world; w.player.position.set(c.x, c.y + 3, c.z); w.player.velocity.set(0, 0, 0); }, first);
  await page.waitForFunction((id) => { window.__world.step(1 / 60); return window.__world.zones.zones.find((q) => q.id === id).state === 'ready'; }, z.id, { timeout: 90000, polling: 200 });
  await page.waitForTimeout(500);

  const res = { id: z.id, walls: { n: 0, ok: 0, bad: [] }, opens: { n: 0, ok: 0, bad: [] }, leaks: { n: 0, agree: 0, off: [] }, phantoms: { n: 0, agree: 0, off: [] }, unsettled: 0 };
  let shotN = { wall: 0, open: 0, leak: 0, phantom: 0 };
  const maybeShot = async (kind, c, r, tag) => {
    if (!SHOTS || shotN[kind] >= SHOTS_PER[kind]) return;
    const i = ++shotN[kind];
    await place(c); await shot(`${z.id}-${kind}${i}-before`);
    await runCase(c, SPRINT);
    await shot(`${z.id}-${kind}${i}-after-${tag}`);
  };
  for (const t of z.wallTests) {
    const r = await runCase({ ...t, secs: (t.dist + 2) / (SPRINT ? 9 : 4.5) + 0.3 }, SPRINT);
    if (!r.settled) { res.unsettled++; continue; }
    res.walls.n++;
    if (r.cross < 0) res.walls.ok++; else res.walls.bad.push({ x: t.x, y: t.y, z: t.z, dir: t.dir, dist: t.dist, cross: +r.cross.toFixed(2) });
    await maybeShot('wall', { ...t, secs: (t.dist + 2) / 4.5 + 0.3 }, r, r.cross < 0 ? 'blocked' : 'LEAK');
  }
  for (const t of z.openTests) {
    const r = await runCase({ ...t, secs: 6 / (SPRINT ? 9 : 4.5) }, SPRINT);
    if (!r.settled) { res.unsettled++; continue; }
    res.opens.n++;
    if (r.prog >= 5) res.opens.ok++; else res.opens.bad.push({ x: t.x, y: t.y, z: t.z, dir: t.dir, gap: t.gap, prog: +r.prog.toFixed(2) });
    await maybeShot('open', { ...t, secs: 6 / 4.5 }, r, r.prog >= 5 ? 'passed' : 'BLOCKED');
  }
  for (const t of z.leaks.slice(0, 12)) {
    const plane = { px: t.wall[0], pz: t.wall[2], nx: -t.dir[0], nz: -t.dir[1] };   // approximate: wall faces the walker
    const r = await runCase({ ...t, plane, secs: (t.dist + 2) / (SPRINT ? 9 : 4.5) + 0.3 }, SPRINT);
    if (!r.settled) { res.unsettled++; continue; }
    res.leaks.n++;
    if (r.prog >= t.dist + 0.5) res.leaks.agree++; else res.leaks.off.push({ x: t.x, y: t.y, z: t.z, dir: t.dir, dist: t.dist, prog: +r.prog.toFixed(2) });
    await maybeShot('leak', { ...t, secs: (t.dist + 2) / 4.5 + 0.3 }, r, r.prog >= t.dist + 0.5 ? 'passed-through' : 'blocked');
  }
  for (const t of z.phantoms.slice(0, 12)) {
    const r = await runCase({ ...t, secs: (t.visibleClearTo + 0.3) / (SPRINT ? 9 : 4.5) }, SPRINT);
    if (!r.settled) { res.unsettled++; continue; }
    res.phantoms.n++;
    if (r.prog < t.visibleClearTo - 1.0) res.phantoms.agree++; else res.phantoms.off.push({ x: t.x, y: t.y, z: t.z, dir: t.dir, prog: +r.prog.toFixed(2) });
    await maybeShot('phantom', { ...t, secs: (t.visibleClearTo + 0.3) / 4.5 }, r, r.prog < t.visibleClearTo - 1.0 ? 'stopped' : 'passed');
  }
  summary.push(res);
  console.log(`${z.id.padEnd(14)} walls blocked ${res.walls.ok}/${res.walls.n} | openings passed ${res.opens.ok}/${res.opens.n} | audit leaks reproduced ${res.leaks.agree}/${res.leaks.n} | audit phantoms reproduced ${res.phantoms.agree}/${res.phantoms.n} | unsettled ${res.unsettled}`);
  for (const k of ['walls', 'opens']) for (const b of res[k].bad) console.log('   ', k, 'FAIL', JSON.stringify(b));
}
fs.writeFileSync(`${SHOT_DIR.replace('shots-physics/', '')}colaudit-wallcheck${SPRINT ? '-sprint' : ''}.json`, JSON.stringify(summary, null, 1));
await browser.close();
