// Tests for src/replay/clock.js. Pure time model: no timers, no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SPEEDS, createClock } from '../src/replay/clock.js';

test('tick advances by real time times speed, and only while playing', () => {
  const normal = createClock({ t: 0, speed: 1, playing: true });
  assert.equal(normal.tick(1000), 1000);

  const fast = createClock({ t: 0, speed: 10, playing: true });
  assert.equal(fast.tick(1000), 10_000);

  const paused = createClock({ t: 500, speed: 10, playing: false });
  assert.equal(paused.tick(1000), 500);
  assert.equal(paused.t, 500);
});

test('setSpeed clamps to the allowed range and snaps to the nearest listed speed', () => {
  const c = createClock({ t: 0 });
  assert.equal(c.setSpeed(0.1), 0.25);
  assert.equal(c.speed, 0.25);
  assert.equal(c.setSpeed(100), 60);
  assert.equal(c.setSpeed(3), 2);
  assert.deepEqual(SPEEDS, [0.25, 0.5, 1, 2, 5, 10, 30, 60]);
});

test('seek clamps to the range, and tick stops at maxT and pauses', () => {
  const c = createClock({ t: 0, speed: 1, playing: true, minT: 100, maxT: 2000 });
  assert.equal(c.seek(50), 100);
  assert.equal(c.seek(9000), 2000);
  assert.equal(c.seek(1500), 1500);

  assert.equal(c.tick(1000), 2000);
  assert.equal(c.playing, false);
  assert.equal(c.tick(1000), 2000);
});

test('stepFrame moves one frame in either direction and leaves the clock paused', () => {
  const c = createClock({ t: 5000, playing: true });
  const forward = c.stepFrame(24, 1);
  assert.equal(forward, 5000 + 1000 / 24);
  assert.equal(c.playing, false);

  const back = c.stepFrame(24, -1);
  assert.equal(back, 5000);
  assert.equal(c.playing, false);
});

test('goLive follows the live time, and seek or pause leave live mode', () => {
  const c = createClock({ t: 0, speed: 5, playing: false });
  c.goLive(10_000);
  assert.equal(c.live, true);
  assert.equal(c.speed, 1);
  assert.equal(c.playing, true);
  assert.equal(c.t, 10_000);

  c.setLiveT(12_345);
  assert.equal(c.t, 12_345);
  c.tick(16);
  assert.equal(c.t, 12_345);

  c.seek(100);
  assert.equal(c.live, false);

  c.goLive(20_000);
  c.pause();
  assert.equal(c.live, false);
});

test('tick is deterministic: the same sequence ends at exactly the same time', () => {
  const a = createClock({ t: 0, speed: 0.25, playing: true });
  const b = createClock({ t: 0, speed: 0.25, playing: true });
  for (let i = 0; i < 1000; i++) {
    a.tick(16.7);
    b.tick(16.7);
  }
  assert.equal(a.t, b.t);
  assert.ok(Math.abs(a.t - 1000 * 16.7 * 0.25) < 1e-6);
});
