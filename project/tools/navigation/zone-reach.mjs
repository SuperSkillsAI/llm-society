#!/usr/bin/env node
// Zone reach report. For each zone it finds the zone's own floor under 36 interior sample points
// (a straight-down ray onto the zone's collider, not onto the host terrain), then checks whether
// agents can route from spawn to the navmesh point the executor would snap that floor to.
// The old check snapped each point at the terrain height; under a sunk zone the terrain sits
// 7-14 m below the zone floor, so the point landed on the terrain pocket underneath.
// Writes test-runs/reports/zone-reach-report.json. Exits 0 even when a zone is unreachable: this is a report.
// Usage: node tools/navigation/zone-reach.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { acceleratedRaycast } from 'three-mesh-bvh';
import { ROOT } from '../../server/config.js';
import { createNavigation } from '../../server/nav/navigation.js';
import { buildFeatureColliders } from '../../server/world/features.js';
import { loadZoneCollider } from '../../server/world/loadCollider.js';
import { makeHeight } from '../../src/terrain.js';

const GRID = 6;                 // 6 x 6 interior samples per zone (cell centres, as the old check)
const FLOOR_NORMAL_MIN = 0.7;   // a floor hit must face up this much (normal.y)
const RAY_ABOVE_TOP = 5;        // metres above zone.top where the straight-down ray starts
const SNAP_FAR_M = 3;           // a snapped point further than this from its floor point is "snapped-far"
const MIN_REACHABLE = 9;        // a zone passes at 9 or more reachable floor samples (nav-reach.mjs)
const PASS_ENTRY_X = { elderbloom: 648 }; // where the road meets the Elderbloom pass
const ROAD_HALF_Z = 18;         // the road strip (half-width 8 + ROAD_MARGIN 10) spans z -18..18
const WALK_STEP_M = 2;
const PASS_PROFILE = { x0: 640, x1: 656, z: -45, step: 0.5 }; // Elderbloom pass profile
const OUT_FILE = fileURLToPath(new URL('../../test-runs/reports/zone-reach-report.json', import.meta.url));

const round = (v) => (v === null || v === undefined || !Number.isFinite(v) ? v ?? null : Math.round(v * 1000) / 1000);
const deg = (rad) => (rad * 180) / Math.PI;

// Highest upward-facing hit below fromY at (x, z) on this mesh, or null when no floor is hit.
// Same raycast setup as server/world/world.js (accelerated BVH raycast on every mesh).
function floorRay(mesh, fromY) {
  if (THREE.Mesh.prototype.raycast !== acceleratedRaycast) THREE.Mesh.prototype.raycast = acceleratedRaycast;
  const raycaster = new THREE.Raycaster();
  raycaster.firstHitOnly = false;
  const origin = new THREE.Vector3();
  const down = new THREE.Vector3(0, -1, 0);
  return (x, z) => {
    origin.set(x, fromY, z);
    raycaster.set(origin, down);
    let best = null;
    for (const hit of raycaster.intersectObject(mesh, false)) {
      if (hit.face && hit.face.normal.y > FLOOR_NORMAL_MIN && (best === null || hit.point.y > best)) best = hit.point.y;
    }
    return best;
  };
}

// The 36 interior sample points: cell centres of a 6 x 6 grid over the zone rect.
function sampleXZ(zone) {
  const [x0, z0, x1, z1] = zone.rect;
  const pts = [];
  for (let i = 0; i < GRID; i++) {
    for (let j = 0; j < GRID; j++) {
      pts.push({ x: x0 + ((i + 0.5) / GRID) * (x1 - x0), z: z0 + ((j + 0.5) / GRID) * (z1 - z0) });
    }
  }
  return pts;
}

// Floor height under each sample point, from the zone's own collider. The collider is loaded,
// used and disposed here, so only one zone is ever in memory.
export async function floorSamples(zone) {
  const mesh = await loadZoneCollider(zone);
  try {
    const floorAt = floorRay(mesh, zone.top + RAY_ABOVE_TOP);
    return sampleXZ(zone).map(({ x, z }) => ({ x, z, floorY: floorAt(x, z) }));
  } finally {
    mesh.geometry.boundsTree = null;
    mesh.geometry.dispose();
  }
}

// Floor samples for every zone, sequentially. Returns Map zoneId -> samples[].
export async function loadFloorSamples(manifest) {
  const byZone = new Map();
  for (const zone of manifest.zones) byZone.set(zone.id, await floorSamples(zone));
  return byZone;
}

// For each floor sample: snap its floor point onto the navmesh the way the executor does
// (nav.closestPoint, tight box first), then ask for a route from spawn to that point.
export function evaluateSamples(nav, start, samples) {
  const rows = samples.map((s) => {
    const row = { x: s.x, z: s.z, floorY: s.floorY, snappedY: null, snapDistance: null, reachable: false };
    if (s.floorY === null) return row;
    const floor = { x: s.x, y: s.floorY, z: s.z };
    const target = nav.closestPoint(floor);
    if (!target) return row;
    row.snappedY = target.y;
    row.snapDistance = Math.hypot(target.x - floor.x, target.y - floor.y, target.z - floor.z);
    row.reachable = !!nav.findPath(start, target);
    return row;
  });
  return {
    rows,
    withFloor: rows.filter((r) => r.floorY !== null).length,
    reachable: rows.filter((r) => r.reachable).length,
    snappedFar: rows.filter((r) => r.snapDistance !== null && r.snapDistance > SNAP_FAR_M).length,
  };
}

// The navigation built exactly as tools/navigation/nav-reach.mjs builds it.
export async function buildNavigation(manifest) {
  const height = makeHeight(manifest);
  const feat = buildFeatureColliders({ layout: manifest.layout, height });
  const staticMeshes = new Set([...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)]);
  const nav = createNavigation({ manifest, staticMeshes });
  await nav.ready();
  const start = { x: manifest.spawn.x, y: height(manifest.spawn.x, manifest.spawn.z), z: manifest.spawn.z };
  return { nav, height, start };
}

function pathLength(p) {
  let n = 0;
  for (let i = 1; i < p.length; i++) n += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
  return n;
}

// The point 2 m outside the zone rect on the road side: beyond the edge that faces the road
// (north zones z1 + 2, south zones z0 - 2); a zone that spans the road's z range uses its west edge.
function roadSidePoint(zone) {
  const [x0, z0, x1, z1] = zone.rect;
  if (PASS_ENTRY_X[zone.id] !== undefined) return { x: PASS_ENTRY_X[zone.id], z: z1 + 2 };
  if (z1 <= -ROAD_HALF_Z) return { x: (x0 + x1) / 2, z: z1 + 2 };
  if (z0 >= ROAD_HALF_Z) return { x: (x0 + x1) / 2, z: z0 - 2 };
  return { x: x0 - 2, z: 0 };
}

// The sample nearest the road-side point, among those with a floor; null when there is none.
function nearestFloorSample(samples, roadPt) {
  const withFloor = samples.filter((s) => s.floorY !== null);
  if (withFloor.length === 0) return null;
  return withFloor.reduce((best, s) =>
    Math.hypot(s.x - roadPt.x, s.z - roadPt.z) < Math.hypot(best.x - roadPt.x, best.z - roadPt.z) ? s : best,
  );
}

// Highest zone hit at (x, z); host terrain when the zone collider has no floor there.
function zoneOrTerrainFloor(zoneFloor, height) {
  return (x, z) => {
    const y = zoneFloor(x, z);
    return y === null ? { y: height(x, z), src: 'terrain' } : { y, src: 'zone' };
  };
}

// The walk from the road-side point toward the target floor sample in WALK_STEP_M steps. Each step
// says whether the navmesh point under its floor can be reached from the road point.
function walkSteps(roadPt, roadFeet, target, floorAt, nav) {
  const dx = target.x - roadPt.x, dz = target.z - roadPt.z;
  const n = Math.max(1, Math.ceil(Math.hypot(dx, dz) / WALK_STEP_M));
  const steps = [];
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const x = roadPt.x + dx * t, z = roadPt.z + dz * t;
    const f = floorAt(x, z);
    const snap = nav.closestPoint({ x, y: f.y, z });
    const reachable = snap ? !!nav.findPath(roadFeet, snap) : false;
    steps.push({ k, x, z, floorY: f.y, src: f.src, reachable });
  }
  return steps;
}

// S3: the entry walk for ANY zone (the diagnosis below runs it only for weak zones). Returns the
// step count and how many steps are reachable; entryRatio is 0 when there is no walk to take.
export async function entryWalk(zone, samples, nav, height) {
  const roadPt = roadSidePoint(zone);
  const roadFeet = { x: roadPt.x, y: height(roadPt.x, roadPt.z), z: roadPt.z };
  const target = nearestFloorSample(samples, roadPt);
  if (!target) return { steps: 0, reachableSteps: 0, entryRatio: 0 };
  const mesh = await loadZoneCollider(zone);
  try {
    const floorAt = zoneOrTerrainFloor(floorRay(mesh, zone.top + RAY_ABOVE_TOP), height);
    const steps = walkSteps(roadPt, roadFeet, target, floorAt, nav);
    const reachableSteps = steps.filter((s) => s.reachable).length;
    return { steps: steps.length, reachableSteps, entryRatio: reachableSteps / steps.length };
  } finally {
    mesh.geometry.boundsTree = null;
    mesh.geometry.dispose();
  }
}

// S3 (diagnosis): where the walkable surface breaks for a zone with too few reachable floor samples.
// Numbers only; nothing is changed to "fix" it.
async function diagnoseZone(zone, samples, nav, height, start) {
  const roadPt = roadSidePoint(zone);
  const roadFeet = { x: roadPt.x, y: height(roadPt.x, roadPt.z), z: roadPt.z };
  const roadRoute = nav.findPath(start, roadFeet);
  const out = {
    zone: zone.id,
    roadPoint: { x: round(roadPt.x), z: round(roadPt.z), y: round(roadFeet.y) },
    roadReachableFromSpawn: !!roadRoute,
    roadPathLengthM: roadRoute ? round(pathLength(roadRoute)) : null,
  };

  const target = nearestFloorSample(samples, roadPt);
  if (!target) return { ...out, note: 'no floor samples to walk to' };

  const mesh = await loadZoneCollider(zone);
  try {
    const zoneFloor = floorRay(mesh, zone.top + RAY_ABOVE_TOP);
    const floorAt = zoneOrTerrainFloor(zoneFloor, height);
    const steps = walkSteps(roadPt, roadFeet, target, floorAt, nav);

    const brk = steps.findIndex((s) => !s.reachable);
    let firstUnreachable = null;
    if (brk === 0) {
      firstUnreachable = { step: 0, note: 'road point itself is not reachable' };
    } else if (brk > 0) {
      const a = steps[brk - 1], b = steps[brk];
      const dh = b.floorY - a.floorY;
      const run = Math.hypot(b.x - a.x, b.z - a.z);
      firstUnreachable = {
        step: brk,
        x: round(b.x), z: round(b.z), floorY: round(b.floorY), src: b.src,
        prevX: round(a.x), prevZ: round(a.z), prevFloorY: round(a.floorY),
        heightDiffM: round(dh),
        runM: round(run),
        slopeDeg: round(deg(Math.atan2(Math.abs(dh), run))),
      };
    }

    out.walk = {
      target: { x: round(target.x), z: round(target.z), floorY: round(target.floorY) },
      stepM: WALK_STEP_M,
      steps: steps.map((s) => ({ k: s.k, x: round(s.x), z: round(s.z), floorY: round(s.floorY), src: s.src, reachable: s.reachable })),
      firstUnreachable,
    };

    if (zone.id === 'elderbloom') {
      const p = PASS_PROFILE;
      out.passProfile = [];
      for (let i = 0; i <= Math.round((p.x1 - p.x0) / p.step); i++) {
        const x = p.x0 + i * p.step;
        out.passProfile.push({
          x: round(x), z: p.z,
          zoneFloorY: round(zoneFloor(x, p.z)),
          terrainY: round(height(x, p.z)),
        });
      }
    }
  } finally {
    mesh.geometry.boundsTree = null;
    mesh.geometry.dispose();
  }
  return out;
}

async function main() {
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
  const { nav, height, start } = await buildNavigation(manifest);
  const floors = await loadFloorSamples(manifest);

  const zones = [];
  const weak = [];
  for (const zone of manifest.zones) {
    const samples = floors.get(zone.id);
    const ev = evaluateSamples(nav, start, samples);
    console.log(
      `zone:${zone.id} floor-samples ${ev.withFloor}, reachable ${ev.reachable}/${samples.length}, ` +
        `snapped-far (>${SNAP_FAR_M} m from the floor point) ${ev.snappedFar}`,
    );
    zones.push({
      id: zone.id,
      rect: zone.rect,
      top: zone.top,
      offset: zone.offset,
      under: zone.under,
      floorSamples: ev.withFloor,
      reachable: ev.reachable,
      snappedFar: ev.snappedFar,
      samples: ev.rows.map((r) => ({
        x: round(r.x), z: round(r.z), floorY: round(r.floorY), snappedY: round(r.snappedY),
        snapDistance: round(r.snapDistance), reachable: r.reachable,
      })),
    });
    if (ev.reachable < MIN_REACHABLE) weak.push({ zone, samples });
  }

  const diagnosis = [];
  for (const { zone, samples } of weak) {
    const d = await diagnoseZone(zone, samples, nav, height, start);
    diagnosis.push(d);
    const fu = d.walk?.firstUnreachable;
    console.log(
      `diag:${zone.id} road ${d.roadPoint.x},${d.roadPoint.z} reachable-from-spawn ${d.roadReachableFromSpawn}` +
        (fu && fu.x !== undefined
          ? `; first unreachable step ${fu.x},${fu.z} floor ${fu.floorY} (${fu.src}), dh ${fu.heightDiffM} m, slope ${fu.slopeDeg} deg`
          : fu ? `; ${fu.note}` : '; no break along the walk'),
    );
  }

  await fs.writeFile(OUT_FILE, JSON.stringify({ spawn: start, minReachable: MIN_REACHABLE, zones, diagnosis }, null, 2));
  console.log(`[zone-reach] wrote ${OUT_FILE}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
