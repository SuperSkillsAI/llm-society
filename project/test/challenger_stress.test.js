// Adversarial empirical verification suite for physics, animation, and simulation invariants.
// Written and executed by challenger_1.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { CharacterController, CAPSULE } from '../src/physics/characterController.js';
import { meshFromSoup } from '../server/world/loadCollider.js';
import { createBody } from '../src/avatars/body.js';
import { poseFor, walkCycle } from '../src/avatars/pose.js';
import { drawnMotion, ESTIMATE_MAX_GAP_MS } from '../src/replay/replayScene.js';

const R = CAPSULE.radius; // 0.35m
const H = CAPSULE.height; // 1.75m
const DT = 1 / 60;
const WALK = 4.5;
const SPRINT = 9.0;

function quad(points, name = 'q') {
  const position = new Float32Array(points.flat());
  const index = new Uint32Array([0, 1, 2, 0, 2, 3]);
  return meshFromSoup(position, index, name);
}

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

function stepWorld(riseHeight, zSpan = 50) {
  const lower = floorAt(0, zSpan);
  const upper = quad(
    [
      [2, riseHeight, -zSpan],
      [100, riseHeight, -zSpan],
      [100, riseHeight, zSpan],
      [2, riseHeight, zSpan],
    ],
    `upper@${riseHeight}`,
  );
  const riser = wallAt(2, -zSpan, zSpan, -1, riseHeight);
  return [lower, upper, riser];
}

function newState(x, feetY, z) {
  return { position: new Vector3(x, feetY + H, z), velocity: new Vector3(), onGround: false };
}

function runSim(controller, state, input, colliders, steps, onFrame) {
  const getColliders = () => colliders;
  for (let i = 0; i < steps; i++) {
    controller.step(state, input, DT, getColliders);
    if (onFrame) onFrame(state, i);
  }
}

describe('Invariant Suite 1: Physics Step Climbing Stress Verification', () => {
  test('Step 0.40m: character climbs cleanly to upper platform with radius 0.35m', () => {
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
    const state = newState(-5, 0.05, 0);
    const feetHistory = [];
    runSim(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.40), 400, (s) => {
      feetHistory.push(s.position.y - H);
    });
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x > 2.5, `Character should climb 0.40m step and advance past x=2.5, got x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.40) < 0.05, `Feet should rest at y ~ 0.40m, got ${finalFeetY.toFixed(4)}`);
    assert.ok(state.onGround, 'Character should be grounded on upper platform');

    // Verify stability: last 60 frames must not oscillate
    const tail = feetHistory.slice(-60);
    const variance = Math.max(...tail) - Math.min(...tail);
    assert.ok(variance < 0.01, `Feet height on 0.40m platform must be stable, max variance=${variance}`);
  });

  test('Step 0.55m: character climbs cleanly to upper platform with radius 0.35m', () => {
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
    const state = newState(-5, 0.05, 0);
    const feetHistory = [];
    runSim(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.55), 400, (s) => {
      feetHistory.push(s.position.y - H);
    });
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x > 2.5, `Character should climb 0.55m step and advance past x=2.5, got x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.55) < 0.05, `Feet should rest at y ~ 0.55m, got ${finalFeetY.toFixed(4)}`);
    assert.ok(state.onGround, 'Character should be grounded on upper platform');

    const tail = feetHistory.slice(-60);
    const variance = Math.max(...tail) - Math.min(...tail);
    assert.ok(variance < 0.01, `Feet height on 0.55m platform must be stable, max variance=${variance}`);
  });

  test('Step 0.65m with stepHeight=0.65m: character ascends cleanly with gravity allowance', () => {
    // With 1-frame gravity sag tolerance in CharacterController._substep(), exact 0.65m step is climbed cleanly.
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
    const state = newState(-2, 0.05, 0);
    runSim(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.65), 300);
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x > 2.5, `Character with stepHeight=0.65m ascends 0.65m step cleanly to x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.65) < 0.05, `Feet rest on upper platform at ~0.65m, got ${finalFeetY.toFixed(4)}`);
    assert.ok(state.onGround, 'Character should be grounded on upper platform');
  });

  test('Step 0.65m with stepHeight adjusted for gravity allowance (stepHeight=0.66m): ascends cleanly', () => {
    // With stepHeight=0.66m (allowing for the 0.0061m gravity drop), the 0.65m step is climbed cleanly.
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.66 });
    const state = newState(-2, 0.05, 0);
    runSim(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.65), 300);
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x > 2.5, `With stepHeight=0.66m, character ascends 0.65m step cleanly to x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.65) < 0.05, `Feet rest on upper platform at ~0.65m, got ${finalFeetY.toFixed(4)}`);
  });

  test('Step 0.70m: obstacle > 0.65m correctly blocks motion', () => {
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
    const state = newState(-5, 0.05, 0);
    runSim(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.70), 400);
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x < 2.2, `Character must be blocked before step at x=2.0, got x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.0) < 0.05, `Character must remain on lower floor (y ~ 0), got ${finalFeetY.toFixed(4)}`);
  });

  test('Adversarial: sprint speed (9.0 m/s) on 0.55m step climbs without wall tunneling', () => {
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
    const state = newState(-5, 0.05, 0);
    runSim(controller, state, { move: new Vector3(SPRINT, 0, 0), jump: false }, stepWorld(0.55), 250);
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x > 2.5, `Sprint should climb 0.55m step, got x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.55) < 0.05, `Feet should rest at y ~ 0.55m after sprint, got ${finalFeetY.toFixed(4)}`);
  });

  test('Adversarial: diagonal approach (45 deg) climbs 0.55m step without deflection stall', () => {
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
    const state = newState(-5, 0.05, 0);
    const moveX = WALK * Math.cos(Math.PI / 4);
    const moveZ = WALK * Math.sin(Math.PI / 4);
    runSim(controller, state, { move: new Vector3(moveX, 0, moveZ), jump: false }, stepWorld(0.55, 50), 400);
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x > 2.5, `Diagonal approach must climb 0.55m step, got x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.55) < 0.05, `Feet should rest on upper level, got ${finalFeetY.toFixed(4)}`);
  });

  test('Adversarial: step 0.75m (exceeding step limit) is strictly blocked', () => {
    const controller = new CharacterController({ radius: 0.35, height: 1.75, stepHeight: 0.65 });
    const state = newState(-5, 0.05, 0);
    runSim(controller, state, { move: new Vector3(WALK, 0, 0), jump: false }, stepWorld(0.75), 400);
    const finalFeetY = state.position.y - H;
    assert.ok(state.position.x < 2.2, `0.75m obstacle must block character, got x=${state.position.x.toFixed(3)}`);
    assert.ok(Math.abs(finalFeetY - 0.0) < 0.05, `Must stay on lower floor, got feetY=${finalFeetY.toFixed(4)}`);
  });
});

describe('Invariant Suite 2: Walk Cycle Phase Accumulation at Large Epoch Timestamps', () => {
  // Simple deterministic PRNG for reproducible adversarial test
  function makePRNG(seed = 123456789) {
    let s = seed;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  test('100 consecutive frames at epoch t ~ 1.792e9 s with randomized speed [0.5, 3.5] produces strict phase continuity', () => {
    const rand = makePRNG(42);
    const body = createBody({ name: 'Tom' });
    const t0 = 1792165116.214;
    const dt = 1 / 60; // 60 FPS
    let currentTime = t0;

    // Initial frame
    let speed = 0.5 + rand() * 3.0;
    body.setPose({ anim: 'walk', speed, t: currentTime });
    let lastPhase = body.getWalkPhase();
    assert.ok(lastPhase >= 0 && lastPhase < 1, `Initial phase must be in [0, 1), got ${lastPhase}`);

    const maxPhaseDiffThreshold = 0.05; // dt * freq max is (1/60) * (0.9 + 0.35 * 6) ~ 0.05

    for (let frame = 1; frame <= 100; frame++) {
      currentTime += dt;
      speed = 0.5 + rand() * 3.0; // Random speed between 0.5 and 3.5 m/s
      const freq = 0.9 + 0.35 * Math.min(speed, 6);
      const expectedDelta = dt * freq;

      body.setPose({ anim: 'walk', speed, t: currentTime });
      const currentPhase = body.getWalkPhase();

      // Check phase bounds
      assert.ok(currentPhase >= 0 && currentPhase < 1, `Frame ${frame}: phase must be in [0, 1), got ${currentPhase}`);

      // Delta phase modulo 1
      const actualDelta = ((currentPhase - lastPhase) % 1 + 1) % 1;
      const discrepancy = Math.abs(actualDelta - expectedDelta);

      assert.ok(
        discrepancy < 1e-6,
        `Frame ${frame}: phase discontinuity detected! speed=${speed.toFixed(3)}, expectedDelta=${expectedDelta.toFixed(6)}, actualDelta=${actualDelta.toFixed(6)}, diff=${discrepancy.toExponential(3)}`
      );

      // Verify no phase snap (delta must strictly match delta t * f(s))
      assert.ok(
        actualDelta <= maxPhaseDiffThreshold + 1e-5,
        `Frame ${frame}: phase snapped! actualDelta=${actualDelta} exceeded max possible per frame ${maxPhaseDiffThreshold}`
      );

      lastPhase = currentPhase;
    }
  });

  test('1000-frame extended stress test with extreme speed variations [0.05, 6.0] maintains phase accumulation', () => {
    const rand = makePRNG(999);
    const body = createBody({ name: 'Tom' });
    const t0 = 1792165116.214;
    const dt = 1 / 60;
    let currentTime = t0;

    let speed = 2.0;
    body.setPose({ anim: 'walk', speed, t: currentTime });
    let lastPhase = body.getWalkPhase();

    for (let frame = 1; frame <= 1000; frame++) {
      currentTime += dt;
      speed = 0.05 + rand() * 5.95; // Extreme speed range up to cap
      const freq = 0.9 + 0.35 * Math.min(speed, 6);
      const expectedDelta = dt * freq;

      body.setPose({ anim: 'walk', speed, t: currentTime });
      const currentPhase = body.getWalkPhase();

      const actualDelta = ((currentPhase - lastPhase) % 1 + 1) % 1;
      const discrepancy = Math.abs(actualDelta - expectedDelta);

      assert.ok(
        discrepancy < 1e-6,
        `Frame ${frame}: extended drift! expectedDelta=${expectedDelta.toFixed(6)}, actualDelta=${actualDelta.toFixed(6)}`
      );

      lastPhase = currentPhase;
    }
  });

  test('Walk cycle phase accumulation maintains continuity during speed deceleration to near-zero', () => {
    const body = createBody({ name: 'Tom' });
    const t0 = 1792165116.214;
    const dt = 1 / 60;
    let currentTime = t0;

    let lastPhase = null;
    // Decelerate smoothly from 4.0 m/s down to 0.1 m/s over 60 frames
    for (let frame = 0; frame < 60; frame++) {
      const speed = 4.0 - (frame / 59) * 3.9;
      body.setPose({ anim: 'walk', speed, t: currentTime });
      const currentPhase = body.getWalkPhase();

      if (lastPhase !== null) {
        const freq = 0.9 + 0.35 * Math.min(speed, 6);
        const expectedDelta = dt * freq;
        const actualDelta = ((currentPhase - lastPhase) % 1 + 1) % 1;
        assert.ok(Math.abs(actualDelta - expectedDelta) < 1e-6, `Deceleration frame ${frame} mismatch`);
      }

      lastPhase = currentPhase;
      currentTime += dt;
    }
  });
});

describe('Invariant Suite 3: drawnMotion() Stopping, 60x Playback, and Scrubbing', () => {
  test('Transition from walk to stop on real-speed recording produces exactly 0 walk-in-place frames', () => {
    let track = null;
    let tMs = 10000;

    // Simulate 10 frames of active walking with real speed
    for (let i = 0; i < 10; i++) {
      const res = drawnMotion({ speed: 3.2, anim: 'walk', x: i * 0.05, z: 0 }, tMs, track);
      assert.equal(res.speed, 3.2);
      assert.equal(res.anim, 'walk');
      assert.ok(res.track.hasRealSpeed);
      track = res.track;
      tMs += 16;
    }

    // Now transition to stop: speed = 0, anim = 'idle'
    const stopRes1 = drawnMotion({ speed: 0, anim: 'idle', x: 0.5, z: 0 }, tMs, track);
    assert.equal(stopRes1.speed, 0, 'Frame 1 after stop must have speed=0 immediately (no 8-frame decay)');
    assert.equal(stopRes1.anim, 'idle', 'Frame 1 after stop must be idle');
    track = stopRes1.track;
    tMs += 16;

    // Verify subsequent stop frames stay at speed 0
    for (let i = 2; i <= 10; i++) {
      const stopRes = drawnMotion({ speed: 0, anim: 'idle', x: 0.5, z: 0 }, tMs, track);
      assert.equal(stopRes.speed, 0, `Frame ${i} after stop must maintain speed=0`);
      assert.equal(stopRes.anim, 'idle');
      track = stopRes.track;
      tMs += 16;
    }
  });

  test('Transition from walk to stop with anim="talk" also stops immediately with 0 walk-in-place frames', () => {
    let track = null;
    let tMs = 20000;

    // Walking frame
    const walkRes = drawnMotion({ speed: 2.8, anim: 'walk', x: 1.0, z: 1.0 }, tMs, track);
    track = walkRes.track;
    tMs += 33;

    // Stopping while talking
    const stopRes = drawnMotion({ speed: 0, anim: 'talk', x: 1.0, z: 1.0 }, tMs, track);
    assert.equal(stopRes.speed, 0, 'Stopping while talking must immediately halt motion');
    assert.equal(stopRes.anim, 'talk');
  });

  test('Transition with residual low speed (speed <= 0.05) on real-speed recording stops immediately', () => {
    let track = null;
    let tMs = 30000;

    const walkRes = drawnMotion({ speed: 3.0, anim: 'walk', x: 0, z: 0 }, tMs, track);
    track = walkRes.track;
    tMs += 20;

    const stopRes = drawnMotion({ speed: 0.04, anim: 'idle', x: 0.01, z: 0 }, tMs, track);
    assert.equal(stopRes.speed, 0, 'speed <= 0.05 on real-speed track must resolve to 0');
    assert.equal(stopRes.anim, 'idle');
  });

  test('60x playback speed (gap = 1000ms to 4000ms) on old recording computes displacement without collapsing speed to 0', () => {
    // Old recording: speed recorded as 0, but position moves at 3.0 m/s
    let track = null;
    let tMs = 100000;
    let x = 0;

    // Initial draw establishes track
    const init = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
    track = init.track;

    // At 60x playback speed, a 33.3ms real frame interval becomes a 2000ms gap in recorded time!
    // In 2000ms (2.0s), an agent moving at 3 m/s travels 6.0 metres.
    const gapMs = 2000;
    const speedReal = 3.0;

    for (let step = 1; step <= 5; step++) {
      tMs += gapMs;
      x += speedReal * (gapMs / 1000);
      const res = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
      assert.ok(res.speed > 0.5, `Step ${step}: 60x playback speed must NOT collapse to 0, got speed=${res.speed.toFixed(3)}`);
      assert.equal(res.anim, 'walk', `Step ${step}: animation must be walk, got ${res.anim}`);
      track = res.track;
    }
  });

  test('60x playback speed near maximum gap threshold (gap = 5000ms < 6000ms) still estimates speed', () => {
    let track = null;
    let tMs = 200000;
    let x = 0;

    const init = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
    track = init.track;

    tMs += 5000; // 5 seconds gap
    x += 15.0; // 3 m/s * 5s = 15m
    const res = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
    assert.ok(res.speed > 0.5, `5000ms gap must estimate speed, got ${res.speed}`);
    assert.equal(res.anim, 'walk');
  });

  test('Gap > 6000ms is treated as a seek and falls back to natural pose for walking', () => {
    let track = null;
    let tMs = 300000;
    const init = drawnMotion({ speed: 0, anim: 'walk', x: 0, z: 0 }, tMs, track);
    track = init.track;

    // Seek: gap = 7000ms (> ESTIMATE_MAX_GAP_MS)
    tMs += 7000;
    const seekRes = drawnMotion({ speed: 0, anim: 'walk', x: 50, z: 0 }, tMs, track);
    assert.ok(seekRes.speed > 0, `Seek while walking should preserve natural speed (2.5), got ${seekRes.speed}`);
    assert.equal(seekRes.anim, 'walk');
  });

  test('Scrubbing backwards (gap < 0) calculates natural positive displacement using |gap|', () => {
    // Scrubbing backwards: t decreases, agent moves backwards along path
    let track = null;
    let tMs = 50000;
    let x = 100.0;

    // Initial position
    const init = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
    track = init.track;

    // Negative gaps: -100ms per step, x decreasing by 0.3m (speed ~ 3.0 m/s)
    for (let step = 1; step <= 5; step++) {
      tMs -= 100;
      x -= 0.3;
      const res = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
      assert.ok(res.speed > 0.5, `Backward step ${step}: speed must be positive and non-zero, got ${res.speed}`);
      assert.ok(!Number.isNaN(res.speed), 'Speed must not be NaN');
      assert.equal(res.anim, 'walk', 'Scrubbing backwards while walking must preserve walk animation');
      track = res.track;
    }
  });

  test('Scrubbing backwards with large negative gap (-2000ms) estimates displacement correctly', () => {
    let track = null;
    let tMs = 80000;
    let x = 50.0;

    const init = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
    track = init.track;

    tMs -= 2000; // -2.0s
    x -= 6.0;   // 3 m/s * 2s
    const res = drawnMotion({ speed: 0, anim: 'walk', x, z: 0 }, tMs, track);
    assert.ok(res.speed > 0.5, `Large backward step: speed must not collapse to 0, got ${res.speed}`);
    assert.equal(res.anim, 'walk');
  });
});

describe('Invariant Suite 4: Cyclic Action Parity (build / destroy with phase: 0)', () => {
  test('build action with phase: 0 oscillates hammer pitch across varying t and does not lock', () => {
    const pitches = [];
    // Sample across 2 seconds of time in 0.05s increments
    for (let t = 0; t <= 2.0; t += 0.05) {
      const pose = poseFor({ anim: 'build', t, speed: 0, phase: 0 });
      assert.equal(pose.prop, 'hammer', 'build pose must hold hammer');
      assert.equal(pose.held, 1, 'build pose must have held=1');
      pitches.push(pose.rArmPitch);
    }

    const minPitch = Math.min(...pitches);
    const maxPitch = Math.max(...pitches);
    const span = maxPitch - minPitch;

    assert.ok(span > 1.0, `build action hammer arm pitch must oscillate across time, min=${minPitch.toFixed(3)}, max=${maxPitch.toFixed(3)}, span=${span.toFixed(3)}`);
    assert.ok(!pitches.every((p) => Math.abs(p - pitches[0]) < 1e-4), 'build arm pitch must NOT stay fixed at phase 0');
  });

  test('destroy action with phase: 0 oscillates hammer pitch and torso pitch across varying t', () => {
    const armPitches = [];
    const torsoPitches = [];
    for (let t = 0; t <= 2.0; t += 0.05) {
      const pose = poseFor({ anim: 'destroy', t, speed: 0, phase: 0 });
      assert.equal(pose.prop, 'hammer', 'destroy pose must hold hammer');
      assert.equal(pose.held, 1, 'destroy pose must have held=1');
      armPitches.push(pose.rArmPitch);
      torsoPitches.push(pose.torsoPitch);
    }

    const armSpan = Math.max(...armPitches) - Math.min(...armPitches);
    const torsoSpan = Math.max(...torsoPitches) - Math.min(...torsoPitches);

    assert.ok(armSpan > 1.5, `destroy arm pitch must oscillate across time, span=${armSpan.toFixed(3)}`);
    assert.ok(torsoSpan > 0.2, `destroy torso pitch must oscillate across time, span=${torsoSpan.toFixed(3)}`);
    assert.ok(!armPitches.every((p) => Math.abs(p - armPitches[0]) < 1e-4), 'destroy arm pitch must NOT stay fixed');
  });

  test('Timed action (gather) with phase: 0 stays at start pose (0 < phase < 1 active progress rule)', () => {
    // For timed actions, phase: 0 represents the beginning of the timed gesture and SHOULD be respected
    const pose1 = poseFor({ anim: 'gather', t: 0.5, speed: 0, phase: 0 });
    const pose2 = poseFor({ anim: 'gather', t: 1.5, speed: 0, phase: 0 });
    assert.equal(pose1.rArmPitch, 0, 'gather at phase 0 should have rArmPitch=0');
    assert.equal(pose2.rArmPitch, 0, 'gather at phase 0 should remain at phase 0 even at t=1.5');
  });

  test('build action with active timed progress (0 < phase < 1) respects explicit phase', () => {
    const poseProgress = poseFor({ anim: 'build', t: 100, speed: 0, phase: 0.5 });
    // At phase 0.5, sin(TAU * 0.5 * 2) = sin(2*PI) = 0
    // rArmPitch = -1.0 + 1.4 * |sin(2*PI)| = -1.0
    assert.ok(Math.abs(poseProgress.rArmPitch - (-1.0)) < 1e-5, `build with phase=0.5 should use explicit phase, got ${poseProgress.rArmPitch}`);
  });
});
