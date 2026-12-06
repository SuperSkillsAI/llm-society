// Solid embankment around a "sunk" zone (Elderbloom, Octree). DOM-free: used by the browser
// (src/zones.js), the headless world server and the navmesh baker (server/world/loadCollider.js).
//
// Why: under a sunk zone the host countryside drops ~14 m (src/terrain.js) and the zone's own
// ground takes over, but along much of the rim that ground starts several metres ABOVE the road
// (Elderbloom's hill). Nothing joined the two, so walking off the road slid the player underneath
// the zone's ground sheet and they walked under every house. This builds a walkable earth slope
// from the countryside just outside the rim up onto the zone's ground just inside it, so there is
// no gap to slip under and you can still walk in.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

const _ray = new THREE.Ray(), _down = new THREE.Vector3(0, -1, 0);

// zone: manifest entry; collider: the zone's world-space collision Mesh (with boundsTree);
// height(x, z): host terrain height. Returns { position: Float32Array, index: Uint32Array } or null.
export function buildZoneSkirt(zone, collider, height, { spacing = 1, inset = 0.6, slopeDeg = 33, maxRun = 18 } = {}) {
  // embankment: false = the zone's own walls already reach below the ground (Octree's arena)
  if (zone.under !== 'sunk' || zone.embankment === false) return null;
  const bvh = collider.geometry.boundsTree;
  const [x0, z0, x1, z1] = zone.rect;
  const top = (zone.top ?? 60) + 5;

  // rim loop, counter-clockwise, with an outward normal per sample (diagonal at corners)
  const corners = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
  const edgeN = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  const pts = [];
  for (let e = 0; e < 4; e++) {
    const [ax, az] = corners[e], [bx, bz] = corners[(e + 1) % 4];
    const len = Math.hypot(bx - ax, bz - az), n = Math.max(1, Math.round(len / spacing));
    for (let i = 0; i < n; i++) {
      const t = i / n;
      let [nx, nz] = edgeN[e];
      if (i === 0) { const [px, pz] = edgeN[(e + 3) % 4]; nx = (nx + px) / Math.SQRT2; nz = (nz + pz) / Math.SQRT2; }
      pts.push({ x: ax + (bx - ax) * t, z: az + (bz - az) * t, nx, nz });
    }
  }

  // the zone's surface just inside the rim: topmost hit of any orientation (Elderbloom's road-side
  // rim is a ~70 deg hillside, so 'upward-facing only' would miss it and leave a gap under its lower
  // edge), then a median filter so a fence post standing right on the rim doesn't set the height
  const raw = pts.map((p) => {
    _ray.origin.set(p.x - p.nx * inset, top, p.z - p.nz * inset);
    _ray.direction.copy(_down);
    let best = null;
    for (const h of bvh.raycast(_ray, THREE.DoubleSide)) if (best === null || h.point.y > best) best = h.point.y;
    return best;
  });
  for (let i = 0; i < raw.length; i++) if (raw[i] === null) raw[i] = nearest(raw, i);
  if (raw.some((v) => v === null)) return null;   // no ground found anywhere on the rim
  const rimY = raw.map((_, i) => {
    const w = []; for (let k = -3; k <= 3; k++) w.push(raw[(i + k + raw.length) % raw.length]);
    return w.sort((a, b) => a - b)[3];
  });

  const tan = Math.tan((slopeDeg * Math.PI) / 180);
  const pos = [], idx = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const ground = height(p.x + p.nx * 0.5, p.z + p.nz * 0.5);
    const rise = rimY[i] - ground;
    const run = Math.min(maxRun, Math.max(0.6, rise / tan));
    const ox = p.x + p.nx * run, oz = p.z + p.nz * run;
    // top of the slope sits ON the rim line at the zone's surface height, so there is no lip to trip on
    pos.push(p.x, rimY[i] + 0.02, p.z, ox, height(ox, oz) - 0.3, oz);
  }
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = i * 2, b = ((i + 1) % n) * 2;     // inner a, outer a+1
    idx.push(a, a + 1, b + 1, a, b + 1, b);      // faces up/out (counter-clockwise loop)
  }
  // curtain: a vertical wall under the inner edge, from the zone's surface down below the sunk
  // countryside (~-14 m), so there is no way under the zone's ground from outside at all
  const base = pos.length / 3, curtainBottom = Math.min(-20, (zone.bottom ?? 0) - 20);
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    pos.push(p.x - p.nx * inset, rimY[i], p.z - p.nz * inset, p.x - p.nx * inset, curtainBottom, p.z - p.nz * inset);
  }
  for (let i = 0; i < n; i++) {
    const a = base + i * 2, b = base + ((i + 1) % n) * 2;   // top a, bottom a+1
    idx.push(a, b, b + 1, a, b + 1, a + 1);
  }
  return { position: new Float32Array(pos), index: new Uint32Array(idx) };
}

function nearest(arr, i) {
  for (let d = 1; d < arr.length; d++) {
    const a = arr[(i + d) % arr.length], b = arr[(i - d + arr.length) % arr.length];
    if (a !== null) return a; if (b !== null) return b;
  }
  return null;
}

// Collision mesh for the skirt alone (browser keeps it separate so it can also be drawn).
export function skirtMesh(soup, name) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(soup.position, 3));
  g.setIndex(new THREE.BufferAttribute(soup.index, 1));
  g.computeVertexNormals();
  g.boundsTree = new MeshBVH(g, { maxLeafTris: 10 });
  g.computeBoundingBox();
  const m = new THREE.Mesh(g);
  m.name = name;
  return m;
}
