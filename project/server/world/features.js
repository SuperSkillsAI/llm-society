// Server colliders for the layout map's walls and edges: the red wall (gate gap, indestructible),
// river and pool banks, the west cliff, the world-edge walls, and the 6 m black track-wall sections
// that agents can break. Built from manifest.layout with the same terrain height the browser uses.
// The triangles come from shared/featureSoups.js (pure, also used by the browser); this file only
// wraps them as THREE meshes with a BVH.
import { meshFromSoup } from './loadCollider.js';
import { buildFeatureSoups } from '../../shared/featureSoups.js';

function makeBoxesMesh(boxes, name) {
  const positions = [];
  const indices = [];
  for (const b of boxes) {
    const x0 = b.min.x, y0 = b.min.y, z0 = b.min.z;
    const x1 = b.max.x, y1 = b.max.y, z1 = b.max.z;
    const base = positions.length / 3;
    positions.push(
      x0, y0, z0,
      x1, y0, z0,
      x1, y1, z0,
      x0, y1, z0,
      x0, y0, z1,
      x1, y0, z1,
      x1, y1, z1,
      x0, y1, z1
    );
    const idx = [
      0, 3, 2,  0, 2, 1,
      4, 5, 6,  4, 6, 7,
      4, 7, 3,  4, 3, 0,
      1, 2, 6,  1, 6, 5,
      0, 1, 5,  0, 5, 4,
      3, 7, 6,  3, 6, 2,
    ];
    for (const i of idx) indices.push(base + i);
  }
  return meshFromSoup(new Float32Array(positions), new Uint32Array(indices), name);
}

export function buildFeatureColliders({ layout, height }) {
  const soups = buildFeatureSoups({ layout, height });

  const statics = soups.statics.map((s) => {
    const mesh = meshFromSoup(new Float32Array(s.positions), new Uint32Array(s.indices), s.id + '-collider');
    mesh.userData.staticId = s.id;
    return { id: s.id, mesh };
  });

  // Static navigation blocker for the concrete planter curb in Fortnite City near (504.9, 92.4).
  // The 0.728m curb allows navmesh connection across beveled facets but traps the 0.65m capsule.
  // We block along the diagonal contour of the planter curb while preserving open plaza routes.
  const curbBoxes = [
    { min: { x: 504.15, y: -0.5, z: 92.22 }, max: { x: 505.45, y: 2.0, z: 93.2 } },
    { min: { x: 503.6, y: -1.0, z: 90.8 }, max: { x: 506.2, y: 0.38, z: 91.48 } },
  ];
  const curbMesh = makeBoxesMesh(curbBoxes, 'fortnite-city-curb-blocker');
  curbMesh.userData.staticId = 'fortnite-city-curb-blocker';
  statics.push({ id: 'fortnite-city-curb-blocker', mesh: curbMesh });

  const sections = soups.sections.map((s) => {
    const mesh = meshFromSoup(new Float32Array(s.positions), new Uint32Array(s.indices), s.id + '-collider');
    mesh.userData.pieceId = s.id;
    return { id: s.id, a: s.a, b: s.b, mesh, center: s.center, length: s.length };
  });

  return { statics, sections, gates: soups.gates };
}
