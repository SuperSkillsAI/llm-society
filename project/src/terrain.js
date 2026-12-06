// Procedural countryside that ties the worlds together. Built in code, so it costs nothing to download.
// Flat under the road and around every world's rim (rim sits at y=0), rolling hills everywhere else.
import * as THREE from 'three';
import { createFeatureAdjust } from './terrainFeatures.js';

const hash = (x, z) => { const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453; return s - Math.floor(s); };
const smooth = (t) => t * t * (3 - 2 * t);
function vnoise(x, z) {
  const xi = Math.floor(x), zi = Math.floor(z), xf = smooth(x - xi), zf = smooth(z - zi);
  const a = hash(xi, zi), b = hash(xi + 1, zi), c = hash(xi, zi + 1), d = hash(xi + 1, zi + 1);
  return a + (b - a) * xf + (c - a) * zf + (a - b - c + d) * xf * zf;
}
function fbm(x, z) {
  let v = 0, amp = 1, f = 1 / 160, norm = 0;
  for (let o = 0; o < 4; o++) { v += vnoise(x * f, z * f) * amp; norm += amp; amp *= 0.5; f *= 2.03; }
  return v / norm;
}
const clamp01 = (t) => Math.min(1, Math.max(0, t));

// signed distance from (x,z) to a rect [x0,z0,x1,z1]; negative inside
function rectDist(r, x, z) {
  const dx = Math.max(r[0] - x, x - r[2]), dz = Math.max(r[1] - z, z - r[3]);
  if (dx <= 0 && dz <= 0) return Math.max(dx, dz);
  return Math.hypot(Math.max(dx, 0), Math.max(dz, 0));
}

// road surface height along its length (flat, except the ramp up onto the island's clifftop)
export function roadY(road, x) {
  const r = road.ramp;
  if (!r || x <= r.x0) return 0;
  return r.y * smooth(clamp01((x - r.x0) / (r.x1 - r.x0)));
}

// A sunk zone's measured ground height at the rim point nearest (x, z) (zone.rim from
// tools/map/rim-profile.mjs), or null if it has none. Perimeter runs counter-clockwise from (x0, z0).
export function rimAt(zone, x, z) {
  const rim = zone.rim; if (!rim) return null;
  const [x0, z0, x1, z1] = zone.rect, W = x1 - x0, H = z1 - z0;
  let px = Math.min(x1, Math.max(x0, x)), pz = Math.min(z1, Math.max(z0, z));
  if (px > x0 && px < x1 && pz > z0 && pz < z1) {   // inside: snap to the nearest edge
    const d = [px - x0, x1 - px, pz - z0, z1 - pz], m = Math.min(...d);
    if (m === d[0]) px = x0; else if (m === d[1]) px = x1; else if (m === d[2]) pz = z0; else pz = z1;
  }
  const s = pz === z0 ? px - x0 : px === x1 ? W + (pz - z0) : pz === z1 ? W + H + (x1 - px) : 2 * W + H + (z1 - pz);
  const h = rim.heights, f = s / rim.step, i = Math.floor(f) % h.length, t = f - Math.floor(f);
  return h[i] + (h[(i + 1) % h.length] - h[i]) * t;
}
const RIM_BLEND = 18;   // metres of countryside over which the ground slopes from road level to a zone's rim height

// opts.sculpt: a live sculpt object (shared/sculpt.js) instead of the one stored in the layout; the map editor paints into it.
export function makeHeight(manifest, opts = {}) {
  const { road, zones } = manifest;
  const adjust = manifest.layout ? createFeatureAdjust(manifest.layout, opts) : null;
  function baseHeight(x, z) {
    // the ramp's embankment rides above everything else
    if (road.ramp && x > road.ramp.x0 && x <= road.x1 + 4 && Math.abs(z) < road.width / 2 + 2) return roadY(road, Math.min(x, road.x1));
    // how far from anything built: the road and every zone rim pin the ground to 0
    let near = 1, inside = null, insideD = 0, rimH = 0, rimW = 0;
    const roadD = Math.max(Math.abs(z) - road.width / 2, x < road.x0 ? road.x0 - x : x > road.x1 ? x - road.x1 : 0);
    near = Math.min(near, clamp01((roadD - 6) / 60));
    for (const zn of zones) {
      const d = rectDist(zn.rect, x, z);
      if (d < 0) { inside = zn; insideD = d; }
      near = Math.min(near, clamp01((d - 4) / 70));
      // sloping up/down to meet a sunk zone's real rim ground instead of a cliff at road level
      const r = d >= 0 && d < RIM_BLEND ? rimAt(zn, x, z) : null;
      if (r !== null) { const w = 1 - smooth(clamp01(d / RIM_BLEND)); if (w > rimW) { rimW = w; rimH = r; } }
    }
    rimW *= clamp01((roadD - 1) / 3);   // the road itself stays flat
    if (inside) {
      if (inside.under === 'sunk') return (rimAt(inside, x, z) ?? 0) - 0.05 - 14 * smooth(clamp01(-insideD / 10));
      if (inside.under === 'sea') {
        // shallow sea floor, with the road carried across it on a causeway
        if (Math.abs(z) < road.width / 2 + 2 && x <= road.x1) return 0;
        const cw = smooth(clamp01((Math.abs(z) - road.width / 2 - 2) / 6));
        return -1.3 * smooth(clamp01(-insideD / 12)) * (x <= road.x1 ? cw : 1);
      }
      return -0.06;
    }
    const hills = (fbm(x, z) - 0.42) * 26 + (fbm(x + 900, z - 400) - 0.5) * 8;
    const base = Math.max(-2, hills) * smooth(near);
    return base + (rimH - base) * rimW;
  }
  // the layout's shaping (cliff, flat grounds, river bed, pool) never touches the road corridor,
  // the zones or their 6 m margin, so existing worlds keep their exact ground
  return (x, z) => {
    const h = baseHeight(x, z);
    if (!adjust || Math.abs(z) < road.width / 2 + 6) return h;
    for (const zn of zones) if (rectDist(zn.rect, x, z) < 6) return h;
    return adjust(x, z, h);
  };
}

// The countryside colour at a point of height y (written into c, a THREE.Color).
const GRASS = new THREE.Color(0x5f8f3e), DRY = new THREE.Color(0x9a9a55), DIRT = new THREE.Color(0x7a6a4a);
export function groundColor(x, z, y, c) {
  const n = fbm(x * 3.1, z * 3.1);
  c.copy(GRASS).lerp(DRY, clamp01((n - 0.45) * 2.2)).lerp(DIRT, clamp01((y - 9) / 10) * 0.5);
  return c.multiplyScalar(0.9 + hash(x, z) * 0.12);
}

export function buildTerrain(manifest, height) {
  const [x0, z0, x1, z1] = manifest.world;
  const STEP = 5;
  const nx = Math.ceil((x1 - x0) / STEP), nz = Math.ceil((z1 - z0) / STEP);
  const geo = new THREE.PlaneGeometry(nx * STEP, nz * STEP, nx, nz);
  geo.rotateX(-Math.PI / 2);
  geo.translate((x0 + x1) / 2, 0, (z0 + z1) / 2);
  const pos = geo.attributes.position, col = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), y = height(x, z);
    pos.setY(i, y);
    groundColor(x, z, y, c);
    col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true }));
  mesh.name = 'terrain';
  mesh.matrixAutoUpdate = false;
  mesh.userData.grid = { nx, nz, step: STEP, x0: (x0 + x1) / 2 - (nx * STEP) / 2, z0: (z0 + z1) / 2 - (nz * STEP) / 2 };
  return mesh;
}

export function buildSea(manifest) {
  const isle = manifest.zones.find((z) => z.under === 'sea');
  if (!isle) return null;
  const [x0, z0, x1, z1] = isle.rect;
  const geo = new THREE.PlaneGeometry(x1 - x0, z1 - z0);
  geo.rotateX(-Math.PI / 2);
  geo.translate((x0 + x1) / 2, isle.sea, (z0 + z1) / 2);
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x2a86a8, roughness: 0.08, metalness: 0.1, transparent: true, opacity: 0.82 }));
  mesh.name = 'sea';
  mesh.matrixAutoUpdate = false;
  return mesh;
}

export function buildRoad(manifest) {
  const { road } = manifest;
  const len = road.x1 - road.x0;
  const cv = document.createElement('canvas'); cv.width = 64; cv.height = 256;
  const g = cv.getContext('2d');
  g.fillStyle = '#3b3f45'; g.fillRect(0, 0, 64, 256);
  for (let i = 0; i < 1400; i++) { g.fillStyle = `rgba(255,255,255,${Math.random() * 0.05})`; g.fillRect(Math.random() * 64, Math.random() * 256, 1, 1); }
  g.fillStyle = '#e8e2c8'; g.fillRect(2, 0, 2, 256); g.fillRect(60, 0, 2, 256);
  g.fillStyle = '#f2c94c'; g.fillRect(31, 0, 2, 150);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace; tex.wrapT = THREE.RepeatWrapping; tex.repeat.set(1, len / 12); tex.anisotropy = 8;
  const geo = new THREE.PlaneGeometry(road.width, len, 1, Math.ceil(len / 4));
  geo.rotateX(-Math.PI / 2); geo.rotateY(Math.PI / 2);
  geo.translate((road.x0 + road.x1) / 2, 0, 0);
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) p.setY(i, roadY(road, p.getX(i)) + 0.03);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ map: tex }));
  mesh.name = 'road';
  mesh.matrixAutoUpdate = false;
  return mesh;
}
