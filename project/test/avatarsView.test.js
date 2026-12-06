// Tests for the avatar manager's character-body hooks, overlays and home markers, run in Node with
// no DOM (labels are skipped, so `root` is null and every avatar sits directly under the scene).
// Run with `node --test test/avatarsView.test.js`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { createAvatarManager } from '../src/agents/avatars.js';
import { routeWorldMessages } from '../src/world/worldView.js';

// A fake character body that records what the manager asks of it.
function makeFakeBodies() {
  const poses = []; // [name, pose]
  const made = []; // names in creation order
  const disposed = []; // names in disposal order
  const createBody = ({ name }) => {
    made.push(name);
    return {
      group: new THREE.Group(),
      setPose(p) {
        poses.push([name, p]);
      },
      update() {},
      dispose() {
        disposed.push(name);
      },
    };
  };
  return { poses, made, disposed, createBody };
}

test('setRoster creates one body per agent and puts each body inside its agent group', () => {
  const scene = new THREE.Scene();
  const fake = makeFakeBodies();
  const mgr = createAvatarManager({ scene, createBody: fake.createBody });
  mgr.setRoster([
    { name: 'Tom', color: 'hsl(10, 65%, 55%)' },
    { name: 'Hannah' },
  ]);

  assert.deepEqual(fake.made, ['Tom', 'Hannah']);
  assert.equal(scene.children.length, 2, 'one agent group per agent');
  const tom = scene.children.find((c) => c.userData.agentName === 'Tom');
  assert.ok(tom, 'Tom has an agent group');
  assert.equal(tom.children.length, 1, 'the body group sits inside the agent group');
});

test('applySnapshot feeds anim into setPose: explicit anim wins, else walk/idle from moving', () => {
  const scene = new THREE.Scene();
  const fake = makeFakeBodies();
  const mgr = createAvatarManager({ scene, createBody: fake.createBody });
  mgr.setRoster([{ name: 'Miner' }, { name: 'Walker' }, { name: 'Sitter' }]);

  mgr.applySnapshot({
    t: 1,
    agents: [
      {
        name: 'Miner',
        p: [0, 0, 0],
        yaw: 0,
        anim: 'gather',
        speed: 0,
        needs: { h: 0.5, t: 0.5, e: 0.5 },
        home: { x: 1, z: 2 },
        sufferState: 'parched',
      },
      { name: 'Walker', p: [1, 0, 0], yaw: 0, moving: true },
      { name: 'Sitter', p: [2, 0, 0], yaw: 0, moving: false },
    ],
  });
  mgr.update(0.016, null);

  const last = (name) => fake.poses.filter((c) => c[0] === name).at(-1)[1];
  assert.equal(last('Miner').anim, 'gather');
  assert.equal(last('Miner').speed, 0);
  assert.equal(last('Walker').anim, 'walk');
  assert.equal(last('Sitter').anim, 'idle');
  assert.ok(Number.isFinite(last('Miner').t), 'time is a finite number');
  assert.equal(last('Miner').phase, null);
});

test('getAgentList returns every agent with finite positions after an update', () => {
  const scene = new THREE.Scene();
  const fake = makeFakeBodies();
  const mgr = createAvatarManager({ scene, createBody: fake.createBody });
  mgr.setRoster([{ name: 'Tom' }, { name: 'Hannah' }]);
  mgr.applySnapshot({
    t: 1,
    agents: [
      { name: 'Tom', p: [1, 0, 2], yaw: 0.3 },
      { name: 'Hannah', p: [-4, 0, 5], yaw: 0 },
    ],
  });
  mgr.update(0.016, null);

  const list = mgr.getAgentList();
  assert.deepEqual(list.map((a) => a.name).sort(), ['Hannah', 'Tom']);
  for (const a of list) {
    assert.ok([a.x, a.y, a.z].every(Number.isFinite), `finite position for ${a.name}`);
  }
  const tom = list.find((a) => a.name === 'Tom');
  assert.equal(tom.x, 1);
  assert.equal(tom.z, 2);
  assert.deepEqual(mgr.positionOf('Tom'), { x: tom.x, y: tom.y, z: tom.z });
  assert.equal(mgr.positionOf('Nobody'), null);
});

test('removing an agent from the roster disposes its body', () => {
  const scene = new THREE.Scene();
  const fake = makeFakeBodies();
  const mgr = createAvatarManager({ scene, createBody: fake.createBody });
  mgr.setRoster([{ name: 'Tom' }, { name: 'Hannah' }]);
  mgr.setRoster([{ name: 'Tom' }]);

  assert.deepEqual(fake.disposed, ['Hannah']);
  assert.equal(mgr.getAgentList().length, 1);
});

test('applyResources adds a home marker at (x, y+0.5, z), removes it when gone, and setOverlays hides it', () => {
  const scene = new THREE.Scene();
  const mgr = createAvatarManager({ scene, createBody: null });
  const marker = () => scene.children.find((c) => c.userData.homeId === 'home-Tom');

  mgr.applyResources({ homes: [{ owner: 'Tom', id: 'home-Tom', x: 5, y: 0, z: 6 }] });
  const m = marker();
  assert.ok(m, 'marker added');
  assert.deepEqual([m.position.x, m.position.y, m.position.z], [5, 0.5, 6]);
  assert.equal(m.visible, true);

  mgr.setOverlays({ homes: false });
  assert.equal(marker().visible, false, 'hidden by the homes overlay');

  mgr.setOverlays({ homes: true });
  mgr.applyResources({ homes: [] });
  assert.equal(marker(), undefined, 'removed once the home is no longer listed');
});

test('with createBody = null the manager still builds capsule avatars', () => {
  const scene = new THREE.Scene();
  const mgr = createAvatarManager({ scene });
  mgr.setRoster([{ name: 'Capsule', color: 'hsl(120, 65%, 55%)' }]);

  const group = scene.children.find((c) => c.userData.agentName === 'Capsule');
  assert.ok(group, 'agent group exists');
  const geometries = [];
  group.traverse((o) => {
    if (o.geometry) geometries.push(o.geometry.type);
  });
  assert.ok(geometries.includes('CapsuleGeometry'), 'the body is the capsule mesh');
  assert.doesNotThrow(() => mgr.applySnapshot({ t: 1, agents: [{ name: 'Capsule', p: [0, 0, 0], yaw: 0 }] }));
  assert.doesNotThrow(() => mgr.update(0.016, null));
});

test('routeWorldMessages forwards a resources message to avatarManager.applyResources', () => {
  const listeners = new Map();
  const client = {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
    emit(type, msg) {
      for (const fn of listeners.get(type) || []) fn(msg);
    },
  };
  const received = [];
  const avatarManager = { applyResources: (msg) => received.push(msg) };
  const unroute = routeWorldMessages(client, { avatarManager });

  const msg = { foods: [], stashes: [], homes: [{ owner: 'Tom', id: 'home-Tom', x: 5, y: 0, z: 6 }] };
  client.emit('resources', msg);
  assert.deepEqual(received, [msg]);

  unroute();
  client.emit('resources', msg);
  assert.equal(received.length, 1, 'unsubscribed on unroute');
});

test('name labels keep almost the same size at any distance: 12 px up close, 9 px at the far end', async () => {
  const { nameFontPx, NAME_FONT_NEAR_PX, NAME_FONT_FAR_PX } = await import('../src/agents/avatars.js');
  assert.equal(nameFontPx(0), NAME_FONT_NEAR_PX);
  assert.equal(nameFontPx(40), NAME_FONT_NEAR_PX);
  assert.equal(nameFontPx(5000), NAME_FONT_FAR_PX);
  assert.ok(nameFontPx(400) > 11 && nameFontPx(400) < 12, 'a robot 400 m away is only a little smaller');
  assert.ok(nameFontPx(100) > nameFontPx(800), 'farther is never bigger');
  assert.equal(nameFontPx(NaN), NAME_FONT_NEAR_PX);
});
