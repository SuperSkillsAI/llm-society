// Visual layout features: the red wall, black track walls (breakable), gate frames, the river with
// moving water, the waterfall with mist and a pool, the Food area (bushes, fruit trees, fields,
// paths), the S box marker, and whatever was drawn in the map editor (walls, blocks, ponds, food
// fields, trees, rocks, signposts). Wall shapes come from the same soups as the colliders, so the picture
// and the collisions agree. The only motion is setTime(seconds): a replay at the same recorded time
// always draws the same frame.
import * as THREE from 'three';

const RIVER_SAMPLES = 240;     // river ribbon resolution along each bank
const TRACK_CHUNK = 16;        // track-wall sections merged into one mesh
const MIST_COUNT = 120;        // soft particles at the foot of the waterfall
const FRUIT_SLOTS = 3;         // fruit positions per food source
// Fruit hangs just OUTSIDE the foliage so it can be seen: a bush reaches ~1.54 m from its middle (radius 1.1
// icosahedron x 1.4), a tree crown ~1.8 m (radius 1.8 around y = 3.0). Inside them it was hidden from outside.
const BUSH_FRUIT_RADIUS = 1.65, BUSH_FRUIT_LIFT = 1.0;   // metres from the source / above the ground
const TREE_FRUIT_RADIUS = 1.95, TREE_FRUIT_LIFT = 2.5;
const FRUIT_SIZE_M = 0.2;      // one piece of fruit is about as wide as a robot's head (~0.2 m)
const SOIL_RADIUS = 16;        // dark soil disc under each food source (m)
const PATH_WIDTH = 2.2;        // dirt path ribbon width (m)
const PATH_STEP = 8;           // path sample spacing (m)
const CURTAIN_WIDTH = 24;      // waterfall curtain width, across the flow (m); the lip is about 27 m
const COLOR = {
  red: 0xb8322c,
  track: 0x8a8f99,
  gate: 0x2440b3,              // the diagram's blue
  bush: 0x3f7d3a,
  crown: 0x2f6b30,
  trunk: 0x6b4a2b,
  fruit: 0xc0392b,
  soil: 0x6b5a3a,
  path: 0x8a7a55,
  sbox: 0xffd76b,
};

// Evenly spaced points by arc length along a polyline; the first and last points are included.
export function resampleByLength(poly, n) {
  if (poly.length < 2) return Array.from({ length: n }, () => [poly[0][0], poly[0][1]]);
  const cum = [0];
  for (let i = 1; i < poly.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]));
  }
  const total = cum[cum.length - 1];
  const out = [];
  let seg = 0;
  for (let k = 0; k < n; k++) {
    const target = n === 1 ? 0 : (total * k) / (n - 1);
    while (seg < poly.length - 2 && cum[seg + 1] < target) seg++;
    const span = cum[seg + 1] - cum[seg];
    const t = span > 0 ? Math.min(1, Math.max(0, (target - cum[seg]) / span)) : 0;
    const a = poly[seg], b = poly[seg + 1];
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return out;
}

// Plain vertex and triangle accumulator; every flat piece of scenery is built here, then merged.
class Soup {
  constructor() { this.p = []; this.i = []; }
  vertex(x, y, z) { this.p.push(x, y, z); return this.p.length / 3 - 1; }
  tri(a, b, c) { this.i.push(a, b, c); }
  geometry() { return geometryFromArrays(this.p, this.i); }
}

function geometryFromArrays(positions, indices) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setIndex(new THREE.BufferAttribute(Uint32Array.from(indices), 1));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

// Point-in-polygon (even-odd rule) on [[x, z], ...].
function pointInPoly(poly, x, z) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  return c;
}

// A flat fan disc (centre plus ring) at height y.
function addFlatDisc(soup, x, y, z, radius, segments) {
  const c = soup.vertex(x, y, z);
  const ring = [];
  for (let k = 0; k < segments; k++) {
    const t = (k / segments) * Math.PI * 2;
    ring.push(soup.vertex(x + Math.cos(t) * radius, y, z + Math.sin(t) * radius));
  }
  for (let k = 0; k < segments; k++) soup.tri(c, ring[k], ring[(k + 1) % segments]);
}

// A 2.2 m ribbon along the ground from a to b, following the terrain every PATH_STEP metres.
function addPath(soup, a, b, height) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.max(1, Math.ceil(len / PATH_STEP));
  const dx = (b[0] - a[0]) / (len || 1), dz = (b[1] - a[1]) / (len || 1);
  const ox = (-dz * PATH_WIDTH) / 2, oz = (dx * PATH_WIDTH) / 2;
  const verts = [];
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t;
    const y = height(x, z) + 0.08;
    verts.push(soup.vertex(x + ox, y, z + oz), soup.vertex(x - ox, y, z - oz));
  }
  for (let k = 0; k < n; k++) {
    const l0 = verts[2 * k], r0 = verts[2 * k + 1], l1 = verts[2 * k + 2], r1 = verts[2 * k + 3];
    soup.tri(l0, r0, l1);
    soup.tri(r0, r1, l1);
  }
}

// Water-style shader material. uTime is the only input that changes with time.
function animatedMaterial(fragmentShader, extra = {}, vertexShader = null) {
  return new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, ...extra },
    vertexShader: vertexShader || `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
    `,
    fragmentShader,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

// stripes along the flow: vUv.x runs 0 (east edge) to 1 (waterfall) along the river
const RIVER_FRAG = `
  uniform float uTime;
  varying vec2 vUv;
  void main() {
    float s = sin((vUv.x * 600.0) - uTime * 2.0) * 0.5 + 0.5;
    vec3 c = mix(vec3(0.184, 0.431, 0.647), vec3(0.435, 0.706, 0.878), s * 0.35 + 0.3);
    gl_FragColor = vec4(c, 0.82);
  }
`;

// ripples spreading out from the pool centre (vUv 0..1 across the disc)
const POOL_FRAG = `
  uniform float uTime;
  varying vec2 vUv;
  void main() {
    float r = length(vUv - vec2(0.5)) * 2.0;
    float s = sin(r * 60.0 - uTime * 2.0) * 0.5 + 0.5;
    vec3 c = mix(vec3(0.184, 0.431, 0.647), vec3(0.435, 0.706, 0.878), s * 0.35 + 0.3);
    gl_FragColor = vec4(c, 0.82);
  }
`;

// falling streaks: each column of the curtain falls at its own speed
const CURTAIN_FRAG = `
  uniform float uTime;
  varying vec2 vUv;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    float c = floor(vUv.x * 40.0);
    float speed = 0.8 + 0.8 * hash(c * 12.9898);
    float s = fract(vUv.y * 3.0 + hash(c * 78.233) + uTime * speed);
    float streak = smoothstep(0.75, 1.0, s);
    gl_FragColor = vec4(0.9, 0.95, 1.0, mix(0.35, 0.8, streak));
  }
`;

// Mist particles: the position is a pure function of (aIndex, uTime), so the same time gives the same frame.
const MIST_VERT = `
  attribute float aIndex;
  uniform float uTime;
  uniform vec3 uBase;
  uniform vec3 uAcross;
  uniform vec3 uOut;
  varying float vA;
  float hash(float n) { return fract(sin(n) * 43758.5453123); }
  void main() {
    float along = (hash(aIndex * 1.71) - 0.5) * ${CURTAIN_WIDTH.toFixed(1)};
    float outward = (hash(aIndex * 3.13) - 0.5) * 6.0 + 2.0;
    float phase = fract(hash(aIndex * 5.27) + uTime * 0.08);
    vec3 p = uBase + uAcross * along + uOut * outward + vec3(0.0, phase * 6.0, 0.0);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = clamp(900.0 / -mv.z, 2.0, 40.0);
    vA = sin(phase * 3.14159265) * 0.5;
  }
`;

const MIST_FRAG = `
  varying float vA;
  void main() {
    float d = length(gl_PointCoord - vec2(0.5));
    float a = smoothstep(0.5, 0.0, d) * vA;
    if (a < 0.01) discard;
    gl_FragColor = vec4(0.92, 0.96, 1.0, a);
  }
`;

export function createFeatures({ scene = null, layout, height, colliders } = {}) {
  if (!layout || !height || !colliders) throw new Error('createFeatures needs layout, height and colliders');
  const L = layout;
  const group = new THREE.Group();
  group.name = 'features';
  const owned = [];        // every geometry and material made here; dispose() frees them
  const animated = [];     // ShaderMaterials that read uTime
  const geo = (g) => { owned.push(g); return g; };
  const mat = (m) => { owned.push(m); return m; };
  const meshOf = (g, m, name) => { const o = new THREE.Mesh(geo(g), mat(m)); o.name = name; return o; };
  const groupOf = (name) => { const g = new THREE.Group(); g.name = name; group.add(g); return g; };

  // ---- red wall: the collider's own triangles, so the picture is the collision shape ----
  {
    const cg = colliders.statics.find((s) => s.id === 'red-wall').mesh.geometry;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(cg.attributes.position.array), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(cg.index.array), 1));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    const wall = groupOf('red-wall');
    wall.add(meshOf(g, new THREE.MeshStandardMaterial({ color: COLOR.red, roughness: 0.8, flatShading: true }), 'red-wall-mesh'));
  }

  // ---- track walls: sections merged in chunks; a broken section drops out of its chunk ----
  const brokenVisual = new Set();
  const chunks = [];
  const trackGroup = groupOf('track-walls');
  {
    const all = [...colliders.sections.values()];
    const trackMat = mat(new THREE.MeshStandardMaterial({ color: COLOR.track, roughness: 0.9, flatShading: true }));
    for (let c = 0; c * TRACK_CHUNK < all.length; c++) {
      const sections = all.slice(c * TRACK_CHUNK, (c + 1) * TRACK_CHUNK);
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), trackMat);
      mesh.name = `track-chunk-${c}`;
      const chunk = { sections, mesh, ids: new Set(sections.map((s) => s.id)) };
      chunks.push(chunk);
      trackGroup.add(mesh);
      rebuildChunk(chunk);
    }
  }
  // Rebuilds one chunk's triangles from its sections that are not broken. The 8 vertices and
  // 36 indices of a broken section simply do not get copied.
  function rebuildChunk(chunk) {
    const soup = new Soup();
    for (const s of chunk.sections) {
      if (brokenVisual.has(s.id)) continue;
      const base = soup.p.length / 3;
      for (let k = 0; k < s.positions.length; k += 3) soup.vertex(s.positions[k], s.positions[k + 1], s.positions[k + 2]);
      for (const i of s.indices) soup.i.push(base + i);
    }
    const old = chunk.mesh.geometry;
    chunk.mesh.geometry = geo(soup.geometry());
    old.dispose();
  }
  function markSectionBroken(id) {
    if (brokenVisual.has(id)) return;
    brokenVisual.add(id);
    const chunk = chunks.find((c) => c.ids.has(id));
    if (chunk) rebuildChunk(chunk);
  }
  function restoreBroken(ids) {
    const touched = new Set();
    for (const id of ids) {
      if (!brokenVisual.delete(id)) continue;
      const chunk = chunks.find((c) => c.ids.has(id));
      if (chunk) touched.add(chunk);
    }
    for (const chunk of touched) rebuildChunk(chunk);
  }

  // ---- gates: two posts and a lintel, visual only (they do not collide) ----
  {
    const gateGroup = groupOf('gates');
    const frameMat = mat(new THREE.MeshStandardMaterial({ color: COLOR.gate, roughness: 0.6 }));
    const gates = [
      ...L.track.gates.map((g) => ({ ...g, H: L.heights.trackWall })),
      { ...L.redWall.gate, H: L.heights.redWall },
    ];
    for (const g of gates) {
      const frame = new THREE.Group();
      frame.name = g.id;
      const tl = Math.hypot(g.tx, g.tz) || 1;
      const tx = g.tx / tl, tz = g.tz / tl;      // unit tangent of the wall
      const half = L.gateWidth / 2;
      const base = height(g.x, g.z);
      for (const side of [-1, 1]) {
        const post = new THREE.Mesh(geo(new THREE.BoxGeometry(0.8, g.H, 0.8)), frameMat);
        post.position.set(g.x + side * half * tx, base + g.H / 2, g.z + side * half * tz);
        post.name = `${g.id}-post-${side < 0 ? 'a' : 'b'}`;
        frame.add(post);
      }
      const lintel = new THREE.Mesh(geo(new THREE.BoxGeometry(L.gateWidth + 0.8, 1, 0.8)), frameMat);
      lintel.position.set(g.x, base + g.H - 0.5, g.z);
      lintel.rotation.y = Math.atan2(-tz, tx);   // local x runs along the tangent
      lintel.name = `${g.id}-lintel`;
      frame.add(lintel);
      gateGroup.add(frame);
    }
  }

  // ---- river: a ribbon between the banks, flowing from the east edge to the waterfall ----
  if (L.river) {
    const riverGroup = groupOf('river');
    const A = resampleByLength(L.river.edgeA, RIVER_SAMPLES);
    const B = resampleByLength(L.river.edgeB, RIVER_SAMPLES);
    const soup = new Soup();
    const uv = [];
    for (let i = 0; i < RIVER_SAMPLES; i++) {
      // the water surface is flat across each pair, 0.6 m under the higher of the two banks
      const y = Math.max(height(A[i][0], A[i][1]), height(B[i][0], B[i][1])) - 0.6;
      soup.vertex(A[i][0], y, A[i][1]);
      soup.vertex(B[i][0], y, B[i][1]);
      const u = i / (RIVER_SAMPLES - 1);
      uv.push(u, 0, u, 1);
    }
    for (let i = 0; i < RIVER_SAMPLES - 1; i++) {
      const a = 2 * i, b = a + 1, c = a + 2, d = a + 3;
      soup.tri(a, c, b);
      soup.tri(b, c, d);
    }
    const g = soup.geometry();
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    const m = animatedMaterial(RIVER_FRAG);
    animated.push(m);
    riverGroup.add(meshOf(g, m, 'river-water'));
  }

  // ---- waterfall: curtain, pool and mist ----
  if (L.river && L.waterfall) {
    const wf = groupOf('waterfall');
    const D = L.waterfall.drop;
    const end = L.river.edgeA.length - 1;
    // flow direction at the end of the river: from the previous pair's midpoint to the last one
    const mid = (i) => [(L.river.edgeA[i][0] + L.river.edgeB[i][0]) / 2, (L.river.edgeA[i][1] + L.river.edgeB[i][1]) / 2];
    const m1 = mid(end - 1), m0 = mid(end);
    const fl = Math.hypot(m0[0] - m1[0], m0[1] - m1[1]) || 1;
    const dx = (m0[0] - m1[0]) / fl, dz = (m0[1] - m1[1]) / fl;
    const px = -dz, pz = dx;                   // across the flow
    const y0 = height(D[0], D[1]);
    const H = L.waterfall.dropHeight;
    const hw = CURTAIN_WIDTH / 2;

    // (a) curtain: a vertical plane across the flow at the drop
    {
      const soup = new Soup();
      const bl = soup.vertex(D[0] - px * hw, y0, D[1] - pz * hw);
      const br = soup.vertex(D[0] + px * hw, y0, D[1] + pz * hw);
      const tr = soup.vertex(D[0] + px * hw, y0 + H, D[1] + pz * hw);
      const tl = soup.vertex(D[0] - px * hw, y0 + H, D[1] - pz * hw);
      soup.tri(bl, br, tr);
      soup.tri(bl, tr, tl);
      const g = soup.geometry();
      g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
      const m = animatedMaterial(CURTAIN_FRAG);
      animated.push(m);
      wf.add(meshOf(g, m, 'waterfall-curtain'));
    }

    // (b) pool: a disc at the pool centre, radius capped at 40 m
    {
      const pc = L.waterfall.pool.center;
      let reach = 0;
      for (const p of [...L.waterfall.pool.outlineA, ...L.waterfall.pool.outlineB]) {
        reach = Math.max(reach, Math.hypot(p[0] - pc[0], p[1] - pc[1]));
      }
      const r = Math.min(40, reach);
      const segs = 32;
      const soup = new Soup();
      const y = height(pc[0], pc[1]) + 0.3;
      const c = soup.vertex(pc[0], y, pc[1]);
      const uvs = [0.5, 0.5];
      const ring = [];
      for (let k = 0; k < segs; k++) {
        const t = (k / segs) * Math.PI * 2;
        ring.push(soup.vertex(pc[0] + Math.cos(t) * r, y, pc[1] + Math.sin(t) * r));
        uvs.push(0.5 + Math.cos(t) * 0.5, 0.5 + Math.sin(t) * 0.5);
      }
      for (let k = 0; k < segs; k++) soup.tri(c, ring[k], ring[(k + 1) % segs]);
      const g = soup.geometry();
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      const m = animatedMaterial(POOL_FRAG);
      animated.push(m);
      wf.add(meshOf(g, m, 'waterfall-pool'));
    }

    // (c) mist at the foot of the curtain: all positions are computed in the vertex shader
    {
      const idx = new Float32Array(MIST_COUNT);
      for (let i = 0; i < MIST_COUNT; i++) idx[i] = i;
      const g = geo(new THREE.BufferGeometry());
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MIST_COUNT * 3), 3));
      g.setIndex(null);
      g.setAttribute('aIndex', new THREE.BufferAttribute(idx, 1));
      const m = mat(animatedMaterial(MIST_FRAG, {
        uBase: { value: new THREE.Vector3(D[0], y0 + 0.5, D[1]) },
        uAcross: { value: new THREE.Vector3(px, 0, pz) },
        uOut: { value: new THREE.Vector3(dx, 0, dz) },
      }, MIST_VERT));
      animated.push(m);
      const pts = new THREE.Points(g, m);
      pts.name = 'waterfall-mist';
      pts.frustumCulled = false;
      wf.add(pts);
    }
  }

  // ---- food: bushes (odd ids), fruit trees (even ids), fruit on every source ----
  const foodIndex = new Map();     // source id -> { first, source } (fruit instances start at `first`)
  const fruitPos = [];             // per fruit instance: world position
  const fruitScale = [];           // per fruit instance: 1 (shown) or 0 (hidden)
  let fruitMesh = null;
  {
    const foodGroup = groupOf('food');
    const sources = L.food.sources;
    const bushes = [], trees = [];
    for (const s of sources) {
      const num = Number((s.id.match(/(\d+)$/) || [0, 0])[1]);
      (num % 2 === 1 ? bushes : trees).push(s);
    }
    const q = new THREE.Quaternion();
    const m4 = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const one = new THREE.Vector3(1, 1, 1);

    // bush: an icosahedron squashed to 1.4 x 1.0 x 1.4, standing on the ground
    if (bushes.length) {
      const g = geo(new THREE.IcosahedronGeometry(1.1, 0));
      g.translate(0, 0.9, 0);
      const im = new THREE.InstancedMesh(g, mat(new THREE.MeshStandardMaterial({ color: COLOR.bush, flatShading: true, roughness: 0.9 })), bushes.length);
      im.name = 'bushes';
      bushes.forEach((s, i) => {
        p.set(s.x, height(s.x, s.z), s.z);
        im.setMatrixAt(i, m4.compose(p, q, new THREE.Vector3(1.4, 1.0, 1.4)));
      });
      im.instanceMatrix.needsUpdate = true;
      foodGroup.add(im);
    }

    // fruit tree: a brown trunk and a green crown
    if (trees.length) {
      const tg = geo(new THREE.CylinderGeometry(0.25, 0.35, 2.4, 6));
      tg.translate(0, 1.2, 0);
      const trunks = new THREE.InstancedMesh(tg, mat(new THREE.MeshStandardMaterial({ color: COLOR.trunk, flatShading: true })), trees.length);
      trunks.name = 'trunks';
      const cg = geo(new THREE.IcosahedronGeometry(1.8, 0));
      cg.translate(0, 3.0, 0);
      const crowns = new THREE.InstancedMesh(cg, mat(new THREE.MeshStandardMaterial({ color: COLOR.crown, flatShading: true, roughness: 0.9 })), trees.length);
      crowns.name = 'crowns';
      trees.forEach((s, i) => {
        p.set(s.x, height(s.x, s.z), s.z);
        trunks.setMatrixAt(i, m4.compose(p, q, one));
        crowns.setMatrixAt(i, m4.compose(p, q, one));
      });
      trunks.instanceMatrix.needsUpdate = true;
      crowns.instanceMatrix.needsUpdate = true;
      foodGroup.add(trunks, crowns);
    }

    // fruit: FRUIT_SLOTS per source on a small circle; the first `stock` of them are shown
    const perSource = L.food.itemsPerSource;
    const bushIds = new Set(bushes.map((s) => s.id));
    const total = sources.length * FRUIT_SLOTS;
    fruitMesh = new THREE.InstancedMesh(geo(new THREE.SphereGeometry(FRUIT_SIZE_M / 2, 8, 6)), mat(new THREE.MeshStandardMaterial({ color: COLOR.fruit, roughness: 0.5 })), total);
    fruitMesh.name = 'fruit';
    let k = 0;
    for (const s of sources) {
      const ground = height(s.x, s.z);
      const bush = bushIds.has(s.id);
      const lift = bush ? BUSH_FRUIT_LIFT : TREE_FRUIT_LIFT;
      const ring = bush ? BUSH_FRUIT_RADIUS : TREE_FRUIT_RADIUS;
      foodIndex.set(s.id, { first: k, source: s });
      for (let slot = 0; slot < FRUIT_SLOTS; slot++) {
        const a = (slot / FRUIT_SLOTS) * Math.PI * 2;
        p.set(s.x + Math.cos(a) * ring, ground + lift, s.z + Math.sin(a) * ring);
        fruitPos[k] = p.clone();
        fruitScale[k] = slot < perSource ? 1 : 0;
        fruitMesh.setMatrixAt(k, m4.compose(p, q, new THREE.Vector3(fruitScale[k], fruitScale[k], fruitScale[k])));
        k++;
      }
    }
    fruitMesh.instanceMatrix.needsUpdate = true;
    foodGroup.add(fruitMesh);
  }

  // ---- fields: dark soil under each source, and dirt paths chained from the red gate ----
  {
    const fieldGroup = groupOf('fields');
    const soilMat = new THREE.MeshLambertMaterial({ color: COLOR.soil, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    const pathMat = new THREE.MeshLambertMaterial({ color: COLOR.path, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    const soil = new Soup();
    // food placed in the map editor asks for small soil patches and no paths (food.soilRadius, food.paths: false)
    for (const s of L.food.sources) addFlatDisc(soil, s.x, height(s.x, s.z) + 0.06, s.z, L.food.soilRadius ?? SOIL_RADIUS, 20);
    fieldGroup.add(meshOf(soil.geometry(), soilMat, 'soil'));

    // nearest-neighbour chain: from the red gate, always go to the closest source not yet visited
    const paths = new Soup();
    let cur = [L.redWall.gate.x, L.redWall.gate.z];
    const left = L.food.paths === false ? [] : L.food.sources.slice();
    while (left.length) {
      let bi = 0, bd = Infinity;
      left.forEach((s, i) => {
        const d = Math.hypot(s.x - cur[0], s.z - cur[1]);
        if (d < bd) { bd = d; bi = i; }
      });
      const next = left.splice(bi, 1)[0];
      addPath(paths, cur, [next.x, next.z], height);
      cur = [next.x, next.z];
    }
    fieldGroup.add(meshOf(paths.geometry(), pathMat, 'paths'));
  }

  // ---- S box: a yellow outline with a post at each corner and a faint floor tint ----
  {
    const sGroup = groupOf('s-box');
    let poly = L.sBox.polygon.slice();
    const first = poly[0], last = poly[poly.length - 1];
    if (first[0] === last[0] && first[1] === last[1]) poly = poly.slice(0, -1);

    const linePos = [];
    for (const [x, z] of poly) linePos.push(x, height(x, z) + 0.4, z);
    const lineGeo = geo(new THREE.BufferGeometry());
    lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(linePos, 3));
    const line = new THREE.LineLoop(lineGeo, mat(new THREE.LineBasicMaterial({ color: COLOR.sbox })));
    line.name = 's-box-outline';
    sGroup.add(line);

    const postGeo = geo(new THREE.CylinderGeometry(0.15, 0.15, 3, 6));
    postGeo.translate(0, 1.5, 0);
    const posts = new THREE.InstancedMesh(postGeo, mat(new THREE.MeshStandardMaterial({ color: COLOR.sbox })), poly.length);
    posts.name = 's-box-posts';
    const q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1), p = new THREE.Vector3(), m4 = new THREE.Matrix4();
    poly.forEach(([x, z], i) => {
      p.set(x, height(x, z), z);
      posts.setMatrixAt(i, m4.compose(p, q, one));
    });
    posts.instanceMatrix.needsUpdate = true;
    sGroup.add(posts);

    // translucent floor: a fan from the centroid over the polygon
    const cx = poly.reduce((a, pt) => a + pt[0], 0) / poly.length;
    const cz = poly.reduce((a, pt) => a + pt[1], 0) / poly.length;
    const tint = new Soup();
    const c = tint.vertex(cx, height(cx, cz) + 0.1, cz);
    const ids = poly.map(([x, z]) => tint.vertex(x, height(x, z) + 0.1, z));
    for (let i = 0; i < ids.length; i++) tint.tri(c, ids[i], ids[(i + 1) % ids.length]);
    const tintMat = mat(new THREE.MeshBasicMaterial({ color: COLOR.sbox, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide }));
    const tintMesh = new THREE.Mesh(geo(tint.geometry()), tintMat);
    tintMesh.name = 's-box-tint';
    sGroup.add(tintMesh);
  }

  // ---- drawn in the map editor: walls, blocks, ponds, food fields, trees, rocks and signposts ----
  if (['walls', 'blocks', 'ponds', 'foodFields', 'props', 'places'].some((k) => L[k]?.length)) buildDrawn(groupOf('drawn'));

  function buildDrawn(dg) {
    // walls and blocks: the collider's own triangles (one static soup each), in each one's colour
    for (const [list, prefix, fallback] of [[L.walls ?? [], 'wall:', '#8a8f99'], [L.blocks ?? [], 'block:', '#b9a27a']]) {
      for (const item of list) {
        const st = colliders.statics.find((x) => x.id === prefix + item.id);
        if (!st) continue;
        const cg = st.mesh.geometry;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(cg.attributes.position.array), 3));
        g.setIndex(new THREE.BufferAttribute(new Uint32Array(cg.index.array), 1));
        g.computeVertexNormals();
        g.computeBoundingSphere();
        dg.add(meshOf(g, new THREE.MeshStandardMaterial({ color: item.color || fallback, roughness: 0.85, flatShading: true }), st.id));
      }
    }

    // ponds: a flat water surface just under the lowest point of the shore
    for (const pond of L.ponds ?? []) {
      if (!(pond.polygon?.length >= 3)) continue;
      const level = (Number.isFinite(pond.level) ? pond.level : Math.min(...pond.polygon.map(([x, z]) => height(x, z)))) - 0.3;
      const contour = pond.polygon.map(([x, z]) => new THREE.Vector2(x, z));
      const tris = THREE.ShapeUtils.triangulateShape(contour, []);
      const soup = new Soup();
      const ids = pond.polygon.map(([x, z]) => soup.vertex(x, level, z));
      for (const [a, b, c] of tris) soup.tri(ids[a], ids[c], ids[b]);
      const water = meshOf(soup.geometry(), new THREE.MeshStandardMaterial({ color: 0x2f7fb8, roughness: 0.08, metalness: 0.1, transparent: true, opacity: 0.86, side: THREE.DoubleSide }), `pond:${pond.id}`);
      dg.add(water);
    }

    // food fields: tilled soil draped on the ground, in 3 m cells whose middle is inside the field
    const fieldSoup = new Soup();
    for (const f of L.foodFields ?? []) {
      if (!(f.polygon?.length >= 3)) continue;
      const xs = f.polygon.map((p) => p[0]), zs = f.polygon.map((p) => p[1]);
      const C = 3;
      for (let z = Math.min(...zs); z < Math.max(...zs); z += C) {
        for (let x = Math.min(...xs); x < Math.max(...xs); x += C) {
          if (!pointInPoly(f.polygon, x + C / 2, z + C / 2)) continue;
          const v = [[x, z], [x + C, z], [x + C, z + C], [x, z + C]].map(([vx, vz]) => fieldSoup.vertex(vx, height(vx, vz) + 0.07, vz));
          fieldSoup.tri(v[0], v[2], v[1]);
          fieldSoup.tri(v[0], v[3], v[2]);
        }
      }
    }
    if (fieldSoup.i.length) {
      dg.add(meshOf(fieldSoup.geometry(), new THREE.MeshLambertMaterial({ color: 0x7a6440, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }), 'food-fields'));
    }

    // trees, pines and rocks: instanced, sized by s, turned by a hash of the id so they do not all match
    const props = L.props ?? [];
    const q = new THREE.Quaternion(), m4 = new THREE.Matrix4(), p = new THREE.Vector3(), sc = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    const turn = (id) => { let h = 0; for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) | 0; return (Math.abs(h) % 628) / 100; };
    const kinds = {
      tree: [[new THREE.CylinderGeometry(0.3, 0.45, 3, 7).translate(0, 1.5, 0), COLOR.trunk], [new THREE.IcosahedronGeometry(2.4, 1).translate(0, 4.4, 0), COLOR.crown]],
      pine: [[new THREE.CylinderGeometry(0.25, 0.4, 2, 7).translate(0, 1, 0), COLOR.trunk], [new THREE.ConeGeometry(2.2, 6.5, 8).translate(0, 5, 0), 0x2b5a33]],
      rock: [[new THREE.DodecahedronGeometry(1.2, 0).scale(1.3, 0.8, 1).translate(0, 0.45, 0), 0x8a8a86]],
    };
    for (const [kind, parts] of Object.entries(kinds)) {
      const list = props.filter((x) => x.kind === kind);
      if (!list.length) { for (const [g] of parts) g.dispose(); continue; }
      for (const [g, color] of parts) {
        const im = new THREE.InstancedMesh(geo(g), mat(new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.9 })), list.length);
        im.name = `props-${kind}`;
        list.forEach((it, i) => {
          const s = it.s ?? 1;
          p.set(it.x, height(it.x, it.z), it.z);
          im.setMatrixAt(i, m4.compose(p, q.setFromAxisAngle(up, turn(it.id)), sc.set(s, s, s)));
        });
        im.instanceMatrix.needsUpdate = true;
        dg.add(im);
      }
    }

    // signposts for named places: a post and a board
    const places = (L.places ?? []).filter((x) => Number.isFinite(x.x) && Number.isFinite(x.z));
    if (places.length) {
      const post = new THREE.InstancedMesh(geo(new THREE.CylinderGeometry(0.08, 0.1, 2.2, 6).translate(0, 1.1, 0)), mat(new THREE.MeshStandardMaterial({ color: COLOR.trunk })), places.length);
      const board = new THREE.InstancedMesh(geo(new THREE.BoxGeometry(1.4, 0.5, 0.08).translate(0, 1.9, 0)), mat(new THREE.MeshStandardMaterial({ color: 0xd9c39a })), places.length);
      post.name = 'signposts'; board.name = 'signboards';
      places.forEach((it, i) => {
        p.set(it.x, height(it.x, it.z), it.z);
        q.setFromAxisAngle(up, turn(it.id));
        post.setMatrixAt(i, m4.compose(p, q, sc.set(1, 1, 1)));
        board.setMatrixAt(i, m4.compose(p, q, sc.set(1, 1, 1)));
      });
      post.instanceMatrix.needsUpdate = true; board.instanceMatrix.needsUpdate = true;
      dg.add(post, board);
    }
  }

  if (scene) scene.add(group);

  let clock = null;
  let disposed = false;

  return {
    group,
    // the only source of motion: every animated material reads this one number
    setTime(seconds) {
      for (const m of animated) m.uniforms.uTime.value = seconds;
    },
    // shows the first `stock` fruit of a source (0..FRUIT_SLOTS); unknown ids are ignored
    setFoodStock(id, stock) {
      const f = foodIndex.get(id);
      if (!f || !fruitMesh) return;
      const n = Math.max(0, Math.min(FRUIT_SLOTS, Math.floor(stock)));
      const m4 = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      for (let slot = 0; slot < FRUIT_SLOTS; slot++) {
        const k = f.first + slot;
        const s = slot < n ? 1 : 0;
        fruitScale[k] = s;
        fruitMesh.setMatrixAt(k, m4.compose(fruitPos[k], q, new THREE.Vector3(s, s, s)));
      }
      fruitMesh.instanceMatrix.needsUpdate = true;
    },
    markSectionBroken,
    restoreBroken,
    // stores a clock function; tick() then applies its time (the caller decides what the clock is)
    setClockSource(fn) {
      clock = typeof fn === 'function' ? fn : null;
    },
    tick() {
      if (clock) this.setTime(clock());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const o of owned) o.dispose();
      group.removeFromParent();
    },
  };
}
