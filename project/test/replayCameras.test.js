// Tests for src/replay/cameras.js. Pure camera math: no timers, no DOM, no THREE.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  cameraFor,
  defaultRigFor,
  eyeOf,
  focalFromFov,
  fovFromFocal,
  headOf,
  smoothYaw,
} from '../src/replay/cameras.js';

const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

function agentAt(x, y, z, yaw = 0) {
  return { name: 'Tom', x, y, z, yaw };
}

function ctxFor(agent, t = 0, clipT0 = 0) {
  return { t, agents: new Map([[agent.name ?? 'Tom', agent]]), clipT0 };
}

test('fovFromFocal and focalFromFov are inverse, and 35 mm is about 37.8 degrees', () => {
  assert.ok(Math.abs(fovFromFocal(35) - 37.85) < 0.1, `fov ${fovFromFocal(35)}`);
  assert.ok(near(fovFromFocal(focalFromFov(50)), 50, 1e-9));
  assert.ok(near(focalFromFov(fovFromFocal(35)), 35, 1e-9));
});

test('follow puts the camera behind the agent: yaw 0 means +z, yaw pi/2 means +x', () => {
  const a0 = agentAt(0, 0, 0, 0);
  const behind = cameraFor({ type: 'follow', agent: 'Tom', distance: 5 }, ctxFor(a0));
  assert.ok(near(behind.position[0], 0));
  assert.ok(near(behind.position[2], 5));
  assert.deepEqual(behind.target, headOf(a0));

  const a90 = agentAt(0, 0, 0, Math.PI / 2);
  const side = cameraFor({ type: 'follow', agent: 'Tom', distance: 5 }, ctxFor(a90));
  assert.ok(near(side.position[0], 5));
  assert.ok(near(side.position[2], 0));
});

test('shoulder side 1 and side -1 mirror in x when facing yaw 0', () => {
  const a = agentAt(0, 0, 0, 0);
  const right = cameraFor({ type: 'shoulder', agent: 'Tom', side: 1 }, ctxFor(a));
  const left = cameraFor({ type: 'shoulder', agent: 'Tom', side: -1 }, ctxFor(a));
  assert.ok(near(right.position[0], -left.position[0]));
  assert.ok(near(right.position[0], 0.45));
  assert.ok(near(right.position[1], left.position[1]));
  assert.ok(near(right.position[2], left.position[2]));
});

test('orbit starts at angle0 and returns to the start after one full turn', () => {
  const a = agentAt(5, 0, -3, 0);
  const rig = { type: 'orbit', agent: 'Tom', radius: 6, height: 2.5, angle0: 0.7, omega: 0.4 };
  const head = headOf(a);

  const start = cameraFor(rig, ctxFor(a, 1000, 1000));
  const offset = [start.position[0] - head[0], start.position[2] - head[2]];
  assert.ok(near(Math.atan2(offset[0], offset[1]), 0.7));
  assert.ok(near(Math.hypot(offset[0], offset[1]), 6));

  const fullTurnMs = (2 * Math.PI / 0.4) * 1000;
  const back = cameraFor(rig, ctxFor(a, 1000 + fullTurnMs, 1000));
  for (let i = 0; i < 3; i++) assert.ok(near(back.position[i], start.position[i]));
});

test('tripod keeps its position and targets a named agent or a given point', () => {
  const a = agentAt(4, 0, 4, 0);
  const named = cameraFor({ type: 'tripod', position: [0, 2, 0], lookAt: 'Tom' }, ctxFor(a, 0));
  assert.deepEqual(named.position, [0, 2, 0]);
  assert.deepEqual(named.target, headOf(a));

  const point = cameraFor({ type: 'tripod', position: [0, 2, 0], lookAt: [1, 1, 1] }, ctxFor(a, 5000));
  assert.deepEqual(point.position, [0, 2, 0]);
  assert.deepEqual(point.target, [1, 1, 1]);
});

test('pov targets ten metres ahead along forward, at eye height', () => {
  const a = agentAt(0, 0, 0, 0);
  const cam = cameraFor({ type: 'pov', agent: 'Tom' }, ctxFor(a));
  assert.deepEqual(cam.position, eyeOf(a));
  assert.ok(near(cam.target[1], eyeOf(a)[1]));
  assert.ok(near(cam.target[2], -10));

  const turned = cameraFor({ type: 'pov', agent: 'Tom' }, ctxFor(agentAt(0, 0, 0, Math.PI / 2)));
  assert.ok(near(turned.target[0], -10));
});

test('drone keeps its height above the agent feet', () => {
  const a = agentAt(2, 0, 3, 0.4);
  a.y = 2;
  for (const t of [0, 3000, 9000]) {
    const cam = cameraFor({ type: 'drone', agent: 'Tom', height: 18 }, ctxFor(a, t));
    assert.ok(near(cam.position[1], 2 + 18));
  }
});

test('path hits its keys exactly, interpolates between them and clamps outside', () => {
  const keys = [
    { t: 0, position: [0, 0, 0], target: [0, 0, -1], fov: 50 },
    { t: 1000, position: [10, 0, 0], target: [10, 0, -1], fov: 60 },
    { t: 2000, position: [20, 0, 0], target: [20, 0, -1], fov: 70 },
  ];
  const rig = { type: 'path', keys, fov: 50 };
  const at = (t) => cameraFor(rig, { t, agents: new Map(), clipT0: 0 });

  assert.deepEqual(at(0).position, keys[0].position);
  assert.deepEqual(at(1000).position, keys[1].position);
  assert.deepEqual(at(2000).position, keys[2].position);
  assert.equal(at(2000).fov, 70);

  const mid = at(500);
  assert.ok(Number.isFinite(mid.position[0]));
  assert.ok(mid.position[0] > 0 && mid.position[0] < 10, `mid x ${mid.position[0]}`);
  assert.ok(mid.fov > 50 && mid.fov < 60);

  assert.deepEqual(at(-500).position, keys[0].position);
  assert.deepEqual(at(5000).position, keys[2].position);

  // clipT0 shifts the key times: t 3000 with clipT0 2000 is key 1000.
  const shifted = cameraFor(rig, { t: 3000, agents: new Map(), clipT0: 2000 });
  assert.deepEqual(shifted.position, keys[1].position);

  // One key is not a path.
  const single = { type: 'path', keys: [keys[0]], fov: 50 };
  assert.throws(
    () => cameraFor(single, { t: 0, agents: new Map(), clipT0: 0 }),
    { message: 'path camera needs at least 2 keys' },
  );
});

test('smoothYaw returns a steady yaw unchanged, lags a step change, and is repeatable', () => {
  const steady = [{ t: 0, yaw: 0.5 }, { t: 500, yaw: 0.5 }];
  assert.equal(smoothYaw(steady, 2000), 0.5);

  const step = [{ t: 0, yaw: 0 }, { t: 1000, yaw: 1 }];
  const halfway = smoothYaw(step, 1400);
  assert.ok(Math.abs(halfway - 0.5) < 0.02, `after 400 ms: ${halfway}`);
  assert.ok(smoothYaw(step, 1000) < 0.01, 'no change before the step');

  assert.equal(smoothYaw(step, 1700), smoothYaw(step, 1700));

  // Across the pi boundary the smoothed yaw stays near pi instead of sweeping through zero.
  const wrap = [{ t: 0, yaw: 3.1 }, { t: 100, yaw: -3.1 }];
  for (let t = 0; t <= 1000; t += 50) {
    const y = smoothYaw(wrap, t);
    assert.ok(Math.abs(y) > 3, `yaw ${y} at ${t}`);
  }
});

test('a rig for an unknown agent is null, and defaultRigFor builds a named rig', () => {
  const empty = { t: 0, agents: new Map(), clipT0: 0 };
  assert.equal(cameraFor({ type: 'follow', agent: 'Ghost' }, empty), null);
  assert.equal(cameraFor({ type: 'orbit', agent: 'Ghost' }, empty), null);

  const orbit = defaultRigFor('orbit', 'Tom');
  assert.equal(orbit.type, 'orbit');
  assert.equal(orbit.agent, 'Tom');

  const free = { type: 'free', position: [1, 2, 3], target: [0, 0, 0], fov: 40 };
  assert.equal(cameraFor(free, empty), free);
});
