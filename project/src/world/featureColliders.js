// Browser colliders for the layout's walls and edges. The triangles come from shared/featureSoups.js,
// the same pure soups the server wraps (server/world/features.js), so both sides collide against
// identical geometry. Each mesh gets a BVH the way src/zones.js does it.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { buildFeatureSoups } from '../../shared/featureSoups.js';

function meshFromSoup(positions, indices, name) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1));
  g.boundsTree = new MeshBVH(g, { maxLeafTris: 10 });
  g.computeBoundingBox();
  const mesh = new THREE.Mesh(g);
  mesh.name = name;
  return mesh;
}

export function createFeatureColliders({ layout, height }) {
  const soups = buildFeatureSoups({ layout, height });

  const statics = soups.statics.map((s) => {
    const mesh = meshFromSoup(s.positions, s.indices, s.id + '-collider');
    mesh.userData.staticId = s.id;
    return { id: s.id, mesh };
  });

  // Each track-wall section is its own mesh, so one can be broken and dropped from the live set.
  // Its soup arrays are kept too: the visual features rebuild their chunk from them.
  const sections = new Map();
  for (const s of soups.sections) {
    const mesh = meshFromSoup(s.positions, s.indices, s.id + '-collider');
    mesh.userData.pieceId = s.id;
    sections.set(s.id, {
      id: s.id, mesh, center: s.center, a: s.a, b: s.b, length: s.length,
      positions: s.positions, indices: s.indices,
    });
  }

  const broken = new Set();

  return {
    statics,
    sections,
    gates: soups.gates,
    // every collider mesh that is live right now: all statics plus the sections not broken
    meshes() {
      const out = statics.map((s) => s.mesh);
      for (const s of sections.values()) if (!broken.has(s.id)) out.push(s.mesh);
      return out;
    },
    // Removes a section from the live set. Its GPU buffers are freed; the CPU geometry stays, so
    // restoreBroken can bring it back. Returns true only when this call broke it.
    breakSection(id) {
      const s = sections.get(id);
      if (!s || broken.has(id)) return false;
      broken.add(id);
      s.mesh.geometry.dispose();
      return true;
    },
    isBroken(id) {
      return broken.has(id);
    },
    brokenIds() {
      return [...broken];
    },
    restoreBroken(ids) {
      for (const id of ids) broken.delete(id);
    },
  };
}
