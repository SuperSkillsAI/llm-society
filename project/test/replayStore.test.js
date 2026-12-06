// Tests for src/replay/store.js. Recordings come from server/replay/recorder.js with a fake clock and
// fake sources, written to a temp dir. The store reads them back through a fetch fake that serves
// the files from disk, so nothing touches the network or the real replay folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRecorder } from '../server/replay/recorder.js';
import { parseChunkText } from '../shared/replayFormat.js';
import { createReplayStore } from '../src/replay/store.js';

const START_T = 1_700_000_000_000;
const TICK_MS = 1000 / 30;
const CHUNK_S = 60;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClock() {
  const c = { T: START_T };
  c.now = () => c.T;
  return c;
}

// Three agents on straight lines, so every recorded position is a known function of time.
function makeSources(clock) {
  const people = [
    { name: 'Tom', x0: 0, z0: 0, vx: 2, vz: 0 },
    { name: 'Hannah', x0: 10, z0: -5, vx: 0, vz: 2 },
    { name: 'Marcus', x0: -8, z0: 4, vx: 1, vz: -1 },
  ];
  return {
    agents: () => people.map((p) => {
      const s = (clock.T - START_T) / 1000;
      return {
        name: p.name,
        x: p.x0 + p.vx * s,
        y: 0,
        z: p.z0 + p.vz * s,
        yaw: 0,
        speed: Math.hypot(p.vx, p.vz),
        action: null,
        anim: 'walk',
        animPhase: 0.25,
        thinking: false,
      };
    }),
  };
}

function makeRecorder(dir, clock) {
  return createRecorder({
    dir,
    sources: makeSources(clock),
    now: clock.now,
    chunkSeconds: CHUNK_S,
    keyframeSeconds: 10,
    hz: 30,
    log: () => {},
  });
}

async function runSeconds(rec, clock, seconds) {
  const n = Math.round(seconds * 30);
  for (let k = 0; k < n; k++) {
    rec.tick();
    clock.T += TICK_MS;
  }
}

async function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replayStore-test-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Serves /replay/* from a recording directory. `index` overrides the index body (the live test
// passes the recorder's in-memory index, which is where the live pointer is kept). `liveTail` is
// appended to current.jsonl to simulate a write that was cut short. `calls` records every URL.
function diskFetch(dir, { index = null, liveTail = '', calls = [] } = {}) {
  return async (url) => {
    calls.push(url);
    const { pathname } = new URL(url, 'http://replay.test');
    if (pathname === '/replay/index.json') {
      const body = index ?? fs.readFileSync(path.join(dir, 'index.json'), 'utf8');
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (pathname.startsWith('/replay/chunk/')) {
      const file = pathname.slice('/replay/chunk/'.length);
      const p = path.join(dir, file);
      if (!fs.existsSync(p)) return new Response('no such chunk', { status: 404 });
      return new Response(fs.readFileSync(p), { status: 200 });
    }
    if (pathname === '/replay/live') {
      const p = path.join(dir, 'current.jsonl');
      if (!fs.existsSync(p)) return new Response('not found', { status: 404 });
      return new Response(fs.readFileSync(p, 'utf8') + liveTail, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('loadIndex then chunkFileFor picks the chunk that holds each time', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const rec = makeRecorder(dir, clock);
    await rec.start();
    await runSeconds(rec, clock, 150);
    await rec.stop();

    const store = createReplayStore({ fetchImpl: diskFetch(dir) });
    const index = await store.loadIndex();
    assert.ok(index.chunks.length >= 2, `chunks: ${index.chunks.length}`);
    const [a, b] = index.chunks;
    assert.equal(store.chunkFileFor(a.startT + 1000), a.file);
    assert.equal(store.chunkFileFor(b.startT + 1000), b.file);
    assert.equal(store.chunkFileFor(START_T - 1000), null);
    assert.equal(store.chunkSeconds(), CHUNK_S);
  });
});

test('loadChunk returns a header matching the index and frames that start with a keyframe', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const rec = makeRecorder(dir, clock);
    await rec.start();
    await runSeconds(rec, clock, 150);
    await rec.stop();

    const store = createReplayStore({ fetchImpl: diskFetch(dir) });
    const index = await store.loadIndex();
    for (const entry of index.chunks) {
      const data = await store.loadChunk(entry.file);
      assert.equal(data.header.chunk, entry.i);
      assert.equal(data.frames[0].k, 'S');
    }
  });
});

test('the chunk cache keeps at most maxChunks and refetches the least recent one', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const rec = makeRecorder(dir, clock);
    await rec.start();
    await runSeconds(rec, clock, 150);
    await rec.stop();

    const calls = [];
    const store = createReplayStore({ fetchImpl: diskFetch(dir, { calls }), maxChunks: 2 });
    const index = await store.loadIndex();
    assert.ok(index.chunks.length >= 3);
    const [c0, c1, c2] = index.chunks.map((c) => c.file);
    const chunkCalls = () => calls.filter((u) => u.startsWith('/replay/chunk/')).length;

    await store.loadChunk(c0);
    await store.loadChunk(c1);
    await store.loadChunk(c2);
    assert.equal(chunkCalls(), 3);

    // c2 is the most recent entry, so it is served from the cache.
    await store.loadChunk(c2);
    assert.equal(chunkCalls(), 3);

    // c0 was dropped when c2 arrived, so it is fetched again.
    await store.loadChunk(c0);
    assert.equal(chunkCalls(), 4);

    // c2 survived because c0 pushed out c1, so c2 is still cached.
    await store.loadChunk(c2);
    assert.equal(chunkCalls(), 4);
  });
});

test('a missing chunk throws the replay error message', async () => {
  await withDir(async (dir) => {
    const store = createReplayStore({ fetchImpl: diskFetch(dir) });
    await assert.rejects(
      store.loadChunk('chunk-999.jsonl.gz'),
      { message: 'missing replay chunk chunk-999.jsonl.gz' },
    );
  });
});

test('loadLive parses the open file, tolerates a truncated last line, and returns null on 404', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const rec = makeRecorder(dir, clock);
    await rec.start();
    await runSeconds(rec, clock, 25);
    await rec.flushNow();

    const expected = parseChunkText(fs.readFileSync(path.join(dir, 'current.jsonl'), 'utf8'));
    assert.ok(expected.frames.length > 0);

    const store = createReplayStore({ fetchImpl: diskFetch(dir, { liveTail: '{"k":"D","t":12' }) });
    const live = await store.loadLive();
    assert.equal(live.header.chunk, expected.header.chunk);
    assert.equal(live.frames.length, expected.frames.length);

    await rec.stop();
    const after = createReplayStore({ fetchImpl: diskFetch(dir) });
    assert.equal(await after.loadLive(), null);
  });
});

test('framesAround returns the live frames for a time inside the live chunk', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const rec = makeRecorder(dir, clock);
    await rec.start();
    await runSeconds(rec, clock, 150);
    await rec.flushNow();
    // Not stopped: the open chunk is the live one, and index.json only shows it through getIndex().
    const liveIndex = JSON.stringify(rec.getIndex());
    assert.ok(JSON.parse(liveIndex).live, 'recorder should report a live chunk');

    const store = createReplayStore({ fetchImpl: diskFetch(dir, { index: liveIndex }) });
    const t = START_T + 120_000;
    const result = await store.framesAround(t);
    assert.ok(result, 'expected frames for a live time');
    assert.equal(result.chunkIndex, Math.floor(t / (CHUNK_S * 1000)));
    assert.equal(result.frames[0].k, 'S');
    assert.ok(result.frames[result.frames.length - 1].t >= t);
    await rec.stop();
  });
});

test('rangeStartT and rangeEndT bracket every recorded frame time', async () => {
  await withDir(async (dir) => {
    const clock = makeClock();
    const rec = makeRecorder(dir, clock);
    await rec.start();
    await runSeconds(rec, clock, 150);
    await rec.stop();

    const store = createReplayStore({ fetchImpl: diskFetch(dir) });
    const index = await store.loadIndex();
    const times = [];
    for (const entry of index.chunks) {
      const data = await store.loadChunk(entry.file);
      for (const f of data.frames) times.push(f.t);
    }
    assert.equal(store.rangeStartT(), index.chunks[0].startT);
    assert.ok(store.rangeStartT() <= Math.min(...times));
    assert.ok(store.rangeEndT() >= Math.max(...times));
  });
});

test('loadIndex throws the replay error when the server answers with a failure status', async () => {
  const store = createReplayStore({ fetchImpl: async () => new Response('oops', { status: 500 }) });
  await assert.rejects(store.loadIndex(), { message: 'replay index unavailable (500)' });
});
