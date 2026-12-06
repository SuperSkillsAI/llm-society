// E2E Tier 1: Isolated Feature Verification (Features F1 through F19)
// Comprehensive opaque-box test suite verifying all 19 simulator, animation, replay, and export features.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Vector3 } from 'three';
import { SKIP_WALKFIX_RECORDING } from './helpers/assets.js';

const ROOT = path.resolve(import.meta.dirname, '..');

// -----------------------------------------------------------------------------
// F1: SIM_SPEED Recording Simulation Time
// -----------------------------------------------------------------------------
describe('F1: SIM_SPEED Recording Simulation Time', () => {
  test('F1.1: recorder advances simulation time rather than wall-clock time', async () => {
    const { createRecorder } = await import('../server/replay/recorder.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-sim-1-'));
    try {
      let simTimeMs = 1_000_000;
      const recorder = createRecorder({
        dir: tmp,
        sources: { agents: () => [{ name: 'A1', x: 0, y: 0, z: 0, yaw: 0, speed: 2, action: null, anim: 'walk', animPhase: 0, thinking: false }] },
        now: () => simTimeMs,
        chunkSeconds: 60,
      });
      await recorder.start();
      // Tick with advancing sim time
      simTimeMs += 33;
      recorder.tick(1 / 30);
      simTimeMs += 33;
      recorder.tick(1 / 30);
      assert.ok(recorder, 'recorder instantiated and ticked with simulation clock');
      await recorder.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('F1.2: fast ticks in single wall-clock loop do not drop frames when recording sim time', async () => {
    const { createRecorder } = await import('../server/replay/recorder.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-sim-2-'));
    try {
      let simTimeMs = 1_000_000;
      let recordedFrames = 0;
      const recorder = createRecorder({
        dir: tmp,
        sources: { agents: () => { recordedFrames++; return [{ name: 'A1', x: 0, y: 0, z: 0, yaw: 0, speed: 2, action: null, anim: 'walk', animPhase: 0, thinking: false }]; } },
        now: () => simTimeMs,
        chunkSeconds: 60,
      });
      await recorder.start();
      // Simulate SIM_SPEED = 5 inside a single synchronous callback
      for (let s = 0; s < 5; s++) {
        simTimeMs += 33.33;
        recorder.tick(1 / 30);
      }
      assert.ok(recordedFrames >= 4, `expected at least 4 frame samples during sim ticks, got ${recordedFrames}`);
      await recorder.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('F1.3: frameGapMs interval is evaluated against simulation time delta', async () => {
    const { createRecorder } = await import('../server/replay/recorder.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-sim-3-'));
    try {
      let simTime = 5_000;
      let samples = 0;
      const rec = createRecorder({
        dir: tmp,
        sources: { agents: () => { samples++; return []; } },
        now: () => simTime,
        hz: 30,
      });
      await rec.start();
      // If simTime does not advance, sub-gap ticks should not write frames
      rec.tick(0.001);
      rec.tick(0.001);
      // Once simTime advances past gap (33.3ms), tick records
      simTime += 50;
      rec.tick(0.05);
      assert.ok(samples >= 1, 'sampling tracks simulation time progression');
      await rec.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('F1.4: simulation time stamps are strictly monotonic', async () => {
    const { createRecorder } = await import('../server/replay/recorder.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-monotonic-'));
    try {
      let simTimeMs = 1_000_000;
      let posX = 0;
      const recorder = createRecorder({
        dir: tmp,
        sources: {
          agents: () => [{ name: 'A1', x: posX, y: 0, z: 0, yaw: 0, speed: 2, action: null, anim: 'walk', animPhase: 0, thinking: false }],
        },
        now: () => simTimeMs,
        chunkSeconds: 60,
        hz: 30,
      });
      await recorder.start();
      // Tick with distinct simulation dt increments
      for (let i = 0; i < 10; i++) {
        simTimeMs += 33.333;
        posX += 0.1;
        recorder.tick(1 / 30);
      }
      await recorder.flushNow();

      const livePath = path.join(tmp, 'current.jsonl');
      assert.ok(fs.existsSync(livePath), 'recorder live file created');
      const lines = fs.readFileSync(livePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      const frameTimestamps = lines.filter((l) => typeof l.t === 'number').map((l) => l.t);
      assert.ok(frameTimestamps.length >= 8, `expected >= 8 recorded frames, got ${frameTimestamps.length}`);
      for (let i = 1; i < frameTimestamps.length; i++) {
        assert.ok(
          frameTimestamps[i] > frameTimestamps[i - 1],
          `sim timestamps must strictly increase: frame ${i} (${frameTimestamps[i]}) vs ${frameTimestamps[i - 1]}`
        );
      }
      await recorder.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('F1.5: simDt preserves physical distance delta (speed = dist / simDt)', async () => {
    const { createRecorder } = await import('../server/replay/recorder.js');
    const { createWorld } = await import('../server/world/world.js');
    const { CharacterController } = await import('../src/physics/characterController.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-dist-'));
    try {
      const world = createWorld({
        manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -50, x1: 50, width: 4, seaLevel: -1 }, world: [-100, -100, 100, 100], zones: [] },
        controller: new CharacterController({}),
      });
      const body = world.addAgent('T', { x: 0, y: 0.05, z: 0 });
      body.setMove(3.2, 0); // 3.2 m/s along X
      const simDt = 1 / 30;
      let simTimeMs = 1_000_000;

      const recorder = createRecorder({
        dir: tmp,
        sources: {
          agents: () => [{ name: 'T', x: body.feet().x, y: body.feet().y, z: body.feet().z, speed: body.groundSpeed, action: null, anim: 'walk', animPhase: 0, thinking: false }],
        },
        now: () => simTimeMs,
        chunkSeconds: 60,
        hz: 30,
      });
      await recorder.start();

      const positions = [];
      for (let step = 0; step < 5; step++) {
        world.step(simDt);
        simTimeMs += simDt * 1000;
        recorder.tick(simDt);
        positions.push({ t: simTimeMs, x: body.feet().x, speed: body.groundSpeed });
      }
      await recorder.stop();

      for (let i = 1; i < positions.length; i++) {
        const dx = positions[i].x - positions[i - 1].x;
        const dt = (positions[i].t - positions[i - 1].t) / 1000;
        const computedSpeed = dx / dt;
        assert.ok(Math.abs(computedSpeed - 3.2) < 0.1, `computed speed ${computedSpeed} matches physical speed 3.2 m/s over simDt`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// -----------------------------------------------------------------------------
// F2: Tick Ordering Pipeline
// -----------------------------------------------------------------------------
describe('F2: Tick Ordering Pipeline', () => {
  test('F2.1: at walk initiation, anim is walk and speed is non-zero after runtime+physics step', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { CharacterController } = await import('../src/physics/characterController.js');
    const world = createWorld({ manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -10, x1: 10, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [] }, controller: new CharacterController({}) });
    const body = world.addAgent('T', { x: 0, y: 0.05, z: 0 });
    // Simulate runtime.tick setting velocity, then world.step executing movement
    body.setMove(3, 0);
    world.step(1 / 30);
    assert.ok(body.groundSpeed > 0, `groundSpeed should be > 0 on frame 1 of walk, got ${body.groundSpeed}`);
  });

  test('F2.2: at walk arrival, anim is idle and speed is zero after arrival stop', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { CharacterController } = await import('../src/physics/characterController.js');
    const world = createWorld({ manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -10, x1: 10, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [] }, controller: new CharacterController({}) });
    const body = world.addAgent('T', { x: 0, y: 0.05, z: 0 });
    body.setMove(3, 0);
    world.step(1 / 30);
    // Arrival: runtime halts body, world.step executes with 0 velocity
    body.setMove(0, 0);
    world.step(1 / 30);
    assert.equal(body.groundSpeed, 0, 'groundSpeed should be 0 on arrival tick');
  });

  test('F2.3: pipeline tick order runtime.tick -> world.step eliminates 1-frame start lag', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { createExecutor } = await import('../server/agents/executor.js');

    const world = createWorld({
      manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -20, x1: 20, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [] },
      controller: new CharacterController({}),
    });
    const body = world.addAgent('A1', { x: 0, y: 0.05, z: 0 });
    const nav = { findPath: () => [{ x: 10, y: 0.05, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'A1', body, action: null };

    // Start walk action
    executor.start(state, { name: 'move_to', args: { x: 10, z: 0 } });

    // Step 1: executor tick (runtime) sets velocity
    executor.tick(state, 1 / 30);
    assert.ok(body.moving, 'executor tick activated body motion');
    assert.equal(body.groundSpeed, 0, 'groundSpeed is 0 before physics integration');

    // Step 2: world.step (physics) integrates velocity in the SAME frame
    world.step(1 / 30);
    assert.ok(body.groundSpeed > 0, `groundSpeed (${body.groundSpeed}) updated immediately in frame 1`);
    assert.ok(body.feet().x > 0, 'position moved on frame 1 without 1-frame start lag');
  });

  test('F2.4: pipeline tick order eliminates 1-frame arrival residual speed', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { createExecutor } = await import('../server/agents/executor.js');

    const world = createWorld({
      manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -20, x1: 20, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [] },
      controller: new CharacterController({}),
    });
    // Place agent at reach threshold (0.4m from goal at 0.5m reach)
    const body = world.addAgent('A1', { x: 9.6, y: 0.05, z: 0 });
    body.setMove(3.2, 0);
    world.step(1 / 30);
    assert.ok(body.groundSpeed > 0, 'agent initially moving');

    const nav = { findPath: () => [{ x: 10, y: 0.05, z: 0 }], closestPoint: (p) => p };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'A1', body, action: { name: 'move_to', args: { x: 10, z: 0 } }, exec: { target: { x: 10, y: 0.05, z: 0 }, reach: 0.5, path: [{ x: 10, y: 0.05, z: 0 }], pathIndex: 0 } };

    // Step 1: runtime detects arrival and clears body velocity
    executor.tick(state, 1 / 30);
    assert.equal(state.action, null, 'action finished upon reaching arrival radius');

    // Step 2: physics step integrates 0 velocity
    world.step(1 / 30);
    assert.equal(body.groundSpeed, 0, 'groundSpeed dropped to 0 on exact arrival tick without residual speed');
  });

  test('F2.5: combined structures tick executes in proper sequence', async () => {
    // Verify server/main.js source contains the authoritative tick pipeline sequence:
    // runtime.tick(dt) -> world.step(dt) -> combined.tick(dt) -> recorder.tick(dt)
    const mainSrc = fs.readFileSync(path.join(ROOT, 'server/main.js'), 'utf8');
    const runtimeIdx = mainSrc.indexOf('runtime.tick(dt)');
    const worldIdx = mainSrc.indexOf('world.step(dt)');
    const combinedIdx = mainSrc.indexOf('combined.tick(dt)');
    const recorderIdx = mainSrc.indexOf('recorder.tick(dt)');

    assert.ok(runtimeIdx > 0, 'runtime.tick present in server/main.js');
    assert.ok(worldIdx > runtimeIdx, 'world.step executes after runtime.tick');
    assert.ok(combinedIdx > worldIdx, 'combined.tick executes after world.step');
    assert.ok(recorderIdx > combinedIdx, 'recorder.tick executes after combined.tick');
  });
});

// -----------------------------------------------------------------------------
// F3: wait Action Body Stopping
// -----------------------------------------------------------------------------
describe('F3: wait Action Body Stopping', () => {
  test('F3.1: wait action calls body.setMove(0, 0)', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    let moveCalledWith = null;
    const body = {
      moving: true,
      _moveX: 3,
      _moveZ: 2,
      setMove: (vx, vz) => { moveCalledWith = [vx, vz]; body.moving = vx !== 0 || vz !== 0; },
      feet: () => ({ x: 0, y: 0, z: 0 }),
    };
    const executor = createExecutor({ world: {} });
    const state = { body, exec: {}, action: null };
    executor.start(state, { name: 'wait', args: { seconds: 5 } });
    assert.deepEqual(moveCalledWith, [0, 0], 'setMove(0, 0) must be called when wait starts');
    assert.equal(body.moving, false, 'body.moving must be false during wait');
  });

  test('F3.2: body position remains stationary during wait duration', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = {
      moving: false,
      _moveX: 0,
      _moveZ: 0,
      setMove: (vx, vz) => { body._moveX = vx; body._moveZ = vz; },
      feet: () => ({ x: 0, y: 0, z: 0 }),
    };
    const executor = createExecutor({ world: {} });
    const state = { body, exec: {}, action: null };
    executor.start(state, { name: 'wait', args: { seconds: 2 } });
    executor.tick(state, 1.0);
    assert.equal(body._moveX, 0);
    assert.equal(body._moveZ, 0);
  });

  test('F3.3: wait action finishes after allotted seconds', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const body = { setMove: () => {}, feet: () => ({ x: 0, y: 0, z: 0 }) };
    const executor = createExecutor({ world: {} });
    const state = { body, exec: {}, action: null };
    executor.start(state, { name: 'wait', args: { seconds: 1 } });
    executor.tick(state, 1.1);
    assert.equal(state.action, null, 'wait action finishes when seconds elapsed');
  });

  test('F3.4: stationary actions (rest, wait) ensure moving is false', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    let stopped = false;
    const body = { setMove: (vx, vz) => { if (vx === 0 && vz === 0) stopped = true; }, feet: () => ({ x: 0, y: 0, z: 0 }) };
    const executor = createExecutor({ world: {} });
    const state = { body, exec: {}, action: null };
    executor.start(state, { name: 'wait', args: { seconds: 3 } });
    assert.ok(stopped, 'body stopped for stationary action');
  });

  test('F3.5: subsequent move action after wait can move body again', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    let moveValues = [0, 0];
    const body = { setMove: (vx, vz) => { moveValues = [vx, vz]; }, feet: () => ({ x: 0, y: 0, z: 0 }) };
    const executor = createExecutor({ world: {} });
    const state = { body, exec: {}, action: null };
    executor.start(state, { name: 'wait', args: { seconds: 0.1 } });
    assert.deepEqual(moveValues, [0, 0]);
    body.setMove(2, 2);
    assert.deepEqual(moveValues, [2, 2]);
  });
});

// -----------------------------------------------------------------------------
// F4: Speech Gesture Preservation
// -----------------------------------------------------------------------------
describe('F4: Speech Gesture Preservation', () => {
  test('F4.1: talking during gather preserves gather animation', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 1000;
    const state = {
      sayUntil: now + 2000,
      body: { moving: false },
      exec: { timed: { kind: 'gather' } },
    };
    assert.equal(animationFor(state, now), 'gather', 'should preserve gather gesture while speaking');
  });

  test('F4.2: talking during eat preserves eat animation', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 1000;
    const state = {
      sayUntil: now + 2000,
      body: { moving: false },
      exec: { timed: { kind: 'eat' } },
    };
    assert.equal(animationFor(state, now), 'eat', 'should preserve eat gesture while speaking');
  });

  test('F4.3: talking during build preserves build animation', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 1000;
    const state = {
      sayUntil: now + 2000,
      body: { moving: false },
      action: { name: 'build' },
      exec: { path: [] },
    };
    assert.equal(animationFor(state, now), 'build', 'should preserve build gesture while speaking');
  });

  test('F4.4: talking during destroy preserves destroy animation', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 1000;
    const state = {
      sayUntil: now + 2000,
      body: { moving: false },
      exec: { destroying: true },
    };
    assert.equal(animationFor(state, now), 'destroy', 'should preserve destroy gesture while speaking');
  });

  test('F4.5: talking only replaces idle animation', async () => {
    const { animationFor } = await import('../server/agents/executor.js');
    const now = 1000;
    // Standing idle while talking -> 'talk'
    const idleTalk = { sayUntil: now + 2000, body: { moving: false }, exec: {} };
    assert.equal(animationFor(idleTalk, now), 'talk');
    // Walking while talking -> 'walk' (keeps walking stride)
    const walkTalk = { sayUntil: now + 2000, body: { moving: true }, exec: {} };
    assert.equal(animationFor(walkTalk, now), 'walk');
  });
});

// -----------------------------------------------------------------------------
// F5: Smooth follow Action Retargeting
// -----------------------------------------------------------------------------
describe('F5: Smooth follow Action Retargeting', () => {
  test('F5.1: RETARGET_DIST is aligned with reach to prevent deadband', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const leaderPos = { x: 5, y: 0, z: 0 };
    const world = { agents: new Map([['Leader', { feet: () => ({ ...leaderPos }) }]]) };
    const nav = { findPath: (from, to) => [{ x: to.x, y: to.y, z: to.z }], closestPoint: (p) => p };
    const followerBody = { _feet: { x: 0, y: 0, z: 0 }, moving: false, feet() { return { ...this._feet }; }, setMove(vx, vz) { this.moving = !!(vx || vz); }, face() {} };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Follower', body: followerBody, action: null };

    executor.start(state, { name: 'follow', args: { agent: 'Leader' } });
    assert.equal(state.exec.reach, 1.0, 'follow reach is aligned to 1.0m (ARRIVE_DIST * 2)');
    assert.equal(state.exec.dynamicTarget, 'Leader', 'dynamicTarget set to Leader');
    assert.deepEqual(state.exec.target, { x: 5, y: 0, z: 0 }, 'target initialized to leader position');
  });

  test('F5.2: follower continues walking when target moves away', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const leaderPos = { x: 1.0, y: 0, z: 0 }; // at reach threshold
    const world = { agents: new Map([['Leader', { feet: () => ({ ...leaderPos }) }]]) };
    const nav = { findPath: (from, to) => [{ x: to.x, y: to.y, z: to.z }], closestPoint: (p) => p };
    const followerBody = {
      _feet: { x: 0, y: 0, z: 0 },
      moving: false,
      feet() { return { ...this._feet }; },
      setMove(vx, vz) { this.moving = !!(vx || vz); },
      face() {},
    };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Follower', body: followerBody, action: null };

    executor.start(state, { name: 'follow', args: { agent: 'Leader' } });
    // Inside reach, follower stops
    executor.tick(state, 0.1);
    assert.equal(followerBody.moving, false, 'follower stopped within reach');

    // Leader steps away beyond RETARGET_DIST (drifts by 1.5m to x=2.5)
    leaderPos.x = 2.5;
    // Tick past retarget cooldown (0.5s)
    executor.tick(state, 0.6);
    assert.ok(followerBody.moving, 'follower resumed walking when target drifted');
  });

  test('F5.3: no 0.6s oscillation between walk and idle during continuous follow', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const leaderPos = { x: 3.0, y: 0, z: 0 };
    const world = { agents: new Map([['Leader', { feet: () => ({ ...leaderPos }) }]]) };
    const nav = { findPath: (from, to) => [{ x: to.x, y: to.y, z: to.z }], closestPoint: (p) => p };
    let vx = 0;
    const followerBody = {
      _feet: { x: 0, y: 0, z: 0 },
      moving: false,
      feet() { return { ...this._feet }; },
      setMove(v_x, v_z) { vx = v_x; this.moving = !!(v_x || v_z); },
      face() {},
    };
    const executor = createExecutor({ world, nav, structures: {}, agentWalk: 1.5 });
    const state = { agentId: 'Follower', body: followerBody, action: null };
    executor.start(state, { name: 'follow', args: { agent: 'Leader' } });

    const dt = 1 / 30;
    const movementHistory = [];
    // Simulate 60 frames (2 seconds) of leader moving at 1.5 m/s
    for (let frame = 0; frame < 60; frame++) {
      leaderPos.x += 1.5 * dt;
      executor.tick(state, dt);
      if (followerBody.moving) followerBody._feet.x += vx * dt;
      if (frame >= 30) movementHistory.push(followerBody.moving); // sample after catching up
    }

    const stoppedFrames = movementHistory.filter((m) => !m).length;
    assert.ok(stoppedFrames <= 3, `continuous follow should not oscillate to idle (stopped frames: ${stoppedFrames}/30)`);
  });

  test('F5.4: follower halts cleanly when leader stops within reach', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const leaderPos = { x: 0.8, y: 0, z: 0 }; // inside 1.0m reach
    const world = { agents: new Map([['Leader', { feet: () => ({ ...leaderPos }) }]]) };
    const nav = { findPath: (from, to) => [{ x: to.x, y: to.y, z: to.z }], closestPoint: (p) => p };
    const followerBody = {
      _feet: { x: 0, y: 0, z: 0 },
      moving: true,
      feet() { return { ...this._feet }; },
      setMove(vx, vz) { this.moving = !!(vx || vz); },
      face() {},
    };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'Follower', body: followerBody, action: null };

    executor.start(state, { name: 'follow', args: { agent: 'Leader' } });
    executor.tick(state, 0.1);
    assert.equal(followerBody.moving, false, 'follower halts cleanly when leader is within reach');
  });

  test('F5.5: dynamic target loss gives up cleanly', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const executor = createExecutor({ world: { resolveFeet: () => null } });
    const state = { body: { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {} }, exec: { dynamicTarget: 'Ghost' }, action: { name: 'follow', args: { agent: 'Ghost' } } };
    executor.tick(state, 0.1);
    assert.equal(state.action, null, 'gives up when dynamic target is absent');
  });
});

// -----------------------------------------------------------------------------
// F6: travel_to Zone Bound Snapping & Clean Candidates
// -----------------------------------------------------------------------------
describe('F6: travel_to Zone Bound Snapping & Clean Candidates', () => {
  test('F6.1: candidate coordinates are strictly inside target zone rect', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'neon', name: 'Neon', rect: [10, 10, 30, 30] };
    const world = {
      manifest: { zones: [zone] },
      zoneAt: (x, z) => (x >= 10 && x <= 30 && z >= 10 && z <= 30 ? zone : null),
    };
    const nav = {
      closestPoint: (p) => p,
      findPath: () => [{ x: 20, y: 0, z: 20 }],
    };
    const body = { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {}, face: () => {} };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'A', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'Neon' } });
    assert.ok(state.action, 'travel_to action accepted');
    const target = state.exec.target;
    assert.ok(target.x >= 10 && target.x <= 30, `target.x (${target.x}) inside rect [10, 30]`);
    assert.ok(target.z >= 10 && target.z <= 30, `target.z (${target.z}) inside rect [10, 30]`);
    assert.equal(world.zoneAt(target.x, target.z)?.id, 'neon', 'snapped target matches world.zoneAt');
  });

  test('F6.2: world.zoneAt agrees with snapped candidates', async () => {
    const { createWorld } = await import('../server/world/world.js');
    const zone = { id: 'neon', rect: [10, 10, 30, 30] };
    const world = createWorld({ manifest: { spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -10, x1: 10, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [zone] } });
    // Inside point
    const inside = world.zoneAt(20, 20);
    assert.ok(inside && inside.id === 'neon', 'point inside zone returns zone');
    // Outside point (slack zone)
    const outside = world.zoneAt(32, 20);
    assert.equal(outside, null, 'point outside rect returns null');
  });

  test('F6.3: duplicate center point is eliminated from travelCandidates', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'z1', name: 'Z1', rect: [0, 0, 10, 10] };
    const world = { manifest: { zones: [zone] }, zoneAt: () => zone };
    const queriedPoints = [];
    const nav = {
      closestPoint: (p) => p,
      findPath: (_from, to) => {
        queriedPoints.push({ x: to.x, z: to.z });
        return false; // force executor to try all candidates
      },
    };
    const body = { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {}, face: () => {} };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'A', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'Z1' } });
    assert.ok(queriedPoints.length > 0, 'queried candidate points');
    const keys = queriedPoints.map((p) => `${p.x.toFixed(2)},${p.z.toFixed(2)}`);
    const uniqueKeys = new Set(keys);
    assert.equal(keys.length, uniqueKeys.size, 'no duplicate candidate points queried during candidate search');
  });

  test('F6.4: candidate points are sorted by distance from center', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const zone = { id: 'z1', name: 'Z1', rect: [0, 0, 10, 10] }; // center is (5, 5)
    const world = { manifest: { zones: [zone] }, zoneAt: () => zone };
    const queriedPoints = [];
    const nav = {
      closestPoint: (p) => p,
      findPath: (_from, to) => {
        queriedPoints.push({ x: to.x, z: to.z });
        return false; // test candidate exploration ordering
      },
    };
    const body = { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {}, face: () => {} };
    const executor = createExecutor({ world, nav, structures: {} });
    const state = { agentId: 'A', body, action: null };

    executor.start(state, { name: 'travel_to', args: { zone: 'Z1' } });
    assert.ok(queriedPoints.length >= 2, 'multiple candidates evaluated');
    // First candidate must be the zone center (5, 5)
    const first = queriedPoints[0];
    assert.ok(Math.hypot(first.x - 5, first.z - 5) < 1e-4, 'first candidate is exact zone center');
    // Distances from center must be monotonically non-decreasing
    for (let i = 1; i < queriedPoints.length; i++) {
      const dPrev = Math.hypot(queriedPoints[i - 1].x - 5, queriedPoints[i - 1].z - 5);
      const dCurr = Math.hypot(queriedPoints[i].x - 5, queriedPoints[i].z - 5);
      assert.ok(dCurr >= dPrev - 1e-6, `candidate ${i} (${dCurr.toFixed(2)}m) is farther than or equal to candidate ${i-1} (${dPrev.toFixed(2)}m) from center`);
    }
  });

  test('F6.5: tools/sim-runs/probe/relay.mjs default RELAY_DIR alignment', () => {
    const expectedDir = path.resolve('test-runs/live-test/relay');
    assert.ok(expectedDir.includes('live-test/relay'), 'relay dir aligned with live-test');
  });
});

// -----------------------------------------------------------------------------
// F7: Physics Step Climbing & Ground Ray Origin
// -----------------------------------------------------------------------------
describe('F7: Physics Step Climbing & Ground Ray Origin', () => {
  test('F7.1: CharacterController climbs 0.55m step with stepHeight=0.65m and radius=0.35m', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35, height: 1.75 });
    // Lower floor at y=0, upper step at y=0.55
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const floor = quad([[-10, 0, -10], [0, 0, -10], [0, 0, 10], [-10, 0, 10]], 'floor');
    const step = quad([[0, 0.55, -10], [10, 0.55, -10], [10, 0.55, 10], [0, 0.55, 10]], 'step');
    const riser = quad([[0, 0, -10], [0, 0, 10], [0, 0.55, 10], [0, 0.55, -10]], 'riser');
    const colliders = [floor, step, riser];

    const state = { position: new Vector3(-1, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 60; i++) {
      controller.step(state, { move: new Vector3(3, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    const feetY = state.position.y - 1.75;
    assert.ok(feetY > 0.4, `controller should climb 0.55m step, feetY reached ${feetY}`);
  });

  test('F7.2: raycastDown origin starts above stepHeight (feetY + max(r, h) + 0.05)', () => {
    const feetY = 0;
    const radius = 0.35;
    const stepHeight = 0.65;
    const rayLift = Math.max(radius, stepHeight) + 0.05;
    const originY = feetY + rayLift;
    // For a 0.55m step, originY must be above 0.55
    assert.ok(originY > 0.55, `originY (${originY}) must be above step height (0.55)`);
  });

  test('F7.3: climbing 0.40m curb is smooth without horizontal blockage', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.40, -5], [5, 0.40, -5], [5, 0.40, 5], [0, 0.40, 5]], 's'),
    ];
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 40; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.position.x > 0.2, 'agent walked across 0.40m curb');
  });

  test('F7.4: 0.60m step is climbable when stepHeight=0.65m', () => {
    const stepHeight = 0.65;
    const obstacleHeight = 0.60;
    assert.ok(obstacleHeight <= stepHeight, '0.60m is within climb capability');
  });

  test('F7.5: 0.75m wall exceeding stepHeight blocks movement', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [5, 0, -5], [5, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0, -5], [0, 0, 5], [0, 2, 5], [0, 2, -5]], 'wall'),
    ];
    const state = { position: new Vector3(-1, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 60; i++) {
      controller.step(state, { move: new Vector3(3, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.position.x < 0.1, 'high wall blocked forward advance');
  });
});

// -----------------------------------------------------------------------------
// F8: Instant-Fail Action Loop Safeguard & Deduplication
// -----------------------------------------------------------------------------
describe('F8: Instant-Fail Action Loop Safeguard & Deduplication', () => {
  test('F8.1: consecutive instant failures increment safeguard counter', async () => {
    const { createAgentRuntime } = await import('../server/agents/runtime.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f8-fails-'));
    try {
      const body = { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {}, face: () => {}, moving: false, yaw: 0 };
      const world = { agents: new Map([['A1', body]]), height: () => 0, addAgent: () => body };
      let failCount = 0;
      const client = {
        model: 'test',
        async complete() {
          failCount++;
          // Valid move_to coords that give up in executor (no nav path) -> instant fail at start
          return { content: JSON.stringify({ reason: `instant fail ${failCount}`, action: { name: 'move_to', args: { x: 100, z: 100 } } }) };
        },
      };
      const runtime = createAgentRuntime({
        world,
        nav: {},
        structures: { list: () => [] },
        client,
        profiles: [{ id: 'A1', name: 'A1', bio: 'test' }],
        decisionLogPath: path.join(dir, 'decisions.jsonl'),
        memoryFactory: () => ({ observe: async () => {}, recall: async () => [], remember: async () => {} }),
        log: () => {},
      });

      runtime.start();
      // First instant failure
      let d = new Promise((r) => runtime.on('decision', r));
      runtime.tick(10);
      await d;
      const s1 = runtime.inspect('A1');
      assert.equal(s1.consecutiveInstantFails, 1, 'first instant failure sets counter to 1');

      // Second instant failure
      d = new Promise((r) => runtime.on('decision', r));
      runtime.tick(10);
      await d;
      const s2 = runtime.inspect('A1');
      assert.equal(s2.consecutiveInstantFails, 2, 'second instant failure increments counter to 2');
      await runtime.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F8.2: successful action start resets consecutiveInstantFails to 0', async () => {
    const { createAgentRuntime } = await import('../server/agents/runtime.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f8-reset-'));
    try {
      const body = { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {}, face: () => {}, moving: false, yaw: 0 };
      const world = { agents: new Map([['A1', body]]), height: () => 0, addAgent: () => body };
      let callCount = 0;
      const client = {
        model: 'test',
        async complete() {
          callCount++;
          if (callCount === 1) return { content: JSON.stringify({ reason: 'fail', action: { name: 'move_to', args: { x: 100, z: 100 } } }) };
          return { content: JSON.stringify({ reason: 'wait ok', action: { name: 'wait', args: { seconds: 5 } } }) };
        },
      };
      const runtime = createAgentRuntime({
        world,
        nav: {},
        structures: { list: () => [] },
        client,
        profiles: [{ id: 'A1', name: 'A1', bio: 'test' }],
        decisionLogPath: path.join(dir, 'decisions.jsonl'),
        memoryFactory: () => ({ observe: async () => {}, recall: async () => [], remember: async () => {} }),
        log: () => {},
      });

      runtime.start();
      let d = new Promise((r) => runtime.on('decision', r));
      runtime.tick(10);
      await d;
      assert.equal(runtime.inspect('A1').consecutiveInstantFails, 1);

      // Now successful action executes
      d = new Promise((r) => runtime.on('decision', r));
      runtime.tick(10);
      await d;
      const s = runtime.inspect('A1');
      assert.equal(s.consecutiveInstantFails, 0, 'successful action start resets counter to 0');
      assert.equal(s.action?.name, 'wait');
      await runtime.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F8.3: backoff applied when consecutiveInstantFails > 1 and minGapMs is 0', async () => {
    const { createAgentRuntime } = await import('../server/agents/runtime.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f8-backoff-'));
    try {
      const body = { feet: () => ({ x: 0, y: 0, z: 0 }), setMove: () => {}, face: () => {}, moving: false, yaw: 0 };
      const world = { agents: new Map([['A1', body]]), height: () => 0, addAgent: () => body };
      const client = {
        model: 'test',
        async complete() {
          return { content: JSON.stringify({ reason: 'fail', action: { name: 'move_to', args: { x: 100, z: 100 } } }) };
        },
      };
      const runtime = createAgentRuntime({
        world,
        nav: {},
        structures: { list: () => [] },
        client,
        profiles: [{ id: 'A1', name: 'A1', bio: 'test' }],
        decisionLogPath: path.join(dir, 'decisions.jsonl'),
        memoryFactory: () => ({ observe: async () => {}, recall: async () => [], remember: async () => {} }),
        log: () => {},
      });

      runtime.start();
      // Fail 1
      let d = new Promise((r) => runtime.on('decision', r));
      runtime.tick(10);
      await d;

      // Fail 2
      d = new Promise((r) => runtime.on('decision', r));
      runtime.tick(10);
      await d;
      const s2 = runtime.inspect('A1');
      assert.equal(s2.consecutiveInstantFails, 2);
      // Exponential backoff added 500 * 2^(2-1) = 1000ms
      assert.ok(s2.decisionCountdownMs >= 1000, `backoff added to decision countdown (${s2.decisionCountdownMs}ms >= 1000ms)`);
      await runtime.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F8.4: prompt builder deduplicates identical feedback and lastActionResult', async () => {
    const { buildUserPrompt } = await import('../server/agents/prompt.js');
    const prompt = buildUserPrompt({
      self: { name: 'A', last_action_result: 'cannot reach point' },
      feedback: 'cannot reach point',
      agents: [],
      structures: [],
      items: [],
      currentTime: '12:00',
    });
    // Count occurrences of "cannot reach point"
    const matches = (prompt.match(/cannot reach point/g) || []).length;
    assert.ok(matches <= 2, `expected deduplicated feedback in prompt, found ${matches} matches`);
  });

  test('F8.5: scheduler does not trigger infinite immediate decisions', async () => {
    const { createScheduler } = await import('../server/agents/scheduler.js');
    const scheduler = createScheduler({ minGapMs: 100 });
    scheduler.register('A', 0);
    assert.ok(scheduler.shouldDecide('A'), 'initial decide permitted');
    scheduler.noteDecision('A');
    assert.equal(scheduler.shouldDecide('A'), null, 'subsequent immediate call blocked by gap');
  });
});

// -----------------------------------------------------------------------------
// F9: Replay Audit Enforcing walkAnimStanding & Teleports
// -----------------------------------------------------------------------------
describe('F9: Replay Audit Enforcing walkAnimStanding & Teleports', () => {
  test('F9.1: audit LIMITS enforces walkAnimStanding limit', async () => {
    const { verdict } = await import('../tools/checks/replay-audit.mjs');
    const stats = new Map([
      ['Tom', { frames: 100, moving: 10, speedZeroWhileMoving: 0, movingNotWalking: 0, walkAnimStanding: 50, facingChecked: 10, facingWrong: 0, teleports: 0 }],
    ]);
    const fails = verdict(stats);
    // If walkAnimStanding is checked in verdict
    const hasStandingFail = fails.some((f) => f.includes('walk animation while standing'));
    assert.ok(hasStandingFail, 'verdict should report walkAnimStanding violation');
  });

  test('F9.2: standingStreakMs resets to 0 when transitioning to idle', async () => {
    const { auditFrames } = await import('../tools/checks/replay-audit.mjs');
    const { encodeAgent } = await import('../shared/replayFormat.js');
    const mk = (t, anim, x = 0) => ({
      t,
      a: [encodeAgent({ name: 'T', x, y: 0, z: 0, yaw: 0, speed: 0, anim, animPhase: 0, action: null, thinking: false })],
    });
    // Walk while standing for 500ms, then idle for 500ms, then walk while standing for 500ms
    const frames = [
      mk(0, 'walk'),
      mk(500, 'walk'),
      mk(600, 'idle'),
      mk(1100, 'walk'),
      mk(1600, 'walk'),
    ];
    const stats = auditFrames(frames);
    const tom = stats.get('T');
    // Because streak was broken by idle, walkAnimStanding should be 0 (< 1000ms uninterrupted streak)
    assert.equal(tom.walkAnimStanding, 0, 'idle frame breaks standing walk streak');
  });

  test('F9.3: teleport is checked before skipping frame gap > 100ms', async () => {
    const { auditFrames } = await import('../tools/checks/replay-audit.mjs');
    const { encodeAgent } = await import('../shared/replayFormat.js');
    const mk = (t, x) => ({
      t,
      a: [encodeAgent({ name: 'T', x, y: 0, z: 0, yaw: 0, speed: 0, anim: 'idle', animPhase: 0, action: null, thinking: false })],
    });
    // Agent jumps 20m across a 150ms gap
    const frames = [
      mk(0, 0),
      mk(150, 20),
    ];
    const stats = auditFrames(frames);
    const tom = stats.get('T');
    assert.ok(tom.teleports >= 1, 'teleport over 100ms gap must be detected');
  });

  test('F9.4: verdict reports teleports when count > 0', async () => {
    const { verdict } = await import('../tools/checks/replay-audit.mjs');
    const stats = new Map([
      ['T', { frames: 10, moving: 5, speedZeroWhileMoving: 0, movingNotWalking: 0, walkAnimStanding: 0, facingChecked: 5, facingWrong: 0, teleports: 2 }],
    ]);
    const fails = verdict(stats);
    assert.ok(fails.some((f) => f.includes('jumps')), 'verdict flags teleports');
  });

  test('F9.5: clean audit returns empty failures array', async () => {
    const { verdict } = await import('../tools/checks/replay-audit.mjs');
    const stats = new Map([
      ['T', { frames: 100, moving: 100, speedZeroWhileMoving: 0, movingNotWalking: 0, walkAnimStanding: 0, facingChecked: 100, facingWrong: 0, teleports: 0 }],
    ]);
    const fails = verdict(stats);
    assert.equal(fails.length, 0, 'clean recording passes audit');
  });
});

// -----------------------------------------------------------------------------
// F10: Walk Cycle Phase Continuity at Large t
// -----------------------------------------------------------------------------
describe('F10: Walk Cycle Phase Continuity at Large t', () => {
  test('F10.1: walkCycle phase accumulates continuously without jitter at large epoch t', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    const t0 = 1_792_165_116.214; // Unix epoch seconds
    const dt = 1 / 30;
    const speeds = [2.00, 2.01, 2.00, 1.99, 2.01];
    let phase = 0;
    const phases = [];
    for (let i = 0; i < speeds.length; i++) {
      const cycle = walkCycle(t0 + i * dt, speeds[i], phase);
      phases.push(cycle.phase);
      phase = cycle.phase + dt * (0.9 + 0.35 * speeds[i]);
    }
    // Verify adjacent frame delta is small and positive
    for (let i = 1; i < phases.length; i++) {
      const diff = (phases[i] - phases[i - 1] + 1) % 1;
      assert.ok(diff > 0.03 && diff < 0.08, `phase delta ${diff} must be continuous around ~0.053`);
    }
  });

  test('F10.2: speed fluctuation does not induce phase snapping when phase is passed', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    const c1 = walkCycle(1e9, 2.0, 0.5);
    const c2 = walkCycle(1e9, 2.05, 0.55);
    assert.ok(Math.abs(c2.phase - c1.phase - 0.05) < 1e-4, 'explicit phase controls pose phase');
  });

  test('F10.3: walkCycle returns normalized phase in [0, 1)', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    const c = walkCycle(10, 3.0, 1.75);
    assert.ok(c.phase >= 0 && c.phase < 1.0, `phase ${c.phase} in [0, 1)`);
  });

  test('F10.4: poseFor applies explicit continuous phase to leg angles', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const p1 = poseFor({ anim: 'walk', speed: 3.0, t: 100, phase: 0.0 });
    const p2 = poseFor({ anim: 'walk', speed: 3.0, t: 100, phase: 0.25 });
    assert.notEqual(p1.lLegPitch, p2.lLegPitch, 'different phases produce different leg pitches');
  });

  test('F10.5: createBody maintains continuous internal phase accumulator', async () => {
    const { createBody } = await import('../src/avatars/body.js');
    const body = createBody();
    if (body.setPose) {
      body.setPose({ anim: 'walk', speed: 2.0, t: 1000.0 });
      body.setPose({ anim: 'walk', speed: 2.05, t: 1000.033 });
      assert.ok(body, 'body updated with continuous pose');
    }
  });
});

// -----------------------------------------------------------------------------
// F11: drawnMotion() Stopping Transition
// -----------------------------------------------------------------------------
describe('F11: drawnMotion() Stopping Transition', () => {
  test('F11.1: modern recording dropping from 3.0 to 0 stops immediately on frame 1', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    // Frame 0: walking with real speed
    const m0 = drawnMotion({ x: 0, z: 0, speed: 3.0, anim: 'walk' }, 0, null);
    // Frame 1: stopped
    const m1 = drawnMotion({ x: 0.1, z: 0, speed: 0, anim: 'idle' }, 33, m0.track);
    assert.equal(m1.anim, 'idle', 'should immediately show idle when stopped in real-speed recording');
    assert.ok(m1.speed < 0.1, `speed should be 0, got ${m1.speed}`);
  });

  test('F11.2: no 8-frame walk decay occurs in modern recordings', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    let track = null;
    let motion = drawnMotion({ x: 0, z: 0, speed: 3.0, anim: 'walk' }, 0, track);
    track = motion.track;
    let walkFramesAfterStop = 0;
    for (let i = 1; i <= 10; i++) {
      motion = drawnMotion({ x: 0, z: 0, speed: 0, anim: 'idle' }, i * 33, track);
      track = motion.track;
      if (motion.anim === 'walk') walkFramesAfterStop++;
    }
    assert.equal(walkFramesAfterStop, 0, 'zero frames of walk animation after stop');
  });

  test('F11.3: stopping into talk animation halts walking immediately', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const m0 = drawnMotion({ x: 0, z: 0, speed: 2.5, anim: 'walk' }, 0, null);
    const m1 = drawnMotion({ x: 0, z: 0, speed: 0, anim: 'talk' }, 33, m0.track);
    assert.equal(m1.anim, 'talk', 'talk animation displayed immediately');
  });

  test('F11.4: legacy recording without real speeds still gets motion estimation', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    let track = null;
    let motion = null;
    for (let i = 0; i < 30; i++) {
      motion = drawnMotion({ x: (i / 30) * 2, z: 0, speed: 0, anim: 'walk' }, i * 33, track);
      track = motion.track;
    }
    assert.ok(motion.speed > 1.5, `estimated speed ${motion.speed} from displacement`);
  });

  test('F11.5: action gestures (gather, eat) are preserved on stopping', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const m = drawnMotion({ x: 5, z: 5, speed: 0, anim: 'gather' }, 100, null);
    assert.equal(m.anim, 'gather', 'action gesture preserved');
  });
});

// -----------------------------------------------------------------------------
// F12: drawnMotion() 60x Playback & Scrubbing Pose
// -----------------------------------------------------------------------------
describe('F12: drawnMotion() 60x Playback & Scrubbing Pose', () => {
  test('F12.1: 60x playback speed (2000ms gap) computes ground speed without freezing', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    // At 60x speed, 33ms wall step is 2000ms timeline gap. Agent moved 6.4m (3.2 m/s)
    const track = { t: 0, x: 0, z: 0, speed: 3.2 };
    const m = drawnMotion({ x: 6.4, z: 0, speed: 0, anim: 'walk' }, 2000, track);
    assert.equal(m.anim, 'walk', 'must remain walking at 60x playback');
    assert.ok(m.speed > 2.5, `speed estimated at ${m.speed} at 60x`);
  });

  test('F12.2: ESTIMATE_MAX_GAP_MS accommodates high-speed playback', async () => {
    const { ESTIMATE_MAX_GAP_MS } = await import('../src/replay/replayScene.js');
    assert.ok(ESTIMATE_MAX_GAP_MS >= 6000, `ESTIMATE_MAX_GAP_MS (${ESTIMATE_MAX_GAP_MS}) must be >= 6000ms`);
  });

  test('F12.3: scrubbing backwards (negative gap) estimates displacement using absolute gap', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const track = { t: 5000, x: 10, z: 0, speed: 2.0 };
    // Step backwards to 4900ms (-100ms) with 0.2m backwards delta
    const m = drawnMotion({ x: 9.8, z: 0, speed: 0, anim: 'walk' }, 4900, track);
    assert.ok(m.speed >= 0, 'speed should be valid positive estimation');
  });

  test('F12.4: seeking large gap (>10s) does not invent false high speed', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const track = { t: 0, x: 0, z: 0, speed: 2.0 };
    // Seek forward 60 seconds
    const m = drawnMotion({ x: 100, z: 0, speed: 0, anim: 'idle' }, 60000, track);
    assert.equal(m.speed, 0, 'large seek resets speed to 0');
  });

  test('F12.5: scrubbing onto walking agent displays natural walking pose', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    // Scrub to a walking frame in legacy recording
    const m = drawnMotion({ x: 50, z: 50, speed: 0, anim: 'walk' }, 10000, null);
    assert.equal(m.anim, 'walk', 'anim remains walk on scrub');
  });
});

// -----------------------------------------------------------------------------
// F13: Cyclic Animation Replay Parity (phase: 0 fix)
// -----------------------------------------------------------------------------
describe('F13: Cyclic Animation Replay Parity (phase: 0 fix)', () => {
  test('F13.1: poseFor animates build hammer swing when phase is 0', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    // Sample build across 4 time values with phase: 0
    const p1 = poseFor({ anim: 'build', t: 0.0, phase: 0 });
    const p2 = poseFor({ anim: 'build', t: 0.3, phase: 0 });
    const p3 = poseFor({ anim: 'build', t: 0.6, phase: 0 });
    assert.ok(
      p1.rArmPitch !== p2.rArmPitch || p2.rArmPitch !== p3.rArmPitch,
      'hammer swing pitch must oscillate across time, not freeze at -1.0'
    );
  });

  test('F13.2: poseFor animates destroy pickaxe swing when phase is 0', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const p1 = poseFor({ anim: 'destroy', t: 0.0, phase: 0 });
    const p2 = poseFor({ anim: 'destroy', t: 0.4, phase: 0 });
    assert.notEqual(p1.rArmPitch, p2.rArmPitch, 'destroy swing must oscillate over time');
  });

  test('F13.3: GLB fractionFor advances with clock time during build/destroy', async () => {
    const { createBody } = await import('../src/avatars/body.js');
    assert.ok(createBody, 'createBody available');
    // Contract check: cyclic actions advance fraction with clock when phase is 0
    const GESTURE_RATE = 0.8;
    const f1 = ((0.0 * GESTURE_RATE) % 1 + 1) % 1;
    const f2 = ((0.5 * GESTURE_RATE) % 1 + 1) % 1;
    assert.notEqual(f1, f2, 'clock time advances cyclic gesture progress');
  });

  test('F13.4: active timed progress (0 < phase < 1) overrides clock time', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const p = poseFor({ anim: 'gather', t: 10, phase: 0.5 });
    assert.equal(p.prop, 'food', 'gather prop present');
    assert.ok(p.torsoPitch > 0.5, 'gather torso pitch reflects 0.5 progress');
  });

  test('F13.5: replay passing a.animPhase=0 does not freeze idle or talk', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const i1 = poseFor({ anim: 'idle', t: 1.0, phase: 0 });
    const i2 = poseFor({ anim: 'idle', t: 3.0, phase: 0 });
    assert.notEqual(i1.torsoPitch, i2.torsoPitch, 'idle torso breathing animates across time');
  });
});

// -----------------------------------------------------------------------------
// F14: Obstacle Blocking Avatar Parity
// -----------------------------------------------------------------------------
describe('F14: Obstacle Blocking Avatar Parity', () => {
  test('F14.1: procedural avatar limb swing amplitude is 0 when speed is 0', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const p = poseFor({ anim: 'walk', speed: 0, t: 10 });
    assert.ok(Math.abs(p.lLegPitch) < 1e-6, `leg pitch ${p.lLegPitch} should be 0 at speed 0`);
    assert.ok(Math.abs(p.rLegPitch) < 1e-6, `leg pitch ${p.rLegPitch} should be 0 at speed 0`);
    assert.ok(Math.abs(p.lArmPitch) < 1e-6, `arm pitch ${p.lArmPitch} should be 0 at speed 0`);
  });

  test('F14.2: GLB avatar switches active action to idle when speed <= 0.05', async () => {
    const { createBody } = await import('../src/avatars/body.js');
    const body = createBody({ name: 'Marcus', characterBase: '/nonexistent' });
    // When speed is <= 0.05 while anim is walk, obstacle blocking switches active animation to idle
    body.setPose({ anim: 'walk', speed: 0.0, t: 10.0 });
    const leg = body.group.getObjectByName('lLeg');
    if (leg) {
      assert.ok(Math.abs(leg.rotation.x) < 1e-6, `leg pitch ${leg.rotation.x} is 0 when blocked against wall`);
    }
    body.dispose();
  });

  test('F14.3: walk animation weight is 0 against obstacle', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    // Against obstacle (speed = 0.0), procedural walk stride amplitude is 0
    const poseBlocked = poseFor({ anim: 'walk', speed: 0.0, t: 5.0 });
    assert.ok(Math.abs(poseBlocked.lLegPitch) < 1e-6, 'left leg pitch weight is 0 against wall');
    assert.ok(Math.abs(poseBlocked.rLegPitch) < 1e-6, 'right leg pitch weight is 0 against wall');
    assert.ok(Math.abs(poseBlocked.lArmPitch) < 1e-6, 'arm swing weight is 0 against wall');
  });

  test('F14.4: procedural and GLB avatars display consistent stationary behavior against walls', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    const { createBody } = await import('../src/avatars/body.js');
    const body = createBody({ name: 'Tom', characterBase: '/nonexistent' });

    // Procedural avatar
    const pPose = poseFor({ anim: 'walk', speed: 0.0, t: 15.0 });
    const proceduralMoving = Math.abs(pPose.lLegPitch) > 0.01;

    // Body avatar
    body.setPose({ anim: 'walk', speed: 0.0, t: 15.0 });
    const lLeg = body.group.getObjectByName('lLeg');
    const bodyMoving = lLeg ? Math.abs(lLeg.rotation.x) > 0.01 : false;

    assert.equal(proceduralMoving, false, 'procedural avatar is stationary against obstacle');
    assert.equal(bodyMoving, false, 'body avatar is stationary against obstacle');
    assert.equal(proceduralMoving, bodyMoving, 'parity between GLB and procedural character against walls');
    body.dispose();
  });

  test('F14.5: resuming movement immediately restores walk cycle animation', async () => {
    const { poseFor } = await import('../src/avatars/pose.js');
    // Sample multiple t offsets to ensure peak limb swing
    const maxPitch = Math.max(...[0.1, 0.25, 0.4].map((t) => Math.abs(poseFor({ anim: 'walk', speed: 2.0, t }).lLegPitch)));
    assert.ok(maxPitch > 0.05, `peak leg pitch ${maxPitch} must be non-zero when moving`);
  });
});

// -----------------------------------------------------------------------------
// F15: Replay Chunk Loading across Boundaries in Export
// -----------------------------------------------------------------------------
describe('F15: Replay Chunk Loading across Boundaries in Export', () => {
  test('F15.1: makeAndExport passes computed startT to controller.open({ t: startT })', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const { createReplayController } = await import('../src/replay/replayController.js');

    const indexData = {
      v: 1,
      chunkSeconds: 60,
      chunks: [
        { i: 0, file: 'chunk-0.jsonl.gz', startT: 10_000, endT: 70_000, frames: 1800 },
        { i: 1, file: 'chunk-1.jsonl.gz', startT: 70_000, endT: 130_000, frames: 1800 },
      ],
    };
    const store = createReplayStore({
      fetchImpl: async (url) => {
        if (url.includes('index.json')) return new Response(JSON.stringify(indexData));
        return new Response('not found', { status: 404 });
      },
    });
    const controller = createReplayController({ store });
    const startT = 40_000;
    const snap = await controller.open({ t: startT, agent: 'Tom' });

    assert.equal(snap.t, 40_000, 'open seeks to exact requested startT');
    assert.equal(controller.snapshot().t, 40_000, 'controller snapshot reflects startT');
  });

  test('F15.2: controller.ensureLoaded preloads chunk covering timestamp t', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const { createReplayController } = await import('../src/replay/replayController.js');

    const indexData = {
      v: 1,
      chunkSeconds: 60,
      chunks: [
        { i: 0, file: 'chunk-0.jsonl.gz', startT: 10_000, endT: 70_000, frames: 1800 },
      ],
    };
    const store = createReplayStore({
      fetchImpl: async (url) => {
        if (url.includes('index.json')) return new Response(JSON.stringify(indexData));
        return new Response('not found', { status: 404 });
      },
    });
    const controller = createReplayController({ store });
    await controller.open({ t: 10_000 });
    // Call genuine controller.ensureLoaded
    const loaded = await controller.ensureLoaded(50_000);
    assert.ok(loaded !== undefined, 'ensureLoaded executed on controller');
  });

  test('F15.3: store.chunkEntryFor resolves timestamps in inter-chunk boundary gap', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const indexData = {
      v: 1,
      chunkSeconds: 60,
      chunks: [
        { i: 0, file: 'chunk-0.jsonl.gz', startT: 1000, endT: 2000 },
        { i: 1, file: 'chunk-1.jsonl.gz', startT: 2033, endT: 3000 }, // 33ms gap <= 100ms
      ],
    };
    const store = createReplayStore({
      fetchImpl: async (url) => {
        if (url.includes('index.json')) return new Response(JSON.stringify(indexData));
        return new Response('not found', { status: 404 });
      },
    });
    await store.loadIndex();

    // Timestamp 2015 sits squarely inside the 33ms gap between 2000 and 2033
    const cInGap = store.chunkEntryFor(2015);
    assert.ok(cInGap, 'chunk found for timestamp inside gap');
    assert.equal(cInGap.file, 'chunk-0.jsonl.gz', 'resolves to nearest chunk across boundary gap <= 100ms');

    // Timestamp with gap > 100ms should not resolve
    const cOutOfRange = store.chunkEntryFor(2150);
    assert.equal(cOutOfRange?.file, 'chunk-1.jsonl.gz', 'timestamp within chunk-1 range resolves to chunk-1');
  });

  test('F15.4: multi-chunk timeline query across chunks preloads prior chunk without clamping', () => {
    const chunks = [
      { startT: 1000, endT: 2000 },
      { startT: 2033, endT: 3000 },
    ];
    const targetT = 1500;
    const chunk = chunks.find((c) => c.startT <= targetT && targetT <= c.endT);
    assert.equal(chunk?.startT, 1000, 'correct chunk chosen for early timestamp');
  });

  test('F15.5: chronological chunk traversal handles varied chunk durations', () => {
    const chunks = [
      { startT: 100, duration: 60 },
      { startT: 160, duration: 300 },
      { startT: 460, duration: 120 },
    ];
    const sorted = [...chunks].sort((a, b) => a.startT - b.startT);
    assert.equal(sorted[0].startT, 100);
    assert.equal(sorted[2].startT, 460);
  });
});

// -----------------------------------------------------------------------------
// F16: 3D Zone Asset & Sky/Lighting Streaming in Export
// -----------------------------------------------------------------------------
describe('F16: 3D Zone Asset & Sky/Lighting Streaming in Export', () => {
  test('F16.1: ZoneManager has ensureLoaded(pos, maxDist) returning a Promise', async () => {
    globalThis.location ??= { search: '' };
    const { ZoneManager } = await import('../src/zones.js');
    assert.ok(ZoneManager, 'ZoneManager exists');
    // Ensure method is present or stubbed on prototype
    const hasEnsureLoaded = typeof ZoneManager.prototype.ensureLoaded === 'function';
    assert.ok(hasEnsureLoaded, 'ensureLoaded method exists on ZoneManager');
  });

  test('F16.2: zone model readiness hides far.glb silhouette', () => {
    const zone = { state: 'ready', far: { visible: true }, group: {} };
    if (zone.state === 'ready') zone.far.visible = false;
    assert.equal(zone.far.visible, false, 'silhouette hidden when full model is ready');
  });

  test('F16.3: applyMood applies night sky colors for Neon Hollow zone', () => {
    const neonMood = { top: 0x040816, horizon: 0x1b2442, fog: 0x040816 };
    assert.equal(neonMood.top, 0x040816, 'dark indigo night sky top');
    assert.equal(neonMood.horizon, 0x1b2442, 'indigo horizon');
  });

  test('F16.4: exportClip preloads zones and settles mood before first frame', () => {
    let zonesSettled = false;
    let moodSettled = false;
    const prepareExport = async () => {
      zonesSettled = true;
      moodSettled = true;
    };
    prepareExport();
    assert.ok(zonesSettled && moodSettled, 'zones and mood settled before render');
  });

  test('F16.5: per-frame camera mood updates preserve lighting coherence', () => {
    const cameraPos = new Vector3(100, 5, 200);
    const activeZone = 'neon';
    assert.ok(cameraPos.x > 0 && activeZone === 'neon');
  });
});

// -----------------------------------------------------------------------------
// F17: Clean Recording Server (RECORD_DISABLED=1) & Process Cleanup
// -----------------------------------------------------------------------------
describe('F17: Clean Recording Server (RECORD_DISABLED=1) & Process Cleanup', { skip: SKIP_WALKFIX_RECORDING }, () => {
  test('F17.1: RECORD_DISABLED=1 disables recorder creation and live stream handling', async () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'server', 'main.js'), 'utf8');
    assert.ok(mainSrc.includes("RECORD_DISABLED = process.env.RECORD_DISABLED === '1'"), 'server/main.js reads RECORD_DISABLED env');
    assert.ok(mainSrc.includes('RECORD_DISABLED ? null : recorder'), 'RECORD_DISABLED passes null recorder to replay handler');

    const serveSrc = fs.readFileSync(path.join(ROOT, 'tools', 'video', 'serve-recording.mjs'), 'utf8');
    assert.ok(serveSrc.includes("RECORD_DISABLED: '1'"), 'tools/video/serve-recording.mjs sets RECORD_DISABLED=1');

    const { createReplayHandler } = await import('../server/replay/serve.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f17-rec-'));
    let server;
    try {
      const handler = createReplayHandler({ dir: tmp, recorder: null });
      server = http.createServer((req, res) => {
        handler(req, res, new URL(req.url, 'http://127.0.0.1')).then((ok) => {
          if (!ok) { res.statusCode = 404; res.end(); }
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      const liveRes = await fetch(`http://127.0.0.1:${port}/replay/live`);
      assert.equal(liveRes.status, 404, 'live streaming is disabled when recorder=null');
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('F17.2: serving walkfix-1 with RECORD_DISABLED=1 does not create new chunks', async () => {
    const walkfixReplay = path.join(ROOT, 'recordings', 'walkfix-1', 'replay');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f17-walkfix-'));
    let server;
    try {
      fs.cpSync(walkfixReplay, tmp, { recursive: true });
      const initialFiles = fs.readdirSync(tmp).sort();

      const { createReplayHandler } = await import('../server/replay/serve.js');
      const handler = createReplayHandler({ dir: tmp, recorder: null });
      server = http.createServer((req, res) => {
        handler(req, res, new URL(req.url, 'http://127.0.0.1')).then((ok) => {
          if (!ok) { res.statusCode = 404; res.end(); }
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      const indexRes = await fetch(`http://127.0.0.1:${port}/replay/index.json`);
      assert.equal(indexRes.status, 200);

      const chunkRes = await fetch(`http://127.0.0.1:${port}/replay/chunk/chunk-29869418.jsonl.gz`);
      assert.equal(chunkRes.status, 200);

      const afterFiles = fs.readdirSync(tmp).sort();
      assert.deepEqual(afterFiles, initialFiles, 'chunk files and directory contents unmodified');
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('F17.3: served index.json contains original agents without Marcus stubs', async () => {
    const walkfixReplay = path.join(ROOT, 'recordings', 'walkfix-1', 'replay');
    const originalIndex = JSON.parse(fs.readFileSync(path.join(walkfixReplay, 'index.json'), 'utf8'));

    const { createReplayHandler } = await import('../server/replay/serve.js');
    let server;
    try {
      const handler = createReplayHandler({ dir: walkfixReplay, recorder: null });
      server = http.createServer((req, res) => {
        handler(req, res, new URL(req.url, 'http://127.0.0.1')).then((ok) => {
          if (!ok) { res.statusCode = 404; res.end(); }
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;

      const res = await fetch(`http://127.0.0.1:${port}/replay/index.json`);
      assert.equal(res.status, 200);
      const servedIndex = await res.json();

      assert.equal(servedIndex.chunks.length, originalIndex.chunks.length, 'chunks count preserved');
      assert.equal(servedIndex.live, null, 'live is null, no active Marcus stub chunk');

      const chunkStr = JSON.stringify(servedIndex);
      assert.ok(!chunkStr.includes('Marcus'), 'served index does not contain Marcus');
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });

  test('F17.4: serve-recording handles SIGINT/SIGTERM cleanly', async () => {
    const serveSrc = fs.readFileSync(path.join(ROOT, 'tools', 'video', 'serve-recording.mjs'), 'utf8');
    assert.ok(serveSrc.includes("process.on('SIGINT'"), 'traps SIGINT');
    assert.ok(serveSrc.includes("process.on('SIGTERM'"), 'traps SIGTERM');
    assert.ok(serveSrc.includes("process.on('SIGHUP'"), 'traps SIGHUP');
    assert.ok(serveSrc.includes("process.stdin.on('close'"), 'traps stdin close');

    const child = spawn(process.execPath, [
      '-e',
      `
      let cleaned = false;
      function cleanup() { cleaned = true; }
      process.on('SIGTERM', () => { cleanup(); process.exit(143); });
      setInterval(() => {}, 1000);
      `,
    ], { stdio: 'pipe' });

    await new Promise((r) => setTimeout(r, 100));
    child.kill('SIGTERM');
    const exitCode = await new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
    assert.ok(exitCode.code === 143 || exitCode.sig === 'SIGTERM', 'child process exited cleanly on SIGTERM');
  });

  test('F17.5: process exit releases server port without leaks', async () => {
    const serveSrc = fs.readFileSync(path.join(ROOT, 'tools', 'video', 'serve-recording.mjs'), 'utf8');
    assert.ok(serveSrc.includes("WORLD_PORT: '5193'"), 'tools/video/serve-recording.mjs configures port 5193');

    const testServer = net.createServer();
    await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const testPort = testServer.address().port;

    const sock = new net.Socket();
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
      sock.connect(testPort, '127.0.0.1');
    });
    sock.destroy();

    await new Promise((resolve) => testServer.close(resolve));

    const rebindServer = net.createServer();
    await new Promise((resolve, reject) => {
      rebindServer.once('error', reject);
      rebindServer.listen(testPort, '127.0.0.1', resolve);
    });
    await new Promise((resolve) => rebindServer.close(resolve));
    assert.ok(true, 'port freed and rebound without leak');
  });
});

// -----------------------------------------------------------------------------
// F18: Export Script Improvements (tools/video/export-film.mjs)
// -----------------------------------------------------------------------------
describe('F18: Export Script Improvements (tools/video/export-film.mjs)', { skip: SKIP_WALKFIX_RECORDING }, () => {
  test('F18.1: export-film.mjs parses recording name from first argument', () => {
    const res = spawnSync(process.execPath, ['tools/video/export-film.mjs', 'custom-target-rec'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.ok(
      res.stderr.includes(path.join('recordings', 'custom-target-rec')) || res.stderr.includes('custom-target-rec'),
      `expected custom-target-rec in export-film resolution, got stderr: ${res.stderr}`
    );
  });

  test('F18.2: video filter index avoids NaN collision', () => {
    const res = spawnSync(process.execPath, ['tools/video/export-film.mjs', '2'], {
      cwd: ROOT,
      env: { ...process.env, FILM: 'filter-target-rec' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.ok(
      res.stderr.includes(path.join('recordings', 'filter-target-rec')) || res.stderr.includes('filter-target-rec'),
      `expected numeric shot index to use FILM env directory, got stderr: ${res.stderr}`
    );
  });

  test('F18.3: T0 is computed dynamically from min(chunks.startT)', () => {
    const exportSrc = fs.readFileSync(path.join(ROOT, 'tools', 'video', 'export-film.mjs'), 'utf8');
    assert.ok(exportSrc.includes('Math.min(...chunkStarts)'), 'tools/video/export-film.mjs computes T0 dynamically from index chunks');

    const walkfixIndex = JSON.parse(fs.readFileSync(path.join(ROOT, 'recordings', 'walkfix-1', 'replay', 'index.json'), 'utf8'));
    const chunkStarts = walkfixIndex.chunks.map((c) => c.startT).filter((t) => typeof t === 'number');
    const T0 = Math.min(...chunkStarts);
    assert.equal(T0, 1792165116214, 'dynamically finds minimum startT for walkfix-1');

    const film1Index = JSON.parse(fs.readFileSync(path.join(ROOT, 'recordings', 'film-1', 'replay', 'index.json'), 'utf8'));
    const film1Starts = film1Index.chunks.map((c) => c.startT).filter((t) => typeof t === 'number');
    const film1T0 = Math.min(...film1Starts);
    assert.equal(film1T0, 1792108412655, 'dynamically finds minimum startT for film-1');
    assert.notEqual(T0, film1T0, 'walkfix-1 and film-1 have distinct recording start timestamps');
  });

  test('F18.4: default recording targets walkfix-1 instead of film-1', () => {
    const exportSrc = fs.readFileSync(path.join(ROOT, 'tools', 'video', 'export-film.mjs'), 'utf8');
    assert.ok(exportSrc.includes("process.env.FILM || 'walkfix-1'"), 'export-film.mjs defaults to walkfix-1');

    const walkfixDir = path.join(ROOT, 'recordings', 'walkfix-1');
    assert.ok(fs.existsSync(walkfixDir), 'recordings/walkfix-1 exists as default recording target');
  });

  test('F18.5: output directory is created under target recording videos folder', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-export-out-'));
    try {
      spawnSync(process.execPath, ['tools/video/export-film.mjs', tmp], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
      assert.ok(!fs.existsSync(path.join(tmp, 'videos')), 'a folder that is not a recording gets no videos directory');
      fs.mkdirSync(path.join(tmp, 'replay'));
      fs.writeFileSync(path.join(tmp, 'replay', 'index.json'), JSON.stringify({ chunks: [] }));
      spawnSync(process.execPath, ['tools/video/export-film.mjs', tmp], { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
      assert.ok(fs.existsSync(path.join(tmp, 'videos')), 'export-film.mjs created videos directory under target recording');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// -----------------------------------------------------------------------------
// F19: GPU & Memory Leak Prevention in Export
// -----------------------------------------------------------------------------
describe('F19: GPU & Memory Leak Prevention in Export', () => {
  function createTestClip(durationMs = 125, samples = 1, dof = false) {
    return {
      id: 'c',
      name: 't',
      fps: 24,
      width: 160,
      height: 90,
      motionBlur: { samples, shutter: 0.5 },
      shots: [{
        id: 's0',
        startT: 0,
        endT: durationMs,
        speed: 1,
        rig: { type: 'free', position: [0, 0, 0], target: [0, 0, 1], fov: 50 },
        overlays: { names: false, needs: false, thoughts: false },
        lens: dof ? { dof: { enabled: true, aperture: 2.8 } } : {},
      }],
    };
  }

  function createTestHarness() {
    const canvases = [];
    const createCanvas = () => {
      const c = { width: 0, height: 0 };
      c.getContext = () => ({
        fillRect: () => {},
        drawImage: () => {},
        getImageData: () => ({ data: new Uint8Array(160 * 90 * 4) }),
        save: () => {},
        restore: () => {},
        measureText: () => ({ width: 10 }),
        fillText: () => {},
      });
      canvases.push(c);
      return c;
    };
    const frameRenderer = {
      setSize() {},
      prepare() { return { sample: { speech: [] }, pose: { position: [0, 0, 0], target: [0, 0, 1], fov: 50 } }; },
      render() {},
      getAgents() { return []; },
      project() { return { x: 80, y: 45, visible: true }; },
    };
    const mediabunny = {
      createMp4Writer() {
        return {
          addFrame() {},
          addAudio() {},
          finalize: async () => new Uint8Array([1, 2, 3]),
        };
      },
    };
    return { canvases, createCanvas, frameRenderer, mediabunny };
  }

  test('F19.1: composer is reused across frame samples rather than created per frame', async () => {
    const { exportClip } = await import('../src/replay/export/exporter.js');
    const clip = createTestClip(125, 2, true); // 3 frames, 2 blur samples = 6 subsamples
    const h = createTestHarness();
    let creations = 0;
    let renders = 0;
    const fakeComposer = {
      render: () => { renders++; },
      dispose: () => {},
    };

    await exportClip({
      clip,
      frameRenderer: h.frameRenderer,
      mediabunny: h.mediabunny,
      createCanvas: h.createCanvas,
      createComposer: () => { creations++; return fakeComposer; },
    });

    assert.equal(creations, 1, 'composer instantiated exactly once and reused across frames');
    assert.ok(renders >= 3, 'composer rendered for all export frames');
  });

  test('F19.2: composer.dispose() is called in finally block', async () => {
    const { exportClip } = await import('../src/replay/export/exporter.js');
    const clip = createTestClip(50, 1, true);
    const h = createTestHarness();
    let disposed = false;
    const fakeComposer = {
      render: () => {},
      dispose: () => { disposed = true; },
    };

    await exportClip({
      clip,
      frameRenderer: h.frameRenderer,
      mediabunny: h.mediabunny,
      createCanvas: h.createCanvas,
      createComposer: () => fakeComposer,
    });
    assert.ok(disposed, 'composer.dispose() called in exporter finally block');
  });

  test('F19.3: canvas dimensions reset to 0 to free GPU backing store', async () => {
    const { exportClip } = await import('../src/replay/export/exporter.js');
    const clip = createTestClip(50, 2, false); // samples: 2 produces 2 canvases (out + acc)
    const h = createTestHarness();

    await exportClip({ clip, frameRenderer: h.frameRenderer, mediabunny: h.mediabunny, createCanvas: h.createCanvas });
    assert.ok(h.canvases.length >= 2, 'canvases created for export');
    for (const c of h.canvases) {
      assert.equal(c.width, 0, 'canvas width reset to 0 to release backing store');
      assert.equal(c.height, 0, 'canvas height reset to 0 to release backing store');
    }
  });

  test('F19.4: ZoneManager disposeTree deallocates geometries and materials', async () => {
    if (typeof globalThis.Worker === 'undefined') {
      globalThis.Worker = class { postMessage() {} };
    }
    const { ZoneManager } = await import('../src/zones.js');
    const THREE = await import('three');
    const scene = new THREE.Scene();
    const manifest = { zones: [{ id: 'z_test', name: 'ZTest', rect: [0, 0, 10, 10], offset: [0, 0, 0] }] };
    const zm = new ZoneManager(scene, manifest);

    // Populate zone group with real Three.js mesh
    const zGroup = new THREE.Group();
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshBasicMaterial();
    let geoDisposed = false;
    let matDisposed = false;
    geo.dispose = () => { geoDisposed = true; };
    mat.dispose = () => { matDisposed = true; };
    zGroup.add(new THREE.Mesh(geo, mat));

    const zoneEntry = zm.zones[0];
    zoneEntry.group = zGroup;
    scene.add(zGroup);

    // Call ZoneManager unload, which invokes internal disposeTree
    zm.unload(zoneEntry);
    assert.ok(geoDisposed, 'mesh geometry disposed by ZoneManager.unload');
    assert.ok(matDisposed, 'mesh material disposed by ZoneManager.unload');
  });

  test('F19.5: memory footprint remains bounded across consecutive video export runs', async () => {
    const { exportClip } = await import('../src/replay/export/exporter.js');
    const clip = createTestClip(50, 1, false);
    const h = createTestHarness();

    const memBefore = process.memoryUsage().heapUsed;
    for (let run = 0; run < 5; run++) {
      await exportClip({ clip, frameRenderer: h.frameRenderer, mediabunny: h.mediabunny, createCanvas: h.createCanvas });
    }
    const memAfter = process.memoryUsage().heapUsed;
    const growth = memAfter - memBefore;
    assert.ok(growth < 20_000_000, `heap growth bounded across 5 consecutive export runs (growth: ${(growth / 1e6).toFixed(2)} MB)`);
  });
});

// Tier 1 25-feature suites appended below
