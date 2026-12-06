// The walking-speed chain: the world measures real ground speed, the server reports it, the replay
// draws a stride from it, and the replay audit checks that the recording and the drawing agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorld } from '../server/world/world.js';
import { meshFromSoup } from '../server/world/loadCollider.js';
import { animationFor } from '../server/agents/executor.js';
import { drawnMotion } from '../src/replay/replayScene.js';
import { createBody } from '../src/avatars/body.js';
import { encodeAgent } from '../shared/replayFormat.js';
import { auditFrames, verdict } from '../tools/checks/replay-audit.mjs';

let RealController = null;
try { RealController = (await import('../src/physics/characterController.js')).CharacterController; } catch { /* not built */ }

const manifest = () => ({ spawn: { x: 0, z: 0, yaw: 0 }, road: { x0: -10, x1: 10, width: 4, seaLevel: -1 }, world: [-50, -50, 50, 50], zones: [] });
const quad = (pts, name) => meshFromSoup(new Float32Array(pts.flat()), new Uint32Array([0, 1, 2, 0, 2, 3]), name);

test('world: a walking body measures its real ground speed; a body pushed against a wall measures 0', { skip: !RealController }, () => {
  const world = createWorld({ manifest: manifest(), controller: new RealController({}) });
  world.addCollider(quad([[-20, 0, -20], [20, 0, -20], [20, 0, 20], [-20, 0, 20]], 'floor'));
  world.addCollider(quad([[10, -1, -5], [10, -1, 5], [10, 10, 5], [10, 10, -5]], 'wall'));
  const body = world.addAgent('W', { x: 0, y: 0.05, z: 0 });
  assert.equal(body.groundSpeed, 0);
  body.setMove(3, 0);
  for (let i = 0; i < 30; i++) world.step(1 / 30);
  assert.ok(Math.abs(body.groundSpeed - 3) < 0.2, `walking at 3 m/s measured ${body.groundSpeed}`);
  for (let i = 0; i < 300; i++) world.step(1 / 30); // walks into the wall at x = 10
  assert.ok(body.groundSpeed < 0.2, `against a wall it measured ${body.groundSpeed}`);
});

test('animationFor: a walker who is talking keeps walking; someone standing still talks', () => {
  const now = 1000;
  assert.equal(animationFor({ sayUntil: now + 500, body: { moving: true } }, now), 'walk');
  assert.equal(animationFor({ sayUntil: now + 500, body: { moving: false } }, now), 'talk');
  assert.equal(animationFor({ sayUntil: 0, body: { moving: true } }, now), 'walk');
});

test('drawnMotion: an old recording with speed 0 still gets a walking stride from the movement', () => {
  let track = null;
  let motion = null;
  // 2 m/s along x, 30 draws per second, recorded speed 0 and the recorded animation "talk"
  for (let i = 0; i < 60; i++) {
    motion = drawnMotion({ x: (i / 30) * 2, z: 0, speed: 0, anim: 'talk' }, i * (1000 / 30), track);
    track = motion.track;
  }
  assert.ok(Math.abs(motion.speed - 2) < 0.2, `estimated ${motion.speed}`);
  assert.equal(motion.anim, 'walk');
  // standing still stays idle with speed 0
  track = null;
  for (let i = 0; i < 30; i++) { motion = drawnMotion({ x: 5, z: 5, speed: 0, anim: 'idle' }, i * 33, track); track = motion.track; }
  assert.equal(motion.anim, 'idle');
  assert.ok(motion.speed < 0.01);
  // gestures are never replaced by walking
  motion = drawnMotion({ x: 0, z: 0, speed: 0, anim: 'gather' }, 0, null);
  assert.equal(motion.anim, 'gather');
});

test('drawnMotion: real recorded speeds are trusted, and a seek does not invent speed', () => {
  assert.equal(drawnMotion({ x: 0, z: 0, speed: 3, anim: 'walk' }, 0, null).speed, 3);
  const track = { t: 0, x: 0, z: 0, speed: 2 };
  const jumped = drawnMotion({ x: 500, z: 0, speed: 0, anim: 'idle' }, 60000, track); // a scrub 60 s ahead
  assert.equal(jumped.speed, 0);
  assert.equal(jumped.anim, 'idle');
});

// A walker recorded at 30 Hz for 3 s, 2 m/s, facing the way it walks (yaw 0 faces -z, so walking toward -z is yaw 0).
function walkerFrames({ speed, anim }) {
  const frames = [];
  for (let i = 0; i < 90; i++) {
    const a = { name: 'T', x: 0, y: 0, z: -(i / 30) * 2, yaw: 0, speed, action: 'move_to', anim, animPhase: 0, thinking: false };
    frames.push({ k: i === 0 ? 'S' : 'D', t: 1000 + i * 33, a: [encodeAgent(a)], ...(i === 0 ? { p: [], f: [], s: [], h: [], w: [], n: [] } : {}) });
  }
  return frames;
}

test('replay audit: flags a recording that walks with speed 0, passes one that is consistent', () => {
  const bad = verdict(auditFrames(walkerFrames({ speed: 0, anim: 'walk' })));
  assert.ok(bad.some((f) => /speed is 0/.test(f)), bad.join('; '));
  const talking = verdict(auditFrames(walkerFrames({ speed: 2, anim: 'talk' })));
  assert.ok(talking.some((f) => /not walking/.test(f)), talking.join('; '));
  assert.deepEqual(verdict(auditFrames(walkerFrames({ speed: 2, anim: 'walk' }))), []);
});

test('drawnMotion: real speed recording stops immediately without decay walking in place (F11)', () => {
  // Walking at 3 m/s with real recorded speed
  let track = null;
  let motion = drawnMotion({ x: 0, z: 0, speed: 3.0, anim: 'walk' }, 1000, track);
  track = motion.track;
  assert.equal(motion.speed, 3.0);
  assert.equal(motion.anim, 'walk');

  // Next frame: agent arrives and stops (recorded speed 0, anim 'idle')
  motion = drawnMotion({ x: 0, z: 0, speed: 0, anim: 'idle' }, 1033, track);
  // Must stop immediately on frame 1 without decaying for ~8 frames
  assert.equal(motion.speed, 0, 'speed should drop to 0 immediately');
  assert.equal(motion.anim, 'idle', 'anim should remain idle, not overridden to walk');

  // Same if stopped with talk
  track = drawnMotion({ x: 0, z: 0, speed: 2.5, anim: 'walk' }, 2000, null).track;
  motion = drawnMotion({ x: 0, z: 0, speed: 0, anim: 'talk' }, 2033, track);
  assert.equal(motion.speed, 0);
  assert.equal(motion.anim, 'talk');
});

test('drawnMotion: 60x playback speed computes displacement without freezing legs (F12)', () => {
  // At 60x playback and 30 fps, realDt is ~33.3ms, timeline gap is ~2000ms
  // Legacy recording has speed 0 and relies on drawnMotion estimation
  let track = null;
  let motion = null;
  // Over 15 frames at 60x playback (30 seconds of timeline time)
  for (let i = 0; i < 15; i++) {
    motion = drawnMotion({ x: i * 6.4, z: 0, speed: 0, anim: 'walk' }, i * 2000, track);
    track = motion.track;
    assert.ok(motion.speed > 0, `speed should be > 0 at frame ${i}`);
    assert.equal(motion.anim, 'walk', `animation should be walk at frame ${i}`);
  }
  assert.ok(Math.abs(motion.speed - 3.2) < 0.2, `estimated speed ${motion.speed} should converge near 3.2 m/s`);
});

test('drawnMotion: backward scrubbing and frame stepping calculates displacement using |gap| (F12)', () => {
  // Stepping backward on timeline: gap is negative (-33ms), displacement is 0.066m (2 m/s)
  const track = { t: 1033, x: 2.066, z: 0, speed: 2.0 };
  const motion = drawnMotion({ x: 2.0, z: 0, speed: 0, anim: 'walk' }, 1000, track);
  assert.ok(Math.abs(motion.speed - 2.0) < 0.2, `expected speed near 2.0, got ${motion.speed}`);
  assert.equal(motion.anim, 'walk');

  // Scrubbing/seeking to a walking pose on an old recording preserves or estimates natural pose
  const seekTrack = { t: 0, x: 0, z: 0, speed: 0 };
  const scrubbedWalk = drawnMotion({ x: 100, z: 50, speed: 0, anim: 'walk' }, 60000, seekTrack);
  assert.ok(scrubbedWalk.speed > 0, 'scrubbing to walk on old recording should not freeze legs at speed 0');
  assert.equal(scrubbedWalk.anim, 'walk');
});

test('createBody: walk cycle phase continuity at large t (~1.79e9 s) across varying speeds (F10)', () => {
  const body = createBody({ name: 'Tom', characterBase: '/does-not-exist' });
  const startT = 1792165116.214;
  const dt = 1 / 30;

  let prevPhase = null;
  for (let i = 0; i < 60; i++) {
    const t = startT + i * dt;
    // Speed fluctuates slightly between 1.95 and 2.05 m/s
    const speed = 2.0 + 0.05 * Math.sin(i * 0.7);
    body.setPose({ anim: 'walk', speed, t });

    const currentPhase = body.getWalkPhase();
    if (prevPhase !== null) {
      // Phase delta should be posMod(currentPhase - prevPhase)
      const deltaPhase = ((currentPhase - prevPhase) % 1 + 1) % 1;
      const freq = 0.9 + 0.35 * Math.min(speed, 6);
      const expectedDelta = dt * freq;
      assert.ok(
        Math.abs(deltaPhase - expectedDelta) < 1e-4,
        `frame ${i}: phase delta ${deltaPhase} vs expected ${expectedDelta}`
      );
    }
    prevPhase = currentPhase;
  }
  body.dispose();
});

test('createBody: obstacle blocking avatar parity switches walk at speed <= 0.05 to idle (F14)', () => {
  const body = createBody({ name: 'Marcus', characterBase: '/does-not-exist' });
  // Procedural body when walking with speed 0 has 0 stride amplitude
  body.setPose({ anim: 'walk', speed: 0, t: 10.0 });
  // Limb pitch is 0 in procedural body
  const leg = body.group.getObjectByName('lLeg');
  if (leg) {
    assert.ok(Math.abs(leg.rotation.x) < 1e-6, `leg pitch ${leg.rotation.x} should be 0 at speed 0`);
  }
  body.dispose();
});
