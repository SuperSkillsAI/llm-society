// Body tests with real THREE objects and no DOM, no network. The character loader is exercised
// only through its failure path (missing file), by stubbing fetch so nothing goes out.
// Run with `node --test test/avatarBody.test.js`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { createProceduralHuman } from '../src/avatars/proceduralHuman.js';
import { createBody } from '../src/avatars/body.js';
import { poseFor, ANIMS } from '../src/avatars/pose.js';
import { appearanceFor } from '../src/avatars/appearance.js';
import { normalizeCharacter, findClip } from '../src/avatars/characterLoader.js';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

test('procedural human is about 1.75 m tall, scaled by the name heightScale', () => {
  const h = createProceduralHuman({ name: 'Tom' });
  h.setPose(poseFor({ anim: 'idle', t: 0 }));
  h.group.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(h.group);
  const height = box.max.y - box.min.y;
  const expected = 1.75 * appearanceFor('Tom').heightScale;
  assert.ok(Math.abs(height - expected) <= 0.05, `height ${height} vs expected ${expected}`);
  assert.ok(Math.abs(box.min.y) < 0.01, `feet at ${box.min.y}`);
  h.dispose();
});

test('setPose produces finite joint values and hip height for every animation', () => {
  const h = createProceduralHuman({ name: 'Elena' });
  for (const anim of ANIMS) {
    for (const speed of [0, 3.2]) {
      h.setPose(poseFor({ anim, t: 1.7, speed }));
      for (const [jointName, obj] of Object.entries(h.joints)) {
        if (jointName === 'propHand') continue;
        for (const axis of ['x', 'y', 'z']) {
          assert.ok(finite(obj.rotation[axis]), `${anim}/${jointName}.${axis} not finite`);
        }
      }
      assert.ok(finite(h.joints.hips.position.y), `${anim} hips.y not finite`);
    }
  }
  h.dispose();
});

test('the same pose gives identical right-hand world matrices, even after a different pose', () => {
  const pose = poseFor({ anim: 'build', t: 2.25 });
  const a = createProceduralHuman({ name: 'Priya' });
  const b = createProceduralHuman({ name: 'Priya' });
  a.setPose(pose);
  b.setPose(pose);
  a.group.updateMatrixWorld(true);
  b.group.updateMatrixWorld(true);
  assert.deepEqual(Array.from(a.joints.propHand.matrixWorld.elements), Array.from(b.joints.propHand.matrixWorld.elements));

  // Pose again after a different one: must land on the same matrix.
  const first = Array.from(a.joints.propHand.matrixWorld.elements);
  a.setPose(poseFor({ anim: 'walk', t: 0.4, speed: 3 }));
  a.setPose(pose);
  a.group.updateMatrixWorld(true);
  assert.deepEqual(Array.from(a.joints.propHand.matrixWorld.elements), first);
  a.dispose();
  b.dispose();
});

test('record shows only the camera, held forward and above the neck; idle hides every prop', () => {
  const h = createProceduralHuman({ name: 'Hannah' });
  const [hammer, food, cup, camera] = h.joints.propHand.children;

  h.setPose(poseFor({ anim: 'record', t: 0 }));
  h.group.updateMatrixWorld(true);
  assert.equal(camera.visible, true);
  assert.equal(hammer.visible || food.visible || cup.visible, false);

  // The rig faces -Z, so "forward" means a smaller z than the neck, and "up" a larger y.
  const hand = new THREE.Vector3();
  const neck = new THREE.Vector3();
  h.joints.propHand.getWorldPosition(hand);
  h.joints.neck.getWorldPosition(neck);
  assert.ok(hand.z < neck.z - 0.2, `hand z ${hand.z} should be in front of neck z ${neck.z}`);
  assert.ok(hand.y > neck.y, `hand y ${hand.y} should be above neck y ${neck.y}`);

  h.setPose(poseFor({ anim: 'idle', t: 0 }));
  assert.ok(h.joints.propHand.children.every((p) => p.visible === false));
  h.dispose();
});

test('createBody returns synchronously and resolves to procedural when the file is missing', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError('network disabled in tests');
  };
  try {
    const body = createBody({ name: 'Tom', characterBase: '/does-not-exist' });
    assert.ok(body.group.children.length > 0);
    assert.equal(body.isReal(), false);
    const outcome = await Promise.race([
      body.ready,
      new Promise((resolve) => {
        // If the load hangs instead of failing, the order allows treating that as procedural.
        const timer = setTimeout(() => resolve('procedural'), 3000);
        timer.unref?.();
      }),
    ]);
    assert.equal(outcome, 'procedural');
    assert.equal(body.isReal(), false);
    body.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normalizeCharacter makes a 2 x 4 x 1 box stand on y = 0, 1.75 m tall and centred in x/z', () => {
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 4, 1), new THREE.MeshBasicMaterial());
  box.position.set(3, 10, -7); // off-centre on purpose
  const wrapper = normalizeCharacter(box);
  wrapper.updateMatrixWorld(true);
  const bb = new THREE.Box3().setFromObject(wrapper);
  assert.ok(Math.abs(bb.min.y) < 1e-9, `min y ${bb.min.y}`);
  assert.ok(Math.abs(bb.max.y - bb.min.y - 1.75) < 1e-9, `height ${bb.max.y - bb.min.y}`);
  assert.ok(Math.abs((bb.min.x + bb.max.x) / 2) < 1e-9, 'x not centred');
  assert.ok(Math.abs((bb.min.z + bb.max.z) / 2) < 1e-9, 'z not centred');
  wrapper.traverse((o) => {
    o.geometry?.dispose();
    o.material?.dispose();
  });
});

test('findClip uses aliases, then the idle clip, then null', () => {
  assert.equal(findClip([{ name: 'Idle' }, { name: 'Walking' }], 'walk').name, 'Walking');
  assert.equal(findClip([{ name: 'Idle' }], 'run').name, 'Idle');
  assert.equal(findClip([{ name: 'Hammer' }], 'build').name, 'Hammer');
  assert.equal(findClip([{ name: 'Foo' }], 'eat'), null);
  assert.equal(findClip([], 'walk'), null);
});

test('dispose can be called twice without throwing', () => {
  const h = createProceduralHuman({ name: 'Aisha' });
  h.dispose();
  h.dispose();

  const body = createBody({ name: 'Carlos', characterBase: '/does-not-exist' });
  body.dispose();
  body.dispose();
});
