#!/usr/bin/env node
// Reachability report for the agent navmesh. Builds the navigation the same way the server does
// (manifest + terrain height + static wall meshes from buildFeatureColliders), loads the baked
// caches (see tools/navigation/bake-nav.mjs) and checks that every place agents must reach is reachable
// from spawn, and that the food area and the red wall connect only through the red gate.
//
// Usage: node tools/navigation/nav-reach.mjs   (exit 0 only when every line is PASS)
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../../server/config.js';
import { createNavigation } from '../../server/nav/navigation.js';
import { buildFeatureColliders } from '../../server/world/features.js';
import { makeHeight } from '../../src/terrain.js';
import { nearestOnPolyline } from '../../shared/layout.js';
import { loadFloorSamples, evaluateSamples, entryWalk } from './zone-reach.mjs';

// How close a path must come to a gate to count as going through it (metres, xz).
const GATE_REACH = 12;

const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const L = manifest.layout;
const height = makeHeight(manifest);
const feat = buildFeatureColliders({ layout: L, height });
const staticMeshes = new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]);

const nav = createNavigation({ manifest, staticMeshes });
await nav.ready();
for (const u of nav.stats.bakedUnits) {
  if (!u.fromCache) console.log(`WARNING: ${u.id} was not in the cache`);
}

const start = { x: manifest.spawn.x, y: height(manifest.spawn.x, manifest.spawn.z), z: manifest.spawn.z };

// Snap a world xz point onto the navmesh; null when nothing walkable is near it.
function snap(x, z) {
  return nav.closestPoint({ x, y: height(x, z), z });
}

function pathLength(p) {
  let n = 0;
  for (let i = 1; i < p.length; i++) n += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
  return n;
}

// Smallest xz distance from g to any point of the path. Each segment is sampled every metre,
// because a straight path can pass a gate without any of its corner points being near it.
function closestApproach(p, g) {
  let best = Infinity;
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1], b = p[i];
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z)));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      best = Math.min(best, Math.hypot(a.x + (b.x - a.x) * t - g.x, a.z + (b.z - a.z) * t - g.z));
    }
  }
  if (p.length === 1) best = Math.min(best, Math.hypot(p[0].x - g.x, p[0].z - g.z));
  return best;
}

function centroid(pts) {
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}

const redGate = { x: L.redWall.gate.x, z: L.redWall.gate.z };
const trackGate = { x: L.track.gates[0].x, z: L.track.gates[0].z };

let failures = 0;
function line(ok, name, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` ${detail}` : ''}`);
}

// Route from spawn to a snapped (x,z) target; null if there is no target or no path.
function routeTo(x, z) {
  const target = snap(x, z);
  if (!target) return null;
  return nav.findPath(start, target);
}

// 1. Every zone: 36 floor samples (a 6 x 6 grid over the zone rect). Each sample takes the zone's
// own floor (a ray down onto the zone collider, not the host terrain, which lies 7-14 m below a
// sunk zone's floor) and is snapped onto the navmesh as the executor does. A zone passes when at
// least 9 of the 36 are reachable from spawn, OR when at least half of the entry walk (from the
// road into the zone, 2 m steps) is reachable: a zone whose ground is the host terrain or the sea
// has few floor samples, but the walk in is the real test. See tools/navigation/zone-reach.mjs.
const ZONE_MIN_REACHABLE = 9;
const ZONE_MIN_ENTRY_RATIO = 0.5;
const floors = await loadFloorSamples(manifest);
for (const z of manifest.zones) {
  const samples = floors.get(z.id);
  const ev = evaluateSamples(nav, start, samples);
  const walk = await entryWalk(z, samples, nav, height);
  const pass = ev.reachable >= ZONE_MIN_REACHABLE || walk.entryRatio >= ZONE_MIN_ENTRY_RATIO;
  line(pass, `zone:${z.id}`, `floor-samples ${ev.withFloor}, reachable ${ev.reachable}/${samples.length}, entry walk ${walk.reachableSteps}/${walk.steps}`);
}

// 2. Every food source: reachable, and only through the red gate.
for (const f of L.food.sources) {
  const p = routeTo(f.x, f.z);
  if (!p) {
    line(false, `food:${f.id}`, 'no path');
    continue;
  }
  const d = closestApproach(p, redGate);
  if (d > GATE_REACH) line(false, `food-area-not-sealed:${f.id}`, `closest approach to red gate ${d.toFixed(1)} m`);
  else line(true, `food:${f.id}`, `via red gate, closest ${d.toFixed(1)} m`);
}

// 3. River bank: edge B (the inner edge, the food side) point 20, moved 2 m away from edge A
// (the outer north edge, whose far side is unreachable land outside the Food area).
{
  const A = L.river.edgeA, B = L.river.edgeB;
  const p = B[20];
  const near = nearestOnPolyline(A, p[0], p[1]);
  const dx = p[0] - near.x, dz = p[1] - near.z;
  const dl = Math.hypot(dx, dz) || 1;
  const route = routeTo(p[0] + (2 * dx) / dl, p[1] + (2 * dz) / dl);
  line(!!route, 'river-bank', route ? `path ${pathLength(route).toFixed(0)} m` : 'no path');
}

// 4. S box centroid.
{
  const [cx, cz] = centroid(L.sBox.polygon);
  const p = routeTo(cx, cz);
  line(!!p, 's-box', p ? `path ${pathLength(p).toFixed(0)} m` : 'no path');
}

// 5. Free space: track outline point with the largest z, moved 5 m toward the outline centroid.
{
  const outline = L.track.outline;
  const [cx, cz] = centroid(outline);
  const top = outline.reduce((best, p) => (p[1] > best[1] ? p : best));
  const dx = cx - top[0], dz = cz - top[1];
  const dl = Math.hypot(dx, dz) || 1;
  const p = routeTo(top[0] + (5 * dx) / dl, top[1] + (5 * dz) / dl);
  if (!p) line(false, 'free-space', 'no path');
  else {
    const d = closestApproach(p, trackGate);
    line(d <= GATE_REACH, 'free-space', `path ${pathLength(p).toFixed(0)} m, closest to track gate ${d.toFixed(1)} m`);
  }
}

// 6. Corridor inside the walled road at (300, 0): reachable, and through the track gate.
{
  const p = routeTo(300, 0);
  if (!p) line(false, 'corridor-inside', 'no path');
  else {
    const d = closestApproach(p, trackGate);
    line(d <= GATE_REACH, 'corridor-inside', `path ${pathLength(p).toFixed(0)} m, closest to track gate ${d.toFixed(1)} m`);
  }
}

// 7. Red wall: 4 m either side of its centreline at index 5 must connect only through the gate.
{
  const [cx, cz] = L.redWall.centerline[5];
  const north = snap(cx, cz - 4);
  const south = snap(cx, cz + 4);
  const p = north && south ? nav.findPath(north, south) : null;
  if (!p) line(false, 'wall-blocks', 'no path between the two sides of the red wall');
  else {
    const d = closestApproach(p, redGate);
    if (d <= GATE_REACH) line(true, 'wall-blocks', `through red gate, closest ${d.toFixed(1)} m`);
    else line(false, 'red-wall-leak', `path crosses the wall ${d.toFixed(1)} m from the red gate`);
  }
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL line(s)`);
process.exitCode = failures === 0 ? 0 : 1;
