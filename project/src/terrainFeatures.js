// Shapes the countryside heights for the layout map: a west cliff, flat building grounds, the river
// bed and the waterfall pool. Pure (no THREE) so the browser, the server colliders and the tests all
// share one function. Each feature only changes heights inside its padded bounding box, so the
// ~230 000 calls made while building the terrain stay cheap.
import { nearestOnPolyline } from '../shared/layout.js';
import { createSculpt } from '../shared/sculpt.js';

export const clamp01 = (t) => Math.min(1, Math.max(0, t));
export const smooth = (t) => t * t * (3 - 2 * t);

const PAD = 25;             // metres: every feature has no effect beyond this margin
const FLAT_FADE = 20;       // metres: the flattened ground blends back to the countryside over this
const TRACK_BAND_MIN_Z = 40; // the south-loop flattening only applies south of this z (road corridor untouched)

// Point-in-polygon (even-odd rule). Same as inPoly in shared/layout.js, which is not exported.
function inPoly(poly, x, z) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}

function boxOf(points, pad) {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const [x, z] of points) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  return [x0 - pad, z0 - pad, x1 + pad, z1 + pad];
}

const inBox = (b, x, z) => x >= b[0] && x <= b[2] && z >= b[1] && z <= b[3];

// distance to a closed polygon's boundary, negative inside
function signedDistance(poly, x, z) {
  const d = nearestOnPolyline(poly, x, z, true).distance;
  return inPoly(poly, x, z) ? -d : d;
}

// x of the polyline at height z (first crossing), or null when z is outside its span
function xAtZ(poly, z) {
  for (let i = 0; i < poly.length - 1; i++) {
    const [ax, az] = poly[i], [bx, bz] = poly[i + 1];
    if (z < Math.min(az, bz) || z > Math.max(az, bz)) continue;
    const t = bz === az ? 0 : (z - az) / (bz - az);
    return ax + (bx - ax) * t;
  }
  return null;
}

// opts.sculpt: a live createSculpt() object to use instead of layout.sculpt (the map editor paints into it).
// A pond's water level: the lowest ground along its shore, sampled every 2 m. (A pond never changes its own shore.)
export function shoreLevel(polygon, height) {
  let low = Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
    for (let k = 0; k < n; k++) low = Math.min(low, height(a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n));
  }
  return Math.round(low * 100) / 100;
}

export function createFeatureAdjust(layoutData, opts = {}) {
  const L = layoutData;

  // 1. West cliff: ground west of the edge line drops by cliffHeight, easing in over 6 m.
  let west = L.westEdge.polyline;
  if (west[0][1] > west[west.length - 1][1]) west = west.slice().reverse();
  const westZ0 = west[0][1], westZ1 = west[west.length - 1][1];
  const cliffHeight = L.westEdge.cliffHeight;
  // no x limit: the cliff covers everything west of the edge line, however far
  const westBox = [-Infinity, westZ0 - PAD, Infinity, westZ1 + PAD];

  // 2. Flat building grounds: the S box, and the closed south-loop outline below z = TRACK_BAND_MIN_Z.
  const flats = [
    { poly: L.sBox.polygon, box: boxOf(L.sBox.polygon, PAD), minZ: -Infinity },
    { poly: L.track.outline, box: boxOf(L.track.outline, PAD), minZ: TRACK_BAND_MIN_Z },
  ];

  // 3. River bed: the water polygon (edgeA then edgeB reversed) is dug down by bedDepth. (No river: nothing is dug.)
  const riverPoly = L.river ? [...L.river.edgeA, ...L.river.edgeB.slice().reverse()] : null;
  const riverBox = riverPoly ? boxOf(riverPoly, PAD) : null;
  const bedDepth = L.river ? L.river.bedDepth : 0;

  // 4. Pool: a circle around the pool centre, dug bedDepth + dropHeight, sloping out over 4 m.
  const pool = L.waterfall ? L.waterfall.pool : null;
  const pc = pool ? pool.center : [0, 0];
  const poolRing = pool ? [...pool.outlineA, ...pool.outlineB] : [];
  const poolR = pool ? Math.min(40, Math.max(...poolRing.map((p) => Math.hypot(p[0] - pc[0], p[1] - pc[1])))) : 0;
  const poolDepth = bedDepth + (L.waterfall ? L.waterfall.dropHeight : 0);
  const poolBox = pool ? [pc[0] - poolR - 4 - PAD, pc[1] - poolR - 4 - PAD, pc[0] + poolR + 4 + PAD, pc[1] + poolR + 4 + PAD] : null;

  // 5. Ponds drawn in the map editor: the bed inside each polygon sinks to `depth` below the pond's water level
  // (the lowest ground on its shore, which the editor stores as `level`), sloping in over 3 m, so no hill inside it
  // pokes out of the water. Without a level the ground is just dug down by depth.
  const ponds = (L.ponds ?? []).filter((p) => p.polygon?.length >= 3)
    .map((p) => ({ poly: p.polygon, box: boxOf(p.polygon, PAD), depth: p.depth ?? 2, level: Number.isFinite(p.level) ? p.level : null }));

  // 6. Hand-sculpted ground (shared/sculpt.js), added after everything else but the ponds.
  const sculpt = opts.sculpt ?? createSculpt(L.sculpt);

  return function adjust(x, z, h) {
    let out = h;

    if (inBox(westBox, x, z) && z >= westZ0 && z <= westZ1) {
      const xAt = xAtZ(west, z);
      if (xAt !== null && x < xAt) out -= cliffHeight * smooth(clamp01((xAt - x) / 6));
    }

    for (const f of flats) {
      if (z <= f.minZ || !inBox(f.box, x, z)) continue;
      const d = signedDistance(f.poly, x, z);
      const w = d <= 0 ? 1 : 1 - smooth(clamp01(d / FLAT_FADE));
      out = out + (0 - out) * w;
    }

    if (riverBox && inBox(riverBox, x, z)) {
      const d = signedDistance(riverPoly, x, z);
      if (d < 0) out -= bedDepth * smooth(clamp01(-d / 4));
    }

    if (poolBox && inBox(poolBox, x, z)) {
      const dd = Math.hypot(x - pc[0], z - pc[1]);
      if (dd < poolR + 4) out -= poolDepth * (1 - smooth(clamp01((dd - poolR) / 4)));
    }

    out += sculpt.sample(x, z);

    for (const p of ponds) {
      if (!inBox(p.box, x, z)) continue;
      const d = signedDistance(p.poly, x, z);
      if (d >= 0) continue;
      const w = smooth(clamp01(-d / 3));
      out = p.level === null ? out - p.depth * w : out + (Math.min(out, p.level - p.depth) - out) * w;
    }

    return out;
  };
}
