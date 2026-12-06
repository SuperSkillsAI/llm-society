#!/usr/bin/env node
// Checks one study map on its own walking paths: from where everyone starts, every food plant, every pond and every city
// can be walked to, and all of them lie inside the wall. Also leaves the baked paths in study/cache/<map>/ so runs start fast.
// Usage: node study/tools/check-map.mjs arena-cities      (build-map.mjs runs this; it sets WORLD_CACHE_DIR itself)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUDY = path.resolve(HERE, '..');
const name = process.argv[2];
if (!name) { console.error('use: node study/tools/check-map.mjs <map name>'); process.exit(2); }
const cache = path.join(STUDY, 'cache', name);
if (process.env.WORLD_CACHE_DIR !== cache) {
  // the walking-path cache folder is read when the server code is loaded, so it is set first and this file runs again
  fs.mkdirSync(cache, { recursive: true });
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), name], { stdio: 'inherit', env: { ...process.env, WORLD_CACHE_DIR: cache } });
  process.exit(r.status ?? 1);
}
const { createNavigation } = await import('../../server/nav/navigation.js');
const { buildFeatureColliders } = await import('../../server/world/features.js');
const { makeHeight } = await import('../../src/terrain.js');
const { createLayout } = await import('../../shared/layout.js');

const m = JSON.parse(fs.readFileSync(path.join(STUDY, 'maps', `${name}.json`), 'utf8'));
const [x0, z0, x1, z1] = m.layout.worldBounds;
const inside = (x, z, margin) => x >= x0 + margin && x <= x1 - margin && z >= z0 + margin && z <= z1 - margin;
const height = makeHeight(m);
const feat = buildFeatureColliders({ layout: m.layout, height });
const nav = createNavigation({ manifest: m, staticMeshes: new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]) });
await nav.ready();
const layout = createLayout(m.layout);
const start = nav.closestPoint({ x: m.spawn.x, y: height(m.spawn.x, m.spawn.z), z: m.spawn.z });
const routeTo = (x, z) => { const to = nav.closestPoint({ x, y: height(x, z), z }); return to && nav.findPath(start, to); };
const bad = [];
if (!inside(m.spawn.x, m.spawn.z, 20)) bad.push('the start is outside the wall');
for (const s of layout.foodSources()) {
  if (!inside(s.x, s.z, 20)) bad.push(`${s.id} is outside the wall`);
  if (!routeTo(s.x, s.z)) bad.push(`cannot walk to ${s.id}`);
}
for (const p of m.layout.ponds ?? []) {
  const cx = p.polygon.reduce((a, q) => a + q[0], 0) / p.polygon.length, cz = p.polygon.reduce((a, q) => a + q[1], 0) / p.polygon.length;
  const edge = p.polygon[0], len = Math.hypot(edge[0] - cx, edge[1] - cz) || 1;
  const x = edge[0] + ((edge[0] - cx) / len) * 3, z = edge[1] + ((edge[1] - cz) / len) * 3;
  if (!p.polygon.every(([px, pz]) => inside(px, pz, 20))) bad.push(`${p.id} is outside the wall`);
  if (!routeTo(x, z)) bad.push(`cannot walk to ${p.id}`);
  if (!layout.nearWater(x, z, 4)) bad.push(`cannot drink beside ${p.id}`);
}
let reached = 0;
for (const zone of m.zones ?? []) {
  const [a, b, c, d] = zone.rect;
  if (!(inside(a, b, 5) && inside(c, d, 5))) bad.push(`${zone.name} reaches outside the wall`);
  // a city counts as reachable when its middle, or any of its four sides' middles, can be walked to
  const spots = [[(a + c) / 2, (b + d) / 2], [(a + c) / 2, b + 4], [(a + c) / 2, d - 4], [a + 4, (b + d) / 2], [c - 4, (b + d) / 2]];
  if (spots.some(([x, z]) => routeTo(x, z))) reached++; else bad.push(`cannot walk to ${zone.name}`);
}
const far = routeTo(x1 + 200, (z0 + z1) / 2) || routeTo(x0 - 200, (z0 + z1) / 2) || routeTo((x0 + x1) / 2, z1 + 200) || routeTo((x0 + x1) / 2, z0 - 200);
// closestPoint snaps to the nearest walkable spot, so a route "to outside" that ends inside the wall is fine; one that ends outside is not
const escapes = (route) => route && route.length && !inside(route[route.length - 1].x, route[route.length - 1].z, -1);
if (escapes(far)) bad.push('there is a way out of the wall');
console.log(bad.length ? `FAIL ${name}:\n  ${bad.join('\n  ')}` : `PASS ${name}: ${layout.foodSources().length} food plants, ${(m.layout.ponds ?? []).length} pond(s) and ${reached} of ${(m.zones ?? []).length} cities can be reached on foot; ${Math.round(x1 - x0)} m by ${Math.round(z1 - z0)} m inside the wall`);
process.exit(bad.length ? 1 : 0);
