// quick stats + world-space bounds of a GLB (reads only)
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { getBounds } from '@gltf-transform/functions';
await MeshoptDecoder.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
for (const f of process.argv.slice(2)) {
  const doc = await io.read(f);
  const root = doc.getRoot();
  const scene = root.getDefaultScene() || root.listScenes()[0];
  const b = getBounds(scene);
  let tris = 0; for (const m of root.listMeshes()) for (const p of m.listPrimitives()) { const i = p.getIndices(); tris += (i ? i.getCount() : p.getAttribute('POSITION').getCount()) / 3; }
  const texBytes = root.listTextures().reduce((s, t) => s + (t.getImage()?.byteLength || 0), 0);
  console.log(f.split('/').pop(), { nodes: root.listNodes().length, meshes: root.listMeshes().length, mats: root.listMaterials().length, tex: root.listTextures().length, texMB: +(texBytes/1e6).toFixed(1), uniqueTris: Math.round(tris), min: b.min.map(v=>+v.toFixed(1)), max: b.max.map(v=>+v.toFixed(1)) });
}
