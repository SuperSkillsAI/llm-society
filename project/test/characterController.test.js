// Tests for src/physics/characterController.js against synthetic geometry (no real zone GLBs
// needed -- the controller is DOM-free so this exercises exactly the code path the headless
// world server and the browser player both run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { CharacterController, CAPSULE } from '../src/physics/characterController.js';
import { meshFromSoup } from '../server/world/loadCollider.js';

const R = CAPSULE.radius, H = CAPSULE.height;
const WALK = 4.5, SPRINT = 9, GRAVITY = -22, JUMP = 8;
const DT = 1 / 60;

function quad(points, name = 'q') {
  const position = new Float32Array(points.flat());
  const index = new Uint32Array([0, 1, 2, 0, 2, 3]);
  return meshFromSoup(position, index, name);
}

// A flat floor spanning [-half, half] on both x and z, at height y.
function floorAt(y, half = 50) {
  return quad(
    [
      [-half, y, -half],
      [half, y, -half],
      [half, y, half],
      [-half, y, half],
    ],
    `floor@${y}`,
  );
}

// A vertical wall quad at x=xAt, spanning z in [z0, z1] and y in [yMin, yMax].
function wallAt(xAt, z0, z1, yMin = -1, yMax = 10) {
  return quad(
    [
      [xAt, yMin, z0],
      [xAt, yMin, z1],
      [xAt, yMax, z1],
      [xAt, yMax, z0],
    ],
    `wall@${xAt}`,
  );
}

function newState(x, feetY, z) {
  return { position: new Vector3(x, feetY + H, z), velocity: new Vector3(), onGround: false };
}

function run(controller, state, input, colliders, steps, onEachFrame) {
  const getColliders = () => colliders;
  for (let i = 0; i < steps; i++) {
    controller.step(state, input, DT, getColliders);
    if (onEachFrame) onEachFrame(state, i);
  }
}

test('flat floor: grounded, no horizontal drift with no input', () => {
  const controller = new CharacterController({});
  const floor = floorAt(0);
  const state = newState(0, 2, 0); // drop in from above
  run(controller, state, { move: new Vector3(0, 0, 0), jump: false }, [floor], 120);
  const feetY = state.position.y - H;
  assert.ok(state.onGround, 'should have settled onto the floor');
  assert.ok(Math.abs(feetY - 0) < 0.05, `feet should rest at y~0, got ${feetY}`);
  assert.equal(state.position.x, 0, 'no horizontal input should mean no x drift');
  assert.equal(state.position.z, 0, 'no horizontal input should mean no z drift');
});

for (const [label, speed] of [['walk', WALK], ['sprint', SPRINT]]) {
  test(`wall blocks approach at ${label} speed, including a 0.1m thin wall`, () => {
    const controller = new CharacterController({});
    const floor = floorAt(0);
    // a 0.1m-thick slab: two parallel faces 0.1m apart
    const wallFront = wallAt(5.0, -5, 5);
    const wallBack = wallAt(5.1, -5, 5);
    const state = newState(0, 0.05, 0);
    run(controller, state, { move: new Vector3(speed, 0, 0), jump: false }, [floor, wallFront, wallBack], 400);
    assert.ok(state.position.x < 4.7, `should be stopped before the wall at x=5 (${label}, got x=${state.position.x})`);
  });
}

test('1.0m doorway gap passes through; the solid wall beside it does not', () => {
  // wall along x=5, split into two segments leaving a 1.0m gap centred on z=0
  const floor = floorAt(0);
  const left = wallAt(5, -5, -0.5);
  const right = wallAt(5, 0.5, 5);

  const through = new CharacterController({});
  const stateThrough = newState(0, 0.05, 0); // aligned with the gap
  run(through, stateThrough, { move: new Vector3(WALK, 0, 0), jump: false }, [floor, left, right], 400);
  assert.ok(stateThrough.position.x > 6, `should pass through the 1.0m doorway, got x=${stateThrough.position.x}`);

  const blocked = new CharacterController({});
  const stateBlocked = newState(0, 0.05, 3); // aligned with the solid right segment
  run(blocked, stateBlocked, { move: new Vector3(WALK, 0, 0), jump: false }, [floor, left, right], 400);
  assert.ok(stateBlocked.position.x < 4.7, `should be blocked by the solid wall, got x=${stateBlocked.position.x}`);
});

test('a 0.3m step is climbed; a 0.8m ledge is not', () => {
  function stepWorld(riseHeight) {
    const lower = floorAt(0);
    const upper = quad(
      [
        [2, riseHeight, -5],
        [100, riseHeight, -5],
        [100, riseHeight, 5],
        [2, riseHeight, 5],
      ],
      'upper',
    );
    const riser = wallAt(2, -5, 5, -1, riseHeight);
    return [lower, upper, riser];
  }

  const climb = new CharacterController({});
  const stateClimb = newState(-5, 0.05, 0);
  run(climb, stateClimb, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.3), 400);
  const feetClimb = stateClimb.position.y - H;
  assert.ok(stateClimb.position.x > 2.5, `should climb the 0.3m step and keep going, got x=${stateClimb.position.x}`);
  assert.ok(Math.abs(feetClimb - 0.3) < 0.1, `feet should rest on the upper level (~0.3), got ${feetClimb}`);

  const blocked = new CharacterController({});
  const stateBlocked = newState(-5, 0.05, 0);
  run(blocked, stateBlocked, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.8), 400);
  const feetBlocked = stateBlocked.position.y - H;
  assert.ok(stateBlocked.position.x < 2.2, `should be blocked by the 0.8m ledge, got x=${stateBlocked.position.x}`);
  assert.ok(Math.abs(feetBlocked - 0) < 0.1, `should still be on the lower floor, got feetY=${feetBlocked}`);
});

test('a 0.55m step is climbed cleanly with stepHeight = 0.65m and radius = 0.35m', () => {
  function stepWorld(riseHeight) {
    const lower = floorAt(0);
    const upper = quad(
      [
        [2, riseHeight, -5],
        [100, riseHeight, -5],
        [100, riseHeight, 5],
        [2, riseHeight, 5],
      ],
      'upper',
    );
    const riser = wallAt(2, -5, 5, -1, riseHeight);
    return [lower, upper, riser];
  }

  const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
  const state = newState(-5, 0.05, 0);
  run(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.55), 400);
  const feetY = state.position.y - H;
  assert.ok(state.position.x > 2.5, `should climb the 0.55m step and keep going, got x=${state.position.x}`);
  assert.ok(Math.abs(feetY - 0.55) < 0.1, `feet should rest on the upper level (~0.55), got ${feetY}`);
});

test('an exact 0.65m step is climbed cleanly with stepHeight = 0.65m and radius = 0.35m', () => {
  function stepWorld(riseHeight) {
    const lower = floorAt(0);
    const upper = quad(
      [
        [2, riseHeight, -5],
        [100, riseHeight, -5],
        [100, riseHeight, 5],
        [2, riseHeight, 5],
      ],
      'upper',
    );
    const riser = wallAt(2, -5, 5, -1, riseHeight);
    return [lower, upper, riser];
  }

  const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
  const state = newState(-5, 0.05, 0);
  run(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.65), 400);
  const feetY = state.position.y - H;
  assert.ok(state.position.x > 2.5, `should climb the exact 0.65m step and keep going, got x=${state.position.x}`);
  assert.ok(Math.abs(feetY - 0.65) < 0.1, `feet should rest on the upper level (~0.65), got ${feetY}`);
  assert.ok(state.onGround, 'should be grounded on the upper platform');
});

test('a 0.70m step is blocked when stepHeight = 0.65m and radius = 0.35m', () => {
  function stepWorld(riseHeight) {
    const lower = floorAt(0);
    const upper = quad(
      [
        [2, riseHeight, -5],
        [100, riseHeight, -5],
        [100, riseHeight, 5],
        [2, riseHeight, 5],
      ],
      'upper',
    );
    const riser = wallAt(2, -5, 5, -1, riseHeight);
    return [lower, upper, riser];
  }

  const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
  const state = newState(-5, 0.05, 0);
  run(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.70), 400);
  const feetY = state.position.y - H;
  assert.ok(state.position.x < 2.2, `should be blocked by the 0.70m step, got x=${state.position.x}`);
  assert.ok(Math.abs(feetY - 0) < 0.1, `should remain on the lower floor, got feetY=${feetY}`);
});

function rampWorld(angleDeg, rampLength) {
  const h = rampLength * Math.tan((angleDeg * Math.PI) / 180);
  const approach = floorAt(0);
  const ramp = quad(
    [
      [0, 0, -5],
      [rampLength, h, -5],
      [rampLength, h, 5],
      [0, 0, 5],
    ],
    `ramp@${angleDeg}`,
  );
  const plateau = quad(
    [
      [rampLength, h, -5],
      [rampLength + 100, h, -5],
      [rampLength + 100, h, 5],
      [rampLength, h, 5],
    ],
    'plateau',
  );
  return { colliders: [approach, ramp, plateau], h };
}

test('a 30deg ramp is climbable (within the 50deg slope limit)', () => {
  const controller = new CharacterController({}); // default maxSlopeDeg = 50
  const { colliders, h } = rampWorld(30, 6);
  const state = newState(-5, 0.05, 0);
  let everUngrounded = false;
  run(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, colliders, 500, (s) => {
    if (!s.onGround) everUngrounded = true;
  });
  const feetY = state.position.y - H;
  assert.ok(state.position.x > 6 + 1, `should climb the ramp and reach the plateau, got x=${state.position.x}`);
  assert.ok(Math.abs(feetY - h) < 0.15, `feet should be at the plateau height ~${h.toFixed(2)}, got ${feetY}`);
});

test('a 65deg ramp is too steep to climb (beyond the 50deg slope limit)', () => {
  const controller = new CharacterController({}); // default maxSlopeDeg = 50
  const { colliders } = rampWorld(65, 2);
  const state = newState(-5, 0.05, 0);
  run(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, colliders, 400);
  const feetY = state.position.y - H;
  assert.ok(state.position.x < 1, `should be stopped at the foot of the steep ramp, got x=${state.position.x}`);
  assert.ok(Math.abs(feetY - 0) < 0.15, `should not have climbed at all, feetY=${feetY}`);
});

test('descending stairs: stays grounded every frame (no per-step free-fall)', () => {
  const controller = new CharacterController({});
  const treadW = 1, drop = 0.3, steps = 5;
  const colliders = [];
  for (let i = 0; i < steps; i++) {
    const x1 = i === steps - 1 ? i * treadW + 100 : (i + 1) * treadW; // last tread: long landing
    colliders.push(
      quad(
        [
          [i * treadW, -i * drop, -3],
          [x1, -i * drop, -3],
          [x1, -i * drop, 3],
          [i * treadW, -i * drop, 3],
        ],
        `tread${i}`,
      ),
    );
  }
  const state = newState(0.5, 0.05, 0);
  let everUngrounded = false;
  run(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, colliders, 250, (s, i) => {
    // allow the very first couple of settle frames before judging "every frame"
    if (i > 5 && !s.onGround) everUngrounded = true;
  });
  assert.ok(!everUngrounded, 'should remain grounded on every frame while descending the stairs');
  const feetY = state.position.y - H;
  assert.ok(feetY < -0.9, `should have descended most of the staircase, got feetY=${feetY}`);
});

test('jump apex height matches v^2/(2g) within 10%', () => {
  const controller = new CharacterController({ jumpSpeed: JUMP, gravity: GRAVITY });
  const floor = floorAt(0);
  const state = newState(0, 0.05, 0);
  // settle onto the floor first
  run(controller, state, { move: new Vector3(0, 0, 0), jump: false }, [floor], 10);
  assert.ok(state.onGround, 'must be grounded before jumping');
  const startFeetY = state.position.y - H;

  let maxFeetY = startFeetY;
  // one frame with jump=true triggers the jump; keep simulating (jump=false) to the apex and back down
  run(controller, state, { move: new Vector3(0, 0, 0), jump: true }, [floor], 1);
  run(controller, state, { move: new Vector3(0, 0, 0), jump: false }, [floor], 120, (s) => {
    const fy = s.position.y - H;
    if (fy > maxFeetY) maxFeetY = fy;
  });

  const apex = maxFeetY - startFeetY;
  const expected = (JUMP * JUMP) / (2 * -GRAVITY);
  assert.ok(Math.abs(apex - expected) / expected < 0.1, `apex ${apex.toFixed(3)} should be within 10% of ${expected.toFixed(3)}`);
});
