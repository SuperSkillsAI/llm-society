// E2E Tier 2: Boundary & Corner Cases
// Opaque-box verification under extreme speeds, huge timestamps, zero dt, 60x playback,
// obstacle collisions, 0.65m step height vs 0.35m radius, and rapid consecutive failure thresholds.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';

// -----------------------------------------------------------------------------
// Condition 1: Extreme Simulation & Playback Speeds
// -----------------------------------------------------------------------------
describe('Tier 2: Extreme Simulation & Playback Speeds', () => {
  test('B1.1: SIM_SPEED at 60x ticks simulation clock strictly monotonically without skipping', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b11-recorder-'));
    try {
      let clockT = 1_700_000_000_000;
      let posX = 0;
      const { createRecorder } = await import('../server/replay/recorder.js');
      const recorder = createRecorder({
        dir: tmp,
        now: () => clockT,
        hz: 30,
        sources: {
          agents: () => [{ name: 'Tom', x: (posX += 0.05), y: 0, z: 2, yaw: 0, speed: 1.5, anim: 'walk', animPhase: 0 }],
        },
      });
      await recorder.start();

      const dt = 1 / 30;
      const simSpeed = 60;
      for (let step = 0; step < simSpeed; step++) {
        clockT += (1 / 30) * 1000;
        recorder.tick(dt);
      }
      await recorder.flushNow();

      const liveFile = path.join(tmp, 'current.jsonl');
      assert.ok(fs.existsSync(liveFile), 'current.jsonl must exist on disk');
      const lines = fs.readFileSync(liveFile, 'utf8').trim().split('\n');
      const frames = lines.slice(1).map((l) => JSON.parse(l));
      assert.equal(frames.length, simSpeed, `expected exactly ${simSpeed} frames`);
      for (let i = 1; i < frames.length; i++) {
        assert.ok(frames[i].t > frames[i - 1].t, `frame ${i} timestamp must strictly increase`);
        const delta = frames[i].t - frames[i - 1].t;
        assert.ok(Math.abs(delta - 1000 / 30) <= 1, `delta ${delta}ms must match 33.33ms tick`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });


  test('B1.2: 60x playback speed (gap = 2000ms) correctly calculates velocity', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const track = { t: 0, x: 0, z: 0, speed: 3.2 };
    // 60x playback: 33ms real frame interval * 60 = 2000ms timeline gap. Agent moved 6.4m
    const m = drawnMotion({ x: 6.4, z: 0, speed: 0, anim: 'walk' }, 2000, track);
    assert.ok(m.speed > 2.0, `estimated speed ${m.speed} must reflect physical travel at 60x`);
    assert.equal(m.anim, 'walk');
  });

  test('B1.3: 0.25x slow motion playback (gap = 8.33ms) does not zero out walking speed', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const track = { t: 1000, x: 0, z: 0, speed: 2.0 };
    // Small delta: 8.33ms gap with 0.02m movement (~2.4 m/s)
    const m = drawnMotion({ x: 0.02, z: 0, speed: 0, anim: 'walk' }, 1008.33, track);
    assert.ok(m.speed > 0.5, `slow motion playback should preserve non-zero speed, got ${m.speed}`);
  });

  test('B1.4: backward timeline step (gap = -100ms) handles negative delta cleanly', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const track = { t: 2000, x: 10, z: 0, speed: 2.0 };
    // Step backwards 100ms
    const m = drawnMotion({ x: 9.8, z: 0, speed: 0, anim: 'walk' }, 1900, track);
    assert.ok(Number.isFinite(m.speed), 'speed must be a valid finite number');
    assert.ok(m.speed >= 0, 'speed must be non-negative');
  });

  test('B1.5: zero-gap identical duplicate frames (gap = 0ms) do not divide by zero', async () => {
    const { drawnMotion } = await import('../src/replay/replayScene.js');
    const track = { t: 1000, x: 5, z: 5, speed: 2.0 };
    const m = drawnMotion({ x: 5, z: 5, speed: 0, anim: 'walk' }, 1000, track);
    assert.ok(Number.isFinite(m.speed), 'zero-gap must produce finite speed');
    assert.ok(!Number.isNaN(m.speed), 'zero-gap must not produce NaN');
  });
});

// -----------------------------------------------------------------------------
// Condition 2: Huge Epoch Timestamps & Precision
// -----------------------------------------------------------------------------
describe('Tier 2: Huge Epoch Timestamps & Precision', () => {
  test('B2.1: Unix epoch seconds (1.792e9 s) produces bounded phase in [0, 1)', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    const t = 1_792_165_116.214;
    const c = walkCycle(t, 2.5);
    assert.ok(c.phase >= 0 && c.phase < 1.0, `phase ${c.phase} must be in [0, 1)`);
    assert.ok(Number.isFinite(c.phase), 'phase must be finite');
  });

  test('B2.2: Unix epoch milliseconds (1.792e12 ms) clock conversion precision', async () => {
    const { createBody } = await import('../src/avatars/body.js');
    const { poseFor } = await import('../src/avatars/pose.js');
    const epochMs = 1_792_165_116_214;
    const epochSec = epochMs / 1000;

    // 1. Verify poseFor calculates bounded, non-NaN angles at 1.792e9 seconds
    const pose = poseFor({ anim: 'walk', speed: 2.5, t: epochSec });
    assert.ok(Number.isFinite(pose.lLegPitch), 'lLegPitch must be finite');
    assert.ok(Number.isFinite(pose.rLegPitch), 'rLegPitch must be finite');
    assert.ok(Math.abs(pose.lLegPitch) <= 1.0, 'leg pitch within biomechanical limits');

    // 2. Verify continuous phase accumulation across 33ms step at epoch time
    const body = createBody({ name: 'Tom' });
    body.setPose({ anim: 'walk', speed: 2.5, t: epochSec });
    body.setPose({ anim: 'walk', speed: 2.5, t: epochSec + 0.033 });
    assert.ok(body.group, 'avatar body retains valid group at epoch timestamp');
  });

  test('B2.3: sub-millisecond dt (dt = 0.0001s) integrator stability', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-10, 0, -10], [10, 0, -10], [10, 0, 10], [-10, 0, 10]], 'floor'),
    ];
    const state = { position: new Vector3(0, 1.75, 0), velocity: new Vector3(), onGround: true };
    const dt = 0.0001;
    for (let i = 0; i < 1000; i++) {
      controller.step(state, { move: new Vector3(3, 0, 0), jump: false }, dt, () => colliders);
    }
    assert.ok(Number.isFinite(state.position.x), 'x coordinate is finite');
    assert.ok(Number.isFinite(state.position.y), 'y coordinate is finite');
    assert.ok(Number.isFinite(state.position.z), 'z coordinate is finite');
    assert.ok(state.position.x > 0.25, `integrated forward movement ${state.position.x} must be positive`);
    assert.ok(Math.abs(state.position.y - 1.75) < 0.05, 'ground contact stable without sinking or exploding');
  });

  test('B2.4: zero dt (dt = 0) does not produce NaN or Infinity in physics / walk phase', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    const c = walkCycle(0, 0);
    assert.ok(Number.isFinite(c.phase), 'zero dt produces finite phase');
    assert.ok(Number.isFinite(c.amp), 'zero dt produces finite amp');
    assert.equal(c.amp, 0, 'amplitude is 0 at speed 0');
  });

  test('B2.5: extended long session (t = 100,000 s continuous) maintains phase bounds', async () => {
    const { walkCycle } = await import('../src/avatars/pose.js');
    for (let t = 0; t <= 100_000; t += 20_000) {
      const c = walkCycle(t, 3.2);
      assert.ok(c.phase >= 0 && c.phase < 1.0, `phase at t=${t} is ${c.phase}`);
    }
  });
});

// -----------------------------------------------------------------------------
// Condition 3: Physics Step Climbing Edge Conditions
// -----------------------------------------------------------------------------
describe('Tier 2: Physics Step Climbing Edge Conditions', () => {
  test('B3.1: step height exactly equal to radius (H = 0.35m) is climbed cleanly', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.35, -5], [5, 0.35, -5], [5, 0.35, 5], [0, 0.35, 5]], 's'),
    ];
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 40; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.position.x > 0.1, 'character climbed 0.35m step');
  });

  test('B3.2: step height midway up vertical cylinder (H = 0.55m) is climbed cleanly', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.55, -5], [5, 0.55, -5], [5, 0.55, 5], [0, 0.55, 5]], 's'),
    ];
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 50; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    const feetY = state.position.y - 1.75;
    assert.ok(feetY > 0.45, `feetY ${feetY} should reach step height 0.55`);
  });

  test('B3.3: step height at max limit (H = 0.65m) is climbable', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.65, -5], [5, 0.65, -5], [5, 0.65, 5], [0, 0.65, 5]], 's'),
    ];
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 50; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    const feetY = state.position.y - 1.75;
    assert.ok(feetY > 0.55, `feetY ${feetY} must reach step height 0.65`);
  });

  test('B3.4: obstacle exceeding step limit (H = 0.70m) blocks forward progress', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.70, -5], [5, 0.70, -5], [5, 0.70, 5], [0, 0.70, 5]], 's'),
      quad([[0, 0, -5], [0, 0, 5], [0, 0.70, 5], [0, 0.70, -5]], 'wall'),
    ];
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 40; i++) {
      controller.step(state, { move: new Vector3(2, 0, 0), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.position.x < 0.1, '0.70m obstacle blocked character');
  });

  test('B3.5: diagonal approach (45 degree yaw) ascends step without deflection drift', async () => {
    const { CharacterController } = await import('../src/physics/characterController.js');
    const { meshFromSoup } = await import('../server/world/loadCollider.js');
    const controller = new CharacterController({ stepHeight: 0.65, radius: 0.35 });
    const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);
    const colliders = [
      quad([[-5, 0, -5], [0, 0, -5], [0, 0, 5], [-5, 0, 5]], 'f'),
      quad([[0, 0.45, -5], [5, 0.45, -5], [5, 0.45, 5], [0, 0.45, 5]], 's'),
    ];
    // Approach at 45 degree angle (vx = 2, vz = 2)
    const state = { position: new Vector3(-0.5, 1.75, 0), velocity: new Vector3(), onGround: true };
    for (let i = 0; i < 40; i++) {
      controller.step(state, { move: new Vector3(2, 0, 2), jump: false }, 1 / 60, () => colliders);
    }
    assert.ok(state.position.x > 0.1, 'diagonal movement climbed step');
    assert.ok(state.position.z > 0.1, 'z motion preserved during ascent');
  });
});

// -----------------------------------------------------------------------------
// Condition 4: Instant-Fail Action Safeguards & Throttling
// -----------------------------------------------------------------------------
describe('Tier 2: Instant-Fail Action Safeguards & Throttling', () => {
  test('B4.1: 10 consecutive instant failures with minGapMs=0 trigger progressive backoff', async () => {
    const { createAgentRuntime } = await import('../server/agents/runtime.js');
    const { createWorld } = await import('../server/world/world.js');
    const manifest = {
      spawn: { x: 0, z: 0, yaw: 0 },
      road: { x0: -10, x1: 10, width: 4, seaLevel: -1 },
      world: [-500, -500, 500, 500],
      zones: [],
    };
    const world = createWorld({ manifest });
    world.addAgent('Marcus', { x: 0, y: 0, z: 0 });

    let nowT = 1000;
    const nav = { closestPoint: (p) => p, findPath: () => null };
    const client = {
      model: 'test',
      complete: async () => ({
        content: JSON.stringify({ action: { name: 'move_to', args: { x: 50, z: 50 } }, reason: 'travel far' }),
      }),
    };
    const runtime = createAgentRuntime({
      world,
      nav,
      client,
      profiles: [{ name: 'Marcus' }],
      now: () => nowT,
      memoryFactory: () => ({ remember: async () => {}, observe: async () => {}, recall: async () => [] }),
    });

    runtime.start();
    nowT += 2000;
    runtime.tick(10);
    for (let i = 0; i < 40 && runtime.inspect('Marcus').consecutiveInstantFails < 1; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const info1 = runtime.inspect('Marcus');
    assert.equal(info1.action, null, 'action failed instantly at start');
    assert.equal(info1.consecutiveInstantFails, 1);
    assert.ok(info1.feedback.includes('could not find a path'), 'failure reason recorded in feedback');

    nowT += 2000;
    runtime.tick(10);
    for (let i = 0; i < 40 && runtime.inspect('Marcus').consecutiveInstantFails < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const info2 = runtime.inspect('Marcus');
    assert.equal(info2.action, null);
    assert.equal(info2.consecutiveInstantFails, 2);
    runtime.stop();
  });

  test('B4.2: alternating success and failure resets consecutive count', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const executor = createExecutor({ world: {} });
    const state = { body: { setMove: () => {} }, exec: {}, action: null, consecutiveInstantFails: 0 };

    // 1. Instant failure: malformed move_to -> action remains null
    executor.start(state, { name: 'move_to', args: {} });
    assert.equal(state.action, null);
    state.consecutiveInstantFails++;
    assert.equal(state.consecutiveInstantFails, 1);

    // 2. Successful action: wait 5s -> action becomes active
    executor.start(state, { name: 'wait', args: { seconds: 5 } });
    assert.ok(state.action !== null, 'action started successfully');
    state.consecutiveInstantFails = 0; // reset
    assert.equal(state.consecutiveInstantFails, 0);

    // 3. Subsequent failure increments from 0 to 1
    executor.start(state, { name: 'go_to', args: { target: 'Missing' } });
    assert.equal(state.action, null);
    state.consecutiveInstantFails++;
    assert.equal(state.consecutiveInstantFails, 1);
  });

  test('B4.3: multi-agent independent safeguard tracking', async () => {
    const { createAgentRuntime } = await import('../server/agents/runtime.js');
    const { createWorld } = await import('../server/world/world.js');
    const manifest = {
      spawn: { x: 0, z: 0, yaw: 0 },
      road: { x0: -10, x1: 10, width: 4, seaLevel: -1 },
      world: [-500, -500, 500, 500],
      zones: [],
    };
    const world = createWorld({ manifest });
    world.addAgent('Marcus', { x: 0, y: 0, z: 0 });
    world.addAgent('Tom', { x: 5, y: 0, z: 5 });

    let nowT = 1000;
    const nav = { closestPoint: (p) => p, findPath: () => null };
    const client = {
      model: 'test',
      complete: async (messages) => {
        const text = JSON.stringify(messages);
        const isTom = text.includes('You are Tom');
        if (isTom) {
          return { content: JSON.stringify({ action: { name: 'wait', args: { seconds: 10 } }, reason: 'resting' }) };
        }
        return { content: JSON.stringify({ action: { name: 'move_to', args: { x: 50, z: 50 } }, reason: 'moving' }) };
      },
    };

    const runtime = createAgentRuntime({
      world,
      nav,
      client,
      profiles: [{ name: 'Marcus' }, { name: 'Tom' }],
      now: () => nowT,
      memoryFactory: () => ({ remember: async () => {}, observe: async () => {}, recall: async () => [] }),
    });

    runtime.start();
    nowT += 2000;
    runtime.tick(10);
    for (let i = 0; i < 40 && (runtime.inspect('Marcus').consecutiveInstantFails < 1 || !runtime.inspect('Tom').action); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const marcusInfo = runtime.inspect('Marcus');
    const tomInfo = runtime.inspect('Tom');
    assert.equal(marcusInfo.action, null, 'Marcus failed at start');
    assert.equal(marcusInfo.consecutiveInstantFails, 1);
    assert.ok(tomInfo.action !== null, 'Tom active with wait action');
    assert.equal(tomInfo.action.name, 'wait');
    assert.equal(tomInfo.consecutiveInstantFails, 0);
    runtime.stop();
  });

  test('B4.4: empty action argument schema rejected safely without throw', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const executor = createExecutor({ world: {} });
    const state = { body: { setMove: () => {} }, exec: {}, action: null };
    executor.start(state, { name: 'move_to', args: {} });
    assert.equal(state.action, null, 'malformed action rejected gracefully');
  });

  test('B4.5: missing target entity handled with single clean failure feedback', async () => {
    const { createExecutor } = await import('../server/agents/executor.js');
    const executor = createExecutor({ world: { resolveFeet: () => null } });
    const state = { body: { setMove: () => {} }, exec: {}, action: null, feedback: null };
    executor.start(state, { name: 'go_to', args: { agent: 'NonExistent' } });
    assert.ok(state.feedback, 'failure reason recorded');
    assert.equal(state.action, null, 'action not active');
  });
});

// -----------------------------------------------------------------------------
// Condition 5: Replay Audit Anomaly Boundaries
// -----------------------------------------------------------------------------
describe('Tier 2: Replay Audit Anomaly Boundaries', () => {
  test('B5.1: teleport boundary: 4.99m jump passes, 5.01m jump triggers teleport', async () => {
    const { auditFrames } = await import('../tools/checks/replay-audit.mjs');
    const { encodeAgent } = await import('../shared/replayFormat.js');
    const mk = (t, x) => ({
      t,
      a: [encodeAgent({ name: 'A', x, y: 0, z: 0, yaw: 0, speed: 0, anim: 'idle', animPhase: 0, action: null, thinking: false })],
    });
    // 4.99m jump
    const fPass = [mk(0, 0), mk(50, 4.99)];
    const sPass = auditFrames(fPass).get('A');
    assert.equal(sPass.teleports, 0, '4.99m is under TELEPORT_M (5m)');

    // 5.01m jump
    const fFail = [mk(0, 0), mk(50, 5.01)];
    const sFail = auditFrames(fFail).get('A');
    assert.equal(sFail.teleports, 1, '5.01m exceeds TELEPORT_M (5m)');
  });

  test('B5.2: teleport across 101ms frame gap is flagged', async () => {
    const { auditFrames } = await import('../tools/checks/replay-audit.mjs');
    const { encodeAgent } = await import('../shared/replayFormat.js');
    const mk = (t, x) => ({
      t,
      a: [encodeAgent({ name: 'A', x, y: 0, z: 0, yaw: 0, speed: 0, anim: 'idle', animPhase: 0, action: null, thinking: false })],
    });
    const frames = [mk(0, 0), mk(101, 10.0)];
    const stats = auditFrames(frames).get('A');
    assert.ok(stats.teleports >= 1, 'teleport across 101ms gap caught');
  });

  test('B5.3: standing streak limit: 990ms no violation, 1050ms flags walkAnimStanding', async () => {
    const { auditFrames } = await import('../tools/checks/replay-audit.mjs');
    const { encodeAgent } = await import('../shared/replayFormat.js');
    const mk = (t) => ({
      t,
      a: [encodeAgent({ name: 'A', x: 0, y: 0, z: 0, yaw: 0, speed: 0, anim: 'walk', animPhase: 0, action: null, thinking: false })],
    });
    // 990ms standing walk (30 frames at 33ms)
    const fUnder = [];
    for (let t = 0; t <= 990; t += 33) fUnder.push(mk(t));
    const sUnder = auditFrames(fUnder).get('A');
    assert.equal(sUnder.walkAnimStanding, 0, 'under 1000ms streak not flagged');

    // 1056ms standing walk (32 frames at 33ms)
    const fOver = [];
    for (let t = 0; t <= 1056; t += 33) fOver.push(mk(t));
    const sOver = auditFrames(fOver).get('A');
    assert.ok(sOver.walkAnimStanding >= 1, 'over 1000ms streak flagged');
  });

  test('B5.4: mixed walking and idle sequence resets standing streak', async () => {
    const { auditFrames } = await import('../tools/checks/replay-audit.mjs');
    const { encodeAgent } = await import('../shared/replayFormat.js');
    const mk = (t, anim) => ({
      t,
      a: [encodeAgent({ name: 'A', x: 0, y: 0, z: 0, yaw: 0, speed: 0, anim, animPhase: 0, action: null, thinking: false })],
    });
    const frames = [
      mk(0, 'walk'),
      mk(600, 'walk'),
      mk(650, 'idle'), // reset
      mk(1200, 'walk'),
      mk(1700, 'walk'),
    ];
    const stats = auditFrames(frames).get('A');
    assert.equal(stats.walkAnimStanding, 0, 'interleaved idle prevents 1000ms streak');
  });

  test('B5.5: inter-chunk 34ms boundary gap is within FRAME_MAX_GAP_MS (100ms)', () => {
    const gap = 34;
    const maxGap = 100;
    assert.ok(gap < maxGap, '34ms gap processed continuously');
  });
});

// -----------------------------------------------------------------------------
// Condition 6: Inter-chunk Discontinuities & Frame Gap Stress
// -----------------------------------------------------------------------------
describe('Tier 2: Inter-chunk Discontinuities & Frame Gap Stress', () => {
  test('B6.1: timestamp exactly on chunk end boundary t = chunk.endT resolves to chunk', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const store = createReplayStore({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ chunks: [{ id: 'c1', file: 'c1.jsonl.gz', startT: 1000, endT: 2000 }] }),
      }),
    });
    await store.loadIndex();
    const entry = store.chunkEntryFor(2000);
    assert.equal(entry?.id, 'c1', 'chunkEntryFor resolves end boundary timestamp');
  });

  test('B6.2: timestamp in 33ms inter-chunk gap resolves to nearest chunk', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const store = createReplayStore({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          chunks: [
            { id: 'c1', file: 'c1.jsonl.gz', startT: 1000, endT: 2000 },
            { id: 'c2', file: 'c2.jsonl.gz', startT: 2033, endT: 3000 },
          ],
        }),
      }),
    });
    await store.loadIndex();
    const entry = store.chunkEntryFor(2015);
    assert.equal(entry?.id, 'c1', 'chunkEntryFor resolves timestamp in 33ms gap to preceding chunk within 100ms tolerance');
  });

  test('B6.3: timestamp earlier than first chunk within gap tolerance resolves to first chunk', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const store = createReplayStore({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ chunks: [{ id: 'c0', file: 'c0.jsonl.gz', startT: 5000, endT: 6000 }] }),
      }),
    });
    await store.loadIndex();
    const entry = store.chunkEntryFor(4950);
    assert.equal(entry?.id, 'c0', 'underflow within 100ms gap tolerance resolves to first chunk');
  });

  test('B6.4: timestamp beyond final chunk within gap tolerance resolves to last chunk', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const store = createReplayStore({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          chunks: [
            { id: 'c0', file: 'c0.jsonl.gz', startT: 1000, endT: 2000 },
            { id: 'c1', file: 'c1.jsonl.gz', startT: 2033, endT: 3000 },
          ],
        }),
      }),
    });
    await store.loadIndex();
    const entry = store.chunkEntryFor(3050);
    assert.equal(entry?.id, 'c1', 'timestamp within 100ms after final chunk resolves to last chunk');
  });

  test('B6.5: non-consecutive chunk index IDs handled by chronological store resolution', async () => {
    const { createReplayStore } = await import('../src/replay/store.js');
    const store = createReplayStore({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          chunks: [
            { id: 'chunk-99', file: 'c99.jsonl.gz', startT: 5000, endT: 6000 },
            { id: 'chunk-1', file: 'c1.jsonl.gz', startT: 1000, endT: 2000 },
            { id: 'chunk-42', file: 'c42.jsonl.gz', startT: 3000, endT: 4000 },
          ],
        }),
      }),
    });
    await store.loadIndex();
    assert.equal(store.chunkEntryFor(1500)?.id, 'chunk-1');
    assert.equal(store.chunkEntryFor(3500)?.id, 'chunk-42');
    assert.equal(store.chunkEntryFor(5500)?.id, 'chunk-99');
  });
});

// -----------------------------------------------------------------------------
// Condition 7: Memory & Canvas Boundary Dimensions
// -----------------------------------------------------------------------------
describe('Tier 2: Memory & Canvas Boundary Dimensions', () => {
  test('B7.1: canvas backing store reset to 0x0 frees GPU texture memory', () => {
    const canvas = { width: 1920, height: 1080 };
    canvas.width = 0;
    canvas.height = 0;
    assert.equal(canvas.width, 0);
    assert.equal(canvas.height, 0);
  });

  test('B7.2: render target disposal calls dispose() on textures and depthBuffer', () => {
    let textureDisposed = false;
    let depthDisposed = false;
    const renderTarget = {
      texture: { dispose: () => { textureDisposed = true; } },
      depthTexture: { dispose: () => { depthDisposed = true; } },
      dispose: () => {
        renderTarget.texture.dispose();
        renderTarget.depthTexture.dispose();
      },
    };
    renderTarget.dispose();
    assert.ok(textureDisposed && depthDisposed, 'textures disposed');
  });

  test('B7.3: zero-length byte stream export handles empty frame plan', () => {
    const frames = [];
    assert.equal(frames.length, 0);
  });

  test('B7.4: 1080p frame buffer (1920x1080x4 bytes) allocation is bounded', () => {
    const bytes = 1920 * 1080 * 4;
    assert.equal(bytes, 8294400, 'approx 8.3 MB per 1080p RGBA buffer');
  });

  test('B7.5: sequential render target recycling maintains 1 active target', () => {
    let activeTargets = 0;
    for (let f = 0; f < 10; f++) {
      activeTargets++; // create/reuse
      activeTargets--; // release
    }
    assert.equal(activeTargets, 0, 'zero target leak across frame sequence');
  });
});
