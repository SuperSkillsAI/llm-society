// createNavigation: one tiled navmesh covering every zone rect (+margin) and the road strip.
// Baked per zone + road, cached to disk, lazily (re)baked on load when missing/stale, and
// live-rebuildable for built structures. See region.js for the shared tile grid / voxel
// settings and bake.js for the actual recast tile generation.
//
// loadCollider(zone) must return a mesh nav OWNS: nav keeps at most ZONE_MESH_CACHE_LIMIT of
// them resident and, for the default loader, frees an evicted one (boundsTree = null +
// dispose). If you pass a custom loader that hands back meshes owned by someone else (e.g.
// world.js's resident zone colliders, to save RAM), nav only drops its reference and never
// disposes them -- see the ownsColliders option.
import fs from 'node:fs/promises';
import path from 'node:path';
import * as THREE from 'three';
import { init as initRecast, NavMesh, NavMeshQuery, NavMeshParams, UnsignedCharArray, Detour, statusFailed } from 'recast-navigation';
import { loadZoneCollider as defaultLoadCollider, buildTerrainCollider } from '../world/loadCollider.js';
import { CACHE_DIR, ZONES_DIR, ROOT } from '../config.js';
import { unitBoxes, tileGrid, tileRangeForBox, tileBounds, ownerForTile, contributingZoneIds } from './region.js';
import { bakeUnitTiles, GEOMETRY_PAD } from './bake.js';
import { readCache, writeCache, buildIndex, settingsHashFor, isFresh } from './cache.js';

// Default query search box around a point: generous enough that a feet-position a little off
// the mesh (standing on a ramp, just above/below the sampled surface) still finds its poly.
const QUERY_HALF_EXTENTS = { x: 2, y: 4, z: 2 };
// Callers often only know the terrain height at a point, which is meaningless under a zone
// (zone floors/stairs/roofs sit tens of metres off it), so a miss with the tight box above is
// retried with these progressively taller ones before giving up. Tight first: a tall box can
// snap to the wrong storey, so it is only a fallback.
const QUERY_FALLBACK_EXTENTS = [{ x: 4, y: 25, z: 4 }, { x: 8, y: 120, z: 8 }];

// computePath "succeeds" even when it only reached the closest reachable point short of the
// real target (recast pathing to the last polygon on the connected component, not the one
// nearest `to`). A straight-path endpoint further than this from the requested target means
// the target was never actually reachable, and findPath must return null per the contract
// instead of handing back a route that silently stops short.
const UNREACHABLE_XZ_TOLERANCE = 1; // metres
const UNREACHABLE_Y_TOLERANCE = 2; // metres

// A* node pool for the query. recast's default (2048) runs out on the big tiled mesh for routes
// of a few hundred metres, and Detour then returns a partial path that looks like "unreachable"
// even though the target is connected (seen at the track interior, x 300 z 0, from spawn).
const QUERY_MAX_NODES = 16384;

// How many zone colliders (~40MB each measured on meridian) stay resident at once across both
// the startup bake loop and live rebuildArea calls. Bounded regardless of zone count or how
// many rebuildArea calls land back to back -- see getZoneMesh below.
const ZONE_MESH_CACHE_LIMIT = 2;

// Attempts at a random point inside the requested radius (see randomPointNear).
const RANDOM_POINT_TRIES = 8;

let recastInit = null;
const ensureRecastInit = () => (recastInit ??= initRecast());

// World-space bounding box of an extra mesh (built pieces etc. are already world-space per the
// contract -- see geometry.js's own note -- so no matrix transform needed, just the geometry's
// own bounds, computed once and cached on the geometry like THREE does for other derived data).
function meshWorldBox(mesh) {
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
  return mesh.geometry.boundingBox;
}

export function createNavigation({
  manifest,
  cacheDir = path.join(CACHE_DIR, 'navmesh'),
  loadCollider = defaultLoadCollider,
  terrain,
  // Whether nav may dispose the meshes loadCollider returns when it evicts them. True only for
  // the default loader (fresh mesh per call); a custom loader's meshes may be shared, so they
  // are left alone unless the caller says nav owns them.
  ownsColliders = loadCollider === defaultLoadCollider,
  // Live set of static wall meshes (red wall, banks, edges, track sections) owned by the caller.
  // Every tile includes them. The caller may delete a section from this Set and rebuildArea it.
  staticMeshes = new Set(),
} = {}) {
  // tileGrid() touches the wasm module (native rcConfig), so it can't run until after init().
  let grid = null;
  const units = unitBoxes(manifest);
  const zoneById = new Map(manifest.zones.map((z) => [z.id, z]));
  // NavMesh (like tileGrid) touches the wasm module on construction, so it waits for init() too.
  let navMesh = null;
  let query = null;

  let terrainMesh = terrain?.mesh ?? null;
  // zoneId -> Promise<Mesh>, insertion order = LRU order (oldest first). Caching the *promise*
  // (not the resolved mesh) means two concurrent callers wanting the same zone share one
  // loadCollider() call instead of each kicking off their own ~40MB load. Capped at
  // ZONE_MESH_CACHE_LIMIT and evicted+disposed on insert so residency never grows unbounded --
  // across the startup bake loop (many units, each touching a few neighbours) or repeated live
  // rebuildArea calls.
  const zoneMeshCache = new Map();
  // tileKey "tx,ty" -> extra meshes (e.g. built pieces) currently baked into that live tile, so
  // a later rebuildArea for a *different*, smaller box3 in the same tile doesn't drop extras
  // that box3 doesn't cover (see rebuildArea).
  const tileExtraMeshes = new Map();
  // Serializes rebuildArea calls: without this, two overlapping calls' tile writes interleave
  // (await between tiles), so an older call with stale extraMeshes can clobber a newer one's
  // result (e.g. a just-removed wall reappearing).
  let rebuildChain = Promise.resolve();

  const stats = { bakedUnits: [], tileCount: 0 };

  async function getTerrainMesh() {
    if (!terrainMesh) terrainMesh = buildTerrainCollider(manifest).mesh;
    return terrainMesh;
  }

  // keep: zone ids the current bake still needs -- never evicted, even past the limit (a tile
  // bordering 3 zones needs all 3 at once; evicting one mid-bake would silently drop its BVH).
  function evictZoneMeshesIfNeeded(keep = new Set()) {
    while (zoneMeshCache.size > ZONE_MESH_CACHE_LIMIT) {
      const oldestId = [...zoneMeshCache.keys()].find((id) => !keep.has(id));
      if (oldestId === undefined) break;
      const oldestPromise = zoneMeshCache.get(oldestId);
      zoneMeshCache.delete(oldestId);
      if (!ownsColliders) continue;
      oldestPromise.then((mesh) => {
        if (mesh?.geometry) {
          mesh.geometry.boundsTree = null;
          mesh.geometry.dispose();
        }
      }).catch(() => {}); // load itself failing is reported to whoever awaited it originally
    }
  }

  function getZoneMesh(zoneId, keep) {
    if (zoneMeshCache.has(zoneId)) {
      // Refresh recency: delete + re-set moves it to the end (Map preserves insertion order).
      const p = zoneMeshCache.get(zoneId);
      zoneMeshCache.delete(zoneId);
      zoneMeshCache.set(zoneId, p);
      evictZoneMeshesIfNeeded(keep);
      return p;
    }
    const promise = loadCollider(zoneById.get(zoneId));
    zoneMeshCache.set(zoneId, promise);
    evictZoneMeshesIfNeeded(keep);
    return promise;
  }

  // Terrain plus the given zones' colliders (region.js contributingZoneIds picks the zones).
  async function geometryFor(zoneIds) {
    const terrainM = await getTerrainMesh();
    const keep = new Set(zoneIds);
    const zoneMeshes = [];
    for (const zid of zoneIds) zoneMeshes.push(await getZoneMesh(zid, keep));
    return [terrainM, ...zoneMeshes, ...staticMeshes];
  }

  async function sourceMtimesFor(ids) {
    const entries = await Promise.all(
      ids.map(async (zid) => {
        try {
          return [zid, (await fs.stat(path.join(ZONES_DIR, `${zid}.col.glb`))).mtimeMs];
        } catch {
          return [zid, 0];
        }
      }),
    );
    return Object.fromEntries(entries);
  }

  function addTileBuffer(tx, ty, buf) {
    const existingRef = navMesh.getTileRefAt(tx, ty, 0);
    if (existingRef) navMesh.removeTile(existingRef);
    const arr = new UnsignedCharArray();
    arr.resize(buf.length);
    arr.copy(buf);
    const res = navMesh.addTile(arr, Detour.DT_TILE_FREE_DATA, 0);
    if (statusFailed(res.status)) {
      arr.destroy(); // DT_TILE_FREE_DATA only hands ownership to the navmesh on success
      throw new Error(`[nav] addTile failed for tile ${tx},${ty} (status ${res.status})`);
    }
  }

  function removeTileIfAny(tx, ty) {
    const ref = navMesh.getTileRefAt(tx, ty, 0);
    if (ref) navMesh.removeTile(ref);
  }

  // tx/ty range of tile indices owned by this unit (per region.js ownerForTile) -- the tiles
  // this unit is responsible for baking, persisting and adding, even though the geometry that
  // feeds them (gathered by geometryFor) can include neighbouring zones.
  function ownedTilesFor(id, unitBox) {
    const range = tileRangeForBox(grid, unitBox);
    const list = [];
    for (let ty = range.ty0; ty <= range.ty1; ty++) {
      for (let tx = range.tx0; tx <= range.tx1; tx++) {
        if (ownerForTile(units, grid, tx, ty) === id) list.push({ tx, ty });
      }
    }
    return list;
  }

  // The .bin must be exactly the size the index recorded and every tile slice must fit in it.
  function cacheIsIntact({ index, buf }) {
    if (!Array.isArray(index.tiles) || buf.length !== index.byteLength) return false;
    return index.tiles.every((t) => Number.isInteger(t.offset) && Number.isInteger(t.length) && t.length > 0 && t.offset >= 0 && t.offset + t.length <= buf.length);
  }

  async function loadOrBakeUnit(id, settingsHash) {
    const unit = { id, ...units.get(id) };
    // Tiles this unit owns decide which zones feed it (and whose .col.glb mtimes invalidate it).
    const tiles = ownedTilesFor(id, unit.box);
    const zoneIds = contributingZoneIds(units, id, grid, tiles, GEOMETRY_PAD);
    const mtimes = await sourceMtimesFor(zoneIds);
    const cached = await readCache(cacheDir, id);
    if (isFresh(cached, settingsHash, mtimes) && cacheIsIntact(cached)) {
      // A bin/json pair torn by a concurrent writer (or a truncated file) must degrade to a
      // rebake, not reject ready() and stop the server from starting.
      const added = [];
      try {
        for (const t of cached.index.tiles) {
          addTileBuffer(t.tx, t.ty, cached.buf.subarray(t.offset, t.offset + t.length));
          added.push(t);
        }
        stats.bakedUnits.push({ id, tiles: cached.index.tiles.length, fromCache: true, ms: 0 });
        stats.tileCount += cached.index.tiles.length;
        return;
      } catch (err) {
        console.warn(`[nav] cache for ${id} is unusable (${err.message}); rebaking`);
        for (const t of added) removeTileIfAny(t.tx, t.ty);
      }
    }
    const t0 = Date.now();
    const geometryMeshes = await geometryFor(zoneIds);
    // Only this unit's own tiles (region.js ownerForTile) -- a border tile shared with a
    // neighbour is baked once, by whichever unit owns it, with every zone overlapping it.
    const { tiles: baked, triCount } = bakeUnitTiles({ box: unit.box, grid, geometryMeshes, tiles });
    for (const t of baked) addTileBuffer(t.tx, t.ty, t.data);
    const index = buildIndex({ tiles: baked, settingsHash, sourceMtimes: mtimes, box: unit.box });
    await writeCache(cacheDir, id, index, baked.map((t) => t.data));
    const ms = Date.now() - t0;
    stats.bakedUnits.push({ id, tiles: baked.length, triCount, fromCache: false, ms });
    stats.tileCount += baked.length;
    console.log(`[nav] baked ${id}: ${baked.length} tiles, ${triCount} tris, ${ms}ms`);
  }

  const ready = (async () => {
    await ensureRecastInit();
    grid = tileGrid(manifest);
    navMesh = new NavMesh();
    const navMeshParams = NavMeshParams.create({
      orig: grid.orig,
      tileWidth: grid.tcs,
      tileHeight: grid.tcs,
      maxTiles: grid.maxTiles,
      maxPolys: grid.maxPolysPerTile,
    });
    if (!navMesh.initTiled(navMeshParams)) throw new Error('[nav] initTiled failed');
    let terrainMtime = 0;
    try {
      terrainMtime = (await fs.stat(path.join(ROOT, 'src', 'terrain.js'))).mtimeMs;
    } catch {
      // ROOT/src/terrain.js not present (e.g. a test manifest) -- settingsHash still varies
      // with the manifest's own road/zone fields, which is the part that actually matters there.
    }
    const settingsHash = settingsHashFor(grid, { manifest, terrainMtime });
    for (const id of units.keys()) await loadOrBakeUnit(id, settingsHash);
    query = new NavMeshQuery(navMesh, { maxNodes: QUERY_MAX_NODES });
  })();

  return {
    ready: () => ready,
    stats,
    staticMeshes,

    findPath(from, to) {
      if (!query) return null;
      let result = null;
      let extents = QUERY_HALF_EXTENTS;
      for (const halfExtents of [QUERY_HALF_EXTENTS, ...QUERY_FALLBACK_EXTENTS]) {
        result = query.computePath(from, to, { halfExtents, maxStraightPathPoints: 512, maxPathPolys: 4096 });
        extents = halfExtents;
        if (result.success && result.path.length) break;
      }
      if (!result.success || !result.path.length) return null;
      // computePath hands back the raw `from` as the first point, and the raw `to` as the last
      // one when it reached the end's own polygon -- not points on the mesh, so a bad caller
      // height (see QUERY_FALLBACK_EXTENTS) would come straight back out. Snap both ends.
      const snap = (p) => {
        const r = query.findClosestPoint(p, { halfExtents: extents });
        return r.success ? { x: r.point.x, y: r.point.y, z: r.point.z } : null;
      };
      const start = snap(from);
      const end = snap(to);
      if (!start || !end) return null;
      const pts = result.path.map((p) => ({ x: p.x, y: p.y, z: p.z }));
      // computePath also reports success when the poly path never reached the end's polygon: it
      // walks to the closest point on whatever polygon it *did* reach and the straight path
      // ends there. Treat that as unreachable (null). A last point equal to the raw `to` means
      // the end polygon was reached (use its snapped point); anything else is a stop-short
      // point on the mesh, compared against the snapped end.
      const last = pts[pts.length - 1];
      const F = Math.fround;
      const reachedRaw = F(to.x) === F(last.x) && F(to.y) === F(last.y) && F(to.z) === F(last.z);
      if (!reachedRaw) {
        const dxz = Math.hypot(last.x - end.x, last.z - end.z);
        const dy = Math.abs(last.y - end.y);
        if (dxz > UNREACHABLE_XZ_TOLERANCE || dy > UNREACHABLE_Y_TOLERANCE) return null;
      }
      pts[0] = start;
      pts[pts.length - 1] = end;
      return pts;
    },

    closestPoint(p) {
      if (!query) return null;
      for (const halfExtents of [QUERY_HALF_EXTENTS, ...QUERY_FALLBACK_EXTENTS]) {
        const r = query.findClosestPoint(p, { halfExtents });
        if (r.success) return { x: r.point.x, y: r.point.y, z: r.point.z };
      }
      return null;
    },

    // Detour's findRandomPointAroundCircle picks any polygon the circle touches and then a
    // random point anywhere in it, so on a big open polygon the point can land far outside the
    // circle. Retry until one lands within `radius`; failing that, sample random offsets inside
    // the circle and snap them to the mesh. null if nothing qualifies.
    randomPointNear(p, radius) {
      if (!query) return null;
      let near = null;
      let extents = QUERY_HALF_EXTENTS;
      for (const halfExtents of [QUERY_HALF_EXTENTS, ...QUERY_FALLBACK_EXTENTS]) {
        near = query.findNearestPoly(p, { halfExtents });
        extents = halfExtents;
        if (near.success && near.nearestRef) break;
      }
      if (!near.success || !near.nearestRef) return null;
      const within = (q) => Math.hypot(q.x - p.x, q.z - p.z) <= radius;
      for (let i = 0; i < RANDOM_POINT_TRIES; i++) {
        const r = query.findRandomPointAroundCircle(p, radius, { startRef: near.nearestRef, halfExtents: extents });
        if (r.success && within(r.randomPoint)) return { x: r.randomPoint.x, y: r.randomPoint.y, z: r.randomPoint.z };
      }
      const refY = near.nearestPoint.y;
      for (let i = 0; i < RANDOM_POINT_TRIES; i++) {
        const a = Math.random() * Math.PI * 2;
        const d = Math.sqrt(Math.random()) * radius;
        const probe = { x: p.x + Math.cos(a) * d, y: refY, z: p.z + Math.sin(a) * d };
        const r = query.findClosestPoint(probe, { halfExtents: QUERY_HALF_EXTENTS });
        if (r.success && within(r.point)) return { x: r.point.x, y: r.point.y, z: r.point.z };
      }
      return null;
    },

    // Re-generates just the tiles overlapping box3 from base geometry (terrain + whichever
    // zone colliders cover those tiles) plus extraMeshes (e.g. built structure pieces), and
    // swaps them into the live navmesh. Not persisted — callers re-apply extraMeshes on startup.
    //
    // extraMeshes is authoritative only *within box3*: the real caller (structures.js) passes
    // just the pieces overlapping a ~1m-expanded box3 around the one piece that changed, not
    // every built piece in the world. A tile can be up to ~38m across, so without remembering
    // what's already baked into it, this would drop every other built piece sharing that tile.
    // tileExtraMeshes carries the rest forward: previous extras that *don't* overlap box3 are
    // kept as-is; anything that did overlap box3 is dropped (box3 speaks for that whole region,
    // including "it used to have a mesh here and now doesn't" when extraMeshes omits it).
    //
    // Serialized (via rebuildChain) so overlapping calls can't interleave their per-tile writes
    // and have an older call's stale extraMeshes clobber a newer call's result.
    rebuildArea(box3, extraMeshes = []) {
      const run = async () => {
        await ready;
        const box = [box3.min.x, box3.min.y, box3.min.z, box3.max.x, box3.max.y, box3.max.z];
        const range = tileRangeForBox(grid, box);
        const terrainM = await getTerrainMesh();
        const extraSet = new Set(extraMeshes);
        for (let ty = range.ty0; ty <= range.ty1; ty++) {
          for (let tx = range.tx0; tx <= range.tx1; tx++) {
            const { bmin, bmax } = tileBounds(grid, tx, ty);
            const tileBox = [bmin[0], bmin[1], bmin[2], bmax[0], bmax[1], bmax[2]];
            const baseMeshes = [terrainM];
            baseMeshes.push(...staticMeshes);
            const zoneIds = contributingZoneIds(units, 'road', grid, [{ tx, ty }], GEOMETRY_PAD);
            const keep = new Set(zoneIds);
            for (const zoneId of zoneIds) baseMeshes.push(await getZoneMesh(zoneId, keep));
            const key = `${tx},${ty}`;
            const prevExtras = tileExtraMeshes.get(key) ?? [];
            // extraMeshes wins over a previous copy of the same mesh (else a mesh passed again
            // while its own bbox misses box3 -- e.g. a window's glass pane -- piles up on every
            // call and every later bake re-extracts it).
            const kept = prevExtras.filter((m) => !extraSet.has(m) && !meshWorldBox(m).intersectsBox(box3));
            const merged = [...new Set([...kept, ...extraMeshes])];
            tileExtraMeshes.set(key, merged);
            const { tiles } = bakeUnitTiles({
              box: tileBox,
              grid,
              geometryMeshes: [...baseMeshes, ...merged],
              tiles: [{ tx, ty }],
            });
            if (tiles.length) addTileBuffer(tx, ty, tiles[0].data);
            else removeTileIfAny(tx, ty);
          }
        }
      };
      // Chain unconditionally (even on failure) so one rejected rebuild doesn't wedge every
      // later one behind a permanently-rejected promise; each caller still sees its own error.
      const result = rebuildChain.then(run, run);
      rebuildChain = result.catch(() => {});
      return result;
    },
  };
}
