// On-disk cache for baked navmesh tiles: <id>.bin (tile data, concatenated) + <id>.json (index).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { RECAST_CONFIG } from './region.js';
import { GEOMETRY_PAD } from './bake.js';
import { renameWithRetry } from '../fsRetry.js';

// Bump when baking *logic* changes in a way the settings hash can't see (v3: tile-wide source
// triangle gathering + tile-keyed contributing zones; v2 caches had holes in border tiles).
// v4: static wall meshes feed every tile, and manifest.areas units exist (new unit ids).
export const INDEX_VERSION = 4;

export function cachePaths(cacheDir, id) {
  return { bin: path.join(cacheDir, `${id}.bin`), json: path.join(cacheDir, `${id}.json`) };
}

// Hashes everything that affects tile *contents*: voxel settings + the shared grid (which
// shifts whenever any zone/road bounds change in the manifest) + GEOMETRY_PAD + the manifest
// fields that feed the terrain height function and the per-zone/road boxes (so a terrain-shape
// or offset/rect/road change invalidates even when it happens not to move the grid's overall
// bounds) + src/terrain.js's own mtime (passed in by the caller, since hashing requires no
// recast/fs access here). Doesn't include per-unit box (checked separately via sourceMtimes).
export function settingsHashFor(grid, { manifest, terrainMtime = 0 } = {}) {
  const h = crypto.createHash('sha1');
  h.update(
    JSON.stringify({
      RECAST_CONFIG,
      GEOMETRY_PAD,
      orig: grid.orig,
      tcs: grid.tcs,
      bbMin: grid.bbMin,
      bbMax: grid.bbMax,
      terrainMtime,
      road: manifest?.road ?? null,
      zones: (manifest?.zones ?? []).map((z) => ({ id: z.id, rect: z.rect, offset: z.offset, top: z.top, bottom: z.bottom })),
      areas: manifest?.areas ?? null,
      layout: manifest?.layout ?? null,
    }),
  );
  return h.digest('hex').slice(0, 16);
}

export async function readCache(cacheDir, id) {
  const { bin, json } = cachePaths(cacheDir, id);
  try {
    const [indexRaw, buf] = await Promise.all([fs.readFile(json, 'utf8'), fs.readFile(bin)]);
    return { index: JSON.parse(indexRaw), buf };
  } catch {
    return null;
  }
}

// sourceMtimes: { zoneId: mtimeMs, ... } for every zone that contributed geometry to this
// unit's *owned* tiles (its own zone, if any, plus whichever neighbours its box overlaps --
// see region.js contributingZoneIds). Tracking all of them, not just the unit's own zone, means
// editing a neighbouring zone's .col.glb correctly invalidates a shared border tile's cache too.
export function buildIndex({ tiles, settingsHash, sourceMtimes, box }) {
  let offset = 0;
  const entries = [];
  for (const t of tiles) {
    entries.push({ tx: t.tx, ty: t.ty, offset, length: t.data.length });
    offset += t.data.length;
  }
  return { version: INDEX_VERSION, settingsHash, sourceMtimes, box, tiles: entries, byteLength: offset };
}

export async function writeCache(cacheDir, id, index, tileBuffers) {
  await fs.mkdir(cacheDir, { recursive: true });
  const { bin, json } = cachePaths(cacheDir, id);
  const buf = Buffer.concat(tileBuffers);
  // tmp + rename so a concurrent reader (or another writer, e.g. tools/navigation/bake-nav.mjs while the
  // server starts) never sees a half-written file. The json is renamed last: it is what
  // isFresh keys on, and navigation.js also checks the bin against index.byteLength.
  const tag = `.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(bin + tag, buf);
  await fs.writeFile(json + tag, JSON.stringify(index));
  await renameWithRetry(bin + tag, bin);
  await renameWithRetry(json + tag, json);
}

// sourceMtimes: current { zoneId: mtimeMs, ... } to compare against the cached index's own.
// A v1 cache (single sourceMtime number, pre-dating multi-zone tracking) never matches the
// shape check below, so it's correctly treated as stale and rebaked rather than misread.
export function isFresh(cached, settingsHash, sourceMtimes) {
  if (!cached || cached.index.version !== INDEX_VERSION || cached.index.settingsHash !== settingsHash) return false;
  const cachedMtimes = cached.index.sourceMtimes;
  if (!cachedMtimes || typeof cachedMtimes !== 'object') return false;
  const keys = Object.keys(sourceMtimes);
  if (Object.keys(cachedMtimes).length !== keys.length) return false;
  return keys.every((k) => cachedMtimes[k] === sourceMtimes[k]);
}
