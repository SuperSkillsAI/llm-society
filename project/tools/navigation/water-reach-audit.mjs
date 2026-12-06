// Offline check (no server): can an agent walk to the waterfall pool and to points along the river? For each, it
// tries what the executor would aim at (a spot a few metres short of the water edge, on the agent's side) and
// rings of points around it, from a few starting places. Prints which spots have a route.
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../../server/config.js';
import { createNavigation } from '../../server/nav/navigation.js';
import { buildFeatureColliders } from '../../server/world/features.js';
import { makeHeight } from '../../src/terrain.js';
import { createLayout } from '../../shared/layout.js';

const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const height = makeHeight(manifest);
const layout = createLayout(manifest.layout);
const feat = buildFeatureColliders({ layout: manifest.layout, height });
const staticMeshes = new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]);
const nav = createNavigation({ manifest, staticMeshes });
await nav.ready();
const len = (p) => p.reduce((n, q, i) => (i ? n + Math.hypot(q.x - p[i - 1].x, q.z - p[i - 1].z) : 0), 0);
const starts = {
  'food fields (food-31)': { x: 192.11, z: -469.59 },
  'food fields (food-26)': { x: 78.16, z: -586.12 },
  'spawn road': { x: manifest.spawn.x, z: manifest.spawn.z },
};
for (const s of Object.values(starts)) { s.y = height(s.x, s.z); const sn = nav.closestPoint(s); if (sn) Object.assign(s, sn); }

function tryPoint(from, x, z) {
  const snap = nav.closestPoint({ x, y: height(x, z), z });
  if (!snap) return { ok: false, why: 'off navmesh' };
  const p = nav.findPath(from, snap);
  const water = layout.nearWater(snap.x, snap.z, 4);
  return p ? { ok: true, m: Math.round(len(p)), snap: +Math.hypot(snap.x - x, snap.z - z).toFixed(1), drinkable: !!water, at: [Math.round(snap.x), Math.round(snap.z)] } : { ok: false, why: 'no route', at: [Math.round(snap.x), Math.round(snap.z)] };
}

for (const [name, from] of Object.entries(starts)) {
  console.log(`\n== from ${name} (${Math.round(from.x)}, ${Math.round(from.z)})`);
  for (const kind of ['waterfall', 'river']) {
    const edge = layout.waterEdgePoint(kind, from.x, from.z);
    const dx = from.x - edge.x, dz = from.z - edge.z, d = Math.hypot(dx, dz) || 1;
    const aim = { x: edge.x + (dx / d) * 3, z: edge.z + (dz / d) * 3 };
    const r = tryPoint(from, aim.x, aim.z);
    console.log(`${kind}: edge (${Math.round(edge.x)}, ${Math.round(edge.z)}) ${Math.round(edge.distance)} m away; executor aim -> ${JSON.stringify(r)}`);
    let okRing = 0, drinkRing = 0, tried = 0;
    for (const radius of [3, 6, 10, 20, 40]) for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2; tried++;
      const q = tryPoint(from, aim.x + Math.cos(a) * radius, aim.z + Math.sin(a) * radius);
      if (q.ok) { okRing++; if (q.drinkable) drinkRing++; }
    }
    console.log(`   ring points with a route: ${okRing}/${tried}, of which close enough to drink: ${drinkRing}`);
  }
}
process.exit(0);
