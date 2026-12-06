// Pure geometry for the layout map's walls and edges (no THREE, no node: imports), shared by the
// server colliders (server/world/features.js) and the browser colliders (src/world/featureColliders.js)
// so both sides collide against identical triangles. Each soup is plain arrays: positions is
// [x,y,z,...], indices is a triangle list into those vertices.
import { splitPolyline, removeGap, closePolyline, segmentBox } from './wallGeometry.js';

// Closed 8-vertex box per piece, merged into one soup. Each piece is a wall segment of `thickness`,
// standing on the highest ground under it (plus 2 m below the lowest, so it reaches into the terrain),
// rising `wallHeight` above that ground.
function boxSoup(pieces, thickness, wallHeight, height) {
  const positions = [];
  const indices = [];
  for (const piece of pieces) {
    const { cx, cz, length, angle } = segmentBox(piece.a, piece.b);
    const mid = [cx, cz];
    const hs = [height(piece.a[0], piece.a[1]), height(piece.b[0], piece.b[1]), height(mid[0], mid[1])];
    const low = Math.min(...hs) - 2;
    const top = Math.max(...hs) + wallHeight;
    // half-length vector along the wall, and half-thickness vector across it
    const ux = (Math.cos(angle) * length) / 2, uz = (Math.sin(angle) * length) / 2;
    const nx = (-Math.sin(angle) * thickness) / 2, nz = (Math.cos(angle) * thickness) / 2;
    // corner (sx, sz, y) in pushBox order: x0/x1 -> -u/+u, z0/z1 -> -n/+n, y0/y1 -> low/top.
    // Using (u, up, n) keeps the same handedness as the world axes, so the winding faces outward.
    const corner = [
      [-1, -1, low], [1, -1, low], [1, -1, top], [-1, -1, top],
      [-1, 1, low], [1, 1, low], [1, 1, top], [-1, 1, top],
    ];
    const base = positions.length / 3;
    for (const [sx, sz, y] of corner) {
      positions.push(cx + sx * ux + sz * nx, y, cz + sx * uz + sz * nz);
    }
    const idx = [
      0, 1, 2, 0, 2, 3, // -n face (back)
      5, 4, 7, 5, 7, 6, // +n face (front)
      4, 0, 3, 4, 3, 7, // -u end
      1, 5, 6, 1, 6, 2, // +u end
      4, 5, 1, 4, 1, 0, // bottom
      3, 2, 6, 3, 6, 7, // top
    ];
    for (const i of idx) indices.push(base + i);
  }
  return { positions, indices };
}

// the wall pieces of several polylines, each cut into pieces no longer than maxLen
function piecesOf(polylines, maxLen) {
  return polylines.flatMap((poly) => splitPolyline(poly, maxLen));
}

// Plain-array wall soups for the layout: the four static walls (red wall, river and pool banks,
// west cliff, world edge), the walls and blocks drawn in the map editor, and one soup per 6 m black track-wall section, plus the gate openings.
export function buildFeatureSoups({ layout, height }) {
  const L = layout;
  const gateHalf = L.gateWidth / 2;
  const statics = [];

  // red wall: 3 m pieces, with the gate gap cut out. Indestructible, so it is not a section.
  {
    let pieces = splitPolyline(L.redWall.centerline, 3);
    pieces = removeGap(pieces, [L.redWall.gate.x, L.redWall.gate.z], gateHalf);
    const soup = boxSoup(pieces, L.heights.redWallThickness, L.heights.redWall, height);
    statics.push({ id: 'red-wall', ...soup });
  }

  // river and pool banks: low walls along both river edges and both pool outlines
  if (L.river && L.waterfall) {
    const pieces = piecesOf([L.river.edgeA, L.river.edgeB, L.waterfall.pool.outlineA, L.waterfall.pool.outlineB], 3);
    const soup = boxSoup(pieces, 0.5, L.heights.bankWall, height);
    statics.push({ id: 'river-banks', ...soup });
  }

  // west edge: the cliff wall along the edge polyline
  {
    const pieces = piecesOf([L.westEdge.polyline], 3);
    const soup = boxSoup(pieces, 1, 20, height);
    statics.push({ id: 'west-edge', ...soup });
  }

  // world edge: four walls just inside the world bounds, 1 m in from each side
  {
    const [wx0, wz0, wx1, wz1] = L.worldBounds;
    const x0 = wx0 + 1, z0 = wz0 + 1, x1 = wx1 - 1, z1 = wz1 - 1;
    const sides = [
      [[x0, z0], [x1, z0]],
      [[x1, z0], [x1, z1]],
      [[x1, z1], [x0, z1]],
      [[x0, z1], [x0, z0]],
    ];
    const pieces = piecesOf(sides, 30);
    const soup = boxSoup(pieces, 2, 30, height);
    statics.push({ id: 'world-edge', ...soup });
  }

  // Walls and blocks drawn in the map editor: one static soup each, so the browser can colour each one.
  for (const w of L.walls ?? []) {
    if (!Array.isArray(w.points) || w.points.length < 2) continue;
    const soup = boxSoup(piecesOf([w.points], 3), w.thickness ?? 1, w.height ?? 4, height);
    statics.push({ id: `wall:${w.id}`, ...soup });
  }
  for (const b of L.blocks ?? []) {
    if (![b.x, b.z, b.w, b.d].every(Number.isFinite)) continue;
    // a block is one wall piece as long as its width and as thick as its depth, turned by rot (radians)
    const ux = Math.cos(b.rot ?? 0) * b.w / 2, uz = Math.sin(b.rot ?? 0) * b.w / 2;
    const soup = boxSoup([{ a: [b.x - ux, b.z - uz], b: [b.x + ux, b.z + uz] }], b.d, b.h ?? 4, height);
    statics.push({ id: `block:${b.id}`, ...soup });
  }

  // track walls: the south loop's outline in 6 m sections, with the track gate gap removed. Each
  // section is its own soup so one can be broken and removed without touching the rest.
  const sections = [];
  {
    const loop = closePolyline(L.track.outline);
    let pieces = splitPolyline(loop, L.heights.trackSection);
    const gate = L.track.gates[0];
    pieces = removeGap(pieces, [gate.x, gate.z], gateHalf);
    pieces.forEach((piece, i) => {
      const id = 'tw-' + i;
      const soup = boxSoup([piece], L.heights.trackWallThickness, L.heights.trackWall, height);
      const { cx, cz, length } = segmentBox(piece.a, piece.b);
      sections.push({
        id,
        a: piece.a,
        b: piece.b,
        center: { x: cx, y: height(cx, cz) + L.heights.trackWall / 2, z: cz },
        length,
        positions: soup.positions,
        indices: soup.indices,
      });
    });
  }

  const gates = [...L.track.gates, L.redWall.gate].map((g) => ({ id: g.id, x: g.x, z: g.z, tx: g.tx, tz: g.tz, width: L.gateWidth }));

  return { statics, sections, gates };
}
