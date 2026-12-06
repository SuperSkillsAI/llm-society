// Tests for the clip audio: speech timing, ambient bed, footsteps, limiter and determinism.
// Fake speech provider and the real map layout only; no WebAudio, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { newClip, newShot } from '../src/replay/clips.js';
import { mergeAudioSettings } from '../src/replay/audio/settings.js';
import { createNoneProvider } from '../src/replay/audio/providers.js';
import { createLayout } from '../shared/layout.js';
import { collectSpeechEvents, renderClipAudio } from '../src/replay/export/audioRender.js';

const SR = 48000;
const layoutData = JSON.parse(fs.readFileSync(new URL('./fixtures/map-original/layout.json', import.meta.url), 'utf8'));
const layout = createLayout(layoutData);

function sineLine(seconds, rate, amp) {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * 1000 * i) / rate);
  return out;
}

// Speech provider: every line is a 0.3 s 1 kHz tone at 24 kHz, scaled to 0.5.
function fakeProvider({ amp = 0.5, fail = null } = {}) {
  return {
    id: 'fake',
    voices: ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8'],
    async synthesize(text, voice) {
      if (fail && fail(text, voice)) throw new Error('synth failed for test');
      return { samples: sineLine(0.3, 24000, amp), sampleRate: 24000 };
    },
  };
}

function clipOf(seconds = 20, fps = 24) {
  const clip = newClip({ id: 'c', name: 't', fps, width: 1920, height: 1080, now: () => 1 });
  clip.shots.push(newShot({ startT: 1_000_000, endT: 1_000_000 + seconds * 1000, rig: { type: 'free', position: [0, 0, 0], target: [0, 0, 1], fov: 50 } }));
  return clip;
}

function settingsWith(patch) {
  return mergeAudioSettings({}, { voices: true, ...patch });
}

const ROSTER = ['Marcus', 'Elena', 'Tom'];

test('collectSpeechEvents maps recorded times to clip time with the shot offset and speed, sorted', async () => {
  const clip = {
    fps: 24,
    shots: [
      newShot({ startT: 0, endT: 10000, rig: { type: 'free' } }),
      newShot({ startT: 50000, endT: 60000, speed: 2, rig: { type: 'free' } }),
    ],
  };
  const events = [
    { agent: 'A', text: 'first', to: null, t: 2000 },
    { agent: 'B', text: 'second shot late', to: null, t: 53000 },
    { agent: 'C', text: 'second shot early', to: null, t: 51000 },
  ];
  const getSpeechBetween = async (t0, t1) => events.filter((e) => e.t >= t0 && e.t < t1);
  const out = await collectSpeechEvents(clip, getSpeechBetween);
  assert.deepEqual(out.map((e) => e.text), ['first', 'second shot early', 'second shot late']);
  assert.equal(out[0].tClip, 2000);
  assert.equal(out[1].tClip, 10000 + (51000 - 50000) / 2); // 10500
  assert.equal(out[2].tClip, 10000 + (53000 - 50000) / 2); // 11500: 3 s into the span is 1.5 s of output
});

test('voices start at their recorded times, with no sound before them', async () => {
  const clip = clipOf(20, 24);
  const speech = [
    { agent: 'Marcus', text: 'one', to: null, tClip: 1000 },
    { agent: 'Elena', text: 'two', to: null, tClip: 5000 },
    { agent: 'Tom', text: 'three', to: null, tClip: 9000 },
  ];
  const r = await renderClipAudio({ clip, speech, settings: settingsWith({}), provider: fakeProvider(), roster: ROSTER });
  assert.equal(r.hasAudio, true);
  const tolerance = SR / clip.fps;
  for (const ev of speech) {
    const expected = Math.round((ev.tClip * SR) / 1000);
    let first = -1;
    for (let i = expected - 1; i < expected + tolerance * 2 && i < r.samples.length; i++) {
      if (Math.abs(r.samples[i]) > 1e-6) { first = i; break; }
    }
    assert.ok(first >= expected, `${ev.agent} starts before its recorded time`);
    assert.ok(first - expected <= tolerance, `${ev.agent} starts ${first - expected} samples late`);
    for (let i = Math.max(0, expected - 100); i < expected; i++) {
      assert.equal(r.samples[i], 0, `${ev.agent} has sound before its recorded time`);
    }
  }
});

test('the buffer length is exactly round(seconds * sampleRate)', async () => {
  const clip = clipOf(20, 24);
  const r = await renderClipAudio({
    clip, speech: [{ agent: 'Marcus', text: 'x', to: null, tClip: 100 }], settings: settingsWith({}), provider: fakeProvider(), roster: ROSTER,
  });
  assert.equal(r.samples.length, Math.round(20 * SR));
});

test('provider none with ambient and footsteps off gives no audio at all', async () => {
  const clip = clipOf(5, 24);
  const r = await renderClipAudio({
    clip,
    speech: [{ agent: 'Marcus', text: 'silent', to: null, tClip: 100 }],
    settings: settingsWith({ voices: true, ambient: false, footsteps: false }),
    provider: createNoneProvider(),
    roster: ROSTER,
  });
  assert.equal(r.hasAudio, false);
  assert.equal(r.samples, null);
});

test('a failing synthesis adds a note and the other lines still mix', async () => {
  const clip = clipOf(20, 24);
  const speech = [
    { agent: 'Marcus', text: 'hello one', to: null, tClip: 1000 },
    { agent: 'Elena', text: 'ELENA line', to: null, tClip: 5000 },
    { agent: 'Tom', text: 'tom line', to: null, tClip: 9000 },
  ];
  const provider = fakeProvider({ fail: (text) => text.includes('ELENA') });
  const r = await renderClipAudio({ clip, speech, settings: settingsWith({}), provider, roster: ROSTER });
  assert.ok(r.notes.some((n) => n.startsWith('no voice for Elena')));
  assert.equal(r.hasAudio, true);
  const at = (ms) => Math.abs(r.samples[Math.round((ms * SR) / 1000) + 2000]);
  assert.ok(at(1000) > 0.01, 'Marcus line is audible');
  assert.ok(at(9000) > 0.01, 'Tom line is audible');
  assert.equal(at(5000), 0, 'Elena line is missing');
});

function ambientSettings(extra = {}) {
  return mergeAudioSettings({}, { voices: false, ambient: true, ambientGain: 0.5, footsteps: false, ...extra });
}

function rms(samples, from = 0, to = samples.length) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (to - from));
}

test('ambient bed is non-silent, stays within -1..1, and ramps between seconds without jumps', async () => {
  const clip = clipOf(20, 24);
  const r = await renderClipAudio({
    clip, speech: [], settings: ambientSettings(), provider: createNoneProvider(), roster: ROSTER, layout,
    tracks: { camera: () => ({ x: 0, y: 1.75, z: 0 }) },
  });
  assert.equal(r.hasAudio, true);
  assert.ok(rms(r.samples) > 0.001);
  let maxJump = 0;
  for (let i = 1; i < r.samples.length; i++) {
    assert.ok(Math.abs(r.samples[i]) <= 1);
    maxJump = Math.max(maxJump, Math.abs(r.samples[i] - r.samples[i - 1]));
  }
  for (let k = 1; k < 20; k++) {
    const b = k * SR;
    assert.ok(Math.abs(r.samples[b] - r.samples[b - 1]) < 0.5, `jump at second ${k}`);
  }
  assert.ok(maxJump < 0.5, `largest sample-to-sample step was ${maxJump}`);
});

test('ambient is quieter far from the water than on the river edge', async () => {
  // A point with no river and no waterfall within reach, found on a coarse grid of the world.
  const { ambientGains } = await import('../src/replay/audio/ambient.js');
  let far = null;
  const [x0, z0, x1, z1] = layoutData.worldBounds;
  search: for (let x = x0; x <= x1; x += 100) {
    for (let z = z0; z <= z1; z += 100) {
      const g = ambientGains({ listener: { x, y: 1.75, z }, layout });
      if (g.river === 0 && g.waterfall === 0) { far = { x, y: 1.75, z }; break search; }
    }
  }
  assert.ok(far, 'found a point away from the water');
  const [ex, ez] = layoutData.river.edgeA[0];
  const near = { x: ex, y: 1.75, z: ez };

  const render = (cam) => renderClipAudio({
    clip: clipOf(5, 24), speech: [], settings: ambientSettings(), provider: createNoneProvider(), roster: ROSTER, layout,
    tracks: { camera: () => cam },
  });
  const nearRms = rms((await render(near)).samples);
  const farRms = rms((await render(far)).samples);
  assert.ok(nearRms > farRms, `near ${nearRms} should be louder than far ${farRms}`);
});

test('footsteps click at each step of a 7 m walk at 1.4 m/s and are silent far from the step times', async () => {
  // Walks from x = 0 to 7 m over 5 s past a camera at x = 3.5; the 0.7 m stride gives 10 steps.
  const track = [];
  for (let i = 0; i <= 50; i++) track.push({ t: i * 100, x: 0.14 * i, z: 0, speed: 1.4 });
  const cam = { x: 3.5, y: 1.75, z: 0 };
  const settings = mergeAudioSettings({}, { voices: false, ambient: false, footsteps: true, footstepGain: 0.35 });
  const r = await renderClipAudio({
    clip: clipOf(20, 24), speech: [], settings, provider: createNoneProvider(), roster: ROSTER,
    tracks: { camera: () => cam, agents: { Marcus: track } },
  });
  assert.equal(r.hasAudio, true);
  for (let k = 1; k <= 10; k++) {
    const start = Math.round(((k * 500) / 1000) * SR);
    assert.ok(rms(r.samples, start, start + 0.05 * SR) > 0.0005, `no click at step ${k}`);
  }
  const quiet = Math.round((750 / 1000) * SR); // between step 1 (500 ms) and step 2 (1000 ms)
  assert.equal(rms(r.samples, quiet, quiet + 0.05 * SR), 0);

  const far = track.map((p) => ({ ...p, x: p.x + 200 }));
  const silent = await renderClipAudio({
    clip: clipOf(20, 24), speech: [], settings, provider: createNoneProvider(), roster: ROSTER,
    tracks: { camera: () => cam, agents: { Marcus: far } },
  });
  assert.equal(silent.hasAudio, false);
  assert.equal(silent.samples, null);
});

test('rendering the same clip twice gives byte-identical buffers', async () => {
  const clip = clipOf(10, 24);
  const speech = [
    { agent: 'Marcus', text: 'repeat me', to: null, tClip: 1500 },
    { agent: 'Tom', text: 'and me', to: null, tClip: 4000 },
  ];
  const args = () => ({
    clip,
    speech,
    settings: mergeAudioSettings({}, { voices: true, ambient: true, footsteps: true }),
    provider: fakeProvider(),
    roster: ROSTER,
    layout,
    tracks: {
      camera: () => ({ x: 0, y: 1.75, z: 0 }),
      agents: { Marcus: [{ t: 0, x: 0, z: 0, speed: 1.4 }, { t: 1000, x: 1.4, z: 0, speed: 1.4 }, { t: 2000, x: 2.8, z: 0, speed: 1.4 }] },
    },
  });
  const a = await renderClipAudio(args());
  const b = await renderClipAudio(args());
  assert.ok(a.samples && b.samples);
  assert.equal(Buffer.compare(Buffer.from(a.samples.buffer), Buffer.from(b.samples.buffer)), 0);
});

test('eight overlapping lines stay within -1..1 after the limiter', async () => {
  const clip = clipOf(5, 24);
  const agents = ['Marcus', 'Elena', 'Tom', 'Ann', 'Bo', 'Cy', 'Di', 'Ed'];
  const speech = agents.map((agent, i) => ({ agent, text: `line ${i}`, to: null, tClip: 1000 }));
  const provider = fakeProvider({ amp: 1 });
  const r = await renderClipAudio({
    clip, speech, settings: settingsWith({ voiceGain: 2 }), provider, roster: agents,
  });
  assert.equal(r.hasAudio, true);
  let peak = 0;
  for (const v of r.samples) {
    assert.ok(v >= -1 && v <= 1);
    peak = Math.max(peak, Math.abs(v));
  }
  assert.ok(peak > 0.9, `expected a loud mix, peak was ${peak}`);
});
