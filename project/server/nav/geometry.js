// Pulls the triangle soup recast needs out of THREE meshes, restricted to a world-space box.
// Meshes are expected world-space already (loadZoneCollider / buildTerrainCollider apply the
// zone offset / terrain transform up front), so no matrix math is needed here.
import * as THREE from 'three';

const triBox = new THREE.Box3();

// Appends triangles of `mesh` that overlap `box` into acc.positions/acc.indices (flat arrays).
export function extractTrianglesInBox(mesh, box, acc) {
  const geometry = mesh?.geometry;
  if (!geometry) return;
  const bvh = geometry.boundsTree;
  const addTri = (ax, ay, az, bx, by, bz, cx, cy, cz) => {
    triBox.makeEmpty();
    triBox.min.set(Math.min(ax, bx, cx), Math.min(ay, by, cy), Math.min(az, bz, cz));
    triBox.max.set(Math.max(ax, bx, cx), Math.max(ay, by, cy), Math.max(az, bz, cz));
    if (!triBox.intersectsBox(box)) return;
    const base = acc.positions.length / 3;
    acc.positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    acc.indices.push(base, base + 1, base + 2);
  };

  if (bvh) {
    bvh.shapecast({
      intersectsBounds: (nodeBox) => box.intersectsBox(nodeBox),
      intersectsTriangle: (tri) => {
        addTri(tri.a.x, tri.a.y, tri.a.z, tri.b.x, tri.b.y, tri.b.z, tri.c.x, tri.c.y, tri.c.z);
        return false; // keep collecting
      },
    });
    return;
  }

  // Fallback for meshes without a prebuilt BVH (e.g. a freshly-placed structure piece): brute scan.
  const pos = geometry.attributes.position;
  const index = geometry.index;
  const v = (i, out) => out.set(pos.getX(i), pos.getY(i), pos.getZ(i));
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const triCount = index ? index.count / 3 : pos.count / 3;
  for (let i = 0; i < triCount; i++) {
    const ia = index ? index.getX(i * 3) : i * 3;
    const ib = index ? index.getX(i * 3 + 1) : i * 3 + 1;
    const ic = index ? index.getX(i * 3 + 2) : i * 3 + 2;
    v(ia, a); v(ib, b); v(ic, c);
    addTri(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
  }
}

export function extractTrianglesFromMeshes(meshes, box) {
  const acc = { positions: [], indices: [] };
  for (const mesh of meshes) {
    if (mesh) extractTrianglesInBox(mesh, box, acc);
  }
  return acc;
}
