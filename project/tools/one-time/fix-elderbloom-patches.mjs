// Find and remove the dark triangles beside Elderbloom's entrance pass in the baked visual GLB.
// --diagnose: reads public/zones/elderbloom.glb, prints the counts and writes tools/seam-diagnosis.json.
// --apply:    reads the backup (tools/backups/elderbloom.glb.before-patch), applies the fix rules,
//             checks that every POSITION array is bit-identical, then replaces the visual GLB.
// Collision, layout, navmesh and zone placement are never touched.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io, mul, instanceMatrices, MeshoptEncoder } from '../city-assets/lib.mjs';
import { meshopt } from '@gltf-transform/functions';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const W = path.resolve(HERE, '..', '..');
const GLB = path.join(W, 'public/zones/elderbloom.glb');
const BACKUP = path.join(W, 'tools/backups/elderbloom.glb.before-patch');
const TMP = path.join(W, 'tools/backups/elderbloom.glb.patching');
const DIAG = path.join(W, 'tools/seam-diagnosis.json');

// The GLB is in zone-local space. The runtime places the zone scene at manifest.offset with no scale
// (src/zones.js: g.scene.position.set(...z.offset)), so world = offset + node world matrix.
const ZONE_OFFSET = JSON.parse(fs.readFileSync(path.join(W, 'src/manifest.json'), 'utf8'))
  .zones.find(z => z.id === 'elderbloom').offset;

const BOX = { x0: 600, x1: 700, z0: -90, z1: -20 };          // world metres, x and z only
const MARGIN = 30;
const EXP = { x0: BOX.x0 - MARGIN, x1: BOX.x1 + MARGIN, z0: BOX.z0 - MARGIN, z1: BOX.z1 + MARGIN };
const DARK = 0.15;            // a colour is dark when r, g and b are all below this
const DEGEN_AREA = 1e-6;      // m^2
const SIZE_TOL = 0.15;        // allowed size change of the patched file
const FALLBACK_COLOR = [0.4, 0.45, 0.3];
const FALLBACK_NORMAL = [0, 1, 0];

const mode = process.argv.slice(2);
const DIAGNOSE = mode.includes('--diagnose');
const APPLY = mode.includes('--apply');
if (DIAGNOSE === APPLY) {
  console.error('use exactly one of --diagnose or --apply');
  process.exit(2);
}

// ---------- small geometry helpers ----------
const applyM = (m, x, y, z) => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
];

// Normal transform = inverse transpose of the upper 3x3 (cofactor matrix over det); returns unit vectors.
function normalXform(m) {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
  const C = [
    e * i - h * f, -(b * i - h * c), b * f - e * c,
    -(d * i - g * f), a * i - g * c, -(a * f - d * c),
    d * h - g * e, -(a * h - g * b), a * e - d * b,
  ];
  const det = a * C[0] + d * C[1] + g * C[2];
  const s = det < 0 ? -1 : 1;
  return (x, y, z) => {
    const nx = s * (C[0] * x + C[1] * y + C[2] * z);
    const ny = s * (C[3] * x + C[4] * y + C[5] * z);
    const nz = s * (C[6] * x + C[7] * y + C[8] * z);
    const l = Math.hypot(nx, ny, nz) || 1;
    return [nx / l, ny / l, nz / l];
  };
}

const overlapsBox = (w0, w1, w2, b) => {
  const x0 = Math.min(w0[0], w1[0], w2[0]), x1 = Math.max(w0[0], w1[0], w2[0]);
  const z0 = Math.min(w0[2], w1[2], w2[2]), z1 = Math.max(w0[2], w1[2], w2[2]);
  return x1 >= b.x0 && x0 <= b.x1 && z1 >= b.z0 && z0 <= b.z1;
};

// Every element as plain numbers (getElement returns normalized values for normalized integer accessors).
function readAll(acc) {
  const n = acc.getCount(), k = acc.getElementSize(), out = new Float64Array(n * k), el = new Array(k);
  for (let v = 0; v < n; v++) {
    acc.getElement(v, el);
    for (let j = 0; j < k; j++) out[v * k + j] = el[j];
  }
  return { data: out, k };
}

function readIdx(prim) {
  const I = prim.getIndices();
  if (I) return Uint32Array.from(I.getArray());
  const n = prim.getAttribute('POSITION').getCount();
  return Uint32Array.from({ length: n }, (_, i) => i);
}

const r4 = v => Math.round(v * 1e4) / 1e4;

// ---------- collecting primitives with their world instances ----------
function collect(doc) {
  const recs = [];
  const byPrim = new Map();
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const M = node.getWorldMatrix().slice();
    // translation-only zone offset: adds to the translation column of the world matrix
    M[12] += ZONE_OFFSET[0]; M[13] += ZONE_OFFSET[1]; M[14] += ZONE_OFFSET[2];
    const insts = instanceMatrices(node);
    const name = node.getName() || '(unnamed)';
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4 || !prim.getAttribute('POSITION')) continue;
      let rec = byPrim.get(prim);
      if (!rec) {
        rec = { prim, id: recs.length, nodes: [], insts: [], mat: prim.getMaterial() };
        byPrim.set(prim, rec);
        recs.push(rec);
      }
      if (!rec.nodes.includes(name)) rec.nodes.push(name);
      for (const inst of insts) {
        const m = inst ? mul(M, inst) : M;
        rec.insts.push({ name, m, nx: normalXform(m) });
      }
    }
  }
  return recs;
}

function loadPrim(rec) {
  const { prim } = rec;
  const P = readAll(prim.getAttribute('POSITION'));
  const N = prim.getAttribute('NORMAL'), C = prim.getAttribute('COLOR_0'), T = prim.getAttribute('TEXCOORD_0');
  const idx = readIdx(prim);
  return {
    pos: P.data,
    nv: P.data.length / 3,
    idx,
    nt: idx.length / 3,
    nrm: N ? readAll(N).data : null,
    col: C ? readAll(C) : null,
    uv: T ? readAll(T).data : null,
  };
}

// ---------- classification over a box (world x/z) ----------
// Counts are per (instance, triangle) for b and c, and per distinct local vertex for a, d and f.
function classify(rec, d, box) {
  const { pos, nrm, idx, nt, nv, uv, col } = d;
  const triIn = new Uint8Array(nt), triFlip = new Uint8Array(nt), vertIn = new Uint8Array(nv);
  const out = { triBox: 0, flipped: 0, degenerate: 0, worst: [], triIn, triFlip, vertIn };
  const isZero = v => {
    if (!nrm) return false;
    const x = nrm[3 * v], y = nrm[3 * v + 1], z = nrm[3 * v + 2];
    return !(Math.hypot(x, y, z) > 1e-9);
  };
  const isDark = v => {
    if (!col) return false;
    for (let j = 0; j < 3; j++) if (!(col.data[col.k * v + j] < DARK)) return false;
    return true;
  };
  const uvOut = (v) => {
    if (!uv) return false;
    for (let j = 0; j < 2; j++) { const q = uv[2 * v + j]; if (!(q >= -1e-4 && q <= 1 + 1e-4)) return true; }
    return false;
  };
  for (const inst of rec.insts) {
    const { m, nx, name } = inst;
    for (let t = 0; t < nt; t++) {
      const i0 = idx[3 * t], i1 = idx[3 * t + 1], i2 = idx[3 * t + 2];
      const w0 = applyM(m, pos[3 * i0], pos[3 * i0 + 1], pos[3 * i0 + 2]);
      const w1 = applyM(m, pos[3 * i1], pos[3 * i1 + 1], pos[3 * i1 + 2]);
      const w2 = applyM(m, pos[3 * i2], pos[3 * i2 + 1], pos[3 * i2 + 2]);
      if (!overlapsBox(w0, w1, w2, box)) continue;
      out.triBox++;
      triIn[t] = 1;
      vertIn[i0] = 1; vertIn[i1] = 1; vertIn[i2] = 1;
      const ux = w1[0] - w0[0], uy = w1[1] - w0[1], uz = w1[2] - w0[2];
      const vx = w2[0] - w0[0], vy = w2[1] - w0[1], vz = w2[2] - w0[2];
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      const len = Math.hypot(cx, cy, cz);
      const degen = len / 2 < DEGEN_AREA ? 1 : 0;
      if (degen) out.degenerate++;
      let flip = 0;
      if (nrm && len > 0) {
        const fx = cx / len, fy = cy / len, fz = cz / len;
        const a0 = nx(nrm[3 * i0], nrm[3 * i0 + 1], nrm[3 * i0 + 2]);
        const a1 = nx(nrm[3 * i1], nrm[3 * i1 + 1], nrm[3 * i1 + 2]);
        const a2 = nx(nrm[3 * i2], nrm[3 * i2 + 1], nrm[3 * i2 + 2]);
        const ax = (a0[0] + a1[0] + a2[0]) / 3, ay = (a0[1] + a1[1] + a2[1]) / 3, az = (a0[2] + a1[2] + a2[2]) / 3;
        // face points down, vertex normals point up, and the two disagree = flipped winding
        if (fy < -0.2 && ay > 0 && fx * ax + fy * ay + fz * az < 0) { flip = 1; out.flipped++; triFlip[t] = 1; }
      }
      const zc = (isZero(i0) ? 1 : 0) + (isZero(i1) ? 1 : 0) + (isZero(i2) ? 1 : 0);
      const dc = (isDark(i0) ? 1 : 0) + (isDark(i1) ? 1 : 0) + (isDark(i2) ? 1 : 0);
      const uo = uvOut(i0) || uvOut(i1) || uvOut(i2) ? 1 : 0;
      const score = 10 * flip + 5 * zc + 3 * dc + 2 * degen + uo;
      if (score > 0) {
        out.worst.push({
          node: name, primId: rec.id, tri: t, score, flippedWinding: !!flip, zeroNormalVerts: zc,
          darkVerts: dc, degenerate: !!degen, uvOutside01: !!uo,
          centroidWorld: [(w0[0] + w1[0] + w2[0]) / 3, (w0[1] + w1[1] + w2[1]) / 3, (w0[2] + w1[2] + w2[2]) / 3].map(r4),
        });
        if (out.worst.length > 400) { out.worst.sort((p, q) => q.score - p.score); out.worst.length = 100; }
      }
    }
  }
  let zeroN = 0, darkN = 0;
  const uvMin = [Infinity, Infinity], uvMax = [-Infinity, -Infinity];
  for (let v = 0; v < nv; v++) {
    if (!vertIn[v]) continue;
    if (isZero(v)) zeroN++;
    if (isDark(v)) darkN++;
    if (uv) for (let j = 0; j < 2; j++) { const q = uv[2 * v + j]; if (q < uvMin[j]) uvMin[j] = q; if (q > uvMax[j]) uvMax[j] = q; }
  }
  out.zeroNormalVerts = zeroN;
  out.darkVerts = darkN;
  out.uvMin = uv && isFinite(uvMin[0]) ? uvMin.map(r4) : null;
  out.uvMax = uv && isFinite(uvMax[0]) ? uvMax.map(r4) : null;
  return out;
}

function summarize(rec, d, c) {
  const mat = rec.mat;
  return {
    id: rec.id,
    nodes: rec.nodes,
    material: mat ? (mat.getName() || '(unnamed material)') : '(none)',
    baseColorFactor: mat ? mat.getBaseColorFactor().map(r4) : null,
    baseColorTexture: !!(mat && mat.getBaseColorTexture()),
    instances: rec.insts.length,
    triangles: d.nt,
    triInBox: c.triBox,
    a_zeroNormalVerts: c.zeroNormalVerts,
    b_flippedWindingTris: c.flipped,
    c_degenerateTris: c.degenerate,
    d_darkColourVerts: c.darkVerts,
    f_uvMin: c.uvMin,
    f_uvMax: c.uvMax,
    hasNormals: !!d.nrm,
    hasColor0: !!d.col,
    hasTexcoord0: !!d.uv,
  };
}

function runDiagnosis(recs, box) {
  const prims = [], worst = [];
  for (const rec of recs) {
    const d = loadPrim(rec);
    const c = classify(rec, d, box);
    prims.push(summarize(rec, d, c));
    for (const w of c.worst) worst.push(w);
  }
  worst.sort((p, q) => q.score - p.score);
  return { prims, worstTriangles: worst.slice(0, 10) };
}

function printTable(res, title) {
  console.log(`\n== ${title} ==`);
  const rows = res.prims.filter(p => p.triInBox > 0).map(p => ({
    id: p.id,
    nodes: p.nodes.join(',').slice(0, 34),
    material: p.material.slice(0, 22),
    baseColor: p.baseColorFactor ? p.baseColorFactor.slice(0, 3).join('/') : '-',
    tex: p.baseColorTexture ? 'Y' : 'N',
    tris: p.triangles,
    inBox: p.triInBox,
    a_zeroN: p.a_zeroNormalVerts,
    b_flip: p.b_flippedWindingTris,
    c_degen: p.c_degenerateTris,
    d_dark: p.d_darkColourVerts,
    uvMin: p.f_uvMin ? p.f_uvMin.join('/') : '-',
    uvMax: p.f_uvMax ? p.f_uvMax.join('/') : '-',
  }));
  if (rows.length) console.table(rows); else console.log('(no primitive has triangles in the box)');
  console.log(`primitives with triangles in the box: ${rows.length} of ${res.prims.length}`);
  console.log('10 worst triangles (world centroid):');
  if (!res.worstTriangles.length) console.log('  none (score 0 everywhere)');
  for (const w of res.worstTriangles) {
    console.log(`  ${w.node} prim#${w.primId} tri ${w.tri} score ${w.score} flipped=${w.flippedWinding} zeroN=${w.zeroNormalVerts} dark=${w.darkVerts} degen=${w.degenerate} uvOut=${w.uvOutside01} at [${w.centroidWorld.join(', ')}]`);
  }
}

// Which fix rules the expanded box triggers. The rules are per primitive; (c) and (f) are report only.
function rulesFor(recs) {
  const matched = [];
  let flips = 0, zeros = 0, darks = 0;
  const jobs = [];
  for (const rec of recs) {
    const d = loadPrim(rec);
    const e = classify(rec, d, EXP);
    const nFlip = e.triFlip.reduce((s, x) => s + x, 0);
    flips += nFlip; zeros += e.zeroNormalVerts; darks += e.darkVerts;
    if (nFlip || e.zeroNormalVerts || e.darkVerts) jobs.push({ rec, d, e, nFlip });
  }
  if (flips) matched.push(`b (flipped winding, ${flips} triangles in expanded box)`);
  if (zeros) matched.push(`a (zero/NaN normals, ${zeros} vertices in expanded box)`);
  if (darks) matched.push(`d (dark vertex colours, ${darks} vertices in expanded box)`);
  return { matched, jobs };
}

// ---------- --diagnose ----------
async function diagnose() {
  const doc = await io.read(GLB);
  const recs = collect(doc);
  const res = runDiagnosis(recs, BOX);
  const { matched } = rulesFor(recs);
  printTable(res, `diagnosis of ${path.relative(W, GLB)} (box x 600..700, z -90..-20)`);
  console.log('\nrules matched (expanded box, 30 m margin):', matched.length ? matched.join('; ') : 'NONE');
  const report = {
    file: path.relative(W, GLB),
    bytes: fs.statSync(GLB).size,
    box: BOX,
    expandedBox: EXP,
    rulesMatched: matched,
    ...res,
  };
  fs.writeFileSync(DIAG, JSON.stringify(report, null, 2) + '\n');
  console.log(`wrote ${path.relative(W, DIAG)}`);
}

// ---------- --apply ----------
function assertUnshared(acc, what) {
  const users = acc.listParents().filter(p => p.propertyType === 'Primitive');
  if (users.length > 1) throw new Error(`${what} accessor is shared by ${users.length} primitives; refusing to edit it`);
}

// Flip the winding of the flagged triangles by swapping the 2nd and 3rd index.
// Copy-on-write: the index accessor may be shared by other primitives (seen: 9), so this primitive
// gets its own copy and the shared accessor is left as it is.
function swapTris(doc, prim, flags, nt) {
  const I = prim.getIndices();
  const arr = I ? I.getArray().slice() : Uint32Array.from({ length: nt * 3 }, (_, i) => i);
  for (let t = 0; t < nt; t++) if (flags[t]) { const q = arr[3 * t + 1]; arr[3 * t + 1] = arr[3 * t + 2]; arr[3 * t + 2] = q; }
  const buf = (I || prim.getAttribute('POSITION')).getBuffer();
  prim.setIndices(doc.createAccessor().setType('SCALAR').setArray(arr).setBuffer(buf));
}

const inExpandedAnyInstance = (rec, pos, v) => {
  for (const { m } of rec.insts) {
    const w = applyM(m, pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]);
    if (w[0] >= EXP.x0 && w[0] <= EXP.x1 && w[2] >= EXP.z0 && w[2] <= EXP.z1) return true;
  }
  return false;
};

// Vertex normals inside the expanded box = area-weighted average of the face normals of every triangle
// that uses the same position (positions matched after rounding to 1e-4 m, so duplicated seams agree).
function recomputeNormals(job, tally) {
  const { rec, d } = job;
  const { pos, nv, idx, nt } = d;
  const N = rec.prim.getAttribute('NORMAL');
  assertUnshared(N, 'normal');
  const keyOf = new Int32Array(nv);
  const ids = new Map();
  for (let v = 0; v < nv; v++) {
    const k = `${Math.round(pos[3 * v] * 1e4)},${Math.round(pos[3 * v + 1] * 1e4)},${Math.round(pos[3 * v + 2] * 1e4)}`;
    let id = ids.get(k);
    if (id === undefined) { id = ids.size; ids.set(k, id); }
    keyOf[v] = id;
  }
  const sum = new Float64Array(ids.size * 3), used = new Uint8Array(ids.size);
  for (let t = 0; t < nt; t++) {
    const a = idx[3 * t], b = idx[3 * t + 1], c = idx[3 * t + 2];
    const ux = pos[3 * b] - pos[3 * a], uy = pos[3 * b + 1] - pos[3 * a + 1], uz = pos[3 * b + 2] - pos[3 * a + 2];
    const vx = pos[3 * c] - pos[3 * a], vy = pos[3 * c + 1] - pos[3 * a + 1], vz = pos[3 * c + 2] - pos[3 * a + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    for (const v of [a, b, c]) {
      const k = keyOf[v];
      sum[3 * k] += cx; sum[3 * k + 1] += cy; sum[3 * k + 2] += cz;
      used[k] = 1;
    }
  }
  for (let v = 0; v < nv; v++) {
    if (!inExpandedAnyInstance(rec, pos, v)) continue;
    const k = keyOf[v];
    if (!used[k]) continue;
    const x = sum[3 * k], y = sum[3 * k + 1], z = sum[3 * k + 2];
    const l = Math.hypot(x, y, z);
    let n;
    if (l > 0) n = [x / l, y / l, z / l];
    else { n = FALLBACK_NORMAL; tally.normalFallback++; }
    N.setElement(v, n);
    tally.normalsSet++;
  }
}

// Dark vertices inside the expanded box get the average colour of their non-dark neighbours.
function fixDarkColours(job, tally) {
  const { rec, d, e } = job;
  const { nv, idx, nt, col } = d;
  const C = rec.prim.getAttribute('COLOR_0');
  assertUnshared(C, 'colour');
  const isDark = v => {
    for (let j = 0; j < 3; j++) if (!(col.data[col.k * v + j] < DARK)) return false;
    return true;
  };
  const need = new Uint8Array(nv);
  for (let v = 0; v < nv; v++) if (e.vertIn[v] && isDark(v)) need[v] = 1;
  const nb = new Map();
  for (let t = 0; t < nt; t++) {
    const tri = [idx[3 * t], idx[3 * t + 1], idx[3 * t + 2]];
    for (const v of tri) {
      if (!need[v]) continue;
      let s = nb.get(v);
      if (!s) { s = new Set(); nb.set(v, s); }
      for (const w of tri) if (w !== v) s.add(w);
    }
  }
  for (let v = 0; v < nv; v++) {
    if (!need[v]) continue;
    let r = 0, g = 0, bl = 0, cnt = 0;
    for (const w of nb.get(v) || []) {
      if (isDark(w)) continue;
      r += col.data[col.k * w]; g += col.data[col.k * w + 1]; bl += col.data[col.k * w + 2];
      cnt++;
    }
    let c;
    if (cnt) c = [r / cnt, g / cnt, bl / cnt];
    else { c = FALLBACK_COLOR; tally.colourFallback++; }
    const el = new Array(col.k);
    C.getElement(v, el);
    el[0] = c[0]; el[1] = c[1]; el[2] = c[2];
    C.setElement(v, el);
    tally.coloursSet++;
  }
}

// Positions of every primitive in traversal order, used to prove the vertex positions did not change.
function positionSnapshot(doc) {
  const out = [];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    for (const prim of mesh.listPrimitives()) {
      const P = prim.getAttribute('POSITION');
      out.push({ node: node.getName(), arr: P ? P.getArray().slice() : null });
    }
  }
  return out;
}

function comparePositions(a, b) {
  if (a.length !== b.length) return { identical: false, why: `primitive count ${a.length} vs ${b.length}` };
  let diffCount = 0, maxDiff = 0, compared = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i].node !== b[i].node) return { identical: false, why: `node order differs at ${i}` };
    const x = a[i].arr, y = b[i].arr;
    if (!x && !y) continue;
    if (!x || !y || x.length !== y.length) return { identical: false, why: `position array mismatch at ${i}` };
    for (let k = 0; k < x.length; k++) {
      const dd = Math.abs(x[k] - y[k]);
      if (!(dd === 0)) { diffCount++; if (!(dd <= maxDiff)) maxDiff = dd; }
    }
    compared++;
  }
  return { identical: diffCount === 0, maxAbsDiff: maxDiff, primitivesCompared: compared, differingValues: diffCount };
}

async function apply() {
  const src = await io.read(BACKUP);
  const recs = collect(src);
  const before = runDiagnosis(recs, BOX);
  printTable(before, 'before (backup) diagnosis, box x 600..700, z -90..-20');

  const { matched, jobs } = rulesFor(recs);
  console.log('\nrules matched (expanded box):', matched.length ? matched.join('; ') : 'NONE');
  if (!jobs.length) {
    console.log('no fix rule matched; nothing written. The dark patches are not explained by (a), (b) or (d).');
    process.exit(3);
  }
  const snapshot = positionSnapshot(src);
  const tally = { flipTris: 0, normalsSet: 0, normalFallback: 0, coloursSet: 0, colourFallback: 0 };
  const fixedIds = [];
  for (const job of jobs) {
    const { rec } = job;
    fixedIds.push(rec.id);
    // 1. winding first, so the averaged normals in step 2 follow the corrected triangles
    if (job.nFlip) {
      swapTris(src, rec.prim, job.e.triFlip, job.d.nt);
      tally.flipTris += job.nFlip;
      job.d.idx = readIdx(rec.prim);
    }
    // 2. normals for vertices in the expanded box (only primitives with zero/NaN normals)
    if (job.e.zeroNormalVerts > 0) recomputeNormals(job, tally);
    // 3. dark vertex colours
    if (job.e.darkVerts > 0) fixDarkColours(job, tally);
  }
  console.log(`applied: flipped triangles ${tally.flipTris}, normals set ${tally.normalsSet} (fallback ${tally.normalFallback}), colours set ${tally.coloursSet} (fallback ${tally.colourFallback})`);

  await src.transform(meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  await io.write(TMP, src);

  const out = await io.read(TMP);
  const cmp = comparePositions(snapshot, positionSnapshot(out));
  console.log(`positions identical: ${cmp.identical}  (max abs diff ${cmp.maxAbsDiff ?? 'n/a'}, primitives compared ${cmp.primitivesCompared ?? 0}${cmp.why ? ', ' + cmp.why : ''})`);

  const after = runDiagnosis(collect(out), BOX);
  printTable(after, 'after (patched, temp file) diagnosis, box x 600..700, z -90..-20');
  console.log('\nbefore / after counts for the fixed primitives (a zeroN, b flip, c degen, d dark):');
  for (const id of fixedIds) {
    const b = before.prims[id], a = after.prims[id];
    console.log(`  prim ${id} ${b.nodes.join(',')}: a ${b.a_zeroNormalVerts}->${a.a_zeroNormalVerts}  b ${b.b_flippedWindingTris}->${a.b_flippedWindingTris}  c ${b.c_degenerateTris}->${a.c_degenerateTris}  d ${b.d_darkColourVerts}->${a.d_darkColourVerts}`);
  }
  const fixedAfterZero = fixedIds.every(id => after.prims[id].a_zeroNormalVerts === 0 && after.prims[id].b_flippedWindingTris === 0 && after.prims[id].d_darkColourVerts === 0);

  const sizeBefore = fs.statSync(BACKUP).size, sizeAfter = fs.statSync(TMP).size;
  const change = (sizeAfter - sizeBefore) / sizeBefore;
  console.log(`size before ${sizeBefore} bytes, after ${sizeAfter} bytes, change ${(change * 100).toFixed(2)} %`);

  const ok = cmp.identical && fixedAfterZero && Math.abs(change) <= SIZE_TOL;
  fs.writeFileSync(DIAG, JSON.stringify({
    mode: 'apply', box: BOX, expandedBox: EXP, rulesMatched: matched, applied: tally,
    before: { prims: before.prims, worstTriangles: before.worstTriangles },
    after: { prims: after.prims, worstTriangles: after.worstTriangles },
    positionsIdentical: cmp, sizeBefore, sizeAfter, fixedPrimIds: fixedIds, fixedAfterZero,
  }, null, 2) + '\n');
  if (!ok) {
    fs.unlinkSync(TMP);
    console.log(`gate failed (positions ${cmp.identical}, fixed-after-zero ${fixedAfterZero}, size ${(change * 100).toFixed(2)} %); visual GLB left unchanged`);
    process.exit(4);
  }
  fs.renameSync(TMP, GLB);
  console.log(`wrote ${path.relative(W, GLB)}`);
}

if (DIAGNOSE) await diagnose();
else await apply();
