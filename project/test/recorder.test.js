// Tests for server/replay/recorder.js. Fake clock, temp dirs, fake sources. No timers, so nothing
// keeps the process alive. Chunks are read back through the same parser the browser uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { createRecorder } from '../server/replay/recorder.js';
import { parseChunkText, stateAtTime } from '../shared/replayFormat.js';

const START_T = 1_700_000_000_000;
const TICK_MS = 1000 / 30;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeClock() {
  const c = { T: START_T };
  c.now = () => c.T;
  return c;
}

// Walkers pick a random heading, walk straight for a while, then pick again.
// Standing agents never move.
function makeWorld(seed, walkers = 3, standing = 0) {
  const rnd = lcg(seed);
  const agents = [];
  for (let i = 0; i < walkers + standing; i++) {
    const walks = i < walkers;
    agents.push({
      name: walks ? `Walker${i}` : `Still${i - walkers}`,
      walks,
      x: i * 4,
      y: 0,
      z: 0,
      yaw: 0,
      speed: 0,
      vx: 0,
      vz: 0,
      left: 0,
    });
  }
  return {
    agents,
    step(dt) {
      for (const a of agents) {
        if (!a.walks) continue;
        if (a.left <= 0) {
          const heading = rnd() * Math.PI * 2;
          const v = 0.5 + rnd() * 1.5;
          a.vx = Math.cos(heading) * v;
          a.vz = Math.sin(heading) * v;
          a.yaw = heading;
          a.speed = v;
          a.left = 1 + rnd() * 3;
        }
        a.left -= dt;
        a.x += a.vx * dt;
        a.z += a.vz * dt;
      }
    },
    sources() {
      return {
        agents: () => agents.map((a) => ({
          name: a.name,
          x: a.x,
          y: a.y,
          z: a.z,
          yaw: a.yaw,
          speed: a.speed,
          action: null,
          anim: a.speed > 0 ? 'walk' : 'idle',
          animPhase: 0.5,
          thinking: false,
        })),
      };
    },
  };
}

function recorderOpts(dir, clock, world, extra = {}) {
  return {
    dir,
    sources: world.sources(),
    now: clock.now,
    chunkSeconds: 60,
    keyframeSeconds: 10,
    hz: 30,
    log: () => {},
    ...extra,
  };
}

// Runs `seconds` of fake time at 30 Hz. Returns the live positions seen at each tick.
function runTicks(recorder, world, clock, seconds) {
  const snaps = [];
  const n = Math.round(seconds * 30);
  for (let k = 0; k < n; k++) {
    recorder.tick();
    snaps.push({
      t: Math.round(clock.T),
      agents: world.agents.map((a) => ({ name: a.name, x: a.x, y: a.y, z: a.z })),
    });
    world.step(1 / 30);
    clock.T += TICK_MS;
  }
  return snaps;
}

async function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-test-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readChunks(dir) {
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  return index.chunks.map((entry) => {
    const text = zlib.gunzipSync(fs.readFileSync(path.join(dir, entry.file))).toString('utf8');
    return { entry, ...parseChunkText(text) };
  });
}

function allFrames(dir) {
  return readChunks(dir).flatMap((c) => c.frames);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('first chunk starts with a header line and a keyframe', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(1);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    runTicks(rec, world, clock, 3);
    await rec.stop();

    const chunks = readChunks(dir);
    assert.ok(chunks.length >= 1);
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(dir, chunks[0].entry.file))).toString('utf8');
    const firstLine = JSON.parse(raw.split('\n')[0]);
    assert.equal(firstLine.type, 'header');
    assert.equal(firstLine.hz, 30);
    assert.equal(firstLine.keyframeSeconds, 10);
    assert.equal(chunks[0].header.chunk, chunks[0].entry.i);
    assert.equal(chunks[0].frames[0].k, 'S');
  });
});

test('keyframes come about every 10 seconds', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(2);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    runTicks(rec, world, clock, 35);
    await rec.stop();

    const keys = allFrames(dir).filter((f) => f.k === 'S').map((f) => f.t);
    assert.ok(keys.length >= 3, `keyframes: ${keys.length}`);
    for (let i = 1; i < keys.length; i++) {
      const gap = keys[i] - keys[i - 1];
      assert.ok(gap >= 9900 && gap <= 10100, `gap ${gap} ms`);
    }
  });
});

test('deltas carry only agents that moved', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(3, 2, 1);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    runTicks(rec, world, clock, 10);
    await rec.stop();

    const deltas = allFrames(dir).filter((f) => f.k === 'D' && f.a);
    assert.ok(deltas.length > 0);
    for (const f of deltas) {
      for (const tuple of f.a) assert.notEqual(tuple[0], 'Still0');
    }
    assert.ok(deltas.some((f) => f.a.some((tuple) => tuple[0] === 'Walker0')));
  });
});

test('replayed positions match the live positions within 1 cm', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(4, 3, 0);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    const snaps = runTicks(rec, world, clock, 20);
    await rec.stop();

    const frames = allFrames(dir);
    for (const snap of snaps) {
      const state = stateAtTime(frames, snap.t);
      assert.ok(state, `no state at ${snap.t}`);
      for (const live of snap.agents) {
        const rep = state.agents.get(live.name);
        assert.ok(rep, `missing ${live.name} at ${snap.t}`);
        const d = Math.hypot(rep.x - live.x, rep.y - live.y, rep.z - live.z);
        assert.ok(d <= 0.011, `${live.name} off by ${d} m at ${snap.t}`);
      }
    }
  });
});

test('speech and events appear exactly once, in the next frame', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(5, 2, 0);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    runTicks(rec, world, clock, 2);

    rec.speech('Walker0', 'hello there', 'Walker1');
    rec.event('gather', { agent: 'Walker0', target: 'food-1' });
    const tickT = Math.round(clock.T);
    rec.tick();
    await rec.stop();

    const frames = allFrames(dir);
    const spoken = frames.filter((f) => (f.c || []).some((c) => c.text === 'hello there'));
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].t, tickT);
    assert.equal(spoken[0].c[0].agent, 'Walker0');
    assert.equal(spoken[0].c[0].to, 'Walker1');

    const evs = frames.filter((f) => (f.e || []).some((e) => e.type === 'gather'));
    assert.equal(evs.length, 1);
    assert.equal(evs[0].t, tickT);
    assert.equal(evs[0].e[0].agent, 'Walker0');
  });
});

test('chunks roll over every 60 seconds and each one decodes alone', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(6);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    runTicks(rec, world, clock, 130);

    await rec.drain();
    assert.ok(rec.getIndex().chunks.length >= 2, 'two finished chunks before stop');

    await rec.stop();
    const chunks = readChunks(dir);
    assert.ok(chunks.length >= 2);
    for (const c of chunks) {
      assert.equal(c.frames[0].k, 'S');
      assert.ok(fs.existsSync(path.join(dir, c.entry.file)));
    }
    for (let k = 1; k < chunks.length; k++) {
      assert.ok(chunks[k].entry.startT > chunks[k - 1].entry.startT);
      assert.ok(chunks[k - 1].entry.endT <= chunks[k].entry.startT);
    }
  });
});

test('a crash loses at most 10 seconds of recording', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(7);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    const snaps = runTicks(rec, world, clock, 25);
    const lastTickT = snaps[snaps.length - 1].t;

    // Wait for queued writes only. Pending lines are not flushed, so this is what survives a crash.
    await rec.drain();
    const live = fs.readFileSync(path.join(dir, 'current.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .filter((o) => o.type !== 'header');
    assert.ok(live.length > 0);
    assert.ok(live[live.length - 1].t >= lastTickT - 10100);

    // The first recorder is abandoned here (no stop), as in a crash. A new one recovers the file.
    const rec2 = createRecorder(recorderOpts(dir, clock, world));
    await rec2.start();
    const idx = rec2.getIndex();
    assert.equal(idx.chunks.length, 1);
    assert.ok(fs.existsSync(path.join(dir, idx.chunks[0].file)));
    assert.ok(idx.chunks[0].endT >= lastTickT - 10100);
    assert.equal(fs.existsSync(path.join(dir, 'current.jsonl')), false);
  });
});

test('eight stationary agents for 300 seconds stay under 100 KB per chunk', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(8, 0, 8);
    const rec = createRecorder(recorderOpts(dir, clock, world, { chunkSeconds: 300 }));
    await rec.start();
    runTicks(rec, world, clock, 300);
    await rec.stop();

    const chunks = readChunks(dir);
    assert.ok(chunks.length >= 1);
    for (const c of chunks) {
      assert.ok(c.entry.bytes < 100000, `chunk ${c.entry.file} is ${c.entry.bytes} bytes`);
      assert.equal(fs.statSync(path.join(dir, c.entry.file)).size, c.entry.bytes);
    }
  });
});

test('tick every 5 ms of fake time still records at most 30 frames a second', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const world = makeWorld(9, 2, 0);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();
    for (let k = 0; k < 400; k++) {
      rec.tick();
      clock.T += 5;
      world.step(0.005);
    }
    await rec.stop();

    const frames = allFrames(dir);
    // 2 seconds of fake time, so at most 61 frames.
    assert.ok(frames.length <= 61, `frames: ${frames.length}`);
    assert.ok(frames.length >= 40, `frames: ${frames.length}`);
  });
});

test('a corrupt index.json and a truncated last line do not throw on start', async () => {
  await withDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'index.json'), '{"v":1,"chunks":[{"i":');
    const header = JSON.stringify({ v: 1, type: 'header', chunk: 3, startT: START_T, hz: 30, keyframeSeconds: 10 });
    const frame = JSON.stringify({ k: 'S', t: START_T + 100, a: [], p: [], f: [], s: [], h: [], w: [], n: [] });
    fs.writeFileSync(path.join(dir, 'current.jsonl'), `${header}\n${frame}\n{"k":"D","t":`);

    const clock = makeClock();
    const world = makeWorld(10);
    const rec = createRecorder(recorderOpts(dir, clock, world));
    await rec.start();

    const idx = rec.getIndex();
    assert.equal(idx.chunks.length, 1);
    assert.equal(idx.chunks[0].file, 'chunk-3.jsonl.gz');
    assert.equal(idx.chunks[0].frames, 1);
    assert.equal(fs.existsSync(path.join(dir, 'current.jsonl')), false);
    assert.equal(readChunks(dir)[0].frames.length, 1);
  });
});
