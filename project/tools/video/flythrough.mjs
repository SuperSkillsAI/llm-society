// Drone flythrough of the combined world, rendered frame by frame in headless Chrome (GPU), then encoded.
// The dev server must be running (npm run dev).
//
//   node tools/video/flythrough.mjs --check                     path speeds + clearance report only
//   node tools/video/flythrough.mjs --preview <dir>             every 10th frame at 480x270 (quick look)
//   node tools/video/flythrough.mjs --render <dir>              all frames at 1920x1080 into <dir>
//
// Clearance uses a height grid made by tools/video/_heights.mjs (pass --heights <file>).
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { chromium } from 'playwright-core';

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const FPS = 30, DUR = 50, N = FPS * DUR;

// [time s, camera position, look-at point, flags]. x = east, z = south, y = up (metres).
const KEYS = [
  [0.0, [-170, 115, 10], [200, 5, 30]],            // wide opener over the start of the road
  [2.8, [-40, 70, 70], [150, 5, 150]],             // descend toward Neon Hollow
  [4.6, [70, 14, 147.5], [160, 9, 147.5]],         // drop into Neon's plaza lane
  [6.6, [150, 9, 147.5], [230, 9, 147.5]],
  [7.5, [190, 10, 147.5], [260, 10, 147.5]],       // hold straight until past the last buildings
  [8.6, [215, 16, 138], [225, 20, 80]],            // then turn north
  [10.0, [195, 32, 45], [163, 30, -60]],           // swing over the road
  [11.0, [163, 36, 0], [163, 34, -120]],           // line up with Meridian's canyon street (x = 163)
  [12.0, [163, 35, -50], [163, 34, -150]],
  [14.0, [163, 34, -165], [163, 36, -260]],        // between the downtown skyscrapers
  [15.0, [163, 40, -240], [215, 0, -190]],
  [16.4, [200, 60, -295], [270, 0, -170]],         // climb out the north end, looking back over the city
  [18.6, [320, 75, -170], [360, 0, 20]],           // high swing south
  [20.6, [360, 24, 0], [360, 5, 60]],              // over the road into Mesh City's avenue
  [21.8, [360, 5, 36], [360, 4, 70]],              // street level toward the hero building
  [22.9, [360, 18, 58], [360, 8, 95]],             // hop over it
  [23.6, [385, 9, 95], [470, 6, 93]],              // bank east to Fortnite City
  [25.2, [450, 5.5, 93], [520, 5, 93]],            // down its main street
  [27.0, [525, 5.5, 93], [570, 7, 90]],            // past the clock tower
  [28.4, [548, 14, 72], [470, 30, -60]],           // turn north across the road
  [30.4, [462, 30.1, -120], [460.5, 30.1, -97]],   // line up with the tower's south windows (8th floor)
  [31.2, [460.5, 30.1, -107], [459, 30.1, -95], 'inside'],
  [32.0, [459.5, 30.1, -99.5], [445, 30.1, -96], 'inside'],   // through the glass, turning inside the office
  [32.8, [455, 30.1, -96.5], [430, 31, -96.5], 'inside'],
  [33.5, [448, 30.4, -96.5], [420, 33, -97]],      // out the west windows
  [34.5, [432, 34, -97], [405, 45, -120]],
  [36.2, [430, 50, -150], [560, 30, -130]],        // U-turn over Frontline
  [38.0, [560, 38, -115], [640, 5, -106]],         // toward Elderbloom's rim
  [39.4, [600, 12, -106], [660, 6, -104]],         // dive into the pixel valley
  [41.2, [680, 13, -100], [730, 20, -80]],
  [42.4, [725, 28, -70], [805, 0, -52]],           // over the east rim
  [43.7, [802, 16, -52], [870, 10, -20]],          // over the Octree arena
  [45.3, [880, 20, -5], [980, 22, 0]],             // the causeway and ramp
  [47.0, [1000, 65, 5], [1200, 30, 0]],            // up over the island's west peak
  [50.0, [1230, 175, 70], [1450, 0, 0]],           // rising reveal of the whole island
];

// ---- time -> key index with a monotone cubic (no speed jumps at keys) ----
const T = KEYS.map((k) => k[0]), n = KEYS.length;
const d = T.map((_, i) => (i < n - 1 ? 1 / (T[i + 1] - T[i]) : 0));
const m = T.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : (d[i - 1] + d[i]) / 2));
function keyIndex(t) {
  if (t <= T[0]) return 0;
  if (t >= T[n - 1]) return n - 1;
  let i = 0; while (T[i + 1] < t) i++;
  const h = T[i + 1] - T[i], s = (t - T[i]) / h;
  const h00 = 2 * s ** 3 - 3 * s ** 2 + 1, h10 = s ** 3 - 2 * s ** 2 + s, h01 = -2 * s ** 3 + 3 * s ** 2, h11 = s ** 3 - s ** 2;
  return h00 * i + h10 * h * m[i] + h01 * (i + 1) + h11 * h * m[i + 1];
}
const posCurve = new THREE.CatmullRomCurve3(KEYS.map((k) => new THREE.Vector3(...k[1])), false, 'centripetal');
const lookCurve = new THREE.CatmullRomCurve3(KEYS.map((k) => new THREE.Vector3(...k[2])), false, 'centripetal');

// ---- precompute every frame: position, yaw, pitch, roll ----
const frames = [];
let prevYaw = null;
for (let f = 0; f < N; f++) {
  const t = f / FPS, ki = keyIndex(t), u = ki / (n - 1);
  const p = posCurve.getPoint(u), l = lookCurve.getPoint(u), dir = l.clone().sub(p);
  let yaw = Math.atan2(-dir.x, -dir.z);
  if (prevYaw !== null) { while (yaw - prevYaw > Math.PI) yaw -= 2 * Math.PI; while (yaw - prevYaw < -Math.PI) yaw += 2 * Math.PI; }
  prevYaw = yaw;
  const pitch = Math.atan2(dir.y, Math.hypot(dir.x, dir.z));
  const inside = KEYS[Math.min(n - 1, Math.floor(ki))][3] === 'inside';
  frames.push({ t, p: p.toArray(), yaw, pitch, roll: 0, inside });
}
// bank into turns: roll follows yaw rate, smoothed forward and backward so it never lags
const raw = frames.map((fr, i) => {
  const a = frames[Math.max(0, i - 1)].yaw, b = frames[Math.min(N - 1, i + 1)].yaw;
  return Math.max(-0.14, Math.min(0.14, ((b - a) * FPS) / 2 * 0.22));
});
const sm = raw.slice();
for (let pass = 0; pass < 2; pass++) {
  for (let i = 1; i < N; i++) sm[i] = sm[i - 1] + (sm[i] - sm[i - 1]) * 0.12;
  for (let i = N - 2; i >= 0; i--) sm[i] = sm[i + 1] + (sm[i] - sm[i + 1]) * 0.12;
}
frames.forEach((fr, i) => { fr.roll = sm[i]; });

// ---- report: speed per segment + clearance against the height grids ----
function report() {
  for (let i = 0; i < n - 1; i++) {
    const a = frames[Math.round(T[i] * FPS)], b = frames[Math.min(N - 1, Math.round(T[i + 1] * FPS))];
    const dist = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2]);
    console.log(`${T[i].toFixed(1).padStart(5)}–${T[i + 1].toFixed(1).padEnd(5)} ${(dist / (T[i + 1] - T[i])).toFixed(0).padStart(4)} m/s  ${KEYS[i][1].join(',')}`);
  }
  const hf = opt('--heights');
  if (!hf) return;
  const H = JSON.parse(fs.readFileSync(hf, 'utf8'));
  const man = JSON.parse(fs.readFileSync('src/manifest.json', 'utf8'));
  let bad = 0;
  for (const [i, fr] of frames.entries()) {
    const [x, y, z] = fr.p;
    for (const zn of man.zones) {
      const g = H[zn.id]; if (!g) continue;
      const ci = Math.floor((x - g.x0) / g.cell), cj = Math.floor((z - g.z0) / g.cell);
      if (ci < 0 || cj < 0 || ci >= g.nx || cj >= g.nz) continue;
      let top = -Infinity;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {   // 2 m cells, 1-cell margin
        const v = g.h[Math.min(g.nz - 1, Math.max(0, cj + dj)) * g.nx + Math.min(g.nx - 1, Math.max(0, ci + di))];
        if (v != null && v > top) top = v;
      }
      if (top > y - 1.5 && !fr.inside) { if (bad < 40) console.log(`  clearance ${fr.t.toFixed(2)}s  ${zn.id}  cam y ${y.toFixed(1)} vs surface ${top.toFixed(1)}  at ${x.toFixed(0)},${z.toFixed(0)}`); bad++; }
    }
  }
  console.log(bad ? `${bad} frames too close to geometry` : 'clearance OK on every frame');
}

async function render(dir, { preview }) {
  fs.mkdirSync(dir, { recursive: true });
  const [W, H] = preview ? [480, 270] : [1920, 1080];
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.goto('http://127.0.0.1:5190/?walk=1&load=220&max=4', { waitUntil: 'load' });
  await page.waitForFunction(() => /ready/.test(document.getElementById('startLoad').textContent), null, { timeout: 90000 });
  await page.evaluate(() => {
    document.getElementById('start').style.display = 'none';
    document.getElementById('hud').style.display = 'none';
    const w = window.__world;
    w.renderer.setAnimationLoop(null);      // we drive every frame ourselves
    w.player.fly = true;
    w.camera.fov = 66; w.camera.updateProjectionMatrix();
  });
  const from = Number(opt('--from') || 0), to = Number(opt('--to') || N);
  const step = Number(opt('--every')) || (preview ? 10 : 1);
  const t0 = Date.now();
  for (let f = from; f < to; f += step) {
    const fr = frames[f];
    await page.evaluate(async (fr) => {
      const w = window.__world;
      w.player.position.set(fr.p[0], fr.p[1], fr.p[2]);
      w.setView(fr.yaw, fr.pitch);
      // keep stepping until every world that should be loaded here has finished loading
      for (let k = 0; k < 600; k++) {
        w.step(0);
        if (!w.zones.zones.some((z) => z.state === 'loading')) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      w.step(0);
      w.camera.rotation.z = fr.roll;
      w.camera.updateMatrixWorld();
      w.render();
    }, fr);
    await page.screenshot({ path: path.join(dir, `f${String(f).padStart(5, '0')}.jpg`), type: 'jpeg', quality: preview ? 80 : 93 });
    if (f % 150 === 0) console.log(`frame ${f}/${N}  ${((Date.now() - t0) / 1000).toFixed(0)}s  resident: ${await page.evaluate(() => window.__world.zones.resident.map((z) => z.id).join(','))}`);
  }
  await browser.close();
}

if (argv.includes('--check')) report();
else if (opt('--preview')) { report(); await render(opt('--preview'), { preview: true }); }
else if (opt('--render')) await render(opt('--render'), { preview: false });
