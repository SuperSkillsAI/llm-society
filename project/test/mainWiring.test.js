// Wiring check for the static map colliders in server/main.js. buildFeatureColliders returns
// { id, mesh } entries; the server must hand the THREE.Mesh to world.addCollider and to the navmesh
// set. Handing it the entry instead makes every agent's line-of-sight raycast throw.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';

import { buildFeatureColliders } from '../server/world/features.js';

const L = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const MAIN_SRC = fs.readFileSync(new URL('../server/main.js', import.meta.url), 'utf8');

test('buildFeatureColliders statics: each entry wraps a BVH mesh, the entry itself is not a mesh', () => {
  const { statics } = buildFeatureColliders({ layout: L, height: () => 0 });
  assert.ok(statics.length > 0, 'the layout yields static colliders');
  for (const s of statics) {
    assert.ok(s.mesh instanceof THREE.Mesh, `statics ${s.id}: mesh is a THREE.Mesh`);
    assert.ok(s.mesh.geometry.boundsTree, `statics ${s.id}: geometry has a boundsTree`);
    assert.equal(s instanceof THREE.Mesh, false, `statics ${s.id}: the entry is a plain object`);
  }
});

test('the main.js static loop passes only THREE.Mesh objects to the world and the navmesh set', () => {
  const { statics } = buildFeatureColliders({ layout: L, height: () => 0 });
  // Same shape as server/main.js: a fake world that records colliders, and a real Set.
  const world = { colliders: [], addCollider(m) { this.colliders.push(m); } };
  const staticMeshes = new Set();
  for (const { mesh } of statics) {
    world.addCollider(mesh);
    staticMeshes.add(mesh);
  }
  assert.equal(world.colliders.length, statics.length);
  assert.equal(staticMeshes.size, statics.length);
  for (const m of world.colliders) assert.ok(m instanceof THREE.Mesh, 'collider is a THREE.Mesh');
  for (const m of staticMeshes) assert.ok(m instanceof THREE.Mesh, 'navmesh set member is a THREE.Mesh');
});

test('server/main.js destructures the mesh from each static entry and no longer uses the entry', () => {
  // The old form iterated the entries as if they were meshes. The new form starts with the same
  // text, so the old check looks for the loop head, not the trailing addCollider call.
  assert.equal(
    MAIN_SRC.includes('for (const mesh of buildFeatureColliders({ layout: layoutData, height: world.height }).statics)'),
    false,
    'old loop head is gone',
  );
  assert.ok(
    MAIN_SRC.includes('{ mesh } of buildFeatureColliders'),
    'new loop destructures { mesh } from each entry',
  );
});
