// Pure tests for the audio voice assignment and settings merge. No audio, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { KOKORO_VOICES, assignVoices, voiceFor } from '../src/replay/audio/voices.js';
import { defaultAudioSettings, mergeAudioSettings } from '../src/replay/audio/settings.js';
import { createKokoroProvider } from '../src/replay/audio/providers.js';

const NAMES = ['Tom', 'Hannah', 'Marcus', 'Ava', 'Jules', 'Priya', 'Oren', 'Mei'];

// fixed-seed shuffle so the test is repeatable
function shuffled(list, seed) {
  const out = list.slice();
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('assignVoices gives the same result for any roster order', () => {
  const a = assignVoices(NAMES, KOKORO_VOICES);
  const b = assignVoices(shuffled(NAMES, 7), KOKORO_VOICES);
  const c = assignVoices(shuffled(NAMES, 99), KOKORO_VOICES);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
});

test('the 8 names get 8 different Kokoro voices', () => {
  const assigned = assignVoices(NAMES, KOKORO_VOICES);
  const used = new Set(Object.values(assigned));
  assert.equal(used.size, 8);
  for (const v of used) assert.ok(KOKORO_VOICES.includes(v));
});

test('a 9-name roster wraps: the 9th name by alphabetical order shares a voice with the first', () => {
  const nine = [...NAMES, 'Zed'];
  const assigned = assignVoices(nine, KOKORO_VOICES);
  // alphabetical order: Ava, Hannah, Jules, Marcus, Mei, Oren, Priya, Tom, Zed
  assert.equal(assigned.Ava, KOKORO_VOICES[0]);
  assert.equal(assigned.Zed, assigned.Ava);
});

test('empty voiceIds throws "no voices available"', () => {
  assert.throws(() => assignVoices(NAMES, []), /no voices available/);
});

test('voiceFor falls back to the first voice for an unknown name', () => {
  const assigned = assignVoices(NAMES, KOKORO_VOICES);
  assert.equal(voiceFor(assigned, 'Nobody'), KOKORO_VOICES[0]);
  assert.equal(voiceFor(assigned, 'Tom'), assigned.Tom);
});

test('settings: unknown keys ignored, bad provider ignored, gains clamped, booleans coerced, defaults are fresh', () => {
  const merged = mergeAudioSettings(defaultAudioSettings(), {
    ambient: 1,
    footsteps: 0,
    voiceProvider: 'nope',
    voiceGain: 9,
    ambientGain: -1,
    zzz: 'extra',
  });
  assert.equal(merged.zzz, undefined);
  assert.equal(merged.voiceProvider, 'none');
  assert.equal(merged.voiceGain, 2);
  assert.equal(merged.ambientGain, 0);
  assert.equal(merged.ambient, true);
  assert.equal(merged.footsteps, false);
  assert.equal(mergeAudioSettings(defaultAudioSettings(), { voiceProvider: 'kokoro' }).voiceProvider, 'kokoro');

  // defaults are a fresh object each call
  const a = defaultAudioSettings();
  a.ambient = true;
  a.voiceGain = 0;
  const b = defaultAudioSettings();
  assert.equal(b.ambient, false);
  assert.equal(b.voiceGain, 1);
});

test('kokoro with the default loader rejects with the install message when kokoro-js is absent', async (t) => {
  // guard: if the package is ever installed, this check no longer applies
  try { await import('kokoro-js'); t.skip('kokoro-js installed'); return; } catch {}
  const provider = createKokoroProvider();
  await assert.rejects(provider.synthesize('hi', 'am_adam'), /kokoro-js is not installed/);
});
