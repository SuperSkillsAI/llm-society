// Pure tests for the export plan: frame timing, shot boundaries, motion-blur sub-samples and cost warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { newClip, newShot } from '../src/replay/clips.js';
import { planExport, subSamples, exportCost, blendWeights } from '../src/replay/export/plan.js';

function oneShotClip({ seconds = 20, fps = 24, width = 1920, height = 1080, samples = 8, shutter = 0.5 } = {}) {
  const clip = newClip({ id: 'c', name: 't', fps, width, height, now: () => 1 });
  clip.shots.push(newShot({ startT: 1_000_000, endT: 1_000_000 + seconds * 1000, rig: { type: 'free', position: [0, 0, 0], target: [0, 0, 1], fov: 50 } }));
  clip.motionBlur = { samples, shutter };
  return clip;
}

test('a 20 s clip at 24 fps has exactly 480 frames at i/24, evenly spaced, and 600 / 1200 at 30 / 60 fps', () => {
  const clip24 = oneShotClip({ fps: 24 });
  const plan = planExport(clip24);
  assert.equal(plan.frameCount, 480);
  assert.equal(plan.frames.length, 480);
  plan.frames.forEach((f, i) => {
    assert.equal(f.tsSeconds, i / 24);
    assert.equal(f.durationSeconds, 1 / 24);
  });
  for (let i = 0; i + 1 < plan.frames.length; i++) {
    assert.ok(Math.abs(plan.frames[i + 1].tsSeconds - plan.frames[i].tsSeconds - 1 / 24) < 1e-12);
  }
  assert.equal(planExport(oneShotClip({ fps: 30 })).frameCount, 600);
  assert.equal(planExport(oneShotClip({ fps: 60 })).frameCount, 1200);
});

test('planExport keeps shotIndex and clipT0 right across a shot boundary (second shot at speed 2)', () => {
  const clip = newClip({ id: 'c', name: 't', fps: 24, now: () => 1 });
  clip.shots.push(newShot({ startT: 0, endT: 4000, rig: { type: 'free', position: [0, 0, 0], target: [0, 0, 1], fov: 50 } }));
  clip.shots.push(newShot({ startT: 10000, endT: 14000, speed: 2, rig: { type: 'free', position: [0, 0, 0], target: [0, 0, 1], fov: 50 } }));
  const plan = planExport(clip);
  assert.equal(plan.frameCount, 144); // 4 s + 2 s of output at 24 fps
  const last = plan.frames[95]; // u = 3958 ms, still in shot 0
  assert.equal(last.shotIndex, 0);
  assert.equal(last.clipT0, 0);
  const first2 = plan.frames[96]; // u = 4000 ms, the boundary
  assert.equal(first2.shotIndex, 1);
  assert.equal(first2.clipT0, 10000);
  assert.equal(first2.t, 10000);
  assert.ok(Math.abs(plan.frames[97].t - (10000 + (1000 / 24) * 2)) < 1e-9);
});

test('subSamples are centred on the frame time and span the shutter window', () => {
  const clip = oneShotClip({ fps: 24, samples: 5, shutter: 0.5 });
  clip.shots[0].speed = 2;
  const plan = planExport(clip);
  const frame = plan.frames[5];
  const times = subSamples(clip, frame);
  assert.equal(times.length, 5);
  for (let k = 1; k < times.length; k++) assert.ok(times[k] > times[k - 1]);
  const span = 0.5 * (1000 / 24) * 2;
  assert.ok(Math.abs(times[4] - times[0] - span) < 1e-9);
  assert.ok(Math.abs(times[2] - frame.t) < 1e-9);
  const one = oneShotClip({ fps: 24, samples: 1 });
  assert.deepEqual(subSamples(one, planExport(one).frames[3]), [planExport(one).frames[3].t]);
});

test('blendWeights sums to 1 and blendWeights(1) is [1]', () => {
  const w = blendWeights(8);
  assert.equal(w.length, 8);
  assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.deepEqual(blendWeights(1), [1]);
});

test('exportCost warns for 4K, for 60 fps with many samples, and for very long exports; not for plain 1080p', () => {
  const k4 = exportCost(oneShotClip({ width: 3840, height: 2160 }));
  assert.ok(k4.warnings.some((w) => w.includes('4K')));

  const fast = exportCost(oneShotClip({ fps: 60, samples: 8 }));
  assert.ok(fast.warnings.some((w) => w.includes('60 fps')));

  const long = exportCost(oneShotClip({ seconds: 400, fps: 24, samples: 8 }));
  assert.ok(long.renders > 20000);
  assert.ok(long.warnings.includes('this export will take a long time'));

  const plain = exportCost(oneShotClip({ seconds: 20, fps: 24, samples: 8 }));
  assert.deepEqual(plain.warnings, []);
  assert.equal(plain.renders, 480 * 8);
});

test('planning the same clip twice gives deep-equal results', () => {
  const clip = oneShotClip({ fps: 30, samples: 4 });
  assert.deepEqual(planExport(clip), planExport(clip));
  assert.deepEqual(exportCost(clip), exportCost(clip));
});
