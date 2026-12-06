// Grid-snapped build pieces: placement math + box colliders + render geometry. DOM-free (no
// window/document access) so this module loads identically in the browser (structuresView.js)
// and in Node (server/structures/structures.js, server navmesh rebuilds). `three` itself is pure
// JS/WASM-free math + typed arrays, so it's safe here even though this file runs server-side too.
//
// GRID/LEVEL_SNAP are redefined here rather than imported from server/config.js: config.js pulls
// in node:os/node:path, which the browser bundle can't use. Keep these two numbers in sync with
// config.js's GRID/LEVEL_SNAP by hand (both are trivial constants, unlikely to drift).
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const GRID = 3; // metres per build cell
export const LEVEL_SNAP = 0.5; // y snaps to this
export const PIECE_TYPES = ['wall', 'floor', 'roof', 'window', 'door', 'stairs'];

const WALL_WIDTH = GRID; // 3 m wide
const WALL_HEIGHT = GRID; // 3 m tall
const WALL_THICK = 0.2; // 0.2 m thick

const SLAB_THICK = 0.2; // floor/roof slab thickness

const DOOR_W = 1.1;
const DOOR_H = 2.2;

const WIN_W = 1.4;
const WIN_H = 1.2;
const WIN_SILL = 1.0; // sill height off the wall's base (position.y)

// 15 steps (not the brief's "5-6"): with GRID=3 rise-over-run, 6 steps gives 0.5 m risers/treads,
// which is taller than the CharacterController's stepHeight (0.45 m) and the navmesh's max climb
// (0.45 m) -- a capsule or agent stalls on the first riser (confirmed against the real controller
// and real stairs collider). 15 steps gives 0.2 m risers/treads, comfortably under both limits,
// while keeping the same 45deg overall slope (rise == run == GRID) the controller/navmesh allow.
const STAIR_STEPS = 15;

const ROTATIONS = [0, 90, 180, 270];

// Snaps an arbitrary rotation (degrees, any sign/magnitude) to the nearest of 0/90/180/270.
function snapRotation(value) {
  const n = (((Number(value) || 0) % 360) + 360) % 360;
  let best = 0;
  let bestDiff = Infinity;
  for (const o of ROTATIONS) {
    const diff = Math.min(Math.abs(n - o), 360 - Math.abs(n - o));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = o;
    }
  }
  return best;
}

// snapPlacement(piece, position, rotation) -> { piece, position:{x,y,z}, rotation, key }.
// x/z snap to the centre of their GRID cell; y snaps to LEVEL_SNAP. For wall-like pieces
// (wall/window/door) the snapped position is then pushed out onto the cell edge the rotation
// selects, since those pieces sit ON an edge rather than filling the cell: rotation 0 = the
// cell's -z edge, 90 = +x, 180 = +z, 270 = -x (same convention used for which way the piece
// "faces"). floor/roof/stairs keep the cell-centre position; rotation only affects their shape
// (stairs climb direction) or is kept for render variety (floor/roof).
//
// `key` is a string that is identical for two placements that would occupy the same *physical*
// slot and different otherwise, so callers (structures.js) can use it as an occupancy-map key.
// It is keyed on the snapped position, not on (cell, rotation, piece type), because those don't
// uniquely identify a slot for edge pieces: a wall at rotation 0 in cell (0,0) sits on exactly the
// same edge as a wall at rotation 180 in cell (0,-1) (both push onto the shared edge at the same
// px/pz), and a wall/window/door on that edge all occupy that same edge too, regardless of which
// of the three it is. So:
//   - wall/window/door ("edge" pieces): key is the snapped edge position (px, pz, rounded to the
//     nearest 0.5 m grid line so float noise can't split one edge into two keys) plus the build
//     level plus which axis the edge runs along ('x' for rotation 0/180, 'z' for 90/270 — an edge
//     can't be shared between a wall running along x and one running along z). Piece type and
//     rotation are deliberately left out: that's what makes the rot-0/rot-180 case above collide,
//     and what makes a door/window on an already-walled edge collide too.
//   - floor/roof/stairs (slab-ish pieces that fill a whole cell): key is piece type + cell + level.
//     Piece type stays in the key here (a floor and a roof can occupy the same cell, since they're
//     conventionally placed at opposite faces of it — see pieceBoxes), but rotation is left out: a
//     floor at rotation 0 and a floor at rotation 90 in the same cell are the same physical slab.
export function snapPlacement(piece, position, rotation) {
  if (!PIECE_TYPES.includes(piece)) throw new Error(`snapPlacement: unknown piece type "${piece}"`);
  const rot = snapRotation(rotation);

  const cellX = Math.floor(position.x / GRID);
  const cellZ = Math.floor(position.z / GRID);
  const cx = cellX * GRID + GRID / 2;
  const cz = cellZ * GRID + GRID / 2;
  const y = Math.round(position.y / LEVEL_SNAP) * LEVEL_SNAP;
  const levelKey = Math.round(y / LEVEL_SNAP);

  let px = cx;
  let pz = cz;
  let key;
  if (piece === 'wall' || piece === 'window' || piece === 'door') {
    const half = GRID / 2;
    if (rot === 0) pz = cz - half;
    else if (rot === 90) px = cx + half;
    else if (rot === 180) pz = cz + half;
    else px = cx - half; // 270
    const axis = rot % 180 === 0 ? 'x' : 'z';
    key = `edge|${Math.round(px * 2)}|${Math.round(pz * 2)}|${levelKey}|${axis}`;
  } else {
    key = `${piece}|${cellX}|${cellZ}|${levelKey}`;
  }

  return { piece, position: { x: px, y, z: pz }, rotation: rot, key };
}

// Generic wall-shaped box builder: a WALL_WIDTH x WALL_HEIGHT x WALL_THICK slab centred at
// `position` (position.y is the base/ground of the wall, matching door/window conventions),
// running along x when rotation is 0/180 (the edge faces +/-z) and along z when 90/270 (the edge
// faces +/-x). With an opening (door/window), returns the solid frame pieces around it (two side
// pillars running the full height, a lintel above the opening, and — only when sillH > 0 — a sill
// below it) plus, when hasGlass, a 'glass' box filling the opening. Without an opening, returns a
// single plain solid box. The opening itself (door) is simply absent: no box there at all.
function wallBoxes(position, rotation, { openingW, openingH, sillH = 0, hasGlass = false } = {}) {
  const half = WALL_WIDTH / 2;
  const alongX = rotation === 0 || rotation === 180;
  const thickHalf = WALL_THICK / 2;
  const boxes = [];

  function pushBox(aMin, aMax, yMin, yMax, kind) {
    let xMin, xMax, zMin, zMax;
    if (alongX) {
      xMin = position.x + aMin;
      xMax = position.x + aMax;
      zMin = position.z - thickHalf;
      zMax = position.z + thickHalf;
    } else {
      zMin = position.z + aMin;
      zMax = position.z + aMax;
      xMin = position.x - thickHalf;
      xMax = position.x + thickHalf;
    }
    boxes.push({ min: [xMin, yMin, zMin], max: [xMax, yMax, zMax], kind });
  }

  if (openingW == null) {
    pushBox(-half, half, position.y, position.y + WALL_HEIGHT, 'solid');
    return boxes;
  }

  const halfOpen = openingW / 2;
  pushBox(-half, -halfOpen, position.y, position.y + WALL_HEIGHT, 'solid'); // left pillar
  pushBox(halfOpen, half, position.y, position.y + WALL_HEIGHT, 'solid'); // right pillar

  if (sillH > 0) pushBox(-halfOpen, halfOpen, position.y, position.y + sillH, 'solid'); // sill
  const openTop = position.y + sillH + openingH;
  if (openTop < position.y + WALL_HEIGHT) pushBox(-halfOpen, halfOpen, openTop, position.y + WALL_HEIGHT, 'solid'); // lintel
  if (hasGlass) pushBox(-halfOpen, halfOpen, position.y + sillH, openTop, 'glass');

  return boxes;
}

function stairDirection(rotation) {
  switch (rotation) {
    case 0:
      return { dx: 0, dz: 1 };
    case 90:
      return { dx: 1, dz: 0 };
    case 180:
      return { dx: 0, dz: -1 };
    default:
      return { dx: -1, dz: 0 }; // 270
  }
}

// A flight of STAIR_STEPS stacked solid boxes, each one step deeper and one riser taller than the
// last, rising GRID metres over one cell's depth in the rotation's climb direction (position.y is
// the base/ground at the low end). The overall slope is 45deg (rise == run == GRID), under the
// controller's 50deg max-slope, so it climbs like a ramp even though each tread is its own box.
function stairBoxes(position, rotation) {
  const half = GRID / 2;
  const tread = GRID / STAIR_STEPS;
  const riser = GRID / STAIR_STEPS;
  const dir = stairDirection(rotation);
  const boxes = [];

  for (let i = 0; i < STAIR_STEPS; i++) {
    const c0 = -half + i * tread;
    const c1 = -half + (i + 1) * tread;
    const yMax = position.y + (i + 1) * riser;
    let xMin, xMax, zMin, zMax;
    if (dir.dx !== 0) {
      const a0 = dir.dx > 0 ? c0 : -c1;
      const a1 = dir.dx > 0 ? c1 : -c0;
      xMin = position.x + a0;
      xMax = position.x + a1;
      zMin = position.z - half;
      zMax = position.z + half;
    } else {
      const a0 = dir.dz > 0 ? c0 : -c1;
      const a1 = dir.dz > 0 ? c1 : -c0;
      zMin = position.z + a0;
      zMax = position.z + a1;
      xMin = position.x - half;
      xMax = position.x + half;
    }
    boxes.push({ min: [xMin, position.y, zMin], max: [xMax, yMax, zMax], kind: 'solid' });
  }
  return boxes;
}

// pieceBoxes(piece, position, rotation) -> [{ min:[x,y,z], max:[x,y,z], kind:'solid'|'glass' }, ...]
// in world space (or local space, when called with position {x:0,y:0,z:0} for pieceGeometry below).
// `position`/`rotation` are expected to already be snapped (snapPlacement's output), but rotation
// is re-snapped defensively since pieceGeometry below calls this with a raw rotation value.
export function pieceBoxes(piece, position, rotation) {
  const rot = snapRotation(rotation);
  switch (piece) {
    case 'wall':
      return wallBoxes(position, rot);
    case 'door':
      return wallBoxes(position, rot, { openingW: DOOR_W, openingH: DOOR_H, sillH: 0, hasGlass: false });
    case 'window':
      return wallBoxes(position, rot, { openingW: WIN_W, openingH: WIN_H, sillH: WIN_SILL, hasGlass: true });
    case 'floor': {
      const half = GRID / 2;
      // TOP of the slab is at position.y (you place a floor at the height you want to walk on).
      return [
        {
          min: [position.x - half, position.y - SLAB_THICK, position.z - half],
          max: [position.x + half, position.y, position.z + half],
          kind: 'solid',
        },
      ];
    }
    case 'roof': {
      const half = GRID / 2;
      // BOTTOM of the slab is at position.y (you place a roof/ceiling at the height its underside
      // should be, i.e. the top of the walls it caps) — the opposite convention from floor, since
      // a roof is normally placed by aiming at the top of a wall rather than a point in open air.
      return [
        {
          min: [position.x - half, position.y, position.z - half],
          max: [position.x + half, position.y + SLAB_THICK, position.z + half],
          kind: 'solid',
        },
      ];
    }
    case 'stairs':
      return stairBoxes(position, rot);
    default:
      throw new Error(`pieceBoxes: unknown piece type "${piece}"`);
  }
}

function boxGeometryFromBounds(min, max) {
  const g = new THREE.BoxGeometry(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  g.translate((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  return g;
}

// pieceGeometry(piece, rotation) -> THREE.BufferGeometry in piece-local space (as if position
// were {0,0,0}), for rendering. Boxes are merged per kind first, then merged again with groups so
// the result has (at most) two geometry groups — solid first (materialIndex 0), glass second
// (materialIndex 1) — letting the caller render it with a two-material array and give glass its
// own transparent material.
export function pieceGeometry(piece, rotation) {
  const rot = snapRotation(rotation);
  const boxes = pieceBoxes(piece, { x: 0, y: 0, z: 0 }, rot);

  const solidGeoms = [];
  const glassGeoms = [];
  for (const b of boxes) (b.kind === 'glass' ? glassGeoms : solidGeoms).push(boxGeometryFromBounds(b.min, b.max));

  const parts = [];
  parts.push(solidGeoms.length ? mergeGeometries(solidGeoms) : new THREE.BufferGeometry());
  if (glassGeoms.length) parts.push(mergeGeometries(glassGeoms));

  const merged = mergeGeometries(parts, true); // useGroups: one group per part -> materialIndex 0 = solid, 1 = glass
  merged.userData = { solidCount: solidGeoms.length, glassCount: glassGeoms.length };
  return merged;
}
