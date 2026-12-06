// The map editor's view of the map: every editable thing in the manifest as one list of descriptors, with
// picking and moving. Pure (no THREE), so it can be tested in node. Descriptors point straight into the
// manifest's own arrays, so editing a descriptor's points edits the map.

export const round2 = (v) => Math.round(v * 100) / 100;

export function rectDist(r, x, z) {
  const dx = Math.max(r[0] - x, x - r[2]), dz = Math.max(r[1] - z, z - r[3]);
  if (dx <= 0 && dz <= 0) return Math.max(dx, dz);
  return Math.hypot(Math.max(dx, 0), Math.max(dz, 0));
}

export function inPoly(poly, x, z) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}

// nearest point on a polyline: { distance, x, z, seg } (seg = index of the segment's first point)
export function nearestOn(poly, x, z, closed = false) {
  let best = { distance: Infinity, x: poly[0][0], z: poly[0][1], seg: 0 };
  const n = closed ? poly.length : poly.length - 1;
  for (let i = 0; i < n; i++) {
    const [ax, az] = poly[i], [bx, bz] = poly[(i + 1) % poly.length];
    const vx = bx - ax, vz = bz - az, L2 = vx * vx + vz * vz || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / L2));
    const qx = ax + vx * t, qz = az + vz * t, d = Math.hypot(x - qx, z - qz);
    if (d < best.distance) best = { distance: d, x: qx, z: qz, seg: i };
  }
  return best;
}

const sameXZ = (a, b) => a && b && Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;

// A shape stored with its first point repeated at the end: the editor shows and moves them as one point.
export const hasClosingDup = (pts) => pts.length > 3 && sameXZ(pts[0], pts[pts.length - 1]);

// Every editable thing, most specific first (the order picking tries them in).
export function listObjects(M) {
  const L = M.layout, out = [];
  // points
  out.push({ key: 'spawn', type: 'point', what: 'spawn', label: 'Start point (where agents appear)', ref: M.spawn, builtin: true });
  out.push({ key: 'gate:red', type: 'point', what: 'gate', label: 'Gate in the red wall', ref: L.redWall.gate, on: L.redWall.centerline, closed: false, builtin: true });
  L.track.gates.forEach((g, i) => out.push({ key: `gate:track:${i}`, type: 'point', what: 'gate', label: 'Gate in the road loop', ref: g, on: L.track.outline, closed: true, builtin: true }));
  for (const s of L.food.sources) out.push({ key: `food:${s.id}`, type: 'point', what: 'food', label: foodIsBush(s) ? 'Food bush' : 'Fruit tree', ref: s, list: L.food.sources });
  for (const p of L.props ?? []) out.push({ key: `prop:${p.id}`, type: 'point', what: p.kind, label: { tree: 'Tree', pine: 'Pine', rock: 'Rock' }[p.kind] ?? p.kind, ref: p, list: L.props });
  for (const p of L.places ?? []) out.push({ key: `place:${p.id}`, type: 'point', what: 'place', label: `Signpost: ${p.name}`, ref: p, list: L.places });
  // blocks
  for (const b of L.blocks ?? []) out.push({ key: `block:${b.id}`, type: 'block', label: b.name || 'Block', ref: b, list: L.blocks });
  // lines
  for (const w of L.walls ?? []) out.push({ key: `wall:${w.id}`, type: 'line', what: 'wall', label: w.name || 'Wall', pts: w.points, ref: w, list: L.walls, minPts: 2, ground: false });
  out.push({ key: 'line:redWall', type: 'line', what: 'redWall', label: 'The great red wall', pts: L.redWall.centerline, builtin: true, minPts: 2, ground: false });
  out.push({ key: 'line:westEdge', type: 'line', what: 'cliff', label: 'West cliff edge', pts: L.westEdge.polyline, builtin: true, minPts: 2, ground: true });
  // shapes, smallest first so a pond inside a field is picked before the field
  const polys = [];
  for (const p of L.ponds ?? []) polys.push({ key: `pond:${p.id}`, type: 'poly', what: 'pond', label: p.name || 'Pond', pts: p.polygon, ref: p, list: L.ponds, minPts: 3, ground: true });
  for (const f of L.foodFields ?? []) polys.push({ key: `field:${f.id}`, type: 'poly', what: 'field', label: f.name || 'Food field', pts: f.polygon, ref: f, list: L.foodFields, minPts: 3, ground: false });
  polys.push({ key: 'poly:sBox', type: 'poly', what: 'sBox', label: 'Open building ground', pts: L.sBox.polygon, builtin: true, minPts: 3, ground: true });
  polys.push({ key: 'poly:track', type: 'poly', what: 'track', label: 'Walled road loop', pts: L.track.outline, builtin: true, minPts: 3, ground: true, edgeOnly: true });
  polys.sort((a, b) => area(a.pts) - area(b.pts));
  out.push(...polys);
  // cities, then the walkable rectangles (picked only near their edge: they cover most of the map)
  for (const z of M.zones) out.push({ key: `zone:${z.id}`, type: 'zone', label: z.name, ref: z, rect: z.rect, builtin: true });
  for (const a of M.areas ?? []) out.push({ key: `area:${a.id}`, type: 'area', label: `Walkable ground (${a.id})`, ref: a, rect: a.rect, builtin: true });
  return out;
}

export function foodIsBush(s) {
  const n = Number((String(s.id).match(/(\d+)$/) || [0, 0])[1]);
  return n % 2 === 1;
}

export function area(pts) {
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
  return Math.abs(a / 2);
}

function blockCorners(b) {
  const c = Math.cos(b.rot ?? 0), s = Math.sin(b.rot ?? 0), hw = b.w / 2, hd = b.d / 2;
  return [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]].map(([u, v]) => [b.x + u * c - v * s, b.z + u * s + v * c]);
}
export { blockCorners };

// The thing under ground point (x, z), or null. tol: how close (metres) counts as "on" a line or point.
// Points win over blocks, blocks over lines, lines over shapes, shapes over cities, cities over walkable areas;
// within one kind the nearest wins, and on a tie the earlier in the list (shapes are listed smallest first).
const RANK = { point: 0, block: 1, line: 2, poly: 3, zone: 4, area: 5 };
export function pick(objs, x, z, tol) {
  let best = null, bestRank = Infinity, bestD = Infinity;
  for (const o of objs) {
    let d = Infinity;
    if (o.type === 'point') { const e = Math.hypot(o.ref.x - x, o.ref.z - z); if (e <= tol * 1.3) d = e; }
    else if (o.type === 'block') { if (inPoly(blockCorners(o.ref), x, z)) d = 0; }
    else if (o.type === 'line') { const n = nearestOn(o.pts, x, z); if (n.distance <= tol) d = n.distance; }
    else if (o.type === 'poly') {
      const n = nearestOn(o.pts, x, z, true);
      if (n.distance <= tol) d = n.distance; else if (!o.edgeOnly && inPoly(o.pts, x, z)) d = tol;
    } else if (o.type === 'zone') { if (rectDist(o.rect, x, z) <= 0) d = 0; }
    else if (o.type === 'area') { const e = Math.abs(rectDist(o.rect, x, z)); if (e <= tol) d = e; }
    if (d === Infinity) continue;
    const rank = RANK[o.type];
    if (rank < bestRank || (rank === bestRank && d < bestD)) { best = o; bestRank = rank; bestD = d; }
  }
  return best;
}

// Handles a selected thing shows: [{ x, z, kind: 'vertex'|'mid'|'corner', i }]
export function handlesOf(o) {
  if (!o) return [];
  if (o.type === 'line' || o.type === 'poly') {
    const closed = o.type === 'poly';
    const dup = closed && hasClosingDup(o.pts);
    const n = dup ? o.pts.length - 1 : o.pts.length;
    const out = [];
    for (let i = 0; i < n; i++) out.push({ x: o.pts[i][0], z: o.pts[i][1], kind: 'vertex', i });
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const a = o.pts[i], b = o.pts[(i + 1) % n];
      out.push({ x: (a[0] + b[0]) / 2, z: (a[1] + b[1]) / 2, kind: 'mid', i });
    }
    return out;
  }
  if (o.type === 'area') {
    const [x0, z0, x1, z1] = o.rect;
    return [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map(([x, z], i) => ({ x, z, kind: 'corner', i }));
  }
  return [];
}

// Moves a vertex of a line or shape, keeping a repeated closing point in step.
export function setVertex(o, i, x, z) {
  const dup = o.type === 'poly' && hasClosingDup(o.pts);
  o.pts[i][0] = round2(x); o.pts[i][1] = round2(z);
  if (dup && i === 0) o.pts[o.pts.length - 1] = [o.pts[0][0], o.pts[0][1]];
}

// Adds a point after segment i (the midpoint handle), returns its index.
export function insertVertex(o, i, x, z) {
  o.pts.splice(i + 1, 0, [round2(x), round2(z)]);
  return i + 1;
}

export function removeVertex(o, i) {
  const dup = o.type === 'poly' && hasClosingDup(o.pts);
  const n = dup ? o.pts.length - 1 : o.pts.length;
  if (n <= o.minPts) return false;
  o.pts.splice(i, 1);
  if (dup && i === 0) o.pts[o.pts.length - 1] = [o.pts[0][0], o.pts[0][1]];
  return true;
}

// Moves a whole thing by (dx, dz).
export function moveBy(o, dx, dz) {
  if (o.type === 'zone') {
    o.ref.offset[0] = round2(o.ref.offset[0] + dx); o.ref.offset[2] = round2(o.ref.offset[2] + dz);
    shiftRect(o.ref.rect, dx, dz);
  } else if (o.type === 'area') shiftRect(o.ref.rect, dx, dz);
  else if (o.type === 'line' || o.type === 'poly') {
    const dup = o.type === 'poly' && hasClosingDup(o.pts);
    const n = dup ? o.pts.length - 1 : o.pts.length;
    for (let i = 0; i < n; i++) { o.pts[i][0] = round2(o.pts[i][0] + dx); o.pts[i][1] = round2(o.pts[i][1] + dz); }
    if (dup) o.pts[o.pts.length - 1] = [o.pts[0][0], o.pts[0][1]];
  } else if (o.type === 'block' || o.type === 'point') {
    o.ref.x = round2(o.ref.x + dx); o.ref.z = round2(o.ref.z + dz);
  }
}
function shiftRect(r, dx, dz) { r[0] = round2(r[0] + dx); r[2] = round2(r[2] + dx); r[1] = round2(r[1] + dz); r[3] = round2(r[3] + dz); }

// A gate stays on its wall: put it at the nearest point of the wall, facing along it.
export function snapGate(o) {
  const n = nearestOn(o.on, o.ref.x, o.ref.z, o.closed);
  const a = o.on[n.seg], b = o.on[(n.seg + 1) % o.on.length];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  o.ref.x = round2(n.x); o.ref.z = round2(n.z);
  o.ref.tx = round2((b[0] - a[0]) / len); o.ref.tz = round2((b[1] - a[1]) / len);
}

export function moveCorner(o, i, x, z) {
  const r = o.rect;
  if (i === 0 || i === 3) r[0] = round2(x); else r[2] = round2(x);
  if (i === 0 || i === 1) r[1] = round2(z); else r[3] = round2(z);
}
export function normaliseRect(r) {
  const [a, b, c, d] = r;
  r[0] = Math.min(a, c); r[2] = Math.max(a, c); r[1] = Math.min(b, d); r[3] = Math.max(b, d);
}

// Whether agents can walk at (x, z): inside a walkable area, a city or on the road.
export function walkable(M, x, z) {
  const road = M.road;
  if (x >= road.x0 && x <= road.x1 && Math.abs(z) <= road.width / 2 + 2) return true;
  if ((M.areas ?? []).some((a) => rectDist(a.rect, x, z) <= 0)) return true;
  return M.zones.some((zn) => rectDist(zn.rect, x, z) <= 0);
}

// Whether the sculpt brush changes the ground at (x, z): it leaves the road corridor and the cities alone
// (src/terrain.js keeps their ground exact).
export function sculptable(M, x, z) {
  if (Math.abs(z) < M.road.width / 2 + 6) return false;
  return !M.zones.some((zn) => rectDist(zn.rect, x, z) < 6);
}

// The next free number for ids like "wall-3" (and "food-12": pass odd=true/false for a bush/tree number).
export function nextId(list, prefix, parity = null) {
  let n = 0;
  for (const it of list ?? []) {
    const m = String(it.id).match(/(\d+)$/);
    if (m) n = Math.max(n, Number(m[1]));
  }
  n += 1;
  if (parity === 'odd' && n % 2 === 0) n += 1;
  if (parity === 'even' && n % 2 === 1) n += 1;
  return `${prefix}-${n}`;
}

// Food spots spread over a field, about `spacing` metres apart, jittered so they do not form a grid.
export function fillField(polygon, spacing, rand = Math.random) {
  const xs = polygon.map((p) => p[0]), zs = polygon.map((p) => p[1]);
  const out = [];
  for (let z = Math.min(...zs) + spacing / 2; z < Math.max(...zs); z += spacing) {
    for (let x = Math.min(...xs) + spacing / 2; x < Math.max(...xs); x += spacing) {
      const px = x + (rand() - 0.5) * spacing * 0.6, pz = z + (rand() - 0.5) * spacing * 0.6;
      if (inPoly(polygon, px, pz)) out.push([round2(px), round2(pz)]);
    }
  }
  return out;
}
