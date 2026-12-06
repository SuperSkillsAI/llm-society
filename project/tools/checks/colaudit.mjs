// Node-only collision-coverage audit for a zone's baked collision mesh (<id>.col.glb).
//
// Two stages, so ray-geometry noise can't masquerade as a real problem:
//   1. CANDIDATES (rays). From walkable sample points (a 3 m grid, every up-facing walkable surface
//      with 1.8 m of headroom - so interiors and multi-storey floors count, roofs too), cast horizontal
//      rays in 8 directions and compare the VISUAL mesh against the COLLISION mesh:
//        leak     - a visual wall (vertical, opaque, >= ~1 m wide, spanning knee..belly height at BOTH
//                   0.5 m and 0.9 m) within 3 m with no collision hit within visual-distance + 0.3 m.
//        phantom  - a collision hit within 3 m, at both heights, with no visual surface there.
//      False-positive filters: cutout/alpha/glass materials are not walls (never in the visual set);
//      dense scatter (> 2000 instances) is not a wall; thin trims/posts (< 1 m wide) and low curbs
//      (not present at both heights) are not walls; a face seen from behind only counts when its
//      material is double-sided (single-sided back faces are culled, so the player sees through them);
//      ground = every walkable up-facing hit with
//      headroom (not "highest hit", which put samples on canopies and parapets and in solid masses).
//   2. CONFIRMATION (simulation). Each candidate is replayed with the REAL CharacterController against
//      the collision mesh (capsule 0.35 x 1.75, step-up, slopes, ground snap - exactly what the
//      player runs): the capsule is dropped at the sample (start must settle in place, else the sample
//      was inside geometry and is discarded) and walks 4.5 m/s along the ray.
//        leak confirmed    - the capsule ends up >= 0.5 m PAST the visual wall plane.
//        phantom confirmed - the capsule is stopped >= 1.0 m short of where the visual is clear.
//      Gaps narrower than the capsule and step-able lips therefore never count.
// Reported numbers are *spots* (confirmed rays collapsed onto 2 m cells of the wall they hit), i.e.
// "places where you can walk through a wall", not raw ray counts.
//
//   usage: node tools/checks/colaudit.mjs <zoneId|all> [--col-dir <dir>] [--out <file.json>] [--grid <m>]
// --col-dir audits <id>.col.glb from another directory (e.g. a saved baseline) against the current
// visual glb. Default out file: test-runs/reports/colaudit-report.json.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BufferGeometry, BufferAttribute, Ray, Vector3, DoubleSide } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { io, flatten } from '../city-assets/lib.mjs';
import { loadZoneCollider } from '../../server/world/loadCollider.js';
import { CharacterController, CAPSULE } from '../../src/physics/characterController.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../../src/manifest.json', import.meta.url), 'utf8'));
const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const arg = argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--'))) || 'all';
const COL_DIR = opt('--col-dir', fileURLToPath(new URL('../../public/zones/', import.meta.url)));
const OUT = opt('--out', 'test-runs/reports/colaudit-report.json');
const GRID = Number(opt('--grid', 3));   // sample spacing (m)

const isCutout = (prim) => { const m = prim.getMaterial(); return m && m.getAlphaMode() !== 'OPAQUE'; };
const DIRS = [...Array(8)].map((_, i) => { const a = (i / 8) * Math.PI * 2; return [Math.sin(a), Math.cos(a)]; });
const HEIGHTS = [0.5, 0.9];
const RANGE = 3, TOL = 0.3, FAR = RANGE + TOL + 1;
const HALF_WIDTH = 0.5;                  // a wall must still be there 0.5 m to each side of the ray
const WALK = 4.5, DT = 1 / 60;
const SCATTER = 2000;                    // > this many instances of one prim: grass/flower scatter, not a wall
const WALK_COS = Math.cos((50 * Math.PI) / 180);

function buildGeo(soup) {
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(soup.pos, 3));
  geo.setIndex(new BufferAttribute(soup.idx, 1));
  geo.computeBoundingBox();
  geo.boundsTree = new MeshBVH(geo, { maxLeafTris: 10 });
  return geo;
}

function faceNormal(geo, faceIndex, out) {
  const idx = geo.index.array, pos = geo.attributes.position.array;
  const a = idx[faceIndex * 3] * 3, b = idx[faceIndex * 3 + 1] * 3, c = idx[faceIndex * 3 + 2] * 3;
  const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
  const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  out[0] = nx / len; out[1] = ny / len; out[2] = nz / len;
  return out;
}

// every walkable, up-facing surface under (x,z) with room for a standing capsule above it
const _down = new Ray(new Vector3(), new Vector3(0, -1, 0));
const _up = new Ray(new Vector3(), new Vector3(0, 1, 0));
const _n = [0, 0, 0];
function groundLevels(colGeo, x, topY, z) {
  _down.origin.set(x, topY, z);
  const hits = colGeo.boundsTree.raycast(_down, DoubleSide);
  const levels = [];
  hits.sort((a, b) => b.point.y - a.point.y);
  for (const h of hits) {
    if (levels.length && Math.abs(levels[levels.length - 1] - h.point.y) < 0.25) continue;   // same surface twice
    faceNormal(colGeo, h.faceIndex, _n);
    if (Math.abs(_n[1]) < WALK_COS) continue;                                                 // too steep to stand on
    _up.origin.set(x, h.point.y + 0.06, z);
    const ceil = colGeo.boundsTree.raycastFirst(_up, DoubleSide, 0, CAPSULE.height + 0.1);
    if (ceil) continue;                                                                        // no headroom: crevice/under a slab
    levels.push(h.point.y);
  }
  return levels;
}

const _ray = new Ray();
const _dirV = new Vector3();
// first VISIBLE visual hit along (dx,dz) from (x,y,z): { d, vertical, px,py,pz } | null.
// A face seen from behind only counts if its material is double-sided (a single-sided back face is
// culled by the renderer, so the player sees straight through it: not a wall they can see).
function visHit(visGeo, x, y, z, dx, dz) {
  _ray.origin.set(x, y, z); _ray.direction.set(dx, 0, dz);
  const hits = visGeo.boundsTree.raycast(_ray, DoubleSide);
  let best = null;
  for (const h of hits) {
    if (h.distance > FAR || (best && h.distance >= best.distance)) continue;
    faceNormal(visGeo, h.faceIndex, _n);
    if (_n[0] * dx + _n[2] * dz > 0 && !visGeo.userData.ds[h.faceIndex]) continue;
    best = h; best.vertical = Math.abs(_n[1]) < 0.5;
  }
  if (!best) return null;
  // horizontal wall normal, oriented to face the viewer (against the ray)
  faceNormal(visGeo, best.faceIndex, _n);
  let nx = _n[0], nz = _n[2]; const hl = Math.hypot(nx, nz) || 1; nx /= hl; nz /= hl;
  if (nx * dx + nz * dz > 0) { nx = -nx; nz = -nz; }
  return { name: visGeo.userData.runNames[visGeo.userData.runOf[best.faceIndex]], d: best.distance, vertical: best.vertical, px: best.point.x, py: best.point.y, pz: best.point.z, nx, nz };
}
function colHit(colGeo, x, y, z, dx, dz) {
  _ray.origin.set(x, y, z); _ray.direction.set(dx, 0, dz);
  const h = colGeo.boundsTree.raycastFirst(_ray, DoubleSide, 0, FAR);
  return h ? h.distance : null;
}

// ---- stage 2: replay with the real controller ----
const controller = new CharacterController({ radius: CAPSULE.radius, height: CAPSULE.height });
const _state = { position: new Vector3(), velocity: new Vector3(), onGround: false };
const _mv = new Vector3(), _input = { move: _mv, jump: false };
function settle(cols, x, gy, z) {
  _state.position.set(x, gy + CAPSULE.height + 0.03, z); _state.velocity.set(0, 0, 0); _state.onGround = false;
  _mv.set(0, 0, 0);
  const get = () => cols;
  for (let i = 0; i < 20; i++) controller.step(_state, _input, DT, get);
  const moved = Math.hypot(_state.position.x - x, _state.position.z - z);
  return moved < 0.3 && _state.onGround && Math.abs(_state.position.y - CAPSULE.height - gy) < 0.5;
}
// walk from the settled state along (dx,dz) for `secs`; returns progress along the ray (m)
let _cross = 0;   // after walkFrom(..., plane): how far the capsule centre ended up BEYOND the visual wall plane (m)
function walkFrom(cols, x, z, dx, dz, secs, plane = null) {
  _mv.set(dx * WALK, 0, dz * WALK);
  const get = () => cols;
  const n = Math.ceil(secs / DT);
  for (let i = 0; i < n; i++) controller.step(_state, _input, DT, get);
  if (plane) _cross = (_state.position.x - plane.px) * -plane.nx + (_state.position.z - plane.pz) * -plane.nz;
  return (_state.position.x - x) * dx + (_state.position.z - z) * dz;
}

// Independent of the ray stage: random points on the area of vertical visual faces; what share has
// collision geometry within 0.35 m (the capsule radius)? A broad "how much of the visible wall surface
// is actually solid" figure, so a bake fix shows up even when the ray stage finds few discrete holes.
function wallCoverage(visGeo, colGeo, z, N = 40000) {
  const pos = visGeo.attributes.position.array, idx = visGeo.index.array, nf = idx.length / 3;
  const area = new Float64Array(nf); let total = 0;
  for (let f = 0; f < nf; f++) {
    faceNormal(visGeo, f, _n);
    if (Math.abs(_n[1]) >= 0.3) continue;
    const a = idx[f * 3] * 3, b = idx[f * 3 + 1] * 3, c = idx[f * 3 + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    area[f] = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    total += area[f];
  }
  if (!total) return null;
  const cdf = new Float64Array(nf); let acc = 0;
  for (let f = 0; f < nf; f++) { acc += area[f]; cdf[f] = acc; }
  let seed = 12345; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const target = { point: new Vector3(), distance: 0, faceIndex: 0 }, p = new Vector3();
  let covered = 0;
  for (let i = 0; i < N; i++) {
    const t = rnd() * total; let lo = 0, hi = nf - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < t) lo = m + 1; else hi = m; }
    const a = idx[lo * 3] * 3, b = idx[lo * 3 + 1] * 3, c = idx[lo * 3 + 2] * 3;
    let u = rnd(), v = rnd(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
    p.set(pos[a] + u * (pos[b] - pos[a]) + v * (pos[c] - pos[a]), pos[a + 1] + u * (pos[b + 1] - pos[a + 1]) + v * (pos[c + 1] - pos[a + 1]), pos[a + 2] + u * (pos[b + 2] - pos[a + 2]) + v * (pos[c + 2] - pos[a + 2]));
    colGeo.boundsTree.closestPointToPoint(p, target, 0, 0.35);
    if (target.distance <= 0.35) covered++;
  }
  return { wallAreaM2: Math.round(total), coveredPct: +(100 * covered / N).toFixed(1) };
}

async function auditZone(z) {
  const visDoc = await io.read(`public/zones/${z.id}.glb`);
  // flatten() emits faces in prim order, so record each kept prim's double-sidedness as it passes the filter
  const dsRuns = [];
  const visSoup = flatten(visDoc, {
    filter: (node, count, prim) => {
      if (isCutout(prim) || count > SCATTER) return false;
      const I = prim.getIndices(), P = prim.getAttribute('POSITION');
      dsRuns.push([((I ? I.getCount() : P.getCount()) / 3) * count, prim.getMaterial()?.getDoubleSided() ? 1 : 0, node.getName() || node.getMesh()?.getName() || '?']);
      return true;
    },
  });
  // For the phantom test only: ANY visual surface counts as "something is there" - tree trunks, fence
  // rails etc. are alpha-masked in the visual file, so they're not walls we audit for leaks, but a
  // collision hit on them is not an invisible wall either.
  const anySoup = flatten(visDoc, { filter: (node, count, prim) => count <= SCATTER });
  for (let i = 0; i < anySoup.pos.length; i += 3) { anySoup.pos[i] += z.offset[0]; anySoup.pos[i + 1] += z.offset[1]; anySoup.pos[i + 2] += z.offset[2]; }
  const anyGeo = buildGeo(anySoup);
  const ds = new Uint8Array(visSoup.idx.length / 3);
  const runOf = new Uint16Array(ds.length), runNames = [];   // face -> object name (for picking house walls vs terrain etc.)
  { let f = 0, r = 0; for (const [n, v, nm] of dsRuns) { ds.fill(v, f, f + n); runOf.fill(Math.min(r, 65535), f, f + n); runNames.push(nm.replace(/_?lod\d.*$|\d+$/g, '')); f += n; r++; } }
  const [ox, oy, oz] = z.offset;
  for (let i = 0; i < visSoup.pos.length; i += 3) { visSoup.pos[i] += ox; visSoup.pos[i + 1] += oy; visSoup.pos[i + 2] += oz; }
  const visGeo = buildGeo(visSoup);
  visGeo.userData.ds = ds; visGeo.userData.runOf = runOf; visGeo.userData.runNames = runNames;
  const colMesh = await loadZoneCollider(z, { dir: COL_DIR });
  const colGeo = colMesh.geometry;
  const cols = [colMesh];

  const [x0, z0, x1, z1] = z.rect;
  const cand = { leak: 0, phantom: 0 };
  const levelYs = [];
  const wallPool = [], openPool = [];   // positive test cases for tools/checks/_wallcheck.mjs (browser walk tests)
  const leakSpots = new Map(), phantomSpots = new Map();
  let samples = 0, levelsN = 0;
  const spotKey = (x, y, zz) => `${Math.floor(x / 2)},${Math.floor(y / 2)},${Math.floor(zz / 2)}`;

  for (let x = x0 + GRID / 2; x < x1; x += GRID) {
    for (let zz = z0 + GRID / 2; zz < z1; zz += GRID) {
      samples++;
      const levels = groundLevels(colGeo, x, z.top + 20, zz);
      for (const l of levels) levelYs.push(l);
      for (const gy of levels) {
        levelsN++;
        let settled = null;   // lazily: only samples that produce a candidate get simulated
        for (const [dx, dz] of DIRS) {
          const px = -dz, pz = dx;
          const v0 = visHit(visGeo, x, gy + HEIGHTS[0], zz, dx, dz), v1 = visHit(visGeo, x, gy + HEIGHTS[1], zz, dx, dz);
          const c0 = colHit(colGeo, x, gy + HEIGHTS[0], zz, dx, dz), c1 = colHit(colGeo, x, gy + HEIGHTS[1], zz, dx, dz);
          // ---- leak candidate ----
          if (v0 && v1 && v0.vertical && v1.vertical && v0.d <= RANGE && v1.d <= RANGE && Math.abs(v0.d - v1.d) < 0.35) {
            const d = Math.min(v0.d, v1.d);
            const blocked = (c0 != null && c0 <= d + TOL) || (c1 != null && c1 <= d + TOL);
            if (blocked && c0 != null && c1 != null && c1 > 0.6 && Math.abs(c0 - d) < 0.3 && Math.abs(c1 - d) < 0.3 && wallPool.length < 4000) {
              const l = visHit(visGeo, x - dz * HALF_WIDTH, gy + HEIGHTS[1], zz + dx * HALF_WIDTH, dx, dz);
              const r = visHit(visGeo, x + dz * HALF_WIDTH, gy + HEIGHTS[1], zz - dx * HALF_WIDTH, dx, dz);
              if (l && r && l.vertical && r.vertical && Math.abs(l.d - v1.d) < 0.5 && Math.abs(r.d - v1.d) < 0.5) wallPool.push({ x: +x.toFixed(2), y: +gy.toFixed(2), z: +zz.toFixed(2), dir: [dx, dz], dist: +d.toFixed(2), name: v1.name, plane: { px: v1.px, pz: v1.pz, nx: v1.nx, nz: v1.nz } });
            }
            if (!blocked) {
              // wide enough to be a wall, not a post: still there half a metre to each side
              const l = visHit(visGeo, x + px * HALF_WIDTH, gy + HEIGHTS[1], zz + pz * HALF_WIDTH, dx, dz);
              const r = visHit(visGeo, x - px * HALF_WIDTH, gy + HEIGHTS[1], zz - pz * HALF_WIDTH, dx, dz);
              if (l && r && l.vertical && r.vertical && Math.abs(l.d - v1.d) < 0.5 && Math.abs(r.d - v1.d) < 0.5) {
                cand.leak++;
                if (settled == null) settled = settle(cols, x, gy, zz);
                if (settled) {
                  const sx = _state.position.x, sy = _state.position.y, sz = _state.position.z;
                  const prog = walkFrom(cols, sx, sz, dx, dz, (d + 2) / WALK, v1);
                  _state.position.set(sx, sy, sz); _state.velocity.set(0, 0, 0); _state.onGround = true;
                  if (_cross >= 0.5) {
                    const k = spotKey(v1.px, v1.py, v1.pz);
                    if (!leakSpots.has(k)) leakSpots.set(k, { x: +x.toFixed(1), y: +gy.toFixed(2), z: +zz.toFixed(1), dir: [+dx.toFixed(2), +dz.toFixed(2)], dist: +d.toFixed(2), wall: [+v1.px.toFixed(1), +v1.py.toFixed(1), +v1.pz.toFixed(1)], through: +_cross.toFixed(2), n: 0 });
                    leakSpots.get(k).n++;
                  }
                }
              }
            }
          }
          // ---- opening (doorway / gap between walls) test case: walls close on both sides, clear ahead and behind ----
          if (openPool.length < 4000 && DIRS.indexOf(DIRS.find((q) => q[0] === dx && q[1] === dz)) < 4) {
            const sl = visHit(visGeo, x, gy + HEIGHTS[1], zz, -dz, dx), sr = visHit(visGeo, x, gy + HEIGHTS[1], zz, dz, -dx);
            if (sl && sr && sl.vertical && sr.vertical && sl.d <= 0.9 && sr.d <= 0.9 && sl.d + sr.d >= 0.9) {
              const f1 = visHit(visGeo, x, gy + HEIGHTS[1], zz, dx, dz), b1 = visHit(visGeo, x, gy + HEIGHTS[1], zz, -dx, -dz);
              const f0 = visHit(visGeo, x, gy + 0.3, zz, dx, dz), fh = visHit(visGeo, x, gy + 1.7, zz, dx, dz);
              const clear = (v) => !v || v.d > 2.5;
              if (clear(f1) && clear(b1) && clear(f0) && clear(fh)) openPool.push({ x: +x.toFixed(2), y: +gy.toFixed(2), z: +zz.toFixed(2), dir: [dx, dz], gap: +(sl.d + sr.d).toFixed(2) });
            }
          }
          // ---- phantom candidate ----
          if (c0 != null && c1 != null && c0 <= RANGE && c1 <= RANGE && Math.abs(c0 - c1) < 0.35) {
            const cd = Math.min(c0, c1);
            const vcl = (v) => (v ? v.d : Infinity);
            const visClear = Math.min(vcl(v0), vcl(v1));
            _ray.origin.set(x, gy + HEIGHTS[1], zz); _ray.direction.set(dx, 0, dz);
            if (visClear > cd + TOL && !anyGeo.boundsTree.raycastFirst(_ray, DoubleSide, Math.max(0, cd - TOL), cd + TOL)) {
              cand.phantom++;
              if (settled == null) settled = settle(cols, x, gy, zz);
              if (settled) {
                const sx = _state.position.x, sy = _state.position.y, sz = _state.position.z;
                const clear = Math.min(visClear, FAR);
                const prog = walkFrom(cols, sx, sz, dx, dz, (clear + 0.3) / WALK);
                _state.position.set(sx, sy, sz); _state.velocity.set(0, 0, 0); _state.onGround = true;
                if (prog < clear - 1.0) {
                  _ray.origin.set(x, gy + HEIGHTS[1], zz); _ray.direction.set(dx, 0, dz);
                  const hx = x + dx * cd, hz = zz + dz * cd;
                  const k = spotKey(hx, gy + 0.9, hz);
                  if (!phantomSpots.has(k)) phantomSpots.set(k, { x: +x.toFixed(1), y: +gy.toFixed(2), z: +zz.toFixed(1), dir: [+dx.toFixed(2), +dz.toFixed(2)], dist: +cd.toFixed(2), stoppedAt: +prog.toFixed(2), visibleClearTo: +clear.toFixed(2), n: 0 });
                  phantomSpots.get(k).n++;
                }
              }
            }
          }
        }
      }
    }
  }
  const pick = (pool, n) => { const out = []; const step = Math.max(1, Math.floor(pool.length / n)); for (let i = 0; i < pool.length && out.length < n; i += step) out.push(pool[i]); return out; };
  const simCase = (t, secs) => {
    if (!settle(cols, t.x, t.y, t.z)) return null;
    const sx = _state.position.x, sz = _state.position.z;
    const prog = +walkFrom(cols, sx, sz, t.dir[0], t.dir[1], secs, t.plane).toFixed(2);
    return t.plane ? +_cross.toFixed(2) : prog;   // walls: centre distance beyond the plane (<0 = blocked); openings: progress (m)
  };
  levelYs.sort((a, b) => a - b);
  const medY = levelYs[levelYs.length >> 1] ?? 0;
  const nearLevel = (t) => Math.abs(t.y - medY) < 3;   // typical walking level; cliffs/rims/roofs excluded from the browser test sets
  const wallPoolN = wallPool.filter(nearLevel), openPoolN = openPool.filter(nearLevel);
  // variety: round-robin across object names, structures (walls/houses/fences) before terrain
  const byName = new Map(); for (const t of wallPoolN) { if (!byName.has(t.name)) byName.set(t.name, []); byName.get(t.name).push(t); }
  const struct = (n) => /wall|corner|door|gable|duvar|pillar|building|fence|stone|merged|house|roof|çat|beam|bollard|extrude|cone/i.test(n) && !/landscape/i.test(n);
  const names = [...byName.keys()].sort((a, b) => struct(b) - struct(a) || byName.get(b).length - byName.get(a).length);
  const picked = [];
  for (let round = 0; picked.length < 14 && round < 4; round++) for (const n of names) { const arr = byName.get(n); const t = arr[Math.floor((arr.length * (round + 0.5)) / 4)]; if (t && !picked.includes(t)) picked.push(t); if (picked.length >= 14) break; }
    const wallTests = picked.map((t) => ({ ...t, sim: simCase(t, (t.dist + 2) / WALK) })).filter((t) => t.sim != null);
  const openTests = pick(openPoolN, 14).map((t) => ({ ...t, sim: simCase(t, 6 / WALK) })).filter((t) => t.sim != null);
  const coverage = wallCoverage(visGeo, colGeo, z);
  visGeo.boundsTree = null; anyGeo.boundsTree = null; colGeo.boundsTree = null;   // help GC before the next zone
  const leaks = [...leakSpots.values()].sort((a, b) => b.n - a.n), phantoms = [...phantomSpots.values()].sort((a, b) => b.n - a.n);
  return { id: z.id, name: z.name, samples, levels: levelsN, candidates: cand, wallCoverage: coverage, leakCount: leaks.length, phantomCount: phantoms.length, leaks, phantoms, wallPoolSize: wallPool.length, openPoolSize: openPool.length, wallTests, openTests };
}

const targets = arg === 'all' ? manifest.zones : manifest.zones.filter((z) => z.id === arg);
if (!targets.length) { console.error(`unknown zone ${arg}`); process.exit(1); }

const report = [];
for (const z of targets) {
  const t0 = Date.now();
  const r = await auditZone(z);
  report.push(r);
  console.log(`${z.id.padEnd(14)} leak spots=${r.leakCount}  phantom spots=${r.phantomCount}  wall-surface coverage=${r.wallCoverage ? r.wallCoverage.coveredPct + '%' : 'n/a'}  (openings ${r.openPoolSize}, wall rays ${r.wallPoolSize}; candidate rays leak ${r.candidates.leak} / phantom ${r.candidates.phantom}; ${r.levels} walkable levels, ${Date.now() - t0}ms)`);
  for (const l of r.leaks.slice(0, 5)) console.log('  leak   ', JSON.stringify(l));
  for (const p of r.phantoms.slice(0, 5)) console.log('  phantom', JSON.stringify(p));
}
fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
console.log(`full report -> ${OUT}`);
