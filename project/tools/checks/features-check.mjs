// Browser check for the layout features (features.html): top-down render, overlay on the owner's
// diagram, sprint tests through the real character controller, and a frame-rate probe.
//   node tools/checks/features-check.mjs
// Needs the dev server on 127.0.0.1:5190 (npx vite --host 127.0.0.1 --port 5190). Writes to
// test-runs/reports/shots-features/: topdown.png, diagram.png, overlay.png, sidebyside.png, report.json.
// Exit code 0 only if every sprint check passed and the average FPS is at least 30.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', '..', 'test-runs', 'reports', 'shots-features');
const ROOT = path.resolve(HERE, '..', '..');
// The owner's hand-drawn map (not in the repo); give its path in WHITEBOARD_MAP to compare against it.
const DIAGRAM = process.env.WHITEBOARD_MAP || 'whiteboard-map-flipped.html';
const PAGE = 'http://127.0.0.1:5190/features.html';
const LAYOUT = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/layout.json'), 'utf8'));
const SECONDS = 4;
const FPS_MIN = 30;
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${detail}`);
};

const savePng = (dataUrl, file) => fs.writeFileSync(path.join(OUT, file), Buffer.from(dataUrl.split(',')[1], 'base64'));

// unit normal pointing south (positive z) for a direction (dx, dz)
function southNormal(dx, dz) {
  const len = Math.hypot(dx, dz);
  const n = [-dz / len, dx / len];
  return n[1] < 0 ? [-n[0], -n[1]] : n;
}

const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
let fpsValue = null;
try {
  // ---- 1. the features page: top-down render ----
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(PAGE, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__demo, null, { timeout: 90000 });

  const topdownUrl = await page.evaluate(() => window.__demo.topDown(1600, 1200));
  savePng(topdownUrl, 'topdown.png');
  record('topdown render', true, 'saved topdown.png 1600x1200');

  // ---- 2. the owner's diagram, and the overlay pictures ----
  if (fs.existsSync(DIAGRAM)) {
    const dpage = await browser.newPage({ viewport: { width: 800, height: 1594 } });
    await dpage.goto('file://' + DIAGRAM, { waitUntil: 'load' });
    await dpage.waitForTimeout(500);
    await dpage.screenshot({ path: path.join(OUT, 'diagram.png'), fullPage: false });
    await dpage.close();

    const W = 800, H = 1200;
    const td = await sharp(path.join(OUT, 'topdown.png')).resize(W, H, { fit: 'contain', background: '#ffffff' }).ensureAlpha().raw().toBuffer();
    // topdown at 50 % opacity: scale the alpha channel
    for (let i = 3; i < td.length; i += 4) td[i] = 128;
    const tdLayer = await sharp(td, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
    const diagram = await sharp(path.join(OUT, 'diagram.png')).resize(W, H, { fit: 'contain', background: '#ffffff' }).png().toBuffer();
    const tdSolid = await sharp(path.join(OUT, 'topdown.png')).resize(W, H, { fit: 'contain', background: '#ffffff' }).png().toBuffer();
    await sharp(diagram).composite([{ input: tdLayer, blend: 'over' }]).png().toFile(path.join(OUT, 'overlay.png'));
    await sharp({ create: { width: W * 2, height: H, channels: 3, background: '#ffffff' } })
      .composite([{ input: diagram, left: 0, top: 0 }, { input: tdSolid, left: W, top: 0 }])
      .png().toFile(path.join(OUT, 'sidebyside.png'));
    record('diagram overlay', true, 'diagram.png, overlay.png, sidebyside.png written');
  } else {
    record('diagram overlay', false, `missing ${DIAGRAM}`);
  }

  // ---- 3. browser sprint tests through the real controller, terrain and colliders ----
  const L = LAYOUT;
  const walk = (args) => page.evaluate((a) => window.__demo.walk(a), args);
  const checkMinY = (name, r) => record(`${name} no fall`, r.minY > -5 && r.y > -5, `minY=${r.minY.toFixed(2)} endY=${r.y.toFixed(2)}`);

  // red wall: start 8 m south of the wall at polyline index 5, walk north into it
  {
    const c = L.redWall.centerline;
    const P = c[5];
    const n = southNormal(c[6][0] - c[4][0], c[6][1] - c[4][1]);
    const start = [P[0] + n[0] * 8, P[1] + n[1] * 8];
    const r = await walk({ from: start, dir: [-n[0], -n[1]], seconds: SECONDS, sprint: true });
    const minAlong = Math.min(...r.path.map(([x, z]) => (x - P[0]) * n[0] + (z - P[1]) * n[1]));
    record('red wall blocks', minAlong >= 1, `closest approach ${minAlong.toFixed(2)} m on the near side (need >= 1)`);
    checkMinY('red wall blocks', r);
  }

  // red gate: start 8 m south of the gate, walk north through it
  {
    const G = [L.redWall.gate.x, L.redWall.gate.z];
    const n = southNormal(L.redWall.gate.tx, L.redWall.gate.tz);
    const start = [G[0] + n[0] * 8, G[1] + n[1] * 8];
    const r = await walk({ from: start, dir: [-n[0], -n[1]], seconds: SECONDS, sprint: true });
    const end = r.end;
    const along = (end[0] - G[0]) * n[0] + (end[1] - G[1]) * n[1];
    record('red gate passes', along <= -6, `ended ${(-along).toFixed(2)} m past the wall line (need >= 6)`);
    checkMinY('red gate passes', r);
  }

  // black track-wall section 100: start on its south side, walk into it
  {
    const trackPage = await page.evaluate(() => {
      const s = window.__demo.colliders.sections.get('tw-100');
      return s ? { a: s.a, b: s.b, center: [s.center.x, s.center.z] } : null;
    });
    if (!trackPage) {
      record('black wall section blocks', false, 'section tw-100 not found');
    } else {
      const n = southNormal(trackPage.b[0] - trackPage.a[0], trackPage.b[1] - trackPage.a[1]);
      const [cx, cz] = trackPage.center;
      const start = [cx + n[0] * 8, cz + n[1] * 8];
      const r = await walk({ from: start, dir: [-n[0], -n[1]], seconds: SECONDS, sprint: true });
      const minAlong = Math.min(...r.path.map(([x, z]) => (x - cx) * n[0] + (z - cz) * n[1]));
      record('black wall section blocks', minAlong >= 0.2, `closest approach ${minAlong.toFixed(2)} m (need >= 0.2)`);
      checkMinY('black wall section blocks', r);
    }
  }

  // track gate: from 8 m south of the gate, walk north through it
  {
    const g = L.track.gates[0];
    const r = await walk({ from: [g.x, g.z + 8], dir: [0, -1], seconds: SECONDS, sprint: true });
    record('track gate passes', r.end[1] <= g.z - 4, `ended at z=${r.end[1].toFixed(2)} (need <= ${(g.z - 4).toFixed(2)})`);
    checkMinY('track gate passes', r);
  }

  // river: cross from the outside at polyline index 20, perpendicular to the flow
  {
    const mid = (i) => [(L.river.edgeA[i][0] + L.river.edgeB[i][0]) / 2, (L.river.edgeA[i][1] + L.river.edgeB[i][1]) / 2];
    const M = mid(20);
    const flow = [mid(21)[0] - mid(19)[0], mid(21)[1] - mid(19)[1]];
    const n = southNormal(flow[0], flow[1]);
    const sOf = (p) => (p[0] - M[0]) * n[0] + (p[1] - M[1]) * n[1];
    const nearBankS = Math.max(sOf(L.river.edgeA[20]), sOf(L.river.edgeB[20]));
    const start = [M[0] + n[0] * (nearBankS + 6), M[1] + n[1] * (nearBankS + 6)];
    const r = await walk({ from: start, dir: [-n[0], -n[1]], seconds: SECONDS, sprint: true });
    const minAlong = Math.min(...r.path.map(([x, z]) => (x - M[0]) * n[0] + (z - M[1]) * n[1]));
    record('river blocks', minAlong >= nearBankS, `reached ${minAlong.toFixed(2)} m, the near bank is at ${nearBankS.toFixed(2)} m`);
    checkMinY('river blocks', r);
  }

  // east world edge: from x = 2290 walk east
  {
    const r = await walk({ from: [2290, -600], dir: [1, 0], seconds: SECONDS, sprint: true });
    record('east world edge holds', r.end[0] <= 2300, `end x=${r.end[0].toFixed(2)} (need <= 2300)`);
    checkMinY('east world edge holds', r);
  }

  // ---- 4. frame rate ----
  fpsValue = await page.evaluate(() => window.__demo.fps(4));
  console.log(`FPS average over 4 s: ${fpsValue.toFixed(1)}`);

  if (pageErrors.length) console.log('page errors:', pageErrors.slice(0, 5));
  await page.close();
} finally {
  await browser.close();
}

const sprintPass = results.filter((r) => r.name !== 'topdown render' && r.name !== 'diagram overlay').every((r) => r.pass);
const fpsOk = fpsValue !== null && fpsValue >= FPS_MIN;
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ at: new Date().toISOString(), results, fps: fpsValue, fpsMin: FPS_MIN, sprintPass, fpsOk }, null, 2));
console.log(`sprint checks ${sprintPass ? 'all PASS' : 'FAILED'}; fps ${fpsValue === null ? 'n/a' : fpsValue.toFixed(1)} (${fpsOk ? 'at least' : 'below'} ${FPS_MIN})`);
process.exit(sprintPass && fpsOk ? 0 : 1);
