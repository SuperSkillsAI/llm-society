#!/usr/bin/env node
// Report-only audit of the Elderbloom seam: "a black seam beside Elderbloom's pass, inside the map".
// Casts straight-down rays on a 0.5 m grid over the pass area, against the Elderbloom collider
// and the host terrain, then groups three kinds of trouble into 4-connected clusters:
//   holes      cells with no hit on either surface
//   steps      neighbouring cells whose highest hits differ by more than 0.6 m
//   surfaces   cells where the zone hit and the terrain hit differ by more than 0.3 m
// Writes test-runs/reports/seam-report.json. Changes no map, layout or collision file.
// Usage: node tools/checks/seam-audit.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { acceleratedRaycast } from 'three-mesh-bvh';
import { ROOT } from '../../server/config.js';
import { loadZoneCollider, buildTerrainCollider } from '../../server/world/loadCollider.js';

// Same raycast setup as server/world/world.js.
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const ZONE_ID = 'elderbloom';
const X0 = 628, X1 = 668, Z0 = -70, Z1 = -20, STEP = 0.5;
const TOP_Y = 80;
const STEP_LIMIT = 0.6; // metres between neighbouring cells
const SURFACE_LIMIT = 0.3; // metres between the zone surface and the terrain surface
const TOP_N = 10;

const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const zone = manifest.zones.find((z) => z.id === ZONE_ID);
if (!zone) throw new Error(`[seam-audit] zone ${ZONE_ID} not in manifest`);

const zoneMesh = await loadZoneCollider(zone);
const terrainMesh = buildTerrainCollider(manifest).mesh;

const raycaster = new THREE.Raycaster();
raycaster.firstHitOnly = true;
const origin = new THREE.Vector3();
const down = new THREE.Vector3(0, -1, 0);

// Highest hit below TOP_Y at (x,z), or null when the ray misses this mesh.
function highestHit(mesh, x, z) {
  origin.set(x, TOP_Y, z);
  raycaster.set(origin, down);
  const hits = raycaster.intersectObject(mesh, false);
  return hits.length ? hits[0].point.y : null;
}

const nx = Math.round((X1 - X0) / STEP) + 1;
const nz = Math.round((Z1 - Z0) / STEP) + 1;
const idx = (ix, iz) => iz * nx + ix;
const worldX = (ix) => X0 + ix * STEP;
const worldZ = (iz) => Z0 + iz * STEP;

const zoneY = new Array(nx * nz).fill(null);
const terrY = new Array(nx * nz).fill(null);
for (let iz = 0; iz < nz; iz++) {
  for (let ix = 0; ix < nx; ix++) {
    const x = worldX(ix), z = worldZ(iz);
    zoneY[idx(ix, iz)] = highestHit(zoneMesh, x, z);
    terrY[idx(ix, iz)] = highestHit(terrainMesh, x, z);
  }
}
// Highest of the two surfaces per cell (what an agent standing there would meet first).
const topY = zoneY.map((zy, k) => {
  const ty = terrY[k];
  if (zy === null) return ty;
  if (ty === null) return zy;
  return Math.max(zy, ty);
});

const [rx0, rz0, rx1, rz1] = zone.rect;
// Distance from a point to the Elderbloom rect boundary (0 on the edge, negative never reported).
function edgeDistance(x, z) {
  const inside = x >= rx0 && x <= rx1 && z >= rz0 && z <= rz1;
  if (inside) return { insideZone: true, metres: Math.min(x - rx0, rx1 - x, z - rz0, rz1 - z) };
  const dx = Math.max(rx0 - x, 0, x - rx1), dz = Math.max(rz0 - z, 0, z - rz1);
  return { insideZone: false, metres: Math.hypot(dx, dz) };
}

// 4-connected clusters over the cells where `flag(k)` is true.
function clusterize(flag, extra = () => ({})) {
  const seen = new Uint8Array(nx * nz);
  const out = [];
  for (let k = 0; k < nx * nz; k++) {
    if (seen[k] || !flag(k)) continue;
    const stack = [k];
    seen[k] = 1;
    const cells = [];
    while (stack.length) {
      const c = stack.pop();
      cells.push(c);
      const ix = c % nx, iz = Math.floor(c / nx);
      const nbrs = [];
      if (ix > 0) nbrs.push(c - 1);
      if (ix < nx - 1) nbrs.push(c + 1);
      if (iz > 0) nbrs.push(c - nx);
      if (iz < nz - 1) nbrs.push(c + nx);
      for (const n of nbrs) {
        if (!seen[n] && flag(n)) {
          seen[n] = 1;
          stack.push(n);
        }
      }
    }
    const xs = cells.map((c) => worldX(c % nx)), zs = cells.map((c) => worldZ(Math.floor(c / nx)));
    const x0 = Math.min(...xs), x1 = Math.max(...xs), z0 = Math.min(...zs), z1 = Math.max(...zs);
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const edge = edgeDistance(cx, cz);
    out.push({
      cells: cells.length,
      areaM2: +(cells.length * STEP * STEP).toFixed(2),
      bbox: { x0, z0, x1, z1 },
      centre: { x: cx, z: cz },
      nearestZoneEdgeM: +edge.metres.toFixed(2),
      insideZone: edge.insideZone,
      ...extra(cells),
    });
  }
  return out.sort((a, b) => b.areaM2 - a.areaM2);
}

const holeFlag = (k) => zoneY[k] === null && terrY[k] === null;

// Steps: a cell is flagged when one of its 4-neighbours' top surface differs by more than STEP_LIMIT.
const stepCell = new Uint8Array(nx * nz);
const stepDelta = new Float64Array(nx * nz);
for (let iz = 0; iz < nz; iz++) {
  for (let ix = 0; ix < nx; ix++) {
    const k = idx(ix, iz);
    if (topY[k] === null) continue;
    const pairs = [];
    if (ix < nx - 1) pairs.push(idx(ix + 1, iz));
    if (iz < nz - 1) pairs.push(idx(ix, iz + 1));
    for (const n of pairs) {
      if (topY[n] === null) continue;
      const d = Math.abs(topY[n] - topY[k]);
      if (d > STEP_LIMIT) {
        stepCell[k] = 1;
        stepCell[n] = 1;
        stepDelta[k] = Math.max(stepDelta[k], d);
        stepDelta[n] = Math.max(stepDelta[n], d);
      }
    }
  }
}
const stepFlag = (k) => stepCell[k] === 1;
const stepExtra = (cells) => ({ maxStepM: +Math.max(...cells.map((c) => stepDelta[c])).toFixed(2) });

const surfaceFlag = (k) => zoneY[k] !== null && terrY[k] !== null && Math.abs(zoneY[k] - terrY[k]) > SURFACE_LIMIT;
const surfaceExtra = (cells) => {
  const d = cells.map((c) => Math.abs(zoneY[c] - terrY[c]));
  return { maxSurfaceGapM: +Math.max(...d).toFixed(2) };
};

const holes = clusterize(holeFlag);
const steps = clusterize(stepFlag, stepExtra);
const surfaces = clusterize(surfaceFlag, surfaceExtra);

const count = (f) => { let n = 0; for (let k = 0; k < nx * nz; k++) if (f(k)) n++; return n; };
const counts = { holeCells: count(holeFlag), stepCells: count(stepFlag), surfaceCells: count(surfaceFlag) };

const report = {
  zone: ZONE_ID,
  zoneRect: zone.rect,
  grid: { x0: X0, z0: Z0, x1: X1, z1: Z1, step: STEP, cellsX: nx, cellsZ: nz, rayFromY: TOP_Y },
  thresholds: { stepLimitM: STEP_LIMIT, surfaceLimitM: SURFACE_LIMIT },
  counts,
  clusters: { holes, steps, surfaces },
};
const outFile = new URL('../../test-runs/reports/seam-report.json', import.meta.url);
await fs.writeFile(outFile, JSON.stringify(report, null, 2));

function show(title, list, n) {
  console.log(`\n${title}: ${list.length} cluster(s)`);
  for (const c of list.slice(0, n)) {
    const extra = c.maxStepM !== undefined ? ` maxStep ${c.maxStepM} m` : c.maxSurfaceGapM !== undefined ? ` maxGap ${c.maxSurfaceGapM} m` : '';
    console.log(
      `  ${c.cells} cells, ${c.areaM2} m2, x ${c.bbox.x0}..${c.bbox.x1} z ${c.bbox.z0}..${c.bbox.z1},` +
        ` nearest zone edge ${c.nearestZoneEdgeM} m (${c.insideZone ? 'inside' : 'outside'})${extra}`,
    );
  }
}

console.log(`[seam-audit] ${ZONE_ID}: grid x ${X0}..${X1} z ${Z0}..${Z1} at ${STEP} m (${nx}x${nz} cells)`);
console.log(`[seam-audit] counts: holes ${counts.holeCells}, steps ${counts.stepCells}, surface differences ${counts.surfaceCells}`);
show('holes (no hit on either surface)', holes, TOP_N);
show(`steps (neighbour top surfaces differ by > ${STEP_LIMIT} m)`, steps, TOP_N);
show(`surfaces (zone and terrain differ by > ${SURFACE_LIMIT} m)`, surfaces, TOP_N);
console.log(`\n[seam-audit] wrote ${fileURLToPath(outFile)}`);
