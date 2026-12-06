#!/usr/bin/env node
// Bakes the tiled navmesh to disk, one zone (or the road) at a time: load its collider, bake
// its tiles, dispose. Writes cache/navmesh/<id>.bin + <id>.json (see server/nav/cache.js).
//
// Usage: node tools/navigation/bake-nav.mjs <unitId|all> [--force] | node tools/navigation/bake-nav.mjs --list
// Unit ids are the zones, 'road' and every manifest.areas entry (see region.js unitBoxes).
import fs from 'node:fs/promises';
import path from 'node:path';
import { init as initRecast } from 'recast-navigation';
import { ROOT, CACHE_DIR, ZONES_DIR } from '../../server/config.js';
import { loadZoneCollider, buildTerrainCollider } from '../../server/world/loadCollider.js';
import { buildFeatureColliders } from '../../server/world/features.js';
import { makeHeight } from '../../src/terrain.js';
import { unitBoxes, tileGrid, tileRangeForBox, ownerForTile, contributingZoneIds } from '../../server/nav/region.js';
import { bakeUnitTiles, GEOMETRY_PAD } from '../../server/nav/bake.js';
import { readCache, writeCache, buildIndex, settingsHashFor, isFresh } from '../../server/nav/cache.js';

const cacheDir = path.join(CACHE_DIR, 'navmesh');

async function sourceMtimes(zoneIds) {
  const entries = await Promise.all(
    zoneIds.map(async (zid) => {
      try {
        return [zid, (await fs.stat(path.join(ZONES_DIR, `${zid}.col.glb`))).mtimeMs];
      } catch {
        return [zid, 0];
      }
    }),
  );
  return Object.fromEntries(entries);
}

async function terrainJsMtime() {
  try {
    return (await fs.stat(path.join(ROOT, 'src', 'terrain.js'))).mtimeMs;
  } catch {
    return 0;
  }
}

function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// tx/ty indices owned by this unit (region.js ownerForTile) -- see server/nav/navigation.js's
// ownedTilesFor for why: a tile shared with a neighbour (zone+road, zone+zone) must be baked
// and persisted by exactly one of them, or whichever writes last wins and the other's half of
// that tile silently disappears.
function ownedTilesFor(units, grid, id, unitBox) {
  const range = tileRangeForBox(grid, unitBox);
  const list = [];
  for (let ty = range.ty0; ty <= range.ty1; ty++) {
    for (let tx = range.tx0; tx <= range.tx1; tx++) {
      if (ownerForTile(units, grid, tx, ty) === id) list.push({ tx, ty });
    }
  }
  return list;
}

async function bakeOne(id, manifest, grid, units, terrainMesh, staticMeshes, settingsHash, force) {
  const unit = { id, ...units.get(id) };
  // Every zone that might share an owned tile with this unit, not just its own zone -- see
  // region.js contributingZoneIds. Tracked (file mtimes) and loaded (meshes) the same way.
  const ownedTiles = ownedTilesFor(units, grid, id, unit.box);
  const zoneIds = contributingZoneIds(units, id, grid, ownedTiles, GEOMETRY_PAD);
  const mtimes = await sourceMtimes(zoneIds);

  if (!force) {
    const cached = await readCache(cacheDir, id);
    if (isFresh(cached, settingsHash, mtimes)) {
      console.log(`[bake-nav] ${id}: up to date (${cached.index.tiles.length} tiles, cached) — skipping`);
      return { id, skipped: true, tiles: cached.index.tiles.length };
    }
  }

  const t0 = Date.now();
  const before = process.memoryUsage();
  // At most this unit's own zone plus however many neighbours its (margin-expanded) box
  // touches -- loaded here, disposed right after this unit's bake, so residency stays bounded
  // to one unit's worth of zone colliders at a time, same as before this fix (just "the unit's
  // own zone" is now "the unit's own zone plus its immediate neighbours").
  const zoneMeshes = new Map();
  for (const zid of zoneIds) {
    const zone = manifest.zones.find((z) => z.id === zid);
    zoneMeshes.set(zid, await loadZoneCollider(zone));
  }
  // Static walls (red wall, banks, edges, black wall sections) feed every tile, same as the server.
  const geometryMeshes = [terrainMesh, ...zoneMeshes.values(), ...staticMeshes];

  const { tiles, triCount, vertCount } = bakeUnitTiles({ box: unit.box, grid, geometryMeshes, tiles: ownedTiles });
  const after = process.memoryUsage();

  const index = buildIndex({ tiles, settingsHash, sourceMtimes: mtimes, box: unit.box });
  await writeCache(cacheDir, id, index, tiles.map((t) => t.data));
  const byteLength = tiles.reduce((n, t) => n + t.data.length, 0);
  const ms = Date.now() - t0;

  console.log(
    `[bake-nav] ${id}: ${tiles.length} tiles, ${triCount} tris / ${vertCount} verts, ` +
      `${mb(byteLength)} cache, ${ms}ms, rss ${mb(before.rss)} -> ${mb(after.rss)}`,
  );

  // dispose: this unit's zone colliders (own + any borrowed neighbours) are only needed for
  // this bake. Terrain stays resident (shared, cheap) across multiple units in one 'all' run.
  for (const mesh of zoneMeshes.values()) {
    mesh.geometry.boundsTree = null;
    mesh.geometry.dispose();
  }

  return { id, skipped: false, tiles: tiles.length, triCount, ms, byteLength, rss: after.rss };
}

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const target = args.find((a) => !a.startsWith('--'));

  const manifest = JSON.parse(await fs.readFile(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
  if (args.includes('--list')) {
    // Pure: no recast, no meshes, nothing written.
    for (const id of unitBoxes(manifest).keys()) console.log(id);
    return;
  }
  if (!target) {
    console.error('usage: node tools/navigation/bake-nav.mjs <unitId|all> [--force] | node tools/navigation/bake-nav.mjs --list');
    process.exit(1);
  }

  await initRecast();
  const grid = tileGrid(manifest);
  const units = unitBoxes(manifest);
  const settingsHash = settingsHashFor(grid, { manifest, terrainMtime: await terrainJsMtime() });

  const ids = target === 'all' ? [...units.keys()] : [target];
  for (const id of ids) {
    if (!units.has(id)) {
      console.error(`[bake-nav] unknown unit "${id}" — known: ${[...units.keys()].join(', ')}`);
      process.exit(1);
    }
  }

  const terrainMesh = buildTerrainCollider(manifest).mesh; // shared across every unit in this run
  // Same static wall set the server gives navigation.js (built once, shared across units).
  const height = makeHeight(manifest);
  const feat = buildFeatureColliders({ layout: manifest.layout, height });
  const staticMeshes = [...feat.statics.map((s) => s.mesh), ...feat.sections.map((s) => s.mesh)];
  const results = [];
  for (const id of ids) results.push(await bakeOne(id, manifest, grid, units, terrainMesh, staticMeshes, settingsHash, force));

  const totalTiles = results.reduce((n, r) => n + r.tiles, 0);
  console.log(`[bake-nav] done: ${results.length} unit(s), ${totalTiles} tiles total`);
}

main().catch((err) => {
  console.error('[bake-nav] failed:', err);
  process.exit(1);
});
