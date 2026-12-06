// Guards the link between src/layout.json (the whiteboard map) and src/manifest.json (what the
// server and the browser both read). The manifest is written by tools/one-time/patch-manifest.mjs; these
// tests fail when the map changes without the manifest being rebuilt, or when a point the agents
// must reach falls outside every navigation area.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROAD_MARGIN } from '../server/nav/region.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const layout = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'layout.json'), 'utf8'));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));

// A point may sit this far (metres) outside every area when the order allows a documented gap.
const GAP_TOLERANCE = 400;

function insideRect(x, z, r) {
  return x >= r[0] && x <= r[2] && z >= r[1] && z <= r[3];
}

// Metres from (x,z) to the nearest edge of rect r (0 when inside).
function distanceToRect(x, z, r) {
  const dx = Math.max(r[0] - x, 0, x - r[2]);
  const dz = Math.max(r[1] - z, 0, z - r[3]);
  return Math.hypot(dx, dz);
}

function centroid(pts) {
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}

const areaRects = manifest.areas.map((a) => a.rect);
// The road is its own navmesh unit: the strip the server builds (unitBoxes in server/nav/region.js)
// is the road's half-width plus ROAD_MARGIN on each side of the centreline.
const roadHalf = manifest.road.width / 2 + ROAD_MARGIN;
const roadRect = [manifest.road.x0, -roadHalf, manifest.road.x1, roadHalf];
const coverRects = [...areaRects, ...manifest.zones.map((z) => z.rect), roadRect];

test('manifest.layout is the same map as src/layout.json', () => {
  assert.deepEqual(manifest.layout, layout);
});

test('manifest.world equals the map worldBounds', () => {
  assert.deepEqual(manifest.world, layout.worldBounds);
});

test('manifest.areas has north-country and south-country (the food fields were removed)', () => {
  const ids = manifest.areas.map((a) => a.id).sort();
  assert.deepEqual(ids, ['north-country', 'south-country']);
});

test('coverage: every point the agents must reach lies inside an area or zone', () => {
  // Strict group: each point must lie inside an area rect or a zone rect.
  const sBox = centroid(layout.sBox.polygon);
  const strict = [
    ...layout.food.sources.map((f) => ({ label: `food ${f.id}`, x: f.x, z: f.z })),
    { label: 's-box centroid', x: sBox[0], z: sBox[1] },
    { label: `red gate ${layout.redWall.gate.id}`, x: layout.redWall.gate.x, z: layout.redWall.gate.z },
    { label: `track gate ${layout.track.gates[0].id}`, x: layout.track.gates[0].x, z: layout.track.gates[0].z },
    ...layout.redWall.centerline
      .map((p, i) => ({ label: `red wall point ${i}`, x: p[0], z: p[1] }))
      .filter((p) => p.x >= -60),
  ];
  const uncovered = strict.filter((p) => !coverRects.some((r) => insideRect(p.x, p.z, r)));

  // Loose group: the pool and the westmost wall points may lie outside every rect. They must
  // still be within GAP_TOLERANCE metres of an area, so the gap stays documented and small.
  const loose = [
    ...(layout.waterfall ? [{ label: 'pool centre', x: layout.waterfall.pool.center[0], z: layout.waterfall.pool.center[1] }] : []),
    ...layout.redWall.centerline
      .map((p, i) => ({ label: `red wall point ${i}`, x: p[0], z: p[1] }))
      .filter((p) => p.x < -60),
  ];
  const farFromAreas = loose
    .filter((p) => !coverRects.some((r) => insideRect(p.x, p.z, r)))
    .filter((p) => Math.min(...areaRects.map((r) => distanceToRect(p.x, p.z, r))) > GAP_TOLERANCE);

  const list = (ps) => ps.map((p) => `${p.label} (${p.x.toFixed(1)}, ${p.z.toFixed(1)})`).join('; ');
  assert.equal(
    uncovered.length,
    0,
    `points outside every area and zone: ${list(uncovered)}`,
  );
  assert.equal(
    farFromAreas.length,
    0,
    `documented gap points more than ${GAP_TOLERANCE} m from every area: ${list(farFromAreas)}`,
  );
});

test('the red wall is sealed: its last point touches a pool outline point (when there is a pool)', (t) => {
  if (!layout.waterfall) { t.skip('the waterfall and pool were removed from the map'); return; }
  const wall = layout.redWall.centerline;
  const last = wall[wall.length - 1];
  const outline = [...layout.waterfall.pool.outlineA, ...layout.waterfall.pool.outlineB];
  const nearest = Math.min(...outline.map((p) => Math.hypot(p[0] - last[0], p[1] - last[1])));
  assert.ok(nearest <= 1, `red wall end (${last[0]}, ${last[1]}) is ${nearest.toFixed(2)} m from the pool outline`);
});
