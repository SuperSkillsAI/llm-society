// Shared helpers for the zone pipeline: IO, matrix math, geometry flattening.
import { NodeIO, Document } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);

export { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier };

export const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });

// ---- 4x4 column-major matrix math (same layout as glTF / three.js) ----
export function mul(a, b) {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}
export function compose(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q, x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}
const apply = (m, x, y, z) => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
];

// Every instance matrix of a node (1 if not GPU-instanced).
export function instanceMatrices(node) {
  const inst = node.getExtension('EXT_mesh_gpu_instancing');
  if (!inst) return [null];
  const T = inst.getAttribute('TRANSLATION'), R = inst.getAttribute('ROTATION'), S = inst.getAttribute('SCALE');
  const n = (T || R || S).getCount(), out = [];
  for (let i = 0; i < n; i++) {
    out.push(compose(T ? T.getElement(i, [0, 0, 0]) : undefined, R ? R.getElement(i, [0, 0, 0, 1]) : undefined, S ? S.getElement(i, [1, 1, 1]) : undefined));
  }
  return out;
}

// Bake mesh nodes into one world-space triangle soup.
// filter(node, instanceCount, prim) -> false to skip; color(prim) -> [r,g,b] for per-vertex colour (optional).
export function flatten(doc, { filter = () => true, color = null, instanceStride = () => 1 } = {}) {
  const pos = [], col = [], idx = [];
  let vbase = 0;
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    const world = node.getWorldMatrix();
    const insts = instanceMatrices(node);
    const stride = Math.max(1, instanceStride(node, insts.length));
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4) continue; // triangles only
      if (!filter(node, insts.length, prim)) continue;
      const P = prim.getAttribute('POSITION'); if (!P) continue;
      const I = prim.getIndices();
      const nv = P.getCount();
      const local = new Float32Array(nv * 3), el = [0, 0, 0];
      for (let v = 0; v < nv; v++) { P.getElement(v, el); local[v * 3] = el[0]; local[v * 3 + 1] = el[1]; local[v * 3 + 2] = el[2]; }
      const ind = I ? I.getArray() : null;
      const rgb = color ? color(prim) : null;
      for (let k = 0; k < insts.length; k += stride) {
        const m = insts[k] ? mul(world, insts[k]) : world;
        for (let v = 0; v < nv; v++) {
          const p = apply(m, local[v * 3], local[v * 3 + 1], local[v * 3 + 2]);
          pos.push(p[0], p[1], p[2]);
          if (rgb) col.push(rgb[0], rgb[1], rgb[2]);
        }
        if (ind) for (let t = 0; t < ind.length; t++) idx.push(vbase + ind[t]);
        else for (let t = 0; t < nv; t++) idx.push(vbase + t);
        vbase += nv;
      }
    }
  }
  return { pos: new Float32Array(pos), col: color ? new Float32Array(col) : null, idx: new Uint32Array(idx) };
}

// Simplify a triangle soup down to about targetTris, then drop unused vertices.
export function simplifySoup(soup, targetTris, error = 0.05) {
  const { pos, col } = soup;
  let idx = soup.idx;
  if (idx.length / 3 > targetTris) {
    // weld identical positions first so the simplifier can collapse across the soup
    // (vertex colours follow the surviving vertex, which is fine for flat per-material colour)
    const remap = MeshoptSimplifier.generatePositionRemap(pos, 3);
    idx = idx.map(i => remap[i]);
    const target = Math.max(3, Math.floor(targetTris) * 3);
    [idx] = MeshoptSimplifier.simplify(idx, pos, 3, target, error, ['Prune']);
    if (idx.length > target * 1.5) [idx] = MeshoptSimplifier.simplifySloppy(idx, pos, 3, null, target, error * 4);
  }
  const map = new Int32Array(pos.length / 3).fill(-1);
  const P = [], C = [], out = new Uint32Array(idx.length);
  let n = 0;
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i];
    if (map[v] < 0) { map[v] = n++; P.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]); if (col) C.push(col[v * 3], col[v * 3 + 1], col[v * 3 + 2]); }
    out[i] = map[v];
  }
  return { pos: new Float32Array(P), col: col ? new Float32Array(C) : null, idx: out };
}

// Write a triangle soup as a tiny single-mesh GLB (meshopt-compressed).
export async function writeSoup(file, soup, { name = 'mesh', unlit = false } = {}) {
  const doc = new Document();
  const buf = doc.createBuffer();
  const prim = doc.createPrimitive()
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(soup.pos).setBuffer(buf))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(soup.idx).setBuffer(buf));
  if (soup.col) prim.setAttribute('COLOR_0', doc.createAccessor().setType('VEC3').setArray(soup.col).setBuffer(buf));
  prim.setMaterial(doc.createMaterial(name).setRoughnessFactor(1).setMetallicFactor(0));
  const scene = doc.createScene();
  scene.addChild(doc.createNode(name).setMesh(doc.createMesh(name).addPrimitive(prim)));
  doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });
  const { reorder, quantize } = await import('@gltf-transform/functions');
  await doc.transform(reorder({ encoder: MeshoptEncoder }), quantize());
  await io.write(file, doc);
}

export function soupBounds(pos) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { const v = pos[i + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  return { min: mn, max: mx };
}

// Largest axis scale of a column-major 4x4 matrix.
export const maxScale = m => Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10]));

// Rough world-space size (bbox diagonal) of one primitive on a node, using the first instance's scale.
export function primSize(node, prim) {
  const P = prim.getAttribute('POSITION'); if (!P) return 0;
  const mn = P.getMinNormalized([]), mx = P.getMaxNormalized([]);
  const inst = instanceMatrices(node)[0];
  const m = inst ? mul(node.getWorldMatrix(), inst) : node.getWorldMatrix();
  return Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) * maxScale(m);
}

// World bounds including every GPU instance (gltf-transform's getBounds ignores instancing).
export function fullBounds(doc) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    const world = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      const P = prim.getAttribute('POSITION'); if (!P) continue;
      const a = P.getMinNormalized([]), b = P.getMaxNormalized([]);
      for (const inst of instanceMatrices(node)) {
        const m = inst ? mul(world, inst) : world;
        for (let c = 0; c < 8; c++) {
          const p = apply(m, c & 1 ? b[0] : a[0], c & 2 ? b[1] : a[1], c & 4 ? b[2] : a[2]);
          for (let k = 0; k < 3; k++) { if (p[k] < mn[k]) mn[k] = p[k]; if (p[k] > mx[k]) mx[k] = p[k]; }
        }
      }
    }
  }
  return { min: mn, max: mx };
}
