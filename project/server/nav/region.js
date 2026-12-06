// Pure, manifest-derived navmesh geometry: no file I/O, no recast calls beyond the one
// (cheap, deterministic) config-building helper. Shared by bake-nav.mjs and navigation.js so
// both agree on the exact same tile grid (same orig/tileSize) without talking to each other.
import { buildTiledNavMeshRcConfig } from 'recast-navigation/generators';

// Agent + voxel settings (contract: radius 0.35, height 1.75, max climb 0.45, max slope 50deg).
// cs 0.2 (was 0.3): at 0.3 the agent's 2-voxel radius erosion closed 1.1 m doors and the ledge
// filter halved 45deg stairs. Tile size keeps the same 38.4 m footprint: 192 * 0.2 = 38.4m tiles.
export const CELL_SIZE = 0.2;     // cs, metres/voxel on the xz-plane
export const CELL_HEIGHT = 0.2;   // ch, metres/voxel on y
export const TILE_SIZE_VX = 192;  // tileSize in voxels -> 192 * 0.2 = 38.4m tiles (within the 32-48m target)
export const AGENT_RADIUS = 0.35;
export const AGENT_HEIGHT = 1.75;
export const AGENT_MAX_CLIMB = 0.45;
export const AGENT_MAX_SLOPE_DEG = 50;

// Margins added around navigable regions so tiles near a boundary still get connected geometry.
// NOTE: the manifest's own terrain blend already keeps ~16m of walkable ground between every
// zone rect and the road (zones end at |z|=30, the road's blend reaches |z|=width/2+6=14 — see
// makeHeight()'s `near` falloff in src/terrain.js). The brief's "+10m / +6m" reading left that
// 16m strip entirely untiled, isolating every zone from the road and from each other (verified:
// with 10/6, only fortnite-og — whose own rect already spans z=0 — touched the road; meridian,
// frontline, elderbloom, octree, neon, meshcity and fortnite-city were each untraversable
// islands). Bumped to 20/10 so every zone box overlaps the road box by a few metres instead of
// falling 6m short of it. Flagged as a question in the task report either way.
export const ZONE_MARGIN = 20;    // metres around each zone rect
export const ROAD_MARGIN = 10;    // metres added to the road's half-width

const vx = (worldUnits, cellSize) => Math.max(1, Math.ceil(worldUnits / cellSize));

// RecastConfig fields documented [Units: vx] must be pre-converted from world units here;
// recast-navigation-js passes them straight through to native Recast, which expects voxels.
export const RECAST_CONFIG = {
  cs: CELL_SIZE,
  ch: CELL_HEIGHT,
  tileSize: TILE_SIZE_VX,
  walkableSlopeAngle: AGENT_MAX_SLOPE_DEG,
  walkableHeight: vx(AGENT_HEIGHT, CELL_HEIGHT),
  walkableClimb: vx(AGENT_MAX_CLIMB, CELL_HEIGHT),
  walkableRadius: vx(AGENT_RADIUS, CELL_SIZE),
};

// The tallest ledge the baked navmesh treats as walkable, in metres. Rounding to whole voxels makes
// it higher than AGENT_MAX_CLIMB (0.6 m, not 0.45 m), so the agents' bodies must be able to step at
// least this high or they get stuck on ledges the route planner sends them over (world.js uses it).
export const NAV_CLIMB_M = RECAST_CONFIG.walkableClimb * CELL_HEIGHT;

// One "unit" per zone + one for the road strip. id -> { kind, box:[x0,y0,z0,x1,y1,z1] } (world space).
export function unitBoxes(manifest) {
  const units = new Map();
  let yMin = Infinity, yMax = -Infinity;
  for (const z of manifest.zones) { yMin = Math.min(yMin, z.bottom); yMax = Math.max(yMax, z.top); }
  for (const z of manifest.zones) {
    const [x0, z0, x1, z1] = z.rect;
    units.set(z.id, {
      kind: 'zone',
      box: [x0 - ZONE_MARGIN, z.bottom - 5, z0 - ZONE_MARGIN, x1 + ZONE_MARGIN, z.top + 5, z1 + ZONE_MARGIN],
    });
  }
  const { road } = manifest;
  const halfZ = road.width / 2 + ROAD_MARGIN;
  const rampTop = road.ramp ? road.ramp.y : 0;
  const seaLevel = road.seaLevel ?? 0;
  units.set('road', {
    kind: 'road',
    box: [road.x0, Math.min(yMin, seaLevel) - 5, -halfZ, road.x1, Math.max(yMax, rampTop) + 5, halfZ],
  });
  // Open-country areas (manifest.areas): plain land that is not inside any zone. Each bakes the
  // terrain, the static walls and whichever zones overlap its tiles; no margin, the rect is the box.
  for (const a of manifest.areas ?? []) {
    const [x0, z0, x1, z1] = a.rect;
    const [y0, y1] = a.y ?? [-20, 60];
    units.set(a.id, { kind: 'area', box: [x0, y0, z0, x1, y1, z1] });
  }
  return units;
}

export function navMeshBounds(manifest) {
  const units = unitBoxes(manifest);
  const bbMin = [Infinity, Infinity, Infinity];
  const bbMax = [-Infinity, -Infinity, -Infinity];
  for (const { box } of units.values()) {
    bbMin[0] = Math.min(bbMin[0], box[0]); bbMin[1] = Math.min(bbMin[1], box[1]); bbMin[2] = Math.min(bbMin[2], box[2]);
    bbMax[0] = Math.max(bbMax[0], box[3]); bbMax[1] = Math.max(bbMax[1], box[4]); bbMax[2] = Math.max(bbMax[2], box[5]);
  }
  return [bbMin, bbMax];
}

// The shared tiled-navmesh grid: origin, tile size (world units), and a native rcConfig
// (borderSize/width/height already baked in) ready to pass to generateTileNavMeshData per tile.
// Memoized per manifest identity + bounds so repeated calls in one process are cheap.
const gridCache = new WeakMap();
export function tileGrid(manifest) {
  const cached = gridCache.get(manifest);
  if (cached) return cached;
  const [bbMin, bbMax] = navMeshBounds(manifest);
  const built = buildTiledNavMeshRcConfig({ recastConfig: RECAST_CONFIG, navMeshBounds: [bbMin, bbMax] });
  const grid = { bbMin, bbMax, ...built };
  gridCache.set(manifest, grid);
  return grid;
}

// Tile x/y index range (inclusive) overlapping a world-space box [x0,y0,z0,x1,y1,z1].
export function tileRangeForBox(grid, box) {
  const [x0, , z0, x1, , z1] = box;
  return {
    tx0: Math.floor((x0 - grid.orig.x) / grid.tcs),
    tx1: Math.floor((x1 - grid.orig.x) / grid.tcs),
    ty0: Math.floor((z0 - grid.orig.z) / grid.tcs),
    ty1: Math.floor((z1 - grid.orig.z) / grid.tcs),
  };
}

// World-space bounds of tile (tx,ty). Y range always spans the whole grid (tiles don't stack).
export function tileBounds(grid, tx, ty) {
  return {
    bmin: [grid.orig.x + tx * grid.tcs, grid.bbMin[1], grid.orig.z + ty * grid.tcs],
    bmax: [grid.orig.x + (tx + 1) * grid.tcs, grid.bbMax[1], grid.orig.z + (ty + 1) * grid.tcs],
  };
}

export function boxesOverlap(a, b) {
  return a[0] <= b[3] && b[0] <= a[3] && a[1] <= b[4] && b[1] <= a[4] && a[2] <= b[5] && b[2] <= a[5];
}

// Which unit "owns" tile (tx,ty) when more than one unit's box covers it (a zone+road or
// zone+zone border tile): the first unit (Map iteration order -- zones in manifest order, then
// 'road' last) whose box overlaps the tile. Both loadOrBakeUnit (startup/lazy bake) and
// tools/navigation/bake-nav.mjs (offline bake) use this so a shared tile is baked and persisted exactly
// once, by exactly one unit, instead of each unit in turn overwriting the other's half (see
// navigation.js for why: addTile replaces whatever tile was there before).
export function ownerForTile(units, grid, tx, ty) {
  const { bmin, bmax } = tileBounds(grid, tx, ty);
  const tileBox = [bmin[0], bmin[1], bmin[2], bmax[0], bmax[1], bmax[2]];
  for (const [id, unit] of units) {
    if (boxesOverlap(unit.box, tileBox)) return id;
  }
  return null;
}

// Zone ids whose geometry can feed `tiles` (the tiles unit `id` owns): the unit's own zone (if
// it is one) plus every zone whose (margin-expanded) box overlaps any of those tiles' xz
// footprints, expanded by `pad` metres (recast's border + our geometry slack). Keyed on the
// *tiles* rather than the unit's box because an owned border tile can stick out up to a whole
// tile (~38m) past the unit box into a neighbour zone's territory; keying on the box dropped
// that neighbour's geometry from the tile. Also decides which .col.glb mtimes the unit's cache
// must track (a neighbour's edit invalidates a shared border tile too).
export function contributingZoneIds(units, id, grid, tiles, pad = 0) {
  const unit = units.get(id);
  const ids = new Set();
  if (unit.kind === 'zone') ids.add(id);
  for (const { tx, ty } of tiles) {
    const { bmin, bmax } = tileBounds(grid, tx, ty);
    const tileBox = [bmin[0] - pad, bmin[1], bmin[2] - pad, bmax[0] + pad, bmax[1], bmax[2] + pad];
    for (const [otherId, other] of units) {
      if (other.kind === 'zone' && boxesOverlap(tileBox, [other.box[0], tileBox[1], other.box[2], other.box[3], tileBox[4], other.box[5]])) ids.add(otherId);
    }
  }
  return [...ids];
}
