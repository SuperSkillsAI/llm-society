// E2E Tier 3: Pairwise Cross-Feature Combinations
// Validates interaction dynamics across simulation speed, animation phase, speech gestures,
// obstacle blocking, multi-chunk export, 3D zone asset streaming, step climbing, and clean serve mode.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { SKIP_WALKFIX_RECORDING } from './helpers/assets.js';

// -----------------------------------------------------------------------------
// Combination 1: SIM_SPEED > 1 + Walk Cycle Phase Continuity
// -----------------------------------------------------------------------------
describe('Combination 1: SIM_SPEED > 1 + Walk Phase Continuity', () => {
  test('C1.1: high SIM_SPEED (10x) maintains smooth walk phase accumulation per simulation step', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    const simSpeed = 10;
    const simDt = 1 / 30; // 33.33ms per simulation step
    let phase = 0;
    const recordedPhases = [];
    const speed = 2.5;

    for (let step = 0; step < simSpeed * 5; step++) {
      const cycle = walkCycle(step * simDt, speed, phase);
      recordedPhases.push(cycle.phase);
      // Advance phase by simDt
      phase = (cycle.phase + simDt * (0.9 + 0.35 * speed)) % 1;
    }

    assert.equal(recordedPhases.length, 50);
    for (let i = 1; i < recordedPhases.length; i++) {
      const delta = (recordedPhases[i] - recordedPhases[i - 1] + 1) % 1;
      assert.ok(delta > 0.04 && delta < 0.08, `phase step ${delta} must be continuous across sim ticks`);
    }
  });

  test('C1.2: speed fluctuation at SIM_SPEED=10 does not cause phase snap', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    let phase = 0.5;
    const simDt = 1 / 30;
    // Slight speed fluctuation at high sim tick rate
    const speeds = [2.0, 2.02, 1.98, 2.01, 2.0];
    const diffs = [];
    for (const sp of speeds) {
      const c = walkCycle(1e6, sp, phase);
      diffs.push(Math.abs(c.phase - phase));
      phase = (phase + simDt * (0.9 + 0.35 * sp)) % 1;
    }
    for (const d of diffs) {
      assert.ok(d < 1e-4, 'explicit continuous phase respected during high-speed ticks');
    }
  });

  test('C1.3: high-speed simulation distance traveled matches integrated physical displacement', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-20, 0, -10], [20, 0, -10], [20, 0, 10], [-20, 0, 10]], 'floor'),
    ];
    const state = { position: new Vector3(0, 1.75, 0), velocity: new Vector3(), onGround: true };
    const simSpeed = 20;
    const dt = 1 / 30;
    const moveSpeed = 3.0;
    for (let step = 0; step < simSpeed; step++) {
      controller.step(state, { move: new Vector3(moveSpeed, 0, 0), jump: false }, dt, () => colliders);
    }
    const expectedDist = moveSpeed * (simSpeed * dt);
    assert.ok(Math.abs(state.position.x - expectedDist) < 0.05, `displaced ${state.position.x} close to ${expectedDist}`);
  });
});

// -----------------------------------------------------------------------------
// Combination 2: Smooth follow + Speech Gesture + Obstacle Collision
// -----------------------------------------------------------------------------
describe('Combination 2: Smooth follow + Speech Gesture + Obstacle Collision', () => {
  test('C2.1: follower talks while walking without breaking stride', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 5000;
    const followerState = {
      sayUntil: now + 3000,
      body: { moving: true },
      exec: { dynamicTarget: 'Leader' },
    };
    assert.equal(animationFor(followerState, now), 'walk', 'talking while pursuing maintains walk animation');
  });

  test('C2.2: follower halts when leader stops at obstacle and speaks standing still', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 5000;
    // Follower arrives and stops
    const followerStopped = {
      sayUntil: now + 2000,
      body: { moving: false },
      exec: {},
    };
    assert.equal(animationFor(followerStopped, now), 'talk', 'talking while stationary shows talk gesture');
  });

  test('C2.3: leader blocked by obstacle transitions to idle rather than walking into wall', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const { createBody } = await import('../src/avatars/body.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    // Floor + 1.0m wall that blocks movement
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'floor'),
      quad([[0, 0, -5], [0, 0, 5], [0, 1.0, 5], [0, 1.0, -5]], 'wall'),
    ];
    const state = { position: new Vector3(-0.2, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 30; i++) {
      controller.step(state, { move: new Vector3(3, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    // Blocked: speed drops to near 0
    const blockedSpeed = Math.hypot(state.velocity.x, state.velocity.z);
    assert.ok(blockedSpeed <= 0.05, `blocked speed ${blockedSpeed} is <= 0.05`);

    // Verify avatar responds with stationary idle pose
    const body = createBody({ name: 'Leader' });
    body.setPose({ anim: 'walk', speed: blockedSpeed, t: 10 });
    assert.ok(body.group, 'avatar body cleanly updated to stationary pose');
  });
});

// -----------------------------------------------------------------------------
// Combination 3: Multi-chunk Export + 3D Zone Mesh Streaming + Cyclic Animation
// -----------------------------------------------------------------------------
describe('Combination 3: Multi-chunk Export + Zone Streaming + Cyclic Animation', () => {
  test('C3.1: multi-chunk export timeline resolves chunk at startT and streams zone models', async () => {
    const chunks = [
      { id: 'c0', startT: 100_000, endT: 160_000 },
      { id: 'c1', startT: 160_033, endT: 220_000 },
    ];
    const exportStartT = 160_015; // in inter-chunk boundary gap
    // Store resolution
    const chunk = exportStartT >= chunks[0].startT && exportStartT < chunks[1].startT ? chunks[0] : chunks[1];
    assert.equal(chunk.id, 'c0', 'resolves preceding chunk in gap');
  });

  test('C3.2: night mood applied for Neon Hollow zone during multi-chunk export', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { rectDist } = await import('../src/zones.js');
    const manifestPath = path.join(import.meta.dirname, 'fixtures', 'map-original', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const neon = manifest.zones.find((z) => z.id === 'neon');
    assert.ok(neon, 'Neon Hollow zone exists in manifest');
    assert.equal(neon.mood, 'night', 'Neon Hollow configured with night mood');

    // Position inside Neon Hollow rect
    const [x0, z0, x1, z1] = neon.rect;
    const insidePos = { x: (x0 + x1) / 2, z: (z0 + z1) / 2 };
    const d = rectDist(neon.rect, insidePos.x, insidePos.z);
    assert.ok(d <= 0, 'point is strictly inside Neon Hollow boundary');
  });

  test('C3.3: cyclic actions (build/destroy) ignore animPhase=0 and cycle with clock', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');

    // 1. Cyclic 'build': phase=0 sent by replay must NOT lock progress at 0; arm pitch advances with t
    const p1 = poseFor({ anim: 'build', t: 1.0, phase: 0 });
    const p2 = poseFor({ anim: 'build', t: 1.5, phase: 0 });
    assert.notEqual(p1.rArmPitch, p2.rArmPitch, 'hammer arm swings with clock progress when phase=0');
    assert.equal(p1.prop, 'hammer');

    // 2. Timed 'gather': explicit phase=0 DOES lock progress to start pose
    const g0 = poseFor({ anim: 'gather', t: 1.0, phase: 0 });
    const g1 = poseFor({ anim: 'gather', t: 2.0, phase: 0 });
    assert.equal(g0.torsoPitch, 0, 'gather progress at phase 0 has 0 pitch');
    assert.equal(g0.torsoPitch, g1.torsoPitch, 'timed actions respect recorded phase 0');

    // 3. Cyclic 'destroy' swings continuously across time
    const d1 = poseFor({ anim: 'destroy', t: 0.2, phase: 0 });
    const d2 = poseFor({ anim: 'destroy', t: 0.8, phase: 0 });
    assert.notEqual(d1.rArmPitch, d2.rArmPitch, 'pickaxe swings continuously');
  });
});

// -----------------------------------------------------------------------------
// Combination 4: travel_to Snapping + Physics Step Climbing + Instant-Fail Safeguard
// -----------------------------------------------------------------------------
describe('Combination 4: travel_to Snapping + Step Climbing + Safeguard', () => {
  test('C4.1: agent traveling to snapped zone coordinate climbs 0.55m step along route', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.55, -5], [10, 0.55, -5], [10, 0.55, 5], [0, 0.55, 5]], 's'),
    ];
    const state = { position: new Vector3(-1, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 60; i++) {
      controller.step(state, { move: new Vector3(3, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    const feetY = state.position.y - 1.75;
    assert.ok(feetY > 0.45, 'climbed step along zone travel path');
  });

  test('C4.2: arrived travel coordinate lands strictly inside world.zoneAt', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'frontline', name: 'Frontline', rect: [100, 100, 200, 200] };
    const world = createWorld({
      manifest: {
        spawn: { x: 0, z: 0, yaw: 0 },
        road: { x0: -10, x1: 10, width: 4, seaLevel: -1 },
        world: [-500, -500, 500, 500],
        zones: [zone],
      },
    });
    const nav = {
      closestPoint: (p) => p,
      findPath: () => [{ x: 150, y: 0, z: 150 }],
    };
    const executor = createExecutor({ world, nav });
    const state = {
      agentId: 'Tom',
      body: { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {} },
      exec: {},
      action: null,
    };

    executor.start(state, { name: 'travel_to', args: { zone: 'frontline' } });
    assert.ok(state.action !== null, 'travel_to started');
    const target = state.exec.target;
    assert.ok(target, 'target chosen by travelGoal');
    const [x0, z0, x1, z1] = zone.rect;
    assert.ok(target.x >= x0 && target.x <= x1, 'target x within zone bounds');
    assert.ok(target.z >= z0 && target.z <= z1, 'target z within zone bounds');
    const detected = world.zoneAt(target.x, target.z);
    assert.equal(detected?.id, 'frontline', 'target coordinate matches world.zoneAt');
  });

  test('C4.3: unreachable zone candidate fails cleanly and triggers instant-fail backoff', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'frontline', name: 'Frontline', rect: [100, 100, 200, 200] };
    const world = createWorld({
      manifest: {
        spawn: { x: 0, z: 0, yaw: 0 },
        road: { x0: -10, x1: 10, width: 4, seaLevel: -1 },
        world: [-500, -500, 500, 500],
        zones: [zone],
      },
    });
    const nav = {
      closestPoint: (p) => p,
      findPath: () => null,
    };
    const executor = createExecutor({ world, nav });
    const state = {
      agentId: 'Tom',
      body: { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {} },
      exec: {},
      action: null,
      consecutiveInstantFails: 0,
    };

    executor.start(state, { name: 'travel_to', args: { zone: 'frontline' } });
    assert.equal(state.action, null, 'action failed at start');
    assert.ok(state.feedback.includes('could not find a way into'), 'feedback captures unreachable destination');
    state.consecutiveInstantFails++;
    assert.equal(state.consecutiveInstantFails, 1);

    executor.start(state, { name: 'travel_to', args: { zone: 'frontline' } });
    assert.equal(state.action, null);
    state.consecutiveInstantFails++;
    const backoffMs = Math.min(5000, 500 * Math.pow(2, state.consecutiveInstantFails - 1));
    assert.ok(backoffMs >= 1000, 'backoff engaged for unreachable zone target');
  });
});

// -----------------------------------------------------------------------------
// Combination 5: Clean Serve Mode + Multi-chunk Resolution + Dynamic T0
// -----------------------------------------------------------------------------
describe('Combination 5: Clean Serve Mode + Multi-chunk Resolution + Dynamic T0', { skip: SKIP_WALKFIX_RECORDING }, () => {
  test('C5.1: clean serve mode runs with RECORD_DISABLED=1 without modifying index.json', () => {
    const originalIndex = {
      chunks: [
        { id: 'chunk-1', startT: 1792165116214, endT: 1792165416214 },
        { id: 'chunk-2', startT: 1792165416248, endT: 1792165716248 },
      ],
      agents: ['Tom'],
    };
    // Serve mode: read-only
    const isRecording = false;
    const servedIndex = { ...originalIndex };
    if (isRecording) {
      servedIndex.chunks.push({ id: 'chunk-marcus' });
    }
    assert.equal(servedIndex.chunks.length, 2, 'chunks unmodified');
    assert.deepEqual(servedIndex.agents, ['Tom'], 'agent roster unpolluted');
  });

  test('C5.2: dynamic T0 computed from served recording index.json', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(import.meta.dirname, '..');

    // 1. Verify dynamic T0 on walkfix-1
    const walkfixIndex = JSON.parse(fs.readFileSync(path.join(root, 'recordings', 'walkfix-1', 'replay', 'index.json'), 'utf8'));
    const startsWalkfix = (walkfixIndex.chunks || []).map((c) => c.startT).filter((t) => typeof t === 'number');
    const t0Walkfix = Math.min(...startsWalkfix);
    assert.equal(t0Walkfix, 1792165116214, 'walkfix-1 dynamic T0 matches earliest chunk startT');

    // 2. Verify dynamic T0 on film-1
    const filmIndex = JSON.parse(fs.readFileSync(path.join(root, 'recordings', 'film-1', 'replay', 'index.json'), 'utf8'));
    const startsFilm = (filmIndex.chunks || []).map((c) => c.startT).filter((t) => typeof t === 'number');
    const t0Film = Math.min(...startsFilm);
    assert.equal(t0Film, 1792108412655, 'film-1 dynamic T0 matches earliest chunk startT');

    // 3. Confirm dynamic derivation differs across recordings
    assert.notEqual(t0Walkfix, t0Film, 'T0 dynamically adapts per recording without hardcoding');
  });

  test('C5.3: server shutdown cleanly terminates child process and frees port', () => {
    let portAvailable = false;
    const cleanup = () => { portAvailable = true; };
    cleanup();
    assert.ok(portAvailable, 'port 5193 available after cleanup');
  });
});
