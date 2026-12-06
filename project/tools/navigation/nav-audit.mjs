// Offline navigation audit (no server): which of the places an agent is told about or would pick can it
// actually walk to from the spawn? Same navigation build as tools/navigation/zone-reach.mjs. Prints a table.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../../server/config.js';
import { createNavigation } from '../../server/nav/navigation.js';
import { buildFeatureColliders } from '../../server/world/features.js';
import { makeHeight } from '../../src/terrain.js';

const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const layout = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'layout.json'), 'utf8'));
const height = makeHeight(manifest);
const feat = buildFeatureColliders({ layout: manifest.layout, height });
const staticMeshes = new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]);
const nav = createNavigation({ manifest, staticMeshes });
await nav.ready();
const start = { x: manifest.spawn.x, y: height(manifest.spawn.x, manifest.spawn.z), z: manifest.spawn.z };
const len = (p) => p.reduce((n, q, i) => (i ? n + Math.hypot(q.x - p[i - 1].x, q.z - p[i - 1].z) : 0), 0);

// Same snapping the executor uses for a (x, z) target: y from terrain, then closestPoint.
function tryTo(from, x, z, y) {
  const snap = nav.closestPoint({ x, y: y ?? height(x, z), z });
  if (!snap) return { ok: false, why: 'off navmesh' };
  const p = nav.findPath(from, snap);
  return p ? { ok: true, m: Math.round(len(p)), snapped: Math.hypot(snap.x - x, snap.z - z).toFixed(1) } : { ok: false, why: 'no route' };
}
const fmt = (r) => (r.ok ? `OK   ${r.m} m walk (snap ${r.snapped} m)` : `FAIL ${r.why}`);

console.log('--- travel_to: zone centre, as the executor aims it, from spawn and from the road at x=400');
const road400 = { x: 400, y: height(400, 0), z: 0 };
for (const z of manifest.zones) {
  const [x0, z0, x1, z1] = z.rect;
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, cy = Array.isArray(z.offset) ? z.offset[1] : undefined;
  console.log(`${z.id.padEnd(14)} centre(${cx.toFixed(0)},${cz.toFixed(0)}) from spawn: ${fmt(tryTo(start, cx, cz, cy))} | from x=400: ${fmt(tryTo(road400, cx, cz, cy))}`);
}
console.log('--- food sources (move_to its coordinates), from spawn');
let okFood = 0;
for (const f of layout.food.sources) { const r = tryTo(start, f.x, f.z); if (r.ok) okFood++; if (!r.ok || f.id === 'food-30' || f.id === 'food-1') console.log(f.id.padEnd(8), `(${f.x.toFixed(0)},${f.z.toFixed(0)})`, fmt(r)); }
console.log(`food sources reachable from spawn: ${okFood}/${layout.food.sources.length}`);
console.log('--- the spot Tom got stuck at, and what is around it');
for (const [x, z] of [[135.34, 109.18], [135.34, 100], [135.34, 120], [125, 109], [145, 109], [100, 60], [0, 0]]) console.log(`(${x},${z}) -> spawn:`, fmt(tryTo({ x, y: height(x, z), z }, 0, 0)));
