// Pure queries over src/layout.json (written by tools/one-time/svg-to-layout.mjs). No fs, no THREE, so the
// browser, the world server and the tests all use the same code.
// createLayout(data) -> { data, bounds, heights, gateWidth, foodSources(), gates(), nearWater(x,z,reach),
//   inFoodArea(x,z), inSBox(x,z), places() }
// World coordinates: metres, x east, z south (north is negative z).

function inPoly(poly, x, z) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}

// nearest point on an open polyline (set closed=true to also test the closing segment)
export function nearestOnPolyline(poly, x, z, closed = false) {
  let best = { distance: Infinity, x: poly[0][0], z: poly[0][1] };
  const n = closed ? poly.length : poly.length - 1;
  for (let i = 0; i < n; i++) {
    const [ax, az] = poly[i], [bx, bz] = poly[(i + 1) % poly.length];
    const vx = bx - ax, vz = bz - az, L2 = vx * vx + vz * vz || 1;
    const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / L2));
    const qx = ax + vx * t, qz = az + vz * t, d = Math.hypot(x - qx, z - qz);
    if (d < best.distance) best = { distance: d, x: qx, z: qz };
  }
  return best;
}

// every `step` metres along a polyline
export function samplePolyline(poly, step = 100) {
  const out = [poly[0]];
  let acc = 0;
  for (let i = 1; i < poly.length; i++) {
    acc += Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
    if (acc >= step) { out.push(poly[i]); acc = 0; }
  }
  const last = poly[poly.length - 1];
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

const centroid = (pts) => [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];

export function createLayout(data) {
  if (!data) throw new Error('createLayout: no layout data');
  // The river, the waterfall and the food are optional: a map with none of them has no water to drink and no food to eat.
  const river = data.river || null;
  const food = data.food || { polygon: [], sources: [], itemsPerSource: 3 };
  const riverPoly = river ? [...river.edgeA, ...river.edgeB.slice().reverse()] : [];
  const pool = data.waterfall ? data.waterfall.pool : null;
  const poolCenter = pool ? pool.center : null;
  const poolRadius = pool ? Math.min(40, Math.max(...[...pool.outlineA, ...pool.outlineB].map((p) => Math.hypot(p[0] - poolCenter[0], p[1] - poolCenter[1])))) : 0;
  const drop = data.waterfall ? data.waterfall.drop : null;
  // Drawn in the map editor: ponds (drinkable water), named places, and food fields (the ground food grows on).
  const ponds = (data.ponds ?? []).filter((p) => p.polygon?.length >= 3)
    .map((p) => ({ id: p.id, name: p.name || 'the pond', poly: p.polygon }));
  const foodFields = (data.foodFields ?? []).filter((f) => f.polygon?.length >= 3);
  const named = (data.places ?? []).filter((p) => typeof p.name === 'string' && p.name.trim() && Number.isFinite(p.x) && Number.isFinite(p.z));
  const WATER_NAMES = { river: 'the river', waterfall: 'the waterfall pool' };

  // nearest drinkable water within `reach` metres of (x,z), else null.
  // -> { kind: 'river'|'waterfall'|'pond', id, name, distance, x, z } (x,z = the nearest water-edge point)
  function nearWater(x, z, reach = 3) {
    let best = null;
    const consider = (kind, distance, wx, wz, pond = null) => {
      if (distance <= reach && (!best || distance < best.distance)) {
        best = { kind, id: pond ? pond.id : kind, name: pond ? pond.name : WATER_NAMES[kind], distance, x: wx, z: wz };
      }
    };
    for (const p of ponds) {
      if (inPoly(p.poly, x, z)) consider('pond', 0, x, z, p);
      const n = nearestOnPolyline(p.poly, x, z, true);
      consider('pond', n.distance, n.x, n.z, p);
    }
    if (river) {
      if (inPoly(riverPoly, x, z)) consider('river', 0, x, z);
      for (const edge of [river.edgeA, river.edgeB]) {
        const n = nearestOnPolyline(edge, x, z);
        consider('river', n.distance, n.x, n.z);
      }
    }
    // The pool is reached from its banks, like the river: the bank walls run along both outlines, so the water
    // is "near" when the agent stands within reach of an outline (that was only ever true inside a 40 m circle
    // in the middle of the pool, which nobody can walk to). Standing in the pool itself counts too.
    if (pool) {
      const dp = Math.hypot(x - poolCenter[0], z - poolCenter[1]);
      if (dp <= poolRadius) consider('waterfall', 0, x, z);
      for (const outline of [pool.outlineA, pool.outlineB]) {
        const n = nearestOnPolyline(outline, x, z);
        consider('waterfall', n.distance, n.x, n.z);
      }
    }
    return best;
  }

  // nearest edge point of ONE kind of water to (x,z): { x, z, distance }. nearWater() answers "whichever is
  // closest within reach"; this answers "where is the river's bank / the pool's edge", however far away.
  function waterEdgePoint(kind, x, z) {
    let best = null;
    const pond = ponds.find((p) => p.id === kind);
    if (pond) {
      if (inPoly(pond.poly, x, z)) return { x, z, distance: 0 };
      const n = nearestOnPolyline(pond.poly, x, z, true);
      return { x: n.x, z: n.z, distance: n.distance };
    }
    if ((kind === 'waterfall' && !pool) || (kind !== 'waterfall' && !river)) return null;
    if (kind === 'waterfall') {
      // The pool's real banks (both outlines), not a circle in its middle.
      if (Math.hypot(x - poolCenter[0], z - poolCenter[1]) <= poolRadius) return { x, z, distance: 0 };
    }
    for (const edge of kind === 'waterfall' ? [pool.outlineA, pool.outlineB] : [river.edgeA, river.edgeB]) {
      const n = nearestOnPolyline(edge, x, z);
      if (!best || n.distance < best.distance) best = { x: n.x, z: n.z, distance: n.distance };
    }
    return best;
  }

  // named places for personal maps: each has sample points; a place is "discovered" once an agent
  // has stood within a map cell of any of them
  function places() {
    const redLine = data.redWall.centerline;
    const loop = data.track.outline.filter((p) => p[1] > 300);
    const riverMid = river ? river.edgeA.map((p, i) => {
      const q = river.edgeB[Math.min(i, river.edgeB.length - 1)];
      return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    }) : [];
    return [
      ...(river ? [{ id: 'river', name: 'the river', water: true, landmark: true, points: samplePolyline(riverMid, 100) }] : []),
      ...(pool ? [{ id: 'waterfall', name: 'the waterfall', water: true, landmark: true, points: [drop, poolCenter] }] : []),
      ...ponds.map((p) => ({ id: p.id, name: p.name, water: true, landmark: true, points: [centroid(p.poly), ...p.poly] })),
      ...named.map((p) => ({ id: p.id, name: p.name.trim(), points: [[p.x, p.z]] })),
      ...(food.sources.length ? [{ id: 'food-area', name: food.placeName || 'the food fields', landmark: true, points: food.sources.map((s) => [s.x, s.z]) }] : []),
      { id: 'red-wall', name: 'the great red wall', points: samplePolyline(redLine, 100) },
      { id: 'red-gate', name: 'the gate in the red wall', points: [[data.redWall.gate.x, data.redWall.gate.z]] },
      { id: 'track-gate', name: 'the gate beside the road', points: [[data.track.gates[0].x, data.track.gates[0].z]] },
      { id: 'free-space', name: 'the wide open ground at the end of the walled road', points: samplePolyline(loop.length ? loop : data.track.outline, 100) },
      { id: 's-box', name: 'the open building ground in the north-east', points: [centroid(data.sBox.polygon), ...data.sBox.polygon] },
    ];
  }

  return {
    data,
    bounds: data.bounds,
    heights: data.heights,
    gateWidth: data.gateWidth,
    foodSources: () => food.sources.map((s) => ({ ...s })),
    gates: () => [...data.track.gates, data.redWall.gate].map((g) => ({ ...g, width: data.gateWidth })),
    nearWater,
    waterEdgePoint,
    inFoodArea: (x, z) => (food.polygon.length >= 3 && inPoly(food.polygon, x, z)) || foodFields.some((f) => inPoly(f.polygon, x, z)),
    inSBox: (x, z) => inPoly(data.sBox.polygon, x, z),
    places,
  };
}
