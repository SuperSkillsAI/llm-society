// Tests for server/nav/* (createNavigation, bake.js, cache.js, region.js). Mostly synthetic
// geometry (hand-built floor/wall/ramp meshes via meshFromSoup) so these run fast and
// deterministically without touching any real zone; one smoke test at the end bakes the real
// (tiny, ~14KB) 'octree' zone to sanity-check the real-collider path end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { createNavigation } from '../server/nav/navigation.js';
import { meshFromSoup, loadZoneCollider } from '../server/world/loadCollider.js';
import { tileGrid, tileBounds } from '../server/nav/region.js';
import { ROOT } from '../server/config.js';
import { SKIP_CITY_MODELS } from './helpers/assets.js';

// A flat, inert stand-in for the real procedural terrain (buildTerrainCollider), passed as the
// `terrain` override so tests don't pay for generating the real multi-km terrain mesh. Placed
// far below everything else so it never contributes walkable surface.
const INERT_TERRAIN = { mesh: meshFromSoup(new Float32Array(0), new Uint32Array(0), 'inert-terrain') };

async function tmpCacheDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'nav-test-'));
}

// One rectangle, correct winding for an upward-facing (+Y-ish) normal when x1>x0, z1>z0:
// flat (y0===y1) -> a floor/platform; y0!==y1 -> a ramp rising from z0 to z1 (or x0 to x1, but
// only the z-rise form is used below). Verified by hand: cross(P1-P0, P2-P0).y > 0 in both cases.
function rectQuad(x0, x1, y0, y1, z0, z1) {
  return [
    [x0, y0, z0],
    [x0, y1, z1],
    [x1, y1, z1],
    [x1, y0, z0],
  ];
}

// A vertical wall at x = xc, spanning z in [z0,z1] and y in [y0,y1]. Winding doesn't affect
// walkability here (the face is near-vertical either way), so no normal check needed.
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

function tinyManifest(zones) {
  return { zones, road: { x0: -5, x1: 5, width: 4, seaLevel: -1 } };
}

test('findPath goes around a wall blocking the direct route', async () => {
  const zone = { id: 'wallzone', rect: [-25, -25, 25, 25], top: 4, bottom: -2 };
  const floor = rectQuad(-30, 30, 0, 0, -30, 30);
  // Wall blocks z in [-10, 8] at x=0; gaps remain at z<-10 and z>8.
  const wall = wallQuad(0, -10, 8, -1, 3);
  const zoneMesh = meshFromQuads([floor, wall], 'wallzone-col');

  const nav = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir: await tmpCacheDir(),
    loadCollider: async () => zoneMesh,
    terrain: INERT_TERRAIN,
  });
  await nav.ready();

  const p = nav.findPath({ x: -15, y: 0.2, z: 0 }, { x: 15, y: 0.2, z: 0 });
  assert.ok(p && p.length > 0, 'expected a path around the wall');
  assert.ok(
    p.some((pt) => pt.z > 8.0 || pt.z < -9.5),
    `expected the path to detour through one of the gaps (z>8.0 or z<-9.5), got ${JSON.stringify(p)}`,
  );
});

test('rebuildArea with a new wall blocks/redirects the path, and removing it restores the straight path', async () => {
  const zone = { id: 'corridor', rect: [-25, -25, 25, 25], top: 4, bottom: -2 };
  const floor = rectQuad(-30, 30, 0, 0, -30, 30);
  const zoneMesh = meshFromQuads([floor], 'corridor-col');

  const nav = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir: await tmpCacheDir(),
    loadCollider: async () => zoneMesh,
    terrain: INERT_TERRAIN,
  });
  await nav.ready();

  const from = { x: -15, y: 0.2, z: 0 };
  const to = { x: 15, y: 0.2, z: 0 };

  const before = nav.findPath(from, to);
  assert.ok(before && before.length > 0, 'expected an open path on the empty corridor');
  assert.ok(before.every((pt) => Math.abs(pt.z) < 3), `expected a roughly straight path, got ${JSON.stringify(before)}`);

  // Covers the whole zone box so every one of its tiles gets regenerated with the wall included.
  const box = new THREE.Box3(new THREE.Vector3(-45, -10, -45), new THREE.Vector3(45, 10, 45));
  const wall = meshFromQuads([wallQuad(0, -10, 8, -1, 3)], 'wall');
  await nav.rebuildArea(box, [wall]);

  const blocked = nav.findPath(from, to);
  assert.ok(blocked && blocked.length > 0, 'expected a (detouring) path once the wall is added');
  assert.ok(
    blocked.some((pt) => pt.z > 8.0 || pt.z < -9.5),
    `expected the rebuilt path to detour around the new wall, got ${JSON.stringify(blocked)}`,
  );

  // Remove the wall (rebuild the same area with no extra meshes) -> straight path returns.
  await nav.rebuildArea(box, []);
  const restored = nav.findPath(from, to);
  assert.ok(restored && restored.length > 0, 'expected a path once the wall is removed');
  assert.ok(restored.every((pt) => Math.abs(pt.z) < 3), `expected the straight path restored, got ${JSON.stringify(restored)}`);
});

test('a floor slab + stairs added via extraMeshes makes an isolated platform reachable', async () => {
  const zone = { id: 'platform', rect: [-20, -10, 20, 30], top: 6, bottom: -2 };
  // Base scenery: only the south floor (z in [-8,8]). Nothing exists north of z=8 yet.
  const southFloor = rectQuad(-15, 15, 0, 0, -8, 8);
  const zoneMesh = meshFromQuads([southFloor], 'platform-col');

  const nav = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir: await tmpCacheDir(),
    loadCollider: async () => zoneMesh,
    terrain: INERT_TERRAIN,
  });
  await nav.ready();

  const groundPoint = { x: 0, y: 0.2, z: 0 };
  const platformPoint = { x: 0, y: 3.2, z: 20 };

  assert.equal(nav.findPath(groundPoint, platformPoint), null, 'platform should be unreachable before it exists');

  const box = new THREE.Box3(new THREE.Vector3(-40, -7, -30), new THREE.Vector3(40, 11, 50));
  const platformFloor = rectQuad(-15, 15, 3, 3, 15, 25);
  // Ramp rising from ground level (z=8) up to the platform (z=15), slope atan(3/7) =~ 23 deg.
  const stairs = rectQuad(-15, 15, 0, 3, 8, 15);
  await nav.rebuildArea(box, [meshFromQuads([platformFloor], 'platform-slab'), meshFromQuads([stairs], 'stairs')]);

  const after = nav.findPath(groundPoint, platformPoint);
  assert.ok(after && after.length > 0, 'expected the platform to become reachable once the slab + stairs are added');
  assert.ok(after.at(-1).y > 2.5, `expected the path to end up on the platform (y~3), got ${JSON.stringify(after.at(-1))}`);
});

test('cache round-trip: a second createNavigation with the same cacheDir loads from cache and finds the same path', async () => {
  const zone = { id: 'cachezone', rect: [-15, -15, 15, 15], top: 4, bottom: -2 };
  const floor = rectQuad(-20, 20, 0, 0, -20, 20);
  const makeZoneMesh = () => meshFromQuads([floor], 'cachezone-col');
  const cacheDir = await tmpCacheDir();
  const from = { x: -10, y: 0.2, z: 0 };
  const to = { x: 10, y: 0.2, z: 0 };

  const nav1 = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir,
    loadCollider: async () => makeZoneMesh(),
    terrain: INERT_TERRAIN,
  });
  await nav1.ready();
  const path1 = nav1.findPath(from, to);
  assert.ok(path1 && path1.length > 0, 'expected a path from the freshly-baked navmesh');

  const binExists = await fs.stat(path.join(cacheDir, 'cachezone.bin')).then(() => true, () => false);
  const jsonExists = await fs.stat(path.join(cacheDir, 'cachezone.json')).then(() => true, () => false);
  assert.ok(binExists && jsonExists, 'expected bake to have written cachezone.bin + cachezone.json');

  const nav2 = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir,
    // Intentionally throws if called: a fresh bake would need the collider, a cache hit won't.
    loadCollider: async () => {
      throw new Error('loadCollider should not be called when the cache is fresh');
    },
    terrain: INERT_TERRAIN,
  });
  await nav2.ready();

  const cachedUnit = nav2.stats.bakedUnits.find((u) => u.id === 'cachezone');
  assert.ok(cachedUnit?.fromCache, `expected cachezone to load from cache on the second run, got ${JSON.stringify(cachedUnit)}`);

  const path2 = nav2.findPath(from, to);
  assert.ok(path2 && path2.length === path1.length, 'expected the reloaded navmesh to produce a path of the same shape');
  for (let i = 0; i < path1.length; i++) {
    assert.ok(Math.abs(path1[i].x - path2[i].x) < 1e-3, `x mismatch at point ${i}`);
    assert.ok(Math.abs(path1[i].y - path2[i].y) < 1e-3, `y mismatch at point ${i}`);
    assert.ok(Math.abs(path1[i].z - path2[i].z) < 1e-3, `z mismatch at point ${i}`);
  }
});

test('closestPoint and randomPointNear land on the baked floor', async () => {
  const zone = { id: 'openfloor', rect: [-15, -15, 15, 15], top: 4, bottom: -2 };
  const floor = rectQuad(-20, 20, 0, 0, -20, 20);
  const zoneMesh = meshFromQuads([floor], 'openfloor-col');

  const nav = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir: await tmpCacheDir(),
    loadCollider: async () => zoneMesh,
    terrain: INERT_TERRAIN,
  });
  await nav.ready();

  // y=1 (not y=5): QUERY_HALF_EXTENTS.y is 4, so a point further than that from the floor
  // wouldn't be found at all -- this is checking "closest point snaps onto the floor", not
  // testing the query's own search radius.
  const closest = nav.closestPoint({ x: 5, y: 1, z: 5 });
  assert.ok(closest, 'expected a closest point on the floor');
  assert.ok(Math.abs(closest.y - 0) < 1, `expected the closest point near y=0, got ${JSON.stringify(closest)}`);

  const near = nav.randomPointNear({ x: 0, y: 0.2, z: 0 }, 5);
  assert.ok(near, 'expected a random point near the origin');
  assert.ok(Math.abs(near.y - 0) < 1, `expected the random point near y=0, got ${JSON.stringify(near)}`);
});

// Regression: tiles used to be fed only the triangles inside the unit box (+3m), but a tile the
// unit owns can stick out up to a whole tile (~38m) past that box, leaving holes in it.
test('a tile is baked from geometry across the whole tile, not just the unit box', async () => {
  const zone = { id: 'bigfloor', rect: [-25, -25, 25, 25], top: 4, bottom: -2 };
  // Many small quads (not one big one) so a box-clipped triangle gather would visibly miss some.
  const quads = [];
  for (let x = -100; x < 100; x += 4) for (let z = -100; z < 100; z += 4) quads.push(rectQuad(x, x + 4, 0, 0, z, z + 4));
  const zoneMesh = meshFromQuads(quads, 'bigfloor-col');
  const nav = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir: await tmpCacheDir(),
    loadCollider: async () => zoneMesh,
    terrain: INERT_TERRAIN,
  });
  await nav.ready();
  // Unit box is [-45, 45]; x=52 is past it (+3m slack) but inside the last tile that box touches.
  const p = nav.closestPoint({ x: 52, y: 0.2, z: 0 });
  assert.ok(p && Math.hypot(p.x - 52, p.z) < 0.5, `expected walkable floor at x=52, got ${JSON.stringify(p)}`);
  assert.ok(nav.findPath({ x: -30, y: 0.2, z: 0 }, { x: 52, y: 0.2, z: 0 }), 'expected a path across the unit box edge');
});

test('closestPoint / findPath retry with a taller search box when the caller guesses the wrong height', async () => {
  const zone = { id: 'tallprobe', rect: [-15, -15, 15, 15], top: 4, bottom: -2 };
  const zoneMesh = meshFromQuads([rectQuad(-20, 20, 0, 0, -20, 20)], 'tallprobe-col');
  const nav = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir: await tmpCacheDir(),
    loadCollider: async () => zoneMesh,
    terrain: INERT_TERRAIN,
  });
  await nav.ready();
  // 15 m above the floor: outside the tight default box, inside the fallback one.
  const p = nav.closestPoint({ x: 3, y: 15, z: 3 });
  assert.ok(p && Math.abs(p.y) < 1, `expected a snap down to the floor, got ${JSON.stringify(p)}`);
  assert.ok(nav.findPath({ x: -8, y: 15, z: 0 }, { x: 8, y: 0.2, z: 0 }), 'expected findPath to tolerate a bad start height');
  assert.ok(nav.randomPointNear({ x: 0, y: 15, z: 0 }, 4), 'expected randomPointNear to tolerate a bad start height');
  assert.equal(nav.closestPoint({ x: 500, y: 0, z: 500 }), null, 'a point nowhere near the mesh stays null');
});

test('smoke: baking the real "octree" zone completes quickly and produces tiles', { skip: SKIP_CITY_MODELS }, async (t) => {
  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'test', 'fixtures', 'map-original', 'manifest.json'), 'utf8'));
  const octree = manifest.zones.find((z) => z.id === 'octree');
  if (!octree) {
    t.skip('octree zone not found in src/manifest.json');
    return;
  }

  const nav = createNavigation({
    manifest: { zones: [octree], road: manifest.road },
    cacheDir: await tmpCacheDir(), // fresh dir -> forces a real bake, not a cache hit
    loadCollider: loadZoneCollider, // the real one, reading public/zones/octree.col.glb
    terrain: INERT_TERRAIN, // skip generating the (huge, unrelated) real terrain mesh
  });

  const t0 = Date.now();
  await nav.ready();
  const ms = Date.now() - t0;

  const unit = nav.stats.bakedUnits.find((u) => u.id === 'octree');
  console.log(`[nav.test] octree: baked in ${ms}ms total, ${unit?.tiles ?? 0} tiles, ${unit?.triCount ?? 0} tris (process rss ${(process.memoryUsage().rss / 1048576).toFixed(1)}MB)`);

  assert.ok(ms < 20000, `expected the octree bake to finish well under 20s, took ${ms}ms`);
  assert.ok(unit && unit.tiles > 0, `expected at least one tile baked for octree, got ${JSON.stringify(unit)}`);
});

// --- review follow-ups -------------------------------------------------------------------

// A zone whose only base geometry is one big floor, plus a helper to read how many triangle
// shapecasts a given extra mesh has served (each bake of a tile that includes it costs one).
async function floorNav(id, extra = {}) {
  const zone = { id, rect: [-25, -25, 25, 25], top: 4, bottom: -2 };
  const zoneMesh = meshFromQuads([rectQuad(-30, 30, 0, 0, -30, 30)], `${id}-col`);
  const nav = createNavigation({
    manifest: tinyManifest([zone]),
    cacheDir: extra.cacheDir ?? (await tmpCacheDir()),
    loadCollider: extra.loadCollider ?? (async () => zoneMesh),
    terrain: INERT_TERRAIN,
  });
  await nav.ready();
  return nav;
}
const countShapecasts = (mesh) => {
  const bvh = mesh.geometry.boundsTree;
  const orig = bvh.shapecast.bind(bvh);
  const counter = { n: 0 };
  bvh.shapecast = (...a) => { counter.n++; return orig(...a); };
  return counter;
};
// A wall spanning the whole walkable floor in z, so it fully seals the corridor.
const sealingWall = (x, name) => meshFromQuads([wallQuad(x, -35, 35, -1, 3)], name);
const boxAround = (x) => new THREE.Box3(new THREE.Vector3(x - 1, -5, -40), new THREE.Vector3(x + 1, 6, 40));

test('rebuildArea with a partial box keeps other pieces in the same tile and drops only the removed one', async () => {
  const nav = await floorNav('twowalls');
  const a = { x: -8, y: 0.2, z: 0 }, b = { x: 0, y: 0.2, z: 0 }, c = { x: 8, y: 0.2, z: 0 };
  assert.ok(nav.findPath(a, c), 'open before any wall');
  const wallA = sealingWall(-3, 'wallA');
  const wallB = sealingWall(3, 'wallB');

  await nav.rebuildArea(boxAround(-3), [wallA]);
  assert.equal(nav.findPath(a, b), null, 'A seals a|b');
  assert.ok(nav.findPath(b, c), 'b|c still open');

  // Rebuild around B passing only B: A is not in extraMeshes but lies outside this box, so the
  // tile must carry it forward.
  await nav.rebuildArea(boxAround(3), [wallB]);
  assert.equal(nav.findPath(b, c), null, 'B seals b|c');
  assert.equal(nav.findPath(a, b), null, 'A still seals a|b after B was added (kept in the tile)');

  // Remove B (box around B, no extras): B disappears, A stays.
  await nav.rebuildArea(boxAround(3), []);
  assert.ok(nav.findPath(b, c), 'B gone -> b|c open');
  assert.equal(nav.findPath(a, b), null, 'A remains after B was removed');

  await nav.rebuildArea(boxAround(-3), []);
  assert.ok(nav.findPath(a, c), 'all walls gone -> open again');
});

test('rebuildArea does not accumulate duplicates of a mesh passed again outside its box', async () => {
  const nav = await floorNav('dupes');
  const wallA = sealingWall(-3, 'wallA');
  // Passed along every time but its own bbox (x=3) never touches the rebuild box (around x=-3),
  // like a window's glass pane whose frame is what overlaps the box.
  const outside = sealingWall(3, 'outside');
  const counter = countShapecasts(outside);
  const perRebuild = [];
  for (let i = 0; i < 4; i++) {
    const before = counter.n;
    await nav.rebuildArea(boxAround(-3), [wallA, outside]);
    perRebuild.push(counter.n - before);
  }
  assert.ok(perRebuild[0] > 0, 'the outside mesh feeds the bake');
  assert.deepEqual(perRebuild, perRebuild.map(() => perRebuild[0]), `shapecasts per rebuild must stay constant, got ${perRebuild}`);
});

test('randomPointNear honours the radius, even on one big polygon', async () => {
  const nav = await floorNav('bigpoly');
  const origin = { x: 0, y: 0.2, z: 0 };
  for (let i = 0; i < 60; i++) {
    const r = nav.randomPointNear(origin, 5);
    assert.ok(r, 'a point should be found');
    assert.ok(Math.hypot(r.x - origin.x, r.z - origin.z) <= 5, `point ${JSON.stringify(r)} is outside radius 5`);
  }
});

test('findPath returns on-mesh endpoints even when the caller passes bad heights', async () => {
  const nav = await floorNav('snapends');
  const p = nav.findPath({ x: -8, y: 15, z: 0 }, { x: 8, y: 15.04, z: 0 });
  assert.ok(p && p.length >= 2);
  for (const pt of [p[0], p.at(-1)]) assert.ok(Math.abs(pt.y) < 1, `endpoint not on the floor: ${JSON.stringify(pt)}`);
  assert.ok(Math.hypot(p[0].x + 8, p[0].z) < 1 && Math.hypot(p.at(-1).x - 8, p.at(-1).z) < 1);
});

test('a stale cache (settings hash, source mtime, version) is rebaked; a fresh one is not', async () => {
  const cacheDir = await tmpCacheDir();
  await floorNav('stale', { cacheDir });
  const jsonFile = path.join(cacheDir, 'stale.json');
  const original = await fs.readFile(jsonFile, 'utf8');
  const zoneMesh = meshFromQuads([rectQuad(-30, 30, 0, 0, -30, 30)], 'stale-col');
  const reload = async () => {
    let calls = 0;
    const nav = await floorNav('stale', { cacheDir, loadCollider: async () => { calls++; return zoneMesh; } });
    return { calls, unit: nav.stats.bakedUnits.find((u) => u.id === 'stale') };
  };

  await fs.writeFile(jsonFile, original);
  let r = await reload();
  assert.equal(r.calls, 0, 'untouched cache is a hit');
  assert.equal(r.unit.fromCache, true);

  for (const [what, mutate] of [
    ['settingsHash', (i) => { i.settingsHash = 'deadbeef'; }],
    ['sourceMtimes', (i) => { for (const k of Object.keys(i.sourceMtimes)) i.sourceMtimes[k] += 1000; i.sourceMtimes.extra = 1; }],
    ['version', (i) => { i.version -= 1; }],
  ]) {
    const idx = JSON.parse(original);
    mutate(idx);
    await fs.writeFile(jsonFile, JSON.stringify(idx));
    r = await reload();
    assert.ok(r.calls > 0, `${what} change must call loadCollider (rebake)`);
    assert.equal(r.unit.fromCache, false, `${what} change must not report a cache hit`);
  }
});

test('a truncated or mismatched cache .bin rebakes instead of failing ready()', async () => {
  const cacheDir = await tmpCacheDir();
  const nav0 = await floorNav('torn', { cacheDir });
  const want = nav0.findPath({ x: -8, y: 0.2, z: 0 }, { x: 8, y: 0.2, z: 0 });
  const binFile = path.join(cacheDir, 'torn.bin');
  const bin = await fs.readFile(binFile);
  await fs.writeFile(binFile, bin.subarray(0, bin.length - 10));
  const nav = await floorNav('torn', { cacheDir });
  assert.equal(nav.stats.bakedUnits.find((u) => u.id === 'torn').fromCache, false);
  assert.ok(nav.findPath({ x: -8, y: 0.2, z: 0 }, { x: 8, y: 0.2, z: 0 }), 'path works after the rebake');
  assert.equal(want.length > 0, true);

  // Same length but garbage tile data: addTile throws, nav falls back to a bake.
  const garbage = Buffer.alloc(bin.length, 7);
  await fs.writeFile(binFile, garbage);
  const nav2 = await floorNav('torn', { cacheDir });
  assert.ok(nav2.findPath({ x: -8, y: 0.2, z: 0 }, { x: 8, y: 0.2, z: 0 }), 'path works after garbage-bin recovery');
});

test('meshes from a custom loader are never disposed by nav eviction', async () => {
  // 4 far-apart zones -> 4 loads against a residency limit of 2, so eviction must run.
  const zones = [0, 1, 2, 3].map((i) => ({ id: `z${i}`, rect: [i * 400 - 10, -10, i * 400 + 10, 10], top: 4, bottom: -2 }));
  const loaded = new Map();
  const nav = createNavigation({
    manifest: { zones, road: { x0: -5, x1: 5, width: 4, seaLevel: -1 } },
    cacheDir: await tmpCacheDir(),
    loadCollider: async (z) => {
      const i = Number(z.id.slice(1));
      const m = meshFromQuads([rectQuad(i * 400 - 15, i * 400 + 15, 0, 0, -15, 15)], z.id);
      loaded.set(z.id, m);
      return m;
    },
    terrain: INERT_TERRAIN,
  });
  await nav.ready();
  assert.equal(loaded.size, 4);
  for (const [id, m] of loaded) assert.ok(m.geometry.boundsTree, `${id} lost its BVH: nav disposed a mesh it does not own`);
});
