#!/usr/bin/env node
// One-shot converter: the owner's whiteboard diagram -> src/layout.json (world metres).
// Usage: node tools/one-time/svg-to-layout.mjs [--check]
//   (no flag) writes src/layout.json     --check  prints a summary only, writes nothing
//
// Rules baked in here (all verified against the owner's whiteboard-map-flipped.html, not in the repo):
//  * Elements INSIDE the <g transform="translate(1500 0) scale(-1 1)"> group are mirrored:
//      displayed_x = 1500 - raw_x. Elements outside the group (worlds 1-7, labels) are not.
//  * Diagram -> world, displayed coords, 0.85 diagram units per metre:
//      x = 40 + (dx - 420) / 0.85
//      z = piecewise in displayed y: north of road z = -30 - (1030 - dy) / 0.85 (dy <= 1030);
//          road band dy 1030..1215 is the corridor, mapped through ZBAND below so the track's
//          two straight edges land at z = -14 and z = +14 (road is z -8..8, zones start at |z| 30);
//          south of road z = 30 + (dy - 1215) / 0.85 (dy >= 1215).
//  * Fortnite OG island (zone rect x 918.84..1929.64, z -525.39..525.39) stays. The track loop's
//    loop would overlap it, so every outline point east of x = 700 is squeezed horizontally
//    (x' = 700 + (x - 700) * k) until the whole outline ends west of x = 900.
//  * Owner decisions 2026-10-13: S box moves EAST of the island at full size (x shifted so its west
//    edge is 40 m past the island rect); the red wall and both river edges are extended due east
//    (constant z) from the diagram's right edge to the world's east edge x = 2300, so the wall and
//    river really separate the Food area from the south; world bounds become [-260,-1300,2300,900].
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCALE = 0.85;
const OG = { x0: 918.84, z0: -525.39, x1: 1929.64, z1: 525.39 };
const SQUEEZE_X_START = 700;   // x west of this is untouched (corridor, road, worlds 1-3)
const SQUEEZE_X_MAX = 900;     // the squeezed outline never reaches east of this (OG rect starts at 918.84)
const EAST_EDGE_X = 2300;      // world east edge: red wall and river run out to here
const WORLD_BOUNDS = [-260, -1300, 2300, 900];
const ZBAND = [[1030, -30], [1066, -14], [1186, 14], [1215, 30]];

const smooth = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };
const r2 = (v) => Math.round(v * 100) / 100;

function zFromDy(dy) {
  if (dy <= ZBAND[0][0]) return -30 - (1030 - dy) / SCALE;
  if (dy >= ZBAND[3][0]) return 30 + (dy - 1215) / SCALE;
  for (let i = 0; i < ZBAND.length - 1; i++) {
    const [a, za] = ZBAND[i], [b, zb] = ZBAND[i + 1];
    if (dy >= a && dy <= b) return za + ((dy - a) / (b - a)) * (zb - za);
  }
  return 0;
}
const xFromDx = (dx) => 40 + (dx - 420) / SCALE;

// raw (inside mirrored group) -> world
const rawToWorld = ([rx, ry]) => [xFromDx(1500 - rx), zFromDy(ry)];

// ---- tiny SVG path sampler (M L C Q Z, absolute only) ----
function samplePath(d, steps = 14) {
  const tok = d.match(/[MLCQZ]|-?\d+(?:\.\d+)?/g);
  const pts = [];
  let i = 0, cur = null, cmd = null;
  const num = () => Number(tok[i++]);
  while (i < tok.length) {
    if (/[MLCQZ]/.test(tok[i])) cmd = tok[i++];
    if (cmd === 'Z') break;
    if (cmd === 'M' || cmd === 'L') { cur = [num(), num()]; pts.push(cur); if (cmd === 'M') cmd = 'L'; }
    else if (cmd === 'C') {
      const p1 = [num(), num()], p2 = [num(), num()], p3 = [num(), num()];
      for (let s = 1; s <= steps; s++) {
        const t = s / steps, u = 1 - t;
        pts.push([
          u * u * u * cur[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
          u * u * u * cur[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
        ]);
      }
      cur = p3;
    } else if (cmd === 'Q') {
      const p1 = [num(), num()], p2 = [num(), num()];
      for (let s = 1; s <= steps; s++) {
        const t = s / steps, u = 1 - t;
        pts.push([u * u * cur[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * cur[1] + 2 * u * t * p1[1] + t * t * p2[1]]);
      }
      cur = p2;
    }
  }
  return pts;
}

// Raw path strings copied from whiteboard-map-flipped.html (inside the mirrored group).
const RAW = {
  redUpper: 'M -20 316 L 200 372 L 900 690 L 1086 748',
  redLower: 'M -20 388 L 200 432 L 400 512 L 900 722 L 1082 778',
  riverEdgeA: 'M -20 262 C 20 262 45 252 60 236 C 130 150 300 55 500 30 C 700 5 900 20 990 110 C 1080 210 1130 450 1150 662',
  riverEdgeB: 'M 30 328 C 60 322 85 308 100 290 C 170 215 300 140 450 110 C 600 85 760 95 870 180 C 1000 280 1090 480 1128 668',
  poolA: 'M 1128 668 C 1095 700 1080 745 1085 790 C 1092 840 1135 868 1185 872 C 1215 875 1245 885 1268 900',
  poolB: 'M 1150 662 C 1160 690 1190 712 1226 716 L 1214 650 C 1235 628 1255 660 1275 650 C 1290 643 1300 650 1312 656',
  westEdge: 'M 1268 900 L 1250 930 L 1255 950 L 1225 975 L 1228 1000 L 1198 1020 L 1200 1050 L 1178 1075 L 1182 1110 L 1168 1140 L 1176 1180 L 1170 1220 L 1180 1255 L 1178 1290 L 1205 1305 L 1215 1328 L 1250 1340 L 1320 1335',
  track: 'M 345 1085 L 1000 1048 C 1040 1046 1058 1075 1056 1112 C 1054 1150 1035 1178 1000 1180 L 400 1192 C 330 1194 285 1215 262 1290 C 240 1370 245 1480 268 1555 C 285 1610 315 1648 370 1652 C 470 1658 600 1620 720 1592 C 820 1568 900 1552 965 1548 C 1020 1545 1048 1570 1050 1640 C 1052 1720 1030 1775 960 1820 C 880 1870 760 1892 640 1895 C 500 1898 350 1880 250 1830 C 150 1778 100 1650 90 1500 C 82 1370 110 1260 190 1170 C 235 1120 290 1090 345 1085 Z',
  sBox: 'M 20 445 L 205 520 L 247 562 L 240 720 Q 238 742 215 743 L 80 748 Q 45 748 40 700 Z',
};
// blue gate markers (raw rect centres inside the group)
const GATE_RAW = { red: [715, 628], track: [725, 1065] };

const world = (name, steps) => samplePath(RAW[name], steps).map(rawToWorld);

// ---- track outline, with the OG squeeze ----
function squeezeTrack(pts) {
  const xmax = Math.max(...pts.map((p) => p[0]));
  const k = (SQUEEZE_X_MAX - SQUEEZE_X_START) / (xmax - SQUEEZE_X_START);
  return pts.map(([x, z]) => [x <= SQUEEZE_X_START ? x : SQUEEZE_X_START + (x - SQUEEZE_X_START) * k, z]);
}
const trackOutline = squeezeTrack(world('track', 16));

const sBoxRaw = world('sBox', 8);
const sBoxShift = OG.x1 + 40 - Math.min(...sBoxRaw.map((p) => p[0]));
const sBox = sBoxRaw.map(([x, z]) => [x + sBoxShift, z]);

// ---- red wall centreline = midpoints of the two edges, same raw x stations ----
function yOnPolyline(poly, x) {
  for (let i = 0; i < poly.length - 1; i++) {
    const [x0, y0] = poly[i], [x1, y1] = poly[i + 1];
    if (x >= Math.min(x0, x1) && x <= Math.max(x0, x1) && x0 !== x1) return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return poly[poly.length - 1][1];
}
const upperRaw = samplePath(RAW.redUpper), lowerRaw = samplePath(RAW.redLower);
const stations = [-20, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1082];
const redCentreRaw = stations.map((x) => [x, (yOnPolyline(upperRaw, x) + yOnPolyline(lowerRaw, x)) / 2]);
const redCentre = redCentreRaw.map(rawToWorld);

// gate positions: project the marker centre onto the wall / outline
const gateRedWorld = rawToWorld(GATE_RAW.red);
function nearestOnPolyline(poly, p) {
  let best = { d: Infinity, pt: poly[0], tx: 1, tz: 0 };
  for (let i = 0; i < poly.length - 1; i++) {
    const [ax, az] = poly[i], [bx, bz] = poly[i + 1];
    const vx = bx - ax, vz = bz - az, L2 = vx * vx + vz * vz || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - ax) * vx + (p[1] - az) * vz) / L2));
    const q = [ax + vx * t, az + vz * t], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best.d) { const L = Math.sqrt(L2); best = { d, pt: q, tx: vx / L, tz: vz / L }; }
  }
  return best;
}
const redGate = nearestOnPolyline(redCentre, gateRedWorld);
const trackGateTarget = rawToWorld(GATE_RAW.track);
// the track gate must sit on the corridor's TOP wall: search only outline points with z < 0
const trackTop = trackOutline.filter(([, z]) => z < 0);
const trackGate = nearestOnPolyline(trackTop, trackGateTarget);

// ---- Food area: polygon between river edge B and the red wall's upper edge; sources on a jittered grid ----
const riverB = world('riverEdgeB'), riverA = world('riverEdgeA');
const redUpperW = upperRaw.map(rawToWorld);
const foodPoly = [...riverB, ...redUpperW.slice().reverse()];
function inPoly(poly, x, z) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}
function distToPoly(poly, p) { return nearestOnPolyline(poly, p).d; }
let seed = 20261012;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const FOOD_SPACING = 110, FOOD_MARGIN = 45;
const fx = foodPoly.map((p) => p[0]), fz = foodPoly.map((p) => p[1]);
const foodSources = [];
for (let z = Math.min(...fz); z <= Math.max(...fz); z += FOOD_SPACING) {
  for (let x = Math.min(...fx); x <= Math.max(...fx); x += FOOD_SPACING) {
    const px = x + (rnd() - 0.5) * 40, pz = z + (rnd() - 0.5) * 40;
    if (!inPoly(foodPoly, px, pz)) continue;
    if (distToPoly(riverB, [px, pz]) < FOOD_MARGIN || distToPoly(redUpperW, [px, pz]) < FOOD_MARGIN) continue;
    foodSources.push({ id: `food-${foodSources.length + 1}`, x: r2(px), z: r2(pz) });
  }
}

// extend the wall centreline and both river edges due east to the world's east edge (constant z)
const extendEast = (poly) => [[EAST_EDGE_X, poly[0][1]], ...poly];
const redCentreExt = extendEast(redCentre);
const riverAExt = extendEast(riverA), riverBExt = extendEast(riverB);

const pool = (() => {
  const a = world('poolA'), b = world('poolB');
  const all = [...a, ...b];
  const cx = all.reduce((s, p) => s + p[0], 0) / all.length, cz = all.reduce((s, p) => s + p[1], 0) / all.length;
  return { center: [cx, cz], outlineA: a, outlineB: b };
})();
// Seal: the red wall's west end must touch the waterfall pool outline (the diagram's band ends at the
// pool), otherwise agents can slip round the tip. Snap the last point to the nearest outline point when
// it is within 60 m.
{
  const end = redCentreExt[redCentreExt.length - 1];
  let best = null;
  for (const q of [...pool.outlineA, ...pool.outlineB]) {
    const d = Math.hypot(q[0] - end[0], q[1] - end[1]);
    if (!best || d < best.d) best = { d, q };
  }
  if (best && best.d < 60 && best.d > 0.01) redCentreExt.push([best.q[0], best.q[1]]);
}
const dropPoint = rawToWorld([1139, 665]);

const allPts = [...trackOutline, ...riverAExt, ...riverBExt, ...redCentreExt, ...sBox, ...world('westEdge'), ...pool.outlineA, ...pool.outlineB];
const bounds = [Math.min(...allPts.map((p) => p[0])), Math.min(...allPts.map((p) => p[1])), Math.max(...allPts.map((p) => p[0])), Math.max(...allPts.map((p) => p[1]))];
const R = (poly) => poly.map(([x, z]) => [r2(x), r2(z)]);

const layout = {
  version: 1,
  source: 'whiteboard-map-flipped.html via tools/one-time/svg-to-layout.mjs',
  units: 'metres, world x east, z south (north is negative z)',
  bounds: bounds.map(r2),
  heights: { redWall: 12, trackWall: 10, trackWallThickness: 0.5, trackSection: 6, redWallThickness: 2, bankWall: 6 },
  worldBounds: WORLD_BOUNDS,
  eastEdgeX: EAST_EDGE_X,
  gateWidth: 12,
  track: {
    outline: R(trackOutline),
    gates: [{ id: 'gate-track', x: r2(trackGate.pt[0]), z: r2(trackGate.pt[1]), tx: r2(trackGate.tx), tz: r2(trackGate.tz) }],
    // the straight corridor runs along the existing road: walls at z = -14 / +14, x from about 68 to 905
  },
  redWall: {
    centerline: R(redCentreExt),
    gate: { id: 'gate-red', x: r2(redGate.pt[0]), z: r2(redGate.pt[1]), tx: r2(redGate.tx), tz: r2(redGate.tz) },
  },
  river: { edgeA: R(riverAExt), edgeB: R(riverBExt), flowsFrom: 'east', flowsTo: 'waterfall', bedDepth: 2.5 },
  waterfall: { drop: R([dropPoint])[0], pool: { center: R([pool.center])[0], outlineA: R(pool.outlineA), outlineB: R(pool.outlineB) }, dropHeight: 8 },
  food: { polygon: R(foodPoly), sources: foodSources, itemsPerSource: 3 },
  sBox: { polygon: R(sBox) },
  westEdge: { polyline: R(world('westEdge', 8)), cliffHeight: 14 },
  keepClear: [{ id: 'fortnite-og', rect: [OG.x0, OG.z0, OG.x1, OG.z1] }],
};

const trackBounds = [Math.min(...trackOutline.map((p) => p[0])), Math.min(...trackOutline.map((p) => p[1])), Math.max(...trackOutline.map((p) => p[0])), Math.max(...trackOutline.map((p) => p[1]))].map(r2);
console.log('bounds all features:', layout.bounds);
console.log('track outline bounds:', trackBounds, `(${trackOutline.length} pts)  gate:`, layout.track.gates[0]);
console.log('red wall centreline pts:', redCentreExt.length, ' gate:', layout.redWall.gate);
console.log('river edges pts:', riverA.length, riverB.length, ' waterfall drop:', layout.waterfall.drop);
console.log('food sources:', foodSources.length, ' S box pts:', sBox.length, ' S box bounds:', [Math.min(...sBox.map((p) => p[0])), Math.min(...sBox.map((p) => p[1])), Math.max(...sBox.map((p) => p[0])), Math.max(...sBox.map((p) => p[1]))].map(r2));
if (trackBounds[2] > SQUEEZE_X_MAX + 1) { console.error('FAIL: track loop still reaches x >', SQUEEZE_X_MAX); process.exit(1); }
// no outline point may sit inside a zone rect (6 m margin) or inside the OG rect
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const clashes = [];
for (const z of manifest.zones) {
  const [x0, z0, x1, z1] = z.rect;
  for (const [x, zz] of trackOutline) if (x > x0 - 6 && x < x1 + 6 && zz > z0 - 6 && zz < z1 + 6) clashes.push(`${z.id}@(${r2(x)},${r2(zz)})`);
}
if (clashes.length) { console.error('FAIL: track outline clashes with zones:', clashes.slice(0, 8).join(' ')); process.exit(1); }
console.log('OK: track outline clear of every zone rect');
if (!process.argv.includes('--check')) {
  fs.writeFileSync(path.join(ROOT, 'src', 'layout.json'), JSON.stringify(layout));
  console.log('wrote src/layout.json');
}
