// Tests for src/replay/clips.js. Pure clip model: frame timing, motion blur sampling, validation and
// local storage with a fake storage object. No timers, no DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createLocalClipStore,
  frameCount,
  frameTimes,
  newClip,
  newShot,
  parseClip,
  serializeClip,
  subFrameTimes,
  transcriptFilter,
  validateClip,
} from '../src/replay/clips.js';

const FREE = { type: 'free', position: [0, 2, 0], target: [0, 1.5, -5], fov: 50 };

function clipWith(shots, { fps = 24, id = 'c1', name = 'test' } = {}) {
  const clip = newClip({ id, name, fps, now: () => 1 });
  for (const s of shots) clip.shots.push(s);
  return clip;
}

function fakeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
  };
}

test('a 20 s clip at 24 fps has 480 frames, evenly spaced at 1000/24 ms', () => {
  const clip = clipWith([newShot({ startT: 1000, endT: 21_000, rig: FREE })]);
  assert.equal(frameCount(clip), 480);
  const times = frameTimes(clip);
  assert.equal(times.length, 480);
  for (let i = 1; i < times.length; i++) {
    assert.ok(Math.abs(times[i].t - times[i - 1].t - 1000 / 24) < 1e-9, `gap at frame ${i}`);
  }
});

test('30 fps and 60 fps give 600 and 1200 frames for the same 20 s clip', () => {
  const shots = [newShot({ startT: 1000, endT: 21_000, rig: FREE })];
  assert.equal(frameCount(clipWith(shots, { fps: 30 })), 600);
  assert.equal(frameCount(clipWith(shots, { fps: 60 })), 1200);
});

test('two shots at speed 1 and speed 2 make 15 s, and the shot switches at frame 240', () => {
  const clip = clipWith([
    newShot({ startT: 0, endT: 10_000, rig: FREE, speed: 1 }),
    newShot({ startT: 20_000, endT: 30_000, rig: FREE, speed: 2 }),
  ]);
  const times = frameTimes(clip);
  assert.equal(times.length, 360);
  assert.equal(times[239].shotIndex, 0);
  assert.equal(times[240].shotIndex, 1);
  assert.equal(times[240].clipT0, 20_000);
  const step = times[241].t - times[240].t;
  assert.ok(Math.abs(step - 2000 / 24) < 1e-9, `step ${step}`);
});

test('slow motion at speed 0.25 over a 4 s span gives 16 s of output, 384 frames', () => {
  const clip = clipWith([newShot({ startT: 0, endT: 4_000, rig: FREE, speed: 0.25 })]);
  assert.equal(frameCount(clip), 384);
});

test('subFrameTimes gives strictly increasing samples centred on t over the shutter, and one sample is t', () => {
  const t = 1000;
  const times = subFrameTimes(t, 1, 24, { samples: 8, shutter: 0.5 });
  assert.equal(times.length, 8);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] > times[i - 1]);
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  assert.ok(Math.abs(mean - t) < 1e-9);
  const span = times[times.length - 1] - times[0];
  assert.ok(Math.abs(span - 0.5 * (1000 / 24)) < 1e-9, `span ${span}`);
  assert.deepEqual(subFrameTimes(t, 1, 24, { samples: 1, shutter: 0.5 }), [t]);
});

test('validateClip rejects each bad field with a message and accepts a good clip', () => {
  const good = clipWith([newShot({ startT: 0, endT: 10_000, rig: FREE })]);
  assert.deepEqual(validateClip(good), { ok: true, errors: [] });

  const cases = {
    'fps 25': { ...good, fps: 25 },
    'odd width': { ...good, width: 1921 },
    'no shots': { ...good, shots: [] },
    'endT <= startT': clipWith([newShot({ startT: 5000, endT: 5000, rig: FREE })]),
    'unknown rig type': clipWith([newShot({ startT: 0, endT: 1000, rig: { type: 'warp' } })]),
    'samples 0': { ...good, motionBlur: { samples: 0, shutter: 0.5 } },
  };
  for (const [label, bad] of Object.entries(cases)) {
    const result = validateClip(bad);
    assert.equal(result.ok, false, label);
    assert.ok(result.errors.length > 0 && result.errors.every((e) => typeof e === 'string'), label);
  }
});

test('transcriptFilter collects the rig agents sorted, with the min and max shot times', () => {
  const clip = clipWith([
    newShot({ startT: 5000, endT: 9000, rig: { type: 'follow', agent: 'Tom' } }),
    newShot({ startT: 1000, endT: 4000, rig: { type: 'orbit', agent: 'Hannah' } }),
    newShot({ startT: 9000, endT: 12000, rig: { type: 'tripod', position: [0, 2, 0], lookAt: 'Marcus' } }),
    newShot({ startT: 12000, endT: 13000, rig: { type: 'pov', agent: 'Adam' } }),
  ]);
  const f = transcriptFilter(clip);
  assert.equal(f.from, 1000);
  assert.equal(f.to, 13000);
  assert.deepEqual(f.agents, ['Adam', 'Hannah', 'Marcus', 'Tom']);
});

test('serializeClip and parseClip round-trip, and parseClip rejects a clip without shots', () => {
  const clip = clipWith([newShot({ startT: 0, endT: 2000, rig: FREE })]);
  assert.deepEqual(parseClip(serializeClip(clip)), clip);
  assert.throws(() => parseClip('{}'), { message: 'bad clip' });
});

test('createLocalClipStore saves, lists, gets and removes, and survives storage that throws', () => {
  const store = createLocalClipStore(fakeStorage());
  const a = clipWith([newShot({ startT: 0, endT: 2000, rig: FREE })], { id: 'a', name: 'A' });
  const b = clipWith([newShot({ startT: 0, endT: 3000, rig: FREE })], { id: 'b', name: 'B' });
  store.save(a);
  store.save(b);
  assert.equal(store.list().length, 2);
  assert.deepEqual(store.get('a'), a);
  assert.equal(store.remove('a'), true);
  assert.equal(store.get('a'), null);
  assert.equal(store.list().length, 1);

  const broken = createLocalClipStore({
    getItem: () => null,
    setItem: () => {
      throw new Error('quota');
    },
  });
  assert.doesNotThrow(() => broken.save(a));
  assert.deepEqual(broken.get('a'), a);
  assert.equal(broken.list().length, 1);
});

test('frameTimes is the same every time it is called for the same clip', () => {
  const clip = clipWith([
    newShot({ startT: 0, endT: 7000, rig: FREE, speed: 0.5 }),
    newShot({ startT: 7000, endT: 9000, rig: FREE, speed: 2 }),
  ]);
  assert.deepEqual(frameTimes(clip), frameTimes(clip));
});
