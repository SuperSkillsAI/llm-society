// Tests for the export post effects (letterbox, captions, overlays, DOF numbers) and the export loop.
// A recording fake stands in for the 2D context and the canvases: nothing here touches a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  letterboxRects, drawLetterbox, captionLines, collectSpeech, drawCaptions, drawOverlays, dofParams,
} from '../src/replay/export/postfx.js';
import { exportClip } from '../src/replay/export/exporter.js';
import { planExport, subSamples } from '../src/replay/export/plan.js';
import { newClip, newShot } from '../src/replay/clips.js';

// Records every method call and property write, in order. Reading `calls` gives the log.
function recordingCtx() {
  const calls = [];
  const state = {};
  return new Proxy(state, {
    get(target, prop) {
      if (prop === 'calls') return calls;
      if (prop in target) return target[prop];
      return (...args) => { calls.push([prop, ...args]); };
    },
    set(target, prop, value) {
      target[prop] = value;
      calls.push(['set', prop, value]);
      return true;
    },
  });
}

const named = (calls, name) => calls.filter((c) => c[0] === name);

test('letterboxRects gives 138 px bars for 2.39 on 1080p, nothing for 1.78 or null', () => {
  assert.deepEqual(letterboxRects(1920, 1080, 2.39), { top: 138, bottom: 138 });
  assert.deepEqual(letterboxRects(1920, 1080, 1.78), { top: 0, bottom: 0 });
  assert.deepEqual(letterboxRects(1920, 1080, null), { top: 0, bottom: 0 });
});

test('drawLetterbox fills the top and bottom bars with black', () => {
  const ctx = recordingCtx();
  const rects = drawLetterbox(ctx, 1920, 1080, 2.39);
  assert.deepEqual(rects, { top: 138, bottom: 138 });
  const fills = named(ctx.calls, 'fillRect');
  assert.equal(fills.length, 2);
  assert.deepEqual(fills[0], ['fillRect', 0, 0, 1920, 138]);
  assert.deepEqual(fills[1], ['fillRect', 0, 1080 - 138, 1920, 138]);
  assert.ok(ctx.calls.some((c) => c[0] === 'set' && c[1] === 'fillStyle' && c[2] === '#000'));
});

test('captionLines keeps items inside the hold window, oldest first, at most maxLines, never cut', () => {
  const items = [
    { agent: 'A', text: 'x'.repeat(200), t: 1000 },
    { agent: 'B', text: 'b', t: 2000 },
    { agent: 'C', text: 'c', t: 3000 },
    { agent: 'D', text: 'd', t: 4500 }, // not started yet at tMs 4000
    { agent: 'E', text: 'old', t: -5000 }, // already gone
  ];
  const lines = captionLines(items, 4000);
  assert.equal(lines.length, 3);
  assert.ok(lines[0].startsWith('A: '));
  assert.equal(lines[0], 'A: ' + 'x'.repeat(200));
  assert.deepEqual(lines.slice(1), ['B: b', 'C: c']);
  assert.deepEqual(captionLines(items, 4000, { maxLines: 2 }), ['B: b', 'C: c']);

  const prev = [{ agent: 'A', text: 'old', t: 0 }];
  const next = collectSpeech(prev, [{ agent: 'B', text: 'hi' }], 12000);
  assert.deepEqual(next, [{ agent: 'B', text: 'hi', t: 12000 }]); // the 12 s old item is dropped
  assert.equal(prev.length, 1); // input not mutated
  assert.equal(prev[0].text, 'old');
});

test('drawCaptions draws one centred fillText per line', () => {
  const ctx = recordingCtx();
  drawCaptions(ctx, ['one', 'two'], 1920, 1080, {});
  const texts = named(ctx.calls, 'fillText');
  assert.equal(texts.length, 2);
  assert.equal(ctx.textAlign, 'center');
  assert.equal(texts[0][1], 'one');
  assert.equal(texts[1][1], 'two');
  assert.equal(texts[0][2], 960);
  // Second line sits lower on the screen (larger y) than the first only if drawn bottom-up; the first line is higher.
  assert.ok(texts[0][3] < texts[1][3]);
});

test('drawOverlays draws names for visible agents only, need bars only when on, and returns the drawn count', () => {
  const agents = [
    { name: 'Ann', x: 0, y: 0, z: 0, needs: { h: 0.8, t: 0.2, e: 0.5 } },
    { name: 'Bob', x: 1, y: 0, z: 1, needs: { h: 0.5, t: 0.5, e: 0.5 } }, // projected off screen below
    { name: 'Cy', x: 2, y: 0, z: 2, needs: { h: 1, t: 1, e: 1 } },
  ];
  const project = (x) => ({ x: 100 + x * 10, y: 500, visible: x !== 1 });
  const size = { width: 1920, height: 1080 };

  const names = ['Ann', 'Cy'];
  const noNeeds = recordingCtx();
  assert.equal(drawOverlays(noNeeds, { agents, project, settings: { names: true, needs: false, thoughts: false } }, size), 2);
  assert.deepEqual(named(noNeeds.calls, 'fillText').map((c) => c[1]), names);
  assert.equal(named(noNeeds.calls, 'fillRect').length, 0);

  const withNeeds = recordingCtx();
  drawOverlays(withNeeds, { agents, project, settings: { names: true, needs: true, thoughts: false } }, size);
  // Three bars and three dark tracks for each of the two visible agents that have needs.
  assert.equal(named(withNeeds.calls, 'fillRect').length, 12);

  const thoughts = recordingCtx();
  drawOverlays(thoughts, {
    agents: [agents[0]], project, settings: { names: false, needs: false, thoughts: true },
    thoughts: { Ann: { reason: 'y'.repeat(300) } },
  }, size);
  const longThought = 'word '.repeat(80).trim();
  const wrapped = recordingCtx();
  drawOverlays(wrapped, {
    agents: [agents[0]], project, settings: { names: false, needs: false, thoughts: true },
    thoughts: { Ann: { reason: longThought } },
  }, size);
  const rows = named(wrapped.calls, 'fillText').map((c) => c[1]);
  assert.ok(rows.length > 1, 'a long thought wraps onto several rows');
  assert.equal(rows.join(' '), longThought, 'every word of the thought is drawn');
});

test('dofParams: focus is the distance to the focus agent head, else to the target; aperture scales with f-number', () => {
  const pose = { position: [0, 0, 0], target: [0, 0, 10], fov: 50 };
  const agents = [{ name: 'Ann', x: 0, y: 0, z: 5 }];

  const onAgent = dofParams({ dof: { enabled: true, focusAgent: 'Ann', aperture: 2.8 }, agents, pose });
  assert.ok(Math.abs(onAgent.focus - Math.hypot(1.45, 5)) < 1e-12);
  assert.equal(onAgent.enabled, true);

  const toTarget = dofParams({ dof: { enabled: true, focusAgent: null }, agents, pose });
  assert.equal(toTarget.focus, 10);
  const missing = dofParams({ dof: { enabled: true, focusAgent: 'Nobody' }, agents, pose });
  assert.equal(missing.focus, 10);

  const f14 = dofParams({ dof: { enabled: true, aperture: 1.4 }, agents, pose }).aperture;
  const f28 = dofParams({ dof: { enabled: true, aperture: 2.8 }, agents, pose }).aperture;
  const f56 = dofParams({ dof: { enabled: true, aperture: 5.6 }, agents, pose }).aperture;
  assert.ok(Math.abs(f14 / f28 - 2) < 1e-12);
  assert.ok(Math.abs(f56 / f28 - 0.5) < 1e-12);

  assert.equal(dofParams({ dof: undefined, agents, pose }).enabled, false);
});

// ---- Export loop, with fakes for the renderer, canvases and the MP4 writer ----

function exportHarness({ onPrepare = () => {} } = {}) {
  const canvases = [];
  const prepared = [];
  const writer = { frames: [], audio: [], finalized: 0, opts: null };
  const frameRenderer = {
    canvas: { name: 'scene' },
    setSize() {},
    prepare(args) {
      prepared.push(args);
      onPrepare(args);
      return { sample: { speech: [] }, pose: { position: [0, 0, 0], target: [0, 0, 1], fov: 50 } };
    },
    render() {},
    getAgents() { return [{ name: 'Ann', x: 0, y: 0, z: 0, needs: null }]; },
    project() { return { x: 960, y: 400, visible: true }; },
  };
  const createCanvas = () => {
    const c = { width: 0, height: 0 };
    c.ctx = recordingCtx();
    c.getContext = () => c.ctx;
    canvases.push(c);
    return c;
  };
  const mediabunny = {
    createMp4Writer(opts) {
      writer.opts = opts;
      return {
        addFrame(_canvas, ts, dur) { writer.frames.push([ts, dur]); },
        addAudio(samplesArr, rate) { writer.audio.push([samplesArr.length, rate]); },
        finalize: async () => { writer.finalized++; return new Uint8Array([1, 2, 3]); },
      };
    },
  };
  return { canvases, prepared, writer, frameRenderer, createCanvas, mediabunny };
}

function clipSeconds(seconds, { samples = 4, fps = 24, shot = {} } = {}) {
  const clip = newClip({ id: 'c', name: 't', fps, width: 1920, height: 1080, now: () => 1 });
  clip.shots.push({
    ...newShot({ startT: 0, endT: seconds * 1000, rig: { type: 'free', position: [0, 0, 0], target: [0, 0, 1], fov: 50 } }),
    overlays: { names: false, needs: false, thoughts: false },
    ...shot,
  });
  clip.motionBlur = { samples, shutter: 0.5 };
  return clip;
}

test('a 2 s clip at 24 fps with 4 blur samples: 48 frames at i/24, 192 prepares at the planned sub-sample times', async () => {
  const clip = clipSeconds(2, { samples: 4 });
  const h = exportHarness();
  const result = await exportClip({ clip, frameRenderer: h.frameRenderer, mediabunny: h.mediabunny, createCanvas: h.createCanvas });
  assert.equal(h.writer.frames.length, 48);
  h.writer.frames.forEach(([ts, dur], i) => {
    assert.equal(ts, i / 24);
    assert.equal(dur, 1 / 24);
  });
  assert.equal(h.prepared.length, 192);
  const plan = planExport(clip);
  const expected = plan.frames.flatMap((pf) => subSamples(clip, pf));
  assert.deepEqual(h.prepared.map((p) => p.t), expected);
  assert.ok(h.prepared.every((p) => p.clipT0 === 0));
  assert.equal(result.frames, 48);
  assert.equal(h.writer.finalized, 1);
});

test('the same moment rendered twice is identical: same prepare sequence and same canvas calls', async () => {
  const clip = clipSeconds(2, { samples: 4, shot: { letterbox: 2.39, captions: true } });
  const a = exportHarness();
  const b = exportHarness();
  await exportClip({ clip, frameRenderer: a.frameRenderer, mediabunny: a.mediabunny, createCanvas: a.createCanvas });
  await exportClip({ clip, frameRenderer: b.frameRenderer, mediabunny: b.mediabunny, createCanvas: b.createCanvas });
  assert.deepEqual(a.prepared, b.prepared);
  // Canvas and function objects are new instances on each run, so compare a serialised form of the logs.
  const serialise = (calls) => JSON.stringify(calls, (_k, v) => {
    if (typeof v === 'function') return 'fn';
    if (v && typeof v === 'object' && 'getContext' in v) return `canvas ${v.width}x${v.height}`;
    return v;
  });
  assert.equal(serialise(a.canvases.map((c) => c.ctx.calls)), serialise(b.canvases.map((c) => c.ctx.calls)));
  assert.ok(a.canvases[0].ctx.calls.length > 0);
  assert.deepEqual(a.writer.frames, b.writer.frames);
});

test('letterbox adds two black bars per frame, captions draw speech, and clean frames draw no names', async () => {
  const withBars = clipSeconds(1, { samples: 1, shot: { letterbox: 2.39 } });
  const h1 = exportHarness();
  await exportClip({ clip: withBars, frameRenderer: h1.frameRenderer, mediabunny: h1.mediabunny, createCanvas: h1.createCanvas });
  const out1 = h1.canvases[0].ctx.calls;
  const bars = out1.filter((c) => c[0] === 'fillRect');
  assert.equal(bars.length, 2 * 24);
  assert.deepEqual(bars[0], ['fillRect', 0, 0, 1920, 138]);
  assert.deepEqual(bars[1], ['fillRect', 0, 1080 - 138, 1920, 138]);

  const captioned = clipSeconds(1, { samples: 1, shot: { captions: true } });
  const h2 = exportHarness({ onPrepare: () => {} });
  h2.frameRenderer.prepare = (args) => {
    h2.prepared.push(args);
    return { sample: { speech: [{ agent: 'Ann', text: 'hello', t: args.t }] }, pose: { position: [0, 0, 0], target: [0, 0, 1], fov: 50 } };
  };
  await exportClip({ clip: captioned, frameRenderer: h2.frameRenderer, mediabunny: h2.mediabunny, createCanvas: h2.createCanvas });
  const texts = h2.canvases[0].ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.ok(texts.includes('Ann: hello'));

  const clean = clipSeconds(1, { samples: 1 });
  const h3 = exportHarness();
  await exportClip({ clip: clean, frameRenderer: h3.frameRenderer, mediabunny: h3.mediabunny, createCanvas: h3.createCanvas });
  assert.equal(h3.canvases[0].ctx.calls.filter((c) => c[0] === 'fillText').length, 0);
});

test('audio is added once with a voice provider and speech, and never with no provider and no ambient or footsteps', async () => {
  const voiced = clipSeconds(2, { samples: 1 });
  const fake = {
    id: 'fake',
    voices: ['v1', 'v2'],
    async synthesize() { return { samples: new Float32Array(4800).fill(0.5), sampleRate: 24000 }; },
  };
  const h1 = exportHarness();
  await exportClip({
    clip: voiced,
    frameRenderer: h1.frameRenderer,
    mediabunny: h1.mediabunny,
    createCanvas: h1.createCanvas,
    audioSettings: { voices: true },
    provider: fake,
    getSpeechBetween: async () => [{ agent: 'Ann', text: 'hi', to: null, t: 500 }],
    roster: ['Ann'],
  });
  assert.equal(h1.writer.audio.length, 1);
  assert.equal(h1.writer.audio[0][1], 48000);

  const silent = clipSeconds(2, { samples: 1 });
  const h2 = exportHarness();
  await exportClip({
    clip: silent,
    frameRenderer: h2.frameRenderer,
    mediabunny: h2.mediabunny,
    createCanvas: h2.createCanvas,
    audioSettings: { voices: true, ambient: false, footsteps: false },
    getSpeechBetween: async () => [{ agent: 'Ann', text: 'hi', to: null, t: 500 }],
  });
  assert.equal(h2.writer.audio.length, 0);
  assert.equal(h2.writer.opts.withAudio, false);
});

test('shouldCancel stops the export with "export cancelled" and never finalizes; an invalid clip is refused', async () => {
  const clip = clipSeconds(2, { samples: 1 });
  const h = exportHarness();
  let calls = 0;
  await assert.rejects(
    exportClip({
      clip,
      frameRenderer: h.frameRenderer,
      mediabunny: h.mediabunny,
      createCanvas: h.createCanvas,
      shouldCancel: () => ++calls > 10,
    }),
    /export cancelled/,
  );
  assert.equal(h.writer.frames.length, 10);
  assert.equal(h.writer.finalized, 0);

  const bad = clipSeconds(2, { samples: 1 });
  bad.fps = 25;
  await assert.rejects(
    exportClip({ clip: bad, frameRenderer: exportHarness().frameRenderer, mediabunny: exportHarness().mediabunny, createCanvas: exportHarness().createCanvas }),
    (err) => err.message.startsWith('clip is not valid'),
  );
});

test('onProgress reports every frame and ends at frameCount; a 20 s clip gives 480 frames', async () => {
  const clip = clipSeconds(20, { samples: 1 });
  const h = exportHarness();
  const progress = [];
  const result = await exportClip({
    clip,
    frameRenderer: h.frameRenderer,
    mediabunny: h.mediabunny,
    createCanvas: h.createCanvas,
    onProgress: (p) => progress.push(p),
  });
  assert.equal(result.frames, 480);
  assert.equal(progress.length, 480);
  assert.deepEqual(progress[479], { frame: 480, of: 480 });
  assert.equal(h.writer.frames.length, 480);
  assert.equal(h.writer.opts.withAudio, false);
});

test('postfx composer is reused across subsamples/frames and disposed on completion', async () => {
  const clip = clipSeconds(2, { samples: 2, shot: { lens: { dof: { enabled: true, aperture: 2.8 } } } });
  const h = exportHarness();
  let creations = 0;
  let renders = 0;
  let disposed = false;
  const fakeComposer = {
    render: () => { renders++; },
    dispose: () => { disposed = true; },
  };
  const createComposer = () => {
    creations++;
    return fakeComposer;
  };
  await exportClip({
    clip,
    frameRenderer: h.frameRenderer,
    mediabunny: h.mediabunny,
    createCanvas: h.createCanvas,
    createComposer,
  });
  assert.equal(creations, 1, 'composer instantiated once and reused');
  assert.equal(renders, 2 * 24 * 2, 'composer rendered for every subsample');
  assert.ok(disposed, 'composer disposed on export completion');
});

test('canvas dimensions are reset to 0 to release backing store memory on teardown', async () => {
  const clip = clipSeconds(1, { samples: 2 });
  const h = exportHarness();
  await exportClip({
    clip,
    frameRenderer: h.frameRenderer,
    mediabunny: h.mediabunny,
    createCanvas: h.createCanvas,
  });
  assert.equal(h.canvases.length, 2, 'created out and acc canvases');
  for (const c of h.canvases) {
    assert.equal(c.width, 0, 'width reset to 0');
    assert.equal(c.height, 0, 'height reset to 0');
  }
});

test('ensureLoaded is called during frame preparation for chunk timestamps', async () => {
  const clip = clipSeconds(1, { samples: 1 });
  const h = exportHarness();
  const loadedTimes = [];
  await exportClip({
    clip,
    frameRenderer: h.frameRenderer,
    mediabunny: h.mediabunny,
    createCanvas: h.createCanvas,
    ensureLoaded: async (t) => { loadedTimes.push(t); },
  });
  assert.ok(loadedTimes.length >= 24, 'ensureLoaded called for each frame');
  assert.equal(loadedTimes[0], 0, 'first loaded time starts at clip start');
});

test('applyMood and zones.ensureLoaded are called for camera/shot positions', async () => {
  const clip = clipSeconds(1, { samples: 1 });
  const h = exportHarness();
  const moodPositions = [];
  let zonesLoadedPos = null;
  const fakeZones = {
    ensureLoaded: async (pos) => { zonesLoadedPos = pos; },
  };
  await exportClip({
    clip,
    frameRenderer: h.frameRenderer,
    mediabunny: h.mediabunny,
    createCanvas: h.createCanvas,
    applyMood: (pos) => { moodPositions.push(pos); },
    zones: fakeZones,
  });
  assert.ok(zonesLoadedPos !== null, 'zones.ensureLoaded called with position');
  assert.ok(moodPositions.length >= 24, 'applyMood called for initial shot and each frame');
});
