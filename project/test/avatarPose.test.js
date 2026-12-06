// Pure pose and appearance tests for the avatar body. No THREE, no DOM, no network.
// Run with `node --test test/avatarPose.test.js`.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ANIMS, normalizeAnim, walkCycle, poseFor } from '../src/avatars/pose.js';
import { appearanceFor, hashName } from '../src/avatars/appearance.js';

const SPEEDS = [0, 1.5, 3.2, 6];
const NAMES = ['Marcus', 'Elena', 'Daniel', 'Priya', 'Tom', 'Aisha', 'Carlos', 'Hannah'];

test('normalizeAnim maps unknown names to idle and keeps known ones', () => {
  assert.equal(normalizeAnim('flying'), 'idle');
  assert.equal(normalizeAnim(undefined), 'idle');
  assert.equal(normalizeAnim('walk'), 'walk');
  assert.equal(ANIMS.length, 11);
});

test('every animation returns only finite numbers for sampled times and speeds', () => {
  for (const anim of ANIMS) {
    for (const speed of SPEEDS) {
      for (let i = 0; i < 200; i++) {
        const t = i * 0.037 + 0.5;
        const pose = poseFor({ anim, t, speed });
        for (const [key, v] of Object.entries(pose)) {
          if (key === 'prop') continue;
          if (key === 'held') {
            assert.ok(v === 0 || v === 1, `${anim} held ${v}`);
            continue;
          }
          assert.equal(typeof v, 'number', `${anim}.${key} is not a number`);
          assert.ok(Number.isFinite(v), `${anim}.${key} = ${v} at t=${t} speed=${speed}`);
        }
      }
    }
  }
});

test('poseFor is deterministic for the same input', () => {
  for (const anim of ANIMS) {
    const a = poseFor({ anim, t: 12.34, speed: 2.5 });
    const b = poseFor({ anim, t: 12.34, speed: 2.5 });
    assert.deepEqual(a, b);
  }
});

test('walk at speed 0 has no stride, so legs and arms are still', () => {
  const { amp } = walkCycle(0.1, 0);
  assert.equal(amp, 0);
  const p = poseFor({ anim: 'walk', t: 0.1, speed: 0 });
  for (const key of ['lLegPitch', 'rLegPitch', 'lKnee', 'rKnee', 'lArmPitch', 'rArmPitch']) {
    assert.ok(Math.abs(p[key]) < 1e-9, `${key} = ${p[key]}`);
  }
});

test('walk leg swing repeats at the walk-cycle frequency', () => {
  const speed = 3.2;
  const freq = 0.9 + 0.35 * Math.min(speed, 6);
  for (const t of [0.05, 0.3, 0.71]) {
    const a = poseFor({ anim: 'walk', t, speed });
    const b = poseFor({ anim: 'walk', t: t + 1 / freq, speed });
    assert.ok(Math.abs(a.lLegPitch - b.lLegPitch) < 1e-9);
    assert.ok(Math.abs(a.rLegPitch - b.rLegPitch) < 1e-9);
    assert.ok(Math.abs(a.lKnee - b.lKnee) < 1e-9);
    assert.ok(Math.abs(a.rKnee - b.rKnee) < 1e-9);
  }
});

test('a finite phase overrides the time for gestures', () => {
  const a = poseFor({ anim: 'gather', t: 5, phase: 0.5 });
  const b = poseFor({ anim: 'gather', t: 99, phase: 0.5 });
  assert.equal(a.torsoPitch, b.torsoPitch);
  assert.equal(a.rArmPitch, b.rArmPitch);
});

test('record shows a camera held in both hands, idle shows no prop', () => {
  const rec = poseFor({ anim: 'record', t: 0 });
  assert.equal(rec.prop, 'camera');
  assert.equal(rec.held, 1);
  assert.equal(poseFor({ anim: 'idle', t: 0 }).prop, null);
});

test('rest lowers the hips well below standing height', () => {
  const p = poseFor({ anim: 'rest', t: 0 });
  assert.ok(p.hipsY < -0.5, `hipsY = ${p.hipsY}`);
});

test('appearances are deterministic, varied across names, and within their ranges', () => {
  for (const name of NAMES) {
    assert.deepEqual(appearanceFor(name), appearanceFor(name));
    const a = appearanceFor(name);
    assert.ok(a.heightScale >= 0.95 && a.heightScale <= 1.05, `${name} heightScale ${a.heightScale}`);
    assert.ok(a.build >= 0.92 && a.build <= 1.08, `${name} build ${a.build}`);
  }
  const distinct = new Set(NAMES.map((n) => JSON.stringify(appearanceFor(n))));
  assert.ok(distinct.size >= 6, `only ${distinct.size} distinct appearances`);
  // Same string hash as colorFor() in src/agents/avatars.js: one character gives its char code.
  assert.equal(hashName('a'), 97);
});

test('walkCycle accepts explicit phase when provided', () => {
  const sp = 2.5;
  const explicit = walkCycle(100, sp, 0.42);
  assert.ok(Math.abs(explicit.phase - 0.42) < 1e-9, `expected phase ~0.42, got ${explicit.phase}`);
  assert.ok(explicit.amp > 0);

  const fallback = walkCycle(100, sp);
  const freq = 0.9 + 0.35 * sp;
  assert.ok(Math.abs(fallback.phase - (((100 * freq) % 1 + 1) % 1)) < 1e-9);
});

test('poseFor passes explicit phase to walkCycle for walk and run', () => {
  const p1 = poseFor({ anim: 'walk', t: 0, speed: 3.0, phase: 0.25 });
  const p2 = poseFor({ anim: 'walk', t: 999, speed: 3.0, phase: 0.25 });
  assert.equal(p1.lLegPitch, p2.lLegPitch);
  assert.equal(p1.rLegPitch, p2.rLegPitch);
  assert.equal(p1.lArmPitch, p2.lArmPitch);

  const r1 = poseFor({ anim: 'run', t: 0, speed: 5.0, phase: 0.75 });
  const r2 = poseFor({ anim: 'run', t: 888, speed: 5.0, phase: 0.75 });
  assert.equal(r1.lLegPitch, r2.lLegPitch);
  assert.equal(r1.rLegPitch, r2.rLegPitch);
});

test('cyclic animations (build, destroy) do not freeze when phase: 0 is passed (F13)', () => {
  // In Replay, animPhase is 0 for non-timed actions. Passing phase: 0 must NOT lock hammer swings.
  const build0 = poseFor({ anim: 'build', t: 0, phase: 0 });
  const build1 = poseFor({ anim: 'build', t: 0.3, phase: 0 });
  const build2 = poseFor({ anim: 'build', t: 0.6, phase: 0 });
  assert.notEqual(build0.rArmPitch, build1.rArmPitch, 'build arm should move between t=0 and t=0.3');
  assert.notEqual(build1.rArmPitch, build2.rArmPitch, 'build arm should move between t=0.3 and t=0.6');

  const destroy0 = poseFor({ anim: 'destroy', t: 0, phase: 0 });
  const destroy1 = poseFor({ anim: 'destroy', t: 0.3, phase: 0 });
  const destroy2 = poseFor({ anim: 'destroy', t: 0.6, phase: 0 });
  assert.notEqual(destroy0.rArmPitch, destroy1.rArmPitch, 'destroy arm should move between t=0 and t=0.3');
  assert.notEqual(destroy1.rArmPitch, destroy2.rArmPitch, 'destroy arm should move between t=0.3 and t=0.6');

  // Timed actions (gather, eat) still respect phase: 0 or fractional phase
  const gather0 = poseFor({ anim: 'gather', t: 5, phase: 0 });
  const gatherHalf = poseFor({ anim: 'gather', t: 5, phase: 0.5 });
  assert.equal(gather0.torsoPitch, 0);
  assert.ok(gatherHalf.torsoPitch > 0.5, 'gather at phase 0.5 should bend forward');
});
