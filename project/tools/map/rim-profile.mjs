// Measures a sunk zone's real ground height all around its rim and stores it in src/manifest.json
// (zone.rim), so src/terrain.js can slope the countryside to meet the zone's actual ground (down
// to Elderbloom's valley floor at -5 m, up onto a hill) instead of pinning it to road level and
// leaving a cliff between the road and the zone.
//   node tools/map/rim-profile.mjs elderbloom [octree ...]
import fs from 'node:fs';
import * as THREE from 'three';
import { loadZoneCollider } from '../../server/world/loadCollider.js';

const STEP = 2, INSET = 0.75;
const manifest = JSON.parse(fs.readFileSync('src/manifest.json', 'utf8'));
const ray = new THREE.Ray();

for (const id of process.argv.slice(2)) {
  const zone = manifest.zones.find((z) => z.id === id);
  if (!zone) throw new Error(`unknown zone ${id}`);
  const col = await loadZoneCollider(zone, { skirt: false });
  const bvh = col.geometry.boundsTree;
  const [x0, z0, x1, z1] = zone.rect, W = x1 - x0, H = z1 - z0, P = 2 * (W + H);
  const n = Math.round(P / STEP), raw = [];
  for (let i = 0; i < n; i++) {
    const { x, z, nx, nz } = rimPoint(zone.rect, (i / n) * P);
    ray.origin.set(x - nx * INSET, zone.top + 5, z - nz * INSET);
    ray.direction.set(0, -1, 0);
    // ground = lowest upward-facing surface (the landscape under any fence/roof); if there is none
    // (a cliff face right at the rim), the topmost surface of any kind
    let ground = null, top = null;
    for (const h of bvh.raycast(ray, THREE.DoubleSide)) {
      if (top === null || h.point.y > top) top = h.point.y;
      if (Math.abs(h.face.normal.y) > 0.7 && (ground === null || h.point.y < ground)) ground = h.point.y;
    }
    raw.push(ground ?? top);
  }
  for (let i = 0; i < n; i++) if (raw[i] === null) raw[i] = nearest(raw, i) ?? 0;
  const heights = raw.map((_, i) => {
    const w = []; for (let k = -2; k <= 2; k++) w.push(raw[(i + k + n) % n]);
    return +w.sort((a, b) => a - b)[2].toFixed(2);
  });
  zone.rim = { step: P / n, heights };
  col.geometry.dispose();
  console.log(`${id}: ${n} rim samples, min ${Math.min(...heights)} max ${Math.max(...heights)}`);
}
fs.writeFileSync('src/manifest.json', JSON.stringify(manifest, null, 1));

// point at perimeter distance s, counter-clockwise from (x0,z0): same order as src/terrain.js rimAt
export function rimPoint([x0, z0, x1, z1], s) {
  const W = x1 - x0, H = z1 - z0;
  if (s < W) return { x: x0 + s, z: z0, nx: 0, nz: -1 };
  if (s < W + H) return { x: x1, z: z0 + (s - W), nx: 1, nz: 0 };
  if (s < 2 * W + H) return { x: x1 - (s - W - H), z: z1, nx: 0, nz: 1 };
  return { x: x0, z: z1 - (s - 2 * W - H), nx: -1, nz: 0 };
}
function nearest(a, i) {
  for (let d = 1; d < a.length; d++) {
    const p = a[(i + d) % a.length], q = a[(i - d + a.length) % a.length];
    if (p !== null) return p; if (q !== null) return q;
  }
  return null;
}
