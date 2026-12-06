// Pure wall-layout helpers (no THREE, no fs) shared by the server colliders and the tests.
// Coordinates are world metres as [x, z] pairs; x east, z south.

// Cut a polyline into straight pieces no longer than maxLen. Each polyline segment is split into
// n = ceil(len / maxLen) equal parts, so a piece never spans two polyline vertices.
export function splitPolyline(poly, maxLen) {
  const out = [];
  for (let i = 0; i < poly.length - 1; i++) {
    const a = poly[i], b = poly[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len === 0) continue;
    const n = Math.ceil(len / maxLen);
    for (let k = 0; k < n; k++) {
      const t0 = k / n, t1 = (k + 1) / n;
      out.push({
        a: [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0],
        b: [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1],
      });
    }
  }
  return out;
}

// Make a ring: append the first point when the list does not already close on it.
export function closePolyline(poly) {
  const first = poly[0], last = poly[poly.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return poly.slice();
  return [...poly, first];
}

// Drop every piece whose midpoint lies within halfWidth (ground distance) of point. This is how a
// gate opening is cut out of a wall.
export function removeGap(pieces, point, halfWidth) {
  return pieces.filter((p) => {
    const mx = (p.a[0] + p.b[0]) / 2, mz = (p.a[1] + p.b[1]) / 2;
    return Math.hypot(mx - point[0], mz - point[1]) > halfWidth;
  });
}

// Centre, length and heading of a wall segment. The caller applies the thickness.
export function segmentBox(a, b) {
  return {
    cx: (a[0] + b[0]) / 2,
    cz: (a[1] + b[1]) / 2,
    length: Math.hypot(b[0] - a[0], b[1] - a[1]),
    angle: Math.atan2(b[1] - a[1], b[0] - a[0]),
  };
}
