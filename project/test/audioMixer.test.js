// Pure tests for speech scheduling and mixing. No audio device, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planMix, renderMix, speechEndSamples, resampleLinear } from '../src/replay/audio/mixer.js';

// seeded LCG -> numbers in [0, 1)
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function sine(freq, seconds, rate, amp = 0.6) {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

test('planMix keeps events in [start, end), sorts them, and computes startSample', () => {
  const speech = [
    { agent: 'B', text: 'late', to: null, t: 5000 },
    { agent: 'A', text: 'at start', to: null, t: 1000 },
    { agent: 'C', text: 'at end', to: null, t: 3000 }, // clipEndMs is excluded
    { agent: 'D', text: 'before', to: null, t: 999 },
    { agent: 'E', text: 'middle', to: null, t: 2000 },
  ];
  const p = planMix({ speech, clipStartMs: 1000, clipEndMs: 3000, sampleRate: 48000, fps: 24 });
  assert.deepEqual(p.map((x) => x.text), ['at start', 'middle']);
  assert.equal(p[0].startSample, Math.round(0 * 48000));
  assert.equal(p[1].startSample, Math.round(((2000 - 1000) / 1000) * 48000));
  assert.equal(p[1].startFrame, Math.round(1 * 24));
});

test('voices start at their recorded times within one frame (20 random events, fps 24 and 30)', () => {
  const rand = rng(2024);
  const speech = [];
  for (let i = 0; i < 20; i++) {
    speech.push({ agent: 'A' + i, text: 'line ' + i, to: null, t: 10000 + Math.floor(rand() * 60000) });
  }
  for (const fps of [24, 30]) {
    const placements = planMix({ speech, clipStartMs: 10000, clipEndMs: 70000, sampleRate: 48000, fps });
    assert.equal(placements.length, 20);
    for (const p of placements) {
      const ev = speech.find((s) => s.text === p.text);
      const err = Math.abs(p.startSample / 48000 - (ev.t - 10000) / 1000) * fps;
      assert.ok(err < 1, `frame error ${err} at fps ${fps}`);
    }
  }
});

test('renderMix places a 1 kHz sine at startSample and leaves the samples before it at zero', () => {
  const sampleRate = 48000;
  const lines = new Map([['hi', { samples: sine(1000, 0.05, sampleRate), sampleRate }]]);
  const placements = [{ agent: 'A', text: 'hi', to: null, startSample: 480 }];
  const out = renderMix({ placements, lines, lengthSamples: 4800, sampleRate });
  const first = out.findIndex((v) => v !== 0);
  assert.ok(Math.abs(first - 480) <= 1, `first non-zero at ${first}`);
  for (let i = 0; i < 480; i++) assert.equal(out[i], 0);
});

test('overlapping lines add up, and the output stays inside -1..1', () => {
  const sampleRate = 48000;
  const tone = { samples: sine(440, 0.1, sampleRate, 0.6), sampleRate };
  const single = renderMix({
    placements: [{ agent: 'A', text: 'x', to: null, startSample: 0 }],
    lines: new Map([['x', tone]]),
    lengthSamples: 4800,
    sampleRate,
  });
  const double = renderMix({
    placements: [
      { agent: 'A', text: 'x', to: null, startSample: 0 },
      { agent: 'B', text: 'x', to: null, startSample: 0 },
    ],
    lines: new Map([['x', tone]]),
    lengthSamples: 4800,
    sampleRate,
  });
  const peak = (a) => Math.max(...a.map(Math.abs));
  assert.ok(peak(double) > peak(single), 'two identical lines should be louder than one');
  for (const v of double) assert.ok(v >= -1 && v <= 1);
});

test('a line that runs past lengthSamples is cut without error', () => {
  const sampleRate = 48000;
  const lines = new Map([['long', { samples: sine(300, 1, sampleRate), sampleRate }]]);
  const out = renderMix({
    placements: [{ agent: 'A', text: 'long', to: null, startSample: 900 }],
    lines,
    lengthSamples: 1000,
    sampleRate,
  });
  assert.equal(out.length, 1000);
  assert.ok(out.slice(900).some((v) => v !== 0));
});

test('resampleLinear: 100-sample ramp 24k -> 48k gives 200 samples, keeps the ends; equal rates copy the input', () => {
  const ramp = Float32Array.from({ length: 100 }, (_, i) => i / 99);
  const up = resampleLinear(ramp, 24000, 48000);
  assert.equal(up.length, 200);
  assert.ok(Math.abs(up[0] - ramp[0]) < 1e-6);
  assert.ok(Math.abs(up[up.length - 1] - ramp[99]) < 1e-6);

  const same = resampleLinear(ramp, 48000, 48000);
  assert.deepEqual(same, ramp);
  assert.notEqual(same, ramp, 'equal rates return a copy, not the same buffer');
});

test('audio stays in sync to the end of a 30 s clip (lines at 0.5 s, 15 s, 29 s)', () => {
  const sampleRate = 48000;
  const lengthSamples = 30 * sampleRate;
  const speech = [
    { agent: 'A', text: 'one', to: null, t: 500 },
    { agent: 'B', text: 'two', to: null, t: 15000 },
    { agent: 'C', text: 'three', to: null, t: 29000 },
  ];
  const lines = new Map([
    ['one', { samples: sine(220, 0.5, 24000), sampleRate: 24000 }],
    ['two', { samples: sine(330, 0.5, 24000), sampleRate: 24000 }],
    ['three', { samples: sine(440, 0.5, 24000), sampleRate: 24000 }],
  ]);
  const placements = planMix({ speech, clipStartMs: 0, clipEndMs: 30000, sampleRate, fps: 24 });
  assert.deepEqual(placements.map((p) => p.startSample), [24000, 720000, 1392000]);
  const ends = speechEndSamples(placements, lines, sampleRate);
  for (const e of ends) assert.ok(e <= lengthSamples + sampleRate, `speech ends at ${e}`);
  const out = renderMix({ placements, lines, lengthSamples, sampleRate });
  assert.equal(out.length, lengthSamples);
});

test('empty speech gives an all-zero buffer of the requested length', () => {
  const out = renderMix({ placements: [], lines: new Map(), lengthSamples: 1234, sampleRate: 48000 });
  assert.equal(out.length, 1234);
  assert.ok(out.every((v) => v === 0));
});
