// Node-side twin of src/zones.js collision loading: <id>.col.glb -> world-space THREE.Mesh with a BVH.
// Same transform as the browser (zone offset applied to the collision scene), so server physics,
// navmesh and the browser player all collide against identical triangles.
import fs from 'node:fs/promises';
import path from 'node:path';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';
import { ZONES_DIR } from '../config.js';
import { makeHeight, buildTerrain } from '../../src/terrain.js';
import { buildZoneSkirt } from '../../src/physics/zoneSkirt.js';
import manifest from '../../src/manifest.json' with { type: 'json' };

const hostHeight = makeHeight(manifest);

let io = null;
async function getIO() {
  if (!io) {
    await MeshoptDecoder.ready;
    io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  }
  return io;
}

// zone: a manifest entry ({ id, offset, ... }). Returns a THREE.Mesh (geometry has boundsTree + boundingBox).
export async function loadZoneCollider(zone, { dir = ZONES_DIR, skirt: withSkirt = true } = {}) {
  const doc = await (await getIO()).readBinary(await fs.readFile(path.join(dir, `${zone.id}.col.glb`)));
  const offset = new THREE.Matrix4().makeTranslation(...zone.offset);
  const pos = [], idx = [];
  const m = new THREE.Matrix4(), v = new THREE.Vector3(), el = [0, 0, 0];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh(); if (!mesh) continue;
    m.fromArray(node.getWorldMatrix()).premultiply(offset);
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4) continue;
      const P = prim.getAttribute('POSITION'); if (!P) continue;
      const base = pos.length / 3, n = P.getCount();
      // getElement de-normalizes quantized (int16) positions
      for (let i = 0; i < n; i++) { P.getElement(i, el); v.fromArray(el).applyMatrix4(m); pos.push(v.x, v.y, v.z); }
      const I = prim.getIndices();
      if (I) { const a = I.getArray(); for (let i = 0; i < a.length; i++) idx.push(base + a[i]); }
      else for (let i = 0; i < n; i++) idx.push(base + i);
    }
  }
  const mesh = meshFromSoup(new Float32Array(pos), new Uint32Array(idx), `${zone.id}-collider`);
  // sunk zones: add the same road-to-ground embankment the browser uses, so agents (and the navmesh)
  // can't slip underneath the zone's ground either. Merged into this one mesh.
  const skirt = withSkirt && buildZoneSkirt(zone, mesh, hostHeight);
  if (!skirt) return mesh;
  mesh.geometry.dispose();
  const base = pos.length / 3;
  for (const v of skirt.position) pos.push(v);
  for (const i of skirt.index) idx.push(base + i);
  return meshFromSoup(new Float32Array(pos), new Uint32Array(idx), `${zone.id}-collider`);
}

// The procedural countryside + road the browser builds in src/terrain.js, as a collider.
export function buildTerrainCollider(manifest) {
  const height = makeHeight(manifest);
  const terrain = buildTerrain(manifest, height);
  terrain.updateMatrixWorld(true);
  const g = terrain.geometry.clone().applyMatrix4(terrain.matrixWorld);
  g.boundsTree = new MeshBVH(g, { maxLeafTris: 10 });
  g.computeBoundingBox();
  const mesh = new THREE.Mesh(g);
  mesh.name = 'terrain-collider';
  return { mesh, height };
}

export function meshFromSoup(position, index, name) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(position, 3));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  g.boundsTree = new MeshBVH(g, { maxLeafTris: 10 });
  g.computeBoundingBox();
  const mesh = new THREE.Mesh(g);
  mesh.name = name;
  return mesh;
}
