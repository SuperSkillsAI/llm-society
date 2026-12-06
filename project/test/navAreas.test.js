// Tests for the open-country areas (manifest.areas), the static wall meshes that every nav unit
// bakes, and the cache keys that depend on them. Synthetic geometry only (helpers copied from
// test/nav.test.js so this file does not depend on another test file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { init as initRecast } from 'recast-navigation';
import { createNavigation } from '../server/nav/navigation.js';
import { meshFromSoup } from '../server/world/loadCollider.js';
import { unitBoxes, tileGrid, tileBounds, tileRangeForBox, ownerForTile, boxesOverlap } from '../server/nav/region.js';
import { settingsHashFor } from '../server/nav/cache.js';

// Flat, inert stand-in for the real procedural terrain (see test/nav.test.js).
const INERT_TERRAIN = { mesh: meshFromSoup(new Float32Array(0), new Uint32Array(0), 'inert-terrain') };

async function tmpCacheDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'nav-areas-test-'));
}

// Flat quad (y0 === y1) with the same winding as test/nav.test.js rectQuad.
function rectQuad(x0, x1, y0, y1, z0, z1) {
  return [
    [x0, y0, z0],
    [x0, y1, z1],
    [x1, y1, z1],
    [x1, y0, z0],
  ];
}

// Vertical wall at x = xc spanning z in [z0,z1] and y in [y0,y1].
function wallQuad(xc, z0, z1, y0, y1) {
  return [
    [xc, y0, z0],
    [xc, y0, z1],
    [xc, y1, z1],
    [xc, y1, z0],
  ];
}

function meshFromQuads(quads, name) {
  const pos = [], idx = [];
  for (const q of quads) {
    const base = pos.length / 3;
    for (const p of q) pos.push(p[0], p[1], p[2]);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return meshFromSoup(new Float32Array(pos), new Uint32Array(idx), name);
}

function manifestWith({ zones = [], areas, layout } = {}) {
  const m = { zones, road: { x0: -5, x1: 5, width: 4, seaLevel: -1 } };
  if (areas !== undefined) m.areas = areas;
  if (layout !== undefined) m.layout = layout;
  return m;
}

// Flat ground for the whole 'open country' area below, so the nav has a walkable floor.
const FLOOR = { mesh: meshFromQuads([rectQuad(-60, 60, 0, 0, -60, 60)], 'open-ground') };
const AREA = { id: 'open', rect: [-60, -60, 60, 60], y: [-5, 10] };
const FROM = { x: -15, y: 0.2, z: 0 };
const TO = { x: 15, y: 0.2, z: 0 };

// z where a polyline crosses x = 0 (linear interpolation), or null when it never does.
function zAtXZero(pts) {
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    if (a.x === b.x) continue;
    if ((a.x <= 0 && b.x >= 0) || (a.x >= 0 && b.x <= 0)) {
      const t = (0 - a.x) / (b.x - a.x);
      return a.z + t * (b.z - a.z);
    }
  }
  return null;
}

// Wall at x=0 with a 6 m gap centred on z=0 (z in [-3,3]); the ends run past the open area.
const wallWithGap = () => [
  meshFromQuads([wallQuad(0, -70, -3, -1, 3)], 'wall-south'),
  meshFromQuads([wallQuad(0, 3, 70, -1, 3)], 'wall-north'),
];
const wallClosed = () => meshFromQuads([wallQuad(0, -70, 70, -1, 3)], 'wall-closed');

test('unitBoxes adds one kind:area unit per manifest.areas entry, and nothing when areas is missing', async () => {
  const withArea = unitBoxes(manifestWith({ areas: [{ id: 'a1', rect: [20, -10, 60, 10], y: [-5, 10] }] }));
  assert.ok(withArea.has('a1'), 'the area id is a unit');
  assert.equal(withArea.get('a1').kind, 'area');
  assert.deepEqual(withArea.get('a1').box, [20, -5, -10, 60, 10, 10]);

  const missing = unitBoxes(manifestWith({}));
  const emptyList = unitBoxes(manifestWith({ areas: [] }));
  assert.deepEqual([...missing.keys()], [...emptyList.keys()], 'missing and empty areas give the same units');
  assert.deepEqual([...missing.keys()], ['road']);
});

test('ownerForTile gives a tile covered by a zone and an area to the zone, and an area-only tile to the area', async () => {
  await initRecast();
  const zone = { id: 'z1', rect: [0, 0, 40, 40], top: 4, bottom: -2 };
  const area = { id: 'a1', rect: [50, -100, 200, 100], y: [-5, 10] };
  const manifest = manifestWith({ zones: [zone], areas: [area] });
  const units = unitBoxes(manifest);
  const grid = tileGrid(manifest);
  const areaBox = units.get('a1').box;
  const zoneBox = units.get('z1').box;

  let sharedTiles = 0, areaOnlyTiles = 0;
  const range = tileRangeForBox(grid, areaBox);
  for (let ty = range.ty0; ty <= range.ty1; ty++) {
    for (let tx = range.tx0; tx <= range.tx1; tx++) {
      const { bmin, bmax } = tileBounds(grid, tx, ty);
      const tileBox = [bmin[0], bmin[1], bmin[2], bmax[0], bmax[1], bmax[2]];
      if (!boxesOverlap(areaBox, tileBox)) continue;
      const inZone = boxesOverlap(zoneBox, tileBox);
      const owner = ownerForTile(units, grid, tx, ty);
      if (inZone) {
        sharedTiles++;
        assert.equal(owner, 'z1', `tile ${tx},${ty} overlaps the zone and must belong to it`);
      } else {
        areaOnlyTiles++;
        assert.equal(owner, 'a1', `tile ${tx},${ty} is area-only and must belong to the area`);
      }
    }
  }
  assert.ok(sharedTiles > 0, 'expected at least one tile shared by the zone and the area');
  assert.ok(areaOnlyTiles > 0, 'expected at least one area-only tile');
});

test('settingsHashFor changes when manifest.areas or manifest.layout change, and not for identical manifests', async () => {
  await initRecast();
  const hashOf = (m) => settingsHashFor(tileGrid(m), { manifest: m, terrainMtime: 0 });
  const base = () => manifestWith({ areas: [{ id: 'a1', rect: [20, -10, 60, 10], y: [-5, 10] }], layout: { v: 1 } });

  assert.equal(hashOf(base()), hashOf(base()), 'identical manifests hash the same');

  const areaChanged = base();
  areaChanged.areas[0].rect = [20, -10, 80, 10];
  assert.notEqual(hashOf(base()), hashOf(areaChanged), 'a changed area rect changes the hash');

  const layoutChanged = base();
  layoutChanged.layout = { v: 2 };
  assert.notEqual(hashOf(base()), hashOf(layoutChanged), 'a changed layout changes the hash');
});

test('createNavigation: a path crosses a walled area only through the 6 m gap, and not when the gap is closed', async () => {
  const common = { terrain: FLOOR, cacheDir: await tmpCacheDir() };
  const openNav = createNavigation({
    ...common,
    manifest: manifestWith({ areas: [AREA] }),
    staticMeshes: new Set(wallWithGap()),
  });
  await openNav.ready();
  const through = openNav.findPath(FROM, TO);
  assert.ok(through && through.length > 0, 'expected a path through the gap');
  const zCross = zAtXZero(through);
  assert.ok(zCross !== null && Math.abs(zCross) < 3, `expected the path to cross the wall at the gap (|z|<3), got z=${zCross} in ${JSON.stringify(through)}`);

  const closedNav = createNavigation({
    terrain: FLOOR,
    cacheDir: await tmpCacheDir(),
    manifest: manifestWith({ areas: [AREA] }),
    staticMeshes: new Set([wallClosed()]),
  });
  await closedNav.ready();
  assert.equal(closedNav.findPath(FROM, TO), null, 'no path once the wall has no gap');
});

test('rebuildArea: removing a wall from staticMeshes opens the route, adding it back closes it', async () => {
  const nav = createNavigation({
    terrain: FLOOR,
    cacheDir: await tmpCacheDir(),
    manifest: manifestWith({ areas: [AREA] }),
    staticMeshes: new Set([wallClosed()]),
  });
  await nav.ready();
  // Covers the whole open area so every tile that had the wall is regenerated.
  const box = new THREE.Box3(new THREE.Vector3(-80, -10, -80), new THREE.Vector3(80, 10, 80));

  assert.equal(nav.findPath(FROM, TO), null, 'the closed wall blocks the route');

  const [wall] = nav.staticMeshes;
  nav.staticMeshes.delete(wall);
  await nav.rebuildArea(box, []);
  const open = nav.findPath(FROM, TO);
  assert.ok(open && open.length > 0, 'expected a path once the wall is removed');
  assert.ok(open.every((pt) => Math.abs(pt.z) < 3), `expected the straight route through the old wall, got ${JSON.stringify(open)}`);

  nav.staticMeshes.add(wall);
  await nav.rebuildArea(box, []);
  assert.equal(nav.findPath(FROM, TO), null, 'the wall blocks the route again after it is put back');
});

test('nav cache: a second createNavigation loads from cache, and a changed manifest.layout forces a rebake', async () => {
  const cacheDir = await tmpCacheDir();
  const manifest = manifestWith({ areas: [AREA], layout: { v: 1 } });

  const first = createNavigation({ manifest, cacheDir, terrain: FLOOR, staticMeshes: new Set(wallWithGap()) });
  await first.ready();
  assert.ok(first.stats.bakedUnits.every((u) => !u.fromCache), 'first run bakes every unit');

  const second = createNavigation({ manifest, cacheDir, terrain: FLOOR, staticMeshes: new Set(wallWithGap()) });
  await second.ready();
  assert.ok(second.stats.bakedUnits.length > 0, 'expected units to load');
  assert.ok(second.stats.bakedUnits.every((u) => u.fromCache), `expected every unit from cache, got ${JSON.stringify(second.stats.bakedUnits)}`);

  const changed = manifestWith({ areas: [AREA], layout: { v: 2 } });
  const third = createNavigation({ manifest: changed, cacheDir, terrain: FLOOR, staticMeshes: new Set(wallWithGap()) });
  await third.ready();
  assert.ok(third.stats.bakedUnits.every((u) => !u.fromCache), 'a changed layout forces a rebake of every unit');
});
