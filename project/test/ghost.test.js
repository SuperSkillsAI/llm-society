// Tests for the ghost camera math (ghostCamera.js), ray picking (pick.js) and the overlay rules
// (overlayModel.js). Pure logic: no DOM, no THREE. Run with `node --test test/ghost.test.js`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createGhost,
  followPose,
  easeToward,
  WORLD_LIMITS,
  SPEED_MIN,
  SPEED_MAX,
} from '../src/ghost/ghostCamera.js';
import { pickAgentByRay } from '../src/ghost/pick.js';
import {
  mergeOverlays,
  needBars,
  nameLabel,
  thoughtText,
  captionFor,
  homeMarkers,
  DEFAULT_OVERLAYS,
} from '../src/ghost/overlayModel.js';

const EPS = 1e-9;
const near = (a, b, eps = EPS) => Math.abs(a - b) < eps;

test('(1) forward and strafe follow the yaw convention', () => {
  const fwd = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  fwd.update(1, new Set(['KeyW']));
  assert.ok(near(fwd.state.position[0], 0) && near(fwd.state.position[2], -20), 'yaw 0 forward is -z');

  const quarter = createGhost({ position: [0, 0, 0], yaw: Math.PI / 2, pitch: 0 });
  quarter.update(1, new Set(['KeyW']));
  assert.ok(near(quarter.state.position[0], -20) && near(quarter.state.position[2], 0), 'yaw pi/2 forward is -x');

  const strafe = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  strafe.update(1, new Set(['KeyD']));
  assert.ok(near(strafe.state.position[0], 20) && near(strafe.state.position[2], 0), 'D at yaw 0 is +x');
});

test('(2) pitch lifts forward motion and look() clamps pitch to +-1.55', () => {
  const g = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0.5 });
  g.update(1, new Set(['KeyW']));
  assert.ok(g.state.position[1] > 0, 'pitch +0.5 moves up while going forward');

  g.look(0, -1e6); // pointer up: pitch increases
  assert.equal(g.state.pitch, 1.55);
  g.look(0, 1e6); // pointer down: pitch decreases
  assert.equal(g.state.pitch, -1.55);
});

test('(3) Shift multiplies the distance by 4', () => {
  const walk = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  walk.update(1, new Set(['KeyW']));
  const left = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  left.update(1, new Set(['KeyW', 'ShiftLeft']));
  const right = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  right.update(1, new Set(['KeyW', 'ShiftRight']));
  assert.ok(near(-left.state.position[2], 4 * -walk.state.position[2]), 'ShiftLeft = 4x');
  assert.ok(near(-right.state.position[2], 4 * -walk.state.position[2]), 'ShiftRight = 4x');
});

test('(4) wheel scales speed by 1.15 per notch and clamps at SPEED_MAX and SPEED_MIN', () => {
  const g = createGhost();
  assert.equal(g.state.speedScale, 1);
  g.wheel(-1);
  assert.ok(near(g.state.speedScale, 1.15));
  g.wheel(1);
  assert.ok(near(g.state.speedScale, 1));

  for (let i = 0; i < 200; i++) g.wheel(-1);
  assert.equal(g.state.speedScale, SPEED_MAX);
  assert.equal(SPEED_MAX, 20);

  for (let i = 0; i < 200; i++) g.wheel(1);
  assert.ok(near(g.state.speedScale, SPEED_MIN));
  assert.equal(SPEED_MIN, 0.1);
});

test('(5) Space and KeyC move vertically at ghost speed; W+D is normalised', () => {
  const up = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  up.update(1, new Set(['Space']));
  assert.ok(near(up.state.position[1], 20), 'Space up at 20 m/s');

  const down = createGhost({ position: [0, 100, 0], yaw: 0, pitch: 0 });
  down.update(1, new Set(['KeyC']));
  assert.ok(near(down.state.position[1], 80), 'KeyC down at 20 m/s');

  const straight = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  straight.update(1, new Set(['KeyW']));
  const diagonal = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  diagonal.update(1, new Set(['KeyW', 'KeyD']));
  const dist = Math.hypot(diagonal.state.position[0], diagonal.state.position[2]);
  assert.ok(near(dist, Math.hypot(straight.state.position[0], straight.state.position[2])), 'diagonal = straight');
});

test('(6) no collision inside zones, and the position clamps to WORLD_LIMITS', () => {
  // A point inside a zone rectangle (meridian/north side): nothing blocks the move.
  const inside = createGhost({ position: [-100, 2, -100], yaw: 0, pitch: 0 });
  inside.update(0.5, new Set(['KeyD']));
  assert.ok(inside.state.position[0] > -100, 'moves freely inside a zone');

  const east = createGhost({ position: [0, 30, 40], yaw: 0, pitch: 0 });
  east.update(1000, new Set(['KeyD']));
  assert.equal(east.state.position[0], WORLD_LIMITS.x1);
  assert.equal(east.state.position[0], 2400);

  const top = createGhost({ position: [0, 30, 40], yaw: 0, pitch: 0 });
  top.update(1000, new Set(['Space']));
  assert.equal(top.state.position[1], WORLD_LIMITS.yMax);

  const bottom = createGhost({ position: [0, 30, 40], yaw: 0, pitch: 0 });
  bottom.update(1000, new Set(['KeyC']));
  assert.equal(bottom.state.position[1], WORLD_LIMITS.yMin);
});

test('(7) while following, update() does not move the camera; follow(null) releases it', () => {
  const g = createGhost({ position: [0, 30, 40], yaw: 0, pitch: 0 });
  g.follow('Tom');
  assert.equal(g.state.following, 'Tom');
  const before = [...g.state.position];
  g.update(1, new Set(['KeyW']));
  assert.deepEqual(g.state.position, before, 'no movement while following');

  g.follow(null);
  assert.equal(g.state.following, null);
  g.update(1, new Set(['KeyW']));
  assert.notDeepEqual(g.state.position, before, 'moves again after release');
});

test('(8) followPose puts the camera behind the agent and looks at its head', () => {
  const agent = { x: 10, y: 0, z: 20, yaw: 0 };
  const pose = followPose(agent, { distance: 5, height: 2.2 });
  assert.ok(near(pose.position[0], 10), 'x matches the agent');
  assert.ok(near(pose.position[2], 25), 'z = agent.z + distance at yaw 0');
  assert.ok(near(pose.position[1], 2.2), 'y = agent.y + height');

  // The camera's forward vector (same formula as ghostCamera update) must point at the head.
  const { yaw, pitch } = pose;
  const f = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
  const toHead = [10 - pose.position[0], 0 + 1.45 - pose.position[1], 20 - pose.position[2]];
  const len = Math.hypot(...toHead);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(f[i] - toHead[i] / len) < 1e-6, `forward[${i}] points at the head`);
  }
});

test('(9) easeToward: half-way after one half-life, exact after a long dt, shortest way around +-PI', () => {
  const from = { position: [0, 0, 0], yaw: 0, pitch: 0 };
  const to = { position: [10, 0, 0], yaw: 0, pitch: 0 };
  const half = easeToward(from, to, 0.25, 0.25);
  assert.ok(near(half.position[0], 5), 'half-way after one half-life');

  const done = easeToward(from, to, 1000, 0.25);
  assert.ok(near(done.position[0], 10, 1e-12), 'exact after a very long dt');

  const wrap = easeToward(
    { position: [0, 0, 0], yaw: Math.PI - 0.1, pitch: 0 },
    { position: [0, 0, 0], yaw: -Math.PI + 0.1, pitch: 0 },
    0.25,
    0.25,
  );
  assert.ok(Math.abs(Math.abs(wrap.yaw) - Math.PI) < 0.01, `short way around, got ${wrap.yaw}`);
});

test('(10) applyTo writes position and rotation and sets order YXZ', () => {
  const calls = [];
  const camera = {
    position: { set: (...a) => calls.push(['position', ...a]) },
    rotation: { order: '', set: (...a) => calls.push(['rotation', ...a]) },
  };
  const g = createGhost({ position: [1, 2, 3], yaw: 0.4, pitch: -0.2 });
  g.applyTo(camera);
  assert.equal(camera.rotation.order, 'YXZ');
  assert.deepEqual(calls, [
    ['position', 1, 2, 3],
    ['rotation', -0.2, 0.4, 0],
  ]);
});

test('(11) pickAgentByRay: nearest on the ray wins; behind, off-ray and empty give null', () => {
  const origin = [0, 1, 0];
  const dir = [0, 0, -1]; // looking north (-z)
  const near1 = { name: 'Near', x: 0, y: 0, z: -10 }; // on the ray
  const far1 = { name: 'Far', x: 0, y: 0, z: -30 }; // on the ray, further
  const behind = { name: 'Behind', x: 0, y: 0, z: 10 }; // behind the camera
  const offRay = { name: 'OffRay', x: 5, y: 0, z: -10 }; // 5 m to the side

  assert.equal(pickAgentByRay(origin, dir, [far1, near1, behind, offRay]), 'Near');
  assert.equal(pickAgentByRay(origin, dir, [behind, offRay]), null, 'behind and off-ray are ignored');
  assert.equal(pickAgentByRay(origin, dir, [offRay]), null, 'off by more than radius is ignored');
  assert.equal(pickAgentByRay(origin, dir, []), null, 'no agents gives null');
  assert.equal(pickAgentByRay(origin, dir, [far1]), 'Far', 'a lone agent on the ray is picked');
});

test('(12) overlayModel: merge, need bars, labels, thought text, captions and home markers', () => {
  const merged = mergeOverlays(DEFAULT_OVERLAYS, { bubbles: 0, junk: 1, thoughts: 'yes' });
  assert.deepEqual(Object.keys(merged).sort(), Object.keys(DEFAULT_OVERLAYS).sort(), 'unknown keys dropped');
  assert.equal(merged.bubbles, false);
  assert.equal(merged.thoughts, true);
  assert.equal(merged.junk, undefined);

  const bars = needBars({ h: 0.6, t: 0.4, e: 0.1 });
  assert.deepEqual(
    bars.map((b) => [b.key, b.label, b.color]),
    [
      ['hunger', 'Food', '#5fb86b'],
      ['thirst', 'Water', '#e0b23a'],
      ['energy', 'Rest', '#d9534f'],
    ],
  );
  const long = needBars({ hunger: 0.5, thirst: 0.25, energy: 1 });
  assert.deepEqual(
    long.map((b) => b.fraction),
    [0.5, 0.25, 1],
    'long key style accepted',
  );
  const clamped = needBars({ h: 2, t: -1, e: NaN });
  assert.deepEqual(
    clamped.map((b) => b.fraction),
    [1, 0, 0],
    'clamped to 0..1',
  );

  assert.equal(nameLabel('Tom', 'starving'), 'Tom — starving');
  assert.equal(nameLabel('Tom', null), 'Tom');

  const longReason = 'x'.repeat(200);
  assert.equal(thoughtText({ reason: longReason }), longReason);   // never cut
  assert.equal(thoughtText({ reason: '  short  ' }), 'short');
  assert.equal(thoughtText(null), '');
  // The live caption shows up to 300 characters; exported videos keep the one-line 140.
  assert.equal(captionFor({ reason: 'y'.repeat(250) }, { thoughts: true }).length, 250);
  assert.equal(captionFor({ reason: 'y'.repeat(4000) }, { thoughts: true }).length, 4000);

  const decision = { goal: 'gather', reason: 'hungry, food is near' };
  assert.equal(captionFor(decision, { thoughts: true }), 'hungry, food is near');
  assert.equal(captionFor(decision, { thoughts: false }), 'gather');
  assert.equal(captionFor(null, { thoughts: false }), '');

  const markers = homeMarkers({
    homes: [
      { owner: 'Tom', id: 'home-Tom', x: 1, z: 2 },
      { owner: 'X', id: 'bad', x: NaN, z: 1 },
      null,
      { owner: null, id: 'home-gone', x: 3, z: 4 },
    ],
  });
  assert.equal(markers.length, 2);
  assert.equal(markers[0].label, "Tom's Home");
  assert.equal(markers[1].label, 'Abandoned Home');
});

test('(13) Arrow keys and KeyE/KeyQ match WASD and Space/KeyC flight', () => {
  const arrowFwd = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  arrowFwd.update(1, new Set(['ArrowUp']));
  assert.ok(near(arrowFwd.state.position[2], -20), 'ArrowUp moves forward (-z)');

  const arrowBack = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  arrowBack.update(1, new Set(['ArrowDown']));
  assert.ok(near(arrowBack.state.position[2], 20), 'ArrowDown moves backward (+z)');

  const arrowRight = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  arrowRight.update(1, new Set(['ArrowRight']));
  assert.ok(near(arrowRight.state.position[0], 20), 'ArrowRight strafes right (+x)');

  const arrowLeft = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  arrowLeft.update(1, new Set(['ArrowLeft']));
  assert.ok(near(arrowLeft.state.position[0], -20), 'ArrowLeft strafes left (-x)');

  const upE = createGhost({ position: [0, 0, 0], yaw: 0, pitch: 0 });
  upE.update(1, new Set(['KeyE']));
  assert.ok(near(upE.state.position[1], 20), 'KeyE moves up (+y)');

  const downQ = createGhost({ position: [0, 100, 0], yaw: 0, pitch: 0 });
  downQ.update(1, new Set(['KeyQ']));
  assert.ok(near(downQ.state.position[1], 80), 'KeyQ moves down (-y)');
});

