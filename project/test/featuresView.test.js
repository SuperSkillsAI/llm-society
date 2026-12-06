// Node tests for the visual features: THREE objects only (no renderer, no DOM), the real layout,
// flat ground (height = 0) and the real collider set, so the picture matches what the walkers hit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';

import { createFeatures, resampleByLength } from '../src/world/features.js';
import { createFeatureColliders } from '../src/world/featureColliders.js';

const L = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const flat = () => 0;
const colliders = createFeatureColliders({ layout: L, height: flat });

// a fresh feature set per test, so one test's breaks or stock changes never leak into another
function build() {
  return createFeatures({ layout: L, height: flat, colliders });
}

function named(root, name) {
  let found = null;
  root.traverse((o) => { if (!found && o.name === name) found = o; });
  return found;
}

function vertexCount(obj) {
  return obj.geometry.attributes.position.count;
}

test('createFeatures returns the eight named child groups in order', () => {
  const f = build();
  assert.deepEqual(f.group.children.map((c) => c.name), ['red-wall', 'track-walls', 'gates', 'river', 'waterfall', 'food', 'fields', 's-box']);
  f.dispose();
});

test('resampleByLength spaces points evenly by arc length, also on a bent polyline', () => {
  const straight = resampleByLength([[0, 0], [10, 0]], 5);
  assert.deepEqual(straight.map((p) => +p[0].toFixed(9)), [0, 2.5, 5, 7.5, 10]);
  assert.ok(straight.every((p) => Math.abs(p[1]) < 1e-12));

  // a bend at (10, 0): total length 20, five samples at 0, 5, 10, 15, 20 along the way
  const bent = resampleByLength([[0, 0], [10, 0], [10, 10]], 5);
  assert.deepEqual(bent.map((p) => [+p[0].toFixed(9), +p[1].toFixed(9)]), [[0, 0], [5, 0], [10, 0], [10, 5], [10, 10]]);
  let len = 0;
  for (let i = 1; i < bent.length; i++) len += Math.hypot(bent[i][0] - bent[i - 1][0], bent[i][1] - bent[i - 1][1]);
  assert.ok(Math.abs(len - 20) < 1e-6, `chord length ${len} != 20`);
});

test('the river ribbon has 2 x 240 finite vertices', () => {
  const f = build();
  const river = named(f.group, 'river-water');
  assert.equal(vertexCount(river), 2 * 240);
  const p = river.geometry.attributes.position.array;
  assert.ok(Array.from(p).every(Number.isFinite));
  f.dispose();
});

test('food: 31 sources have 31 x 3 fruit; stock shows the first n fruit of a source', () => {
  const f = build();
  const fruit = named(f.group, 'fruit');
  assert.equal(fruit.count, 31 * 3);

  const m = new THREE.Matrix4();
  const scaleOf = (i) => { fruit.getMatrixAt(i, m); return m.elements[0]; };
  // food-1 is the first source, so its fruit are instances 0, 1, 2
  f.setFoodStock('food-1', 1);
  assert.equal(scaleOf(0), 1);
  assert.equal(scaleOf(1), 0);
  assert.equal(scaleOf(2), 0);

  f.setFoodStock('food-1', 3);
  assert.deepEqual([scaleOf(0), scaleOf(1), scaleOf(2)], [1, 1, 1]);

  // an unknown source id is ignored: nothing throws and nothing else changes
  const before = Array.from(fruit.instanceMatrix.array);
  f.setFoodStock('food-999', 0);
  assert.deepEqual(Array.from(fruit.instanceMatrix.array), before);
  f.dispose();
});

test('walls: breaking a section removes its 8 vertices from its chunk, once; restore brings them back', () => {
  const f = build();
  const chunk0 = named(f.group, 'track-chunk-0');
  const v0 = vertexCount(chunk0);

  f.markSectionBroken('tw-5');
  assert.equal(vertexCount(chunk0), v0 - 8);
  f.markSectionBroken('tw-5');
  assert.equal(vertexCount(chunk0), v0 - 8, 'a second break of the same section changed the mesh');

  f.markSectionBroken('tw-6');
  assert.equal(vertexCount(chunk0), v0 - 16);
  f.restoreBroken(['tw-5', 'tw-6']);
  assert.equal(vertexCount(chunk0), v0, 'restore did not bring both sections back');

  const redStatic = colliders.statics.find((s) => s.id === 'red-wall').mesh;
  const redVisual = named(f.group, 'red-wall-mesh');
  assert.equal(vertexCount(redVisual), vertexCount(redStatic));
  f.dispose();
});

test('gates: two frames of three meshes each, within 7 m of the gate points', () => {
  const f = build();
  const gates = named(f.group, 'gates');
  assert.equal(gates.children.length, 2);
  f.group.updateMatrixWorld(true);
  const points = [...L.track.gates, L.redWall.gate];
  for (const frame of gates.children) {
    assert.equal(frame.children.length, 3, `${frame.name} has ${frame.children.length} meshes`);
    const g = points.find((p) => p.id === frame.name);
    assert.ok(g, `no gate point for ${frame.name}`);
    const v = new THREE.Vector3();
    for (const mesh of frame.children) {
      mesh.getWorldPosition(v);
      const d = Math.hypot(v.x - g.x, v.z - g.z);
      assert.ok(d < 7, `${mesh.name} is ${d.toFixed(2)} m from ${g.id}`);
    }
  }
  f.dispose();
});

test('time: setTime sets uTime on every animated material, and the same time gives the same world matrices', () => {
  const f = build();
  const animatedMats = [];
  f.group.traverse((o) => {
    const ms = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of ms) if (m.uniforms && m.uniforms.uTime) animatedMats.push(m);
  });
  assert.ok(animatedMats.length >= 4, `only ${animatedMats.length} animated materials`);

  const hashWorld = () => {
    f.group.updateMatrixWorld(true);
    const parts = [];
    f.group.traverse((o) => parts.push(o.matrixWorld.elements.join(',')));
    return parts.join('|');
  };

  f.setTime(12.5);
  for (const m of animatedMats) assert.equal(m.uniforms.uTime.value, 12.5);
  const once = hashWorld();
  f.setTime(12.5);
  assert.equal(hashWorld(), once, 'calling setTime again with the same value changed the scene');
  f.dispose();
});

test('dispose can be called twice without throwing', () => {
  const f = build();
  f.dispose();
  assert.doesNotThrow(() => f.dispose());
});
